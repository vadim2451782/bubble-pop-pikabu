/**
 * In-app purchases for the store builds.
 *
 * Two backends are supported:
 *   - `web`: our own YooKassa backend, injected by the store build as
 *     `window.__PAY_API__`. This is the working path for RuStore and Google Play
 *     (the native bridge below is still a placeholder).
 *   - `native`: the Android plugin `NativeIAP` (Capacitor), for a future store
 *     billing integration.
 *
 *   getProducts({ ids })  -> { products: [{ productId, price, title }] }
 *   purchase({ productId }) -> { status: 'success' | 'cancelled' | 'error',
 *                                purchaseId, productId, error }
 *   restore()             -> { purchases: [{ productId, purchaseId }] }
 *
 * A bridge that answers `{ ready: false }` or `provider: 'none'` has no billing
 * behind it (that is exactly what the placeholder NativeIAP plugin returns), so
 * purchases must stay hidden instead of failing after a tap.
 *
 * In a plain browser there is no bridge and no backend: the shop hides purchase
 * controls and the game stays fully playable.
 */

import { COIN_PACKS, REMOVE_ADS_PRODUCT } from './config.js';
import { platform } from './platform.js';

const POLL_INTERVAL = 2000;
/**
 * Hard timeouts. A stalled socket (blocked host, dead Wi-Fi) used to leave the
 * shop on "Открываю страницу оплаты…" forever: fetch has no timeout of its own.
 */
const CREATE_TIMEOUT = 15000;
const STATUS_TIMEOUT = 8000;
const HEALTH_TIMEOUT = 8000;
const CLAIM_TIMEOUT = 10000;
const CREATE_RETRY_DELAY = 1200;
/**
 * How long one purchase may keep the shop busy. The bank can confirm later, so a
 * timeout is not a failure: `claim()` picks the payment up when the app returns.
 * 90 s is short enough that a player never feels locked out of the shop.
 */
const POLL_TIMEOUT = 90 * 1000;
const BUSY_TIMEOUT = 45 * 1000;
/**
 * After the player comes back from the bank page we keep checking for this long.
 * Payments usually confirm within seconds; waiting the whole polling window while
 * the player stares at disabled buttons feels broken.
 */
const RESUME_GRACE = 12 * 1000;
/**
 * Backoff for a payment that is still confirming when the purchase returned
 * PENDING. The bank can take minutes; without this the coins waited for the next
 * app resume (players saw them arrive 3-4 minutes late).
 */
const RECOVERY_DELAYS = [10000, 20000, 30000, 60000, 120000, 180000, 300000];
const DEVICE_KEY = 'bubblepop:device';

/** `window` in the browser, `globalThis` under node:test. */
function runtime() {
  return typeof window !== 'undefined' ? window : globalThis;
}

function payApiBase() {
  return String(runtime().__PAY_API__ || '').replace(/\/+$/, '');
}

/** Backend that verifies Pikabu purchase signatures. */
function pikabuApiBase() {
  return String(runtime().__PIKABU_API__ || '').replace(/\/+$/, '');
}

/** fetch + JSON with an abort timeout: one dead request must not freeze the shop. */
async function fetchJson(url, options = {}, timeoutMs = STATUS_TIMEOUT) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Stable per-install id so the server can hand purchases back to this device. */
function deviceId() {
  try {
    // Only a browser has a storage the server could bind a purchase to.
    if (typeof window === 'undefined') return '';
    const store = window.localStorage;
    let id = store.getItem(DEVICE_KEY);
    if (!id) {
      id = window.crypto?.randomUUID ? window.crypto.randomUUID() : `device-${Date.now()}-${Math.random()}`;
      store.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return '';
  }
}

export class Iap {

  /**
   * Options exist for tests: they shorten the timers and inject a fake bridge.
   * In production every default is taken from the page.
   */
  constructor({
    payApi = payApiBase(),
    fallbackPayApi = String(runtime().__PAY_API_FALLBACK__ || '').replace(/\/+$/, ''),
    store = runtime().__STORE__,
    bridge = null,
    pollInterval = POLL_INTERVAL,
    pollTimeout = POLL_TIMEOUT,
    busyTimeout = BUSY_TIMEOUT,
    resumeGrace = RESUME_GRACE,
    createTimeout = CREATE_TIMEOUT,
    statusTimeout = STATUS_TIMEOUT,
    healthTimeout = HEALTH_TIMEOUT,
    claimTimeout = CLAIM_TIMEOUT,
    retryDelay = CREATE_RETRY_DELAY,
  } = {}) {
    this.payApi = payApi;
    this.fallbackPayApi = fallbackPayApi;
    this.mode = payApi ? 'web' : runtime().__PIKABU__ === true ? 'pikabu' : store ? 'native' : 'none';
    this.pollInterval = pollInterval;
    this.pollTimeout = pollTimeout;
    this.busyTimeout = busyTimeout;
    this.resumeGrace = resumeGrace;
    this.createTimeout = createTimeout;
    this.statusTimeout = statusTimeout;
    this.healthTimeout = healthTimeout;
    this.claimTimeout = claimTimeout;
    this.retryDelay = retryDelay;
    this.lastBase = '';
    this.warmAt = 0;
    this.warming = null;
    this.initPromise = null;
    this.bridgeOverride = bridge;
    this.ready = false;
    this.busy = false;
    this.busySince = 0;
    this.prices = new Map();
    this.onRestore = null;
    /** Why purchases are unavailable, for the UI and for diagnostics. */
    this.unavailableReason = this.mode === 'none' ? 'NO_BACKEND' : null;
  }

  get enabled() {
    return this.mode === 'web' || this.mode === 'native' || this.mode === 'pikabu';
  }

  get bridge() {
    if (this.bridgeOverride) return this.bridgeOverride;
    return runtime().Capacitor?.Plugins?.NativeIAP || null;
  }

  get productIds() {
    return [...COIN_PACKS.map((pack) => pack.id), REMOVE_ADS_PRODUCT.id];
  }

  /**
   * Runs the readiness check once at a time. The shop may open while the first
   * health request is still in flight, so callers await the same promise instead
   * of starting a second cold request and showing an empty shop.
   */
  init() {
    if (!this.enabled) {
      this.unavailableReason = this.unavailableReason || 'NO_BACKEND';
      return Promise.resolve(this);
    }
    if (!this.initPromise) {
      this.initPromise = (this.mode === 'web' ? this.initWeb() : this.mode === 'pikabu' ? this.initPikabu() : this.initNative()).finally(() => {
        this.initPromise = null;
      });
    }
    return this.initPromise;
  }

  /** Health check with one retry: a cold Netlify function may answer slowly. */
  async initWeb() {
    const bases = [...new Set([this.payApi, this.fallbackPayApi].filter(Boolean))];
    for (const base of bases) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const data = await fetchJson(`${base}/api/health`, { cache: 'no-store' }, this.healthTimeout);
          if (data?.ok === true && data?.configured === true) {
            this.ready = true;
            this.payApi = base; // sticky: status and claims must use the same host
            this.unavailableReason = null;
            return this;
          }
          this.unavailableReason = 'BACKEND_NOT_CONFIGURED';
        } catch (error) {
          this.unavailableReason = 'BACKEND_UNREACHABLE';
          console.warn('[iap] payment backend unreachable:', error?.name || error);
        }
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, this.retryDelay));
      }
    }
    console.warn(`[iap] purchases unavailable: ${this.unavailableReason}`);
    return this;
  }

  /**
   * A real billing bridge reports a provider and `ready: true`. The placeholder
   * plugin ships `{ ready: false, provider: 'none' }` — without this check the
   * shop drew working-looking buttons that could only fail.
   */
  async initNative() {
    const bridge = this.bridge;
    if (!bridge) {
      this.unavailableReason = 'NO_BRIDGE';
      console.warn('[iap] NativeIAP plugin is not installed — purchases stay hidden.');
      return this;
    }
    let info = null;
    try {
      info = bridge.initialize ? await bridge.initialize({}) : null;
    } catch (error) {
      this.unavailableReason = 'INIT_FAILED';
      console.warn('[iap] init failed:', error);
      return this;
    }
    if (info && (info.ready === false || info.provider === 'none')) {
      this.unavailableReason = 'NATIVE_BILLING_NOT_CONFIGURED';
      console.warn('[iap] native billing bridge reports no provider — purchases stay hidden.');
      return this;
    }
    this.ready = true;
    this.unavailableReason = null;
    await this.loadPrices();
    return this;
  }

  /** Platform store (Pikabu): ready once the SDK exposes the store API. */
  async initPikabu() {
    if (!platform.ready || !platform.purchasesSupported) {
      this.unavailableReason = platform.ready ? 'STORE_NOT_SUPPORTED' : 'SDK_NOT_READY';
      return this;
    }
    this.ready = true;
    this.unavailableReason = null;
    await this.loadPrices();
    return this;
  }

  /** Purchase through the platform payment sheet (Pikabu). */
  async buyPikabu(productId) {
    const result = await platform.purchase(productId, JSON.stringify({ source: 'shop' }));
    if (!result?.success) {
      const code = result?.reason || 'ERROR';
      return { ok: false, productId, reason: code === 'USER_CANCELLED' ? 'CANCELLED' : 'ERROR', detail: code };
    }
    const purchase = result.purchase || {};
    const verified = await this.verifyPikabu(purchase);
    if (!verified.ok) {
      return { ok: false, productId, reason: 'VERIFY_FAILED', detail: verified.error };
    }
    return {
      ok: true,
      productId,
      purchaseId: purchase.purchaseId || '',
      purchase,
      isConsumable: purchase.isConsumable === true,
      verified: verified.data || null,
    };
  }

  /**
   * Asks the backend to check the JWT signature of a Pikabu purchase.
   * Without a valid signature the product is not granted.
   */
  async verifyPikabu(purchase) {
    const base = pikabuApiBase();
    if (!base) return { ok: false, error: 'NO_BACKEND' };
    let signedData = '';
    try {
      signedData = await purchase.getSignedData();
    } catch (error) {
      return { ok: false, error: 'NO_SIGNED_DATA' };
    }
    try {
      const data = await fetchJson(
        `${base}/api/pikabu-purchase`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ signedData }),
        },
        this.statusTimeout,
      );
      return data?.ok === true ? { ok: true, data } : { ok: false, error: data?.error || 'REJECTED' };
    } catch (error) {
      console.warn('[iap] pikabu verification failed:', error?.name || error);
      return { ok: false, error: 'NETWORK' };
    }
  }

  /** Real store prices for the shop; falls back to the constants on error. */
  async loadPrices() {
    if (!this.ready || this.mode === 'web') return this.prices;
    if (this.mode === 'pikabu') {
      for (const product of await platform.getProducts()) {
        if (!product?.id) continue;
        if (product.formattedPrice) this.prices.set(product.id, product.formattedPrice);
        else if (product.price) this.prices.set(product.id, `${Math.round(product.price / 100)} ₽`);
      }
      return this.prices;
    }
    try {
      const result = await this.bridge.getProducts({ ids: this.productIds });
      for (const product of result?.products || []) {
        if (product?.productId && product.price) this.prices.set(product.productId, product.price);
      }
    } catch (error) {
      console.warn('[iap] getProducts failed:', error);
    }
    return this.prices;
  }

  priceOf(productId, fallback) {
    return this.prices.get(productId) || fallback;
  }

  /**
   * Returns { ok, productId, purchaseId, reason, detail } and never throws.
   * `reason` is one of: NOT_READY, BUSY, CANCELLED, PENDING, NETWORK,
   * NOT_CONFIGURED, ERROR, EXCEPTION.
   *
   * Hooks let the shop show what is happening instead of staying silent for the
   * seconds a payment function needs (cosmetic only, never required):
   *   onOpening() — about to ask the server for a payment page
   *   onOpen()    — the bank page is in the browser, waiting for the player
   *   onCheck()   — the player is back, we are asking the server for the result
   */
  async buy(productId, hooks = {}) {
    if (!this.ready) return { ok: false, productId, reason: 'NOT_READY', detail: this.unavailableReason };
    // A pending payment must not lock the shop forever: after the timeout the
    // previous attempt is considered abandoned and a new one may start.
    if (this.busy) {
      if (Date.now() - this.busySince < this.busyTimeout) return { ok: false, productId, reason: 'BUSY' };
      console.warn('[iap] previous payment attempt timed out, unlocking shop');
      this.busy = false;
    }
    this.busy = true;
    this.busySince = Date.now();
    try {
      if (this.mode === 'pikabu') return await this.buyPikabu(productId);
      if (this.mode === 'web') return await this.buyOnWeb(productId, hooks);
      return await this.buyNative(productId);
    } catch (error) {
      console.warn('[iap] purchase failed:', error);
      return { ok: false, productId, reason: 'EXCEPTION' };
    } finally {
      this.busy = false;
    }
  }

  async buyNative(productId) {
    const result = await this.bridge.purchase({ productId });
    const status = result?.status || (result?.purchaseId ? 'success' : 'error');
    if (status === 'cancelled') return { ok: false, productId, reason: 'CANCELLED' };
    if (status !== 'success') {
      return {
        ok: false,
        productId,
        reason: result?.error === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : 'ERROR',
        error: result?.error || null,
      };
    }
    return { ok: true, productId, purchaseId: result?.purchaseId || '' };
  }

  async buyOnWeb(productId, hooks = {}) {
    hooks.onOpening?.();
    // The cold start of the payment function must not happen after the tap.
    await this.ensureWarm();
    // Two attempts per host, then the fallback host (the same YooKassa backend on
    // another domain) if one is configured. A blocked domain now fails in ~30 s
    // with a clear reason instead of hanging forever.
    const bases = [...new Set([this.payApi, this.fallbackPayApi].filter(Boolean))];
    let created = null;
    let base = this.payApi;
    let lastError = null;
    for (const candidate of bases) {
      for (let attempt = 0; attempt < 2 && !created; attempt += 1) {
        try {
          created = await fetchJson(
            `${candidate}/api/create-payment`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ productId, deviceId: deviceId() }),
            },
            this.createTimeout,
          );
          base = candidate;
        } catch (error) {
          lastError = error;
          console.warn(`[iap] create-payment failed on ${candidate}:`, error?.name || error);
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, this.retryDelay));
        }
      }
      if (created) break;
    }
    if (!created) {
      const timedOut = lastError?.name === 'AbortError';
      return { ok: false, productId, reason: timedOut ? 'TIMEOUT' : 'NETWORK' };
    }
    if (!created.ok || !created.confirmationUrl) {
      const serverError = created.error || 'CREATE_FAILED';
      console.warn('[iap] create-payment rejected:', serverError);
      return {
        ok: false,
        productId,
        reason: serverError === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : serverError,
      };
    }
    this.lastBase = base;
    // The native plugin opens the system browser, which bank pages require.
    // In a plain page fall back to a normal tab.
    const bridge = this.bridge;
    if (bridge?.openUrl) {
      try {
        await bridge.openUrl({ url: created.confirmationUrl });
      } catch (error) {
        console.warn('[iap] openUrl failed:', error);
        this.openExternal(created.confirmationUrl);
      }
    } else {
      this.openExternal(created.confirmationUrl);
    }
    hooks.onOpen?.();
    const status = await this.waitForPayment(created.id, { onWake: hooks.onCheck, base });
    if (status === 'succeeded') return { ok: true, productId, purchaseId: created.id };
    if (status === 'canceled') return { ok: false, productId, reason: 'CANCELLED' };
    // The bank may finish after our polling window: not an error. The coins are
    // recovered by claim() when the app comes back to the foreground.
    return { ok: false, productId, reason: 'PENDING', paymentId: created.id };
  }

  /** Warms the payment function while the player is still browsing the shop. */
  async warmup({ force = false } = {}) {
    if (!this.ready || this.mode !== 'web') return;
    // A Netlify function stays warm for a few minutes; re-warming sooner is waste.
    if (!force && this.warmAt && Date.now() - this.warmAt < 4 * 60 * 1000) return;
    if (this.warming) return this.warming;
    this.warming = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        await fetch(`${this.payApi}/api/create-payment`, { method: 'OPTIONS', signal: controller.signal });
        this.warmAt = Date.now();
      } catch {
        // warm-up only: failures are not shown to the player
      } finally {
        clearTimeout(timer);
      }
    })();
    try {
      await this.warming;
    } finally {
      this.warming = null;
    }
  }

  /**
   * Makes sure the payment function is awake before asking for a page, so the
   * 5-15 s cold start happens while the player is still choosing a pack.
   */
  async ensureWarm(maxMs = 10000) {
    if (this.mode !== 'web' || !this.ready) return;
    if (this.warmAt && Date.now() - this.warmAt < 4 * 60 * 1000) return;
    await Promise.race([
      this.warmup({ force: true }),
      new Promise((resolve) => setTimeout(resolve, maxMs)),
    ]);
  }

  openExternal(url) {
    const open = runtime().open;
    if (typeof open === 'function') open.call(runtime(), url, '_blank');
  }

  async waitForPayment(paymentId, { onWake, base = this.payApi } = {}) {
    const startedAt = Date.now();
    // Re-check right away when the player returns from the browser, and give the
    // bank a short grace period before the shop is released.
    let checkNow = false;
    let resumeAt = 0;
    const wake = () => {
      if (runtime().document?.visibilityState === 'visible') {
        checkNow = true;
        resumeAt = Date.now() + this.resumeGrace;
        onWake?.();
      }
    };
    const doc = runtime().document;
    doc?.addEventListener?.('visibilitychange', wake);
    try {
      return await this.pollPayment(
        paymentId,
        startedAt,
        () => checkNow,
        () => {
          checkNow = false;
        },
        () => resumeAt,
        base,
      );
    } finally {
      doc?.removeEventListener?.('visibilitychange', wake);
    }
  }

  async pollPayment(paymentId, startedAt, shouldCheckNow, clearCheckNow, resumeAt = () => 0, base = this.payApi) {
    while (Date.now() - startedAt < this.pollTimeout) {
      // The player is back and the payment is still not confirmed: stop holding
      // the shop, claim() will credit the coins when the bank finishes.
      const grace = resumeAt();
      if (grace && Date.now() > grace) return 'timeout';
      const wait = shouldCheckNow() ? 0 : this.pollInterval;
      clearCheckNow();
      await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        const data = await fetchJson(
          `${base}/api/payment-status?id=${encodeURIComponent(paymentId)}`,
          { cache: 'no-store' },
          this.statusTimeout,
        );
        if (data?.status === 'succeeded' || data?.status === 'canceled') return data.status;
      } catch (error) {
        console.warn('[iap] status poll failed:', error?.name || error);
      }
    }
    return 'timeout';
  }

  /**
   * Watches a payment that was still confirming when the purchase returned
   * PENDING. Stops by itself on success or cancellation, or when stop() is
   * called. Returns the stop function.
   *
   * onCanceled matters for the UX: when the player cancels in the bank page and
   * comes back, the shop must say "Оплата отменена" instead of keeping a
   * "checking payment" line that silently expires.
   */
  watchPayment(paymentId, { onPaid, onCanceled, onExpired, delays = RECOVERY_DELAYS } = {}) {
    if (!paymentId || this.mode !== 'web') return () => {};
    let cancelled = false;
    (async () => {
      // The first check runs immediately: the player may already be back after
      // cancelling, and waiting 10 s for the first poll felt like a hang.
      for (const delay of [0, ...delays]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (cancelled) return;
        // The purchase store may already have this payment (webhook arrived while
        // the status endpoint lagged). Only a record for THIS payment counts:
        // claim() also returns older purchases of the device, and treating those
        // as "this payment succeeded" hid cancellations.
        try {
          const claimed = await this.claim();
          if (cancelled) return;
          const mine = claimed.filter((item) => item?.paymentId === paymentId);
          if (mine.length) {
            await onPaid?.(paymentId, mine);
            return;
          }
        } catch (error) {
          console.warn('[iap] late claim failed:', error?.name || error);
        }
        // Status first, not claim: claim() returns *all* purchases of the device,
        // including ones from earlier days. Treating any of them as "this payment
        // succeeded" made a cancelled payment look pending forever.
        let status = null;
        try {
          const data = await fetchJson(
            `${this.lastBase || this.payApi}/api/payment-status?id=${encodeURIComponent(paymentId)}`,
            { cache: 'no-store' },
            this.statusTimeout,
          );
          status = data?.status || null;
        } catch (error) {
          console.warn('[iap] late payment check failed:', error?.name || error);
        }
        if (cancelled) return;
        if (status === 'canceled') {
          await onCanceled?.(paymentId);
          return;
        }
        if (status === 'succeeded') {
          let purchases = [];
          try {
            purchases = await this.claim();
          } catch (error) {
            console.warn('[iap] late claim failed:', error?.name || error);
          }
          if (cancelled) return;
          await onPaid?.(paymentId, purchases);
          return;
        }
      }
      // The window has passed and the bank never confirmed or cancelled: say so
      // instead of leaving a "payment is being processed" line forever.
      if (!cancelled) await onExpired?.(paymentId);
    })();
    return () => {
      cancelled = true;
    };
  }

  /**
   * One-shot status check for a payment saved before the app was closed.
   * Returns 'succeeded' | 'canceled' | 'pending' | null (unknown / offline).
   */
  async paymentStatus(paymentId) {
    if (this.mode !== 'web' || !this.ready || !paymentId) return null;
    try {
      const data = await fetchJson(
        `${this.lastBase || this.payApi}/api/payment-status?id=${encodeURIComponent(paymentId)}`,
        { cache: 'no-store' },
        this.statusTimeout,
      );
      return data?.status || null;
    } catch (error) {
      console.warn('[iap] payment status check failed:', error?.name || error);
      return null;
    }
  }

  /** Purchases the server recorded for this device but the app has not applied. */
  async claim() {    if (!this.ready) return [];
    const claimBase =
      this.mode === 'web' ? this.lastBase || this.payApi : this.mode === 'pikabu' ? pikabuApiBase() : '';
    if (!claimBase) return [];
    try {
      const data = await fetchJson(
        `${claimBase}/api/claim`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId: deviceId() }),
        },
        this.claimTimeout,
      );
      return Array.isArray(data?.purchases) ? data.purchases : [];
    } catch (error) {
      console.warn('[iap] claim failed:', error?.name || error);
      return [];
    }
  }

  /** Non-consumables bought earlier (for "restore purchases"). */
  async restore() {
    if (!this.ready || this.mode === 'web') return [];
    if (this.mode === 'pikabu') {
      const purchases = await platform.getPurchases();
      const verified = [];
      for (const item of purchases) {
        const check = await this.verifyPikabu(item);
        if (!check.ok) {
          console.warn('[iap] pending purchase not verified:', item.productId, check.error);
          continue;
        }
        verified.push({
          productId: item.productId,
          purchaseId: item.purchaseId,
          isConsumable: item.isConsumable === true,
        });
      }
      return verified;
    }
    try {
      const result = await this.bridge.restore();
      return Array.isArray(result?.purchases) ? result.purchases : [];
    } catch (error) {
      console.warn('[iap] restore failed:', error);
      return [];
    }
  }
}

/** Stable install id: shown in Settings, so support can match payments to a player. */
export function clientId() {
  return deviceId();
}

export const iap = new Iap();
