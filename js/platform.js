/**
 * Platform bridge for the Pikabu Games build (games.pikabu.ru).
 *
 * The PWA build never sets `window.__PIKABU__`, so every method here is a
 * no-op there and the game keeps working exactly as before.
 *
 * Contract with the SDK (https://games.pikabu.ru/sdk/docs):
 *   PkbSDK.init()              -> sdk
 *   sdk.gameStarted()          -> tells the platform the game is interactive
 *   sdk.ads.rewarded           -> { isSupported, canShow(), show() }
 *   sdk.storage                -> get/set (sync) + flush()
 *
 * Everything is defensive: if the SDK does not load (offline, ad blocker,
 * plain GitHub Pages preview outside the platform), the game runs without
 * ads and without cloud saves instead of failing.
 */

const SCRIPT_TIMEOUT = 3000;
const CALL_TIMEOUT = 4000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const withTimeout = (promise, ms, fallback) =>
  Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    wait(ms).then(() => fallback),
  ]);

export class Platform {
  constructor() {
    this.enabled = typeof window !== 'undefined' && window.__PIKABU__ === true;
    this.sdk = null;
    this.ready = false;
    this.cloudKey = 'save';
    this.lastError = null;
  }

  /** Resolves when the SDK is usable, or when it is clear it never will be. */
  async init() {
    if (!this.enabled) return this;
    try {
      const sdkGlobal = await this.waitForSdkGlobal(SCRIPT_TIMEOUT);
      if (!sdkGlobal) {
        this.lastError = 'sdk-script-missing';
        console.warn('[pikabu] SDK script not loaded — running without platform features.');
        return this;
      }
      this.sdk = await withTimeout(sdkGlobal.init(), CALL_TIMEOUT, null);
      if (!this.sdk) {
        this.lastError = 'sdk-init-timeout';
        console.warn('[pikabu] PkbSDK.init() did not complete.');
        return this;
      }
      this.ready = true;
      this.onStorageError();
    } catch (error) {
      this.lastError = String(error && error.message ? error.message : error);
      console.warn('[pikabu] SDK init failed:', error);
    }
    return this;
  }

  async waitForSdkGlobal(timeout) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (window.PkbSDK && typeof window.PkbSDK.init === 'function') return window.PkbSDK;
      await wait(50);
    }
    return null;
  }

  onStorageError() {
    try {
      this.sdk.on?.('storageSaveError', (reason) => {
        console.warn('[pikabu] cloud save error:', reason);
        if (reason === 'REVISION_CONFLICT' && typeof this.onConflict === 'function') {
          this.onConflict();
        }
      });
    } catch (error) {
      /* events are optional */
    }
  }

  /* ------------------------------------------------------------------ game */

  /** Signal the platform that the first screen is interactive. */
  markStarted() {
    if (!this.ready) return;
    try {
      this.sdk.gameStarted();
    } catch (error) {
      console.warn('[pikabu] gameStarted() failed:', error);
    }
  }

  /* ------------------------------------------------------------------- ads */

  get rewarded() {
    return this.ready ? this.sdk?.ads?.rewarded || null : null;
  }

  get rewardedSupported() {
    return Boolean(this.rewarded && this.rewarded.isSupported);
  }

  /** True when the format can be shown right now (may change between calls). */
  async canShowRewarded() {
    const ad = this.rewarded;
    if (!ad || !ad.isSupported) return false;
    const allowed = await withTimeout(ad.canShow(), CALL_TIMEOUT, false);
    return allowed === true;
  }

  /**
   * Shows the rewarded ad. Returns { reward, rendered, reason }.
   * Never throws: the caller keeps the game playable in every case.
   */
  async showRewarded() {
    const ad = this.rewarded;
    if (!ad || !ad.isSupported) return { reward: false, rendered: false, reason: 'NOT_SUPPORTED' };
    try {
      const result = await withTimeout(ad.show(), 120000, { rendered: false, reason: 'TIMEOUT' });
      return {
        reward: result?.reward === true,
        rendered: result?.rendered === true,
        reason: result?.reason || null,
      };
    } catch (error) {
      console.warn('[pikabu] rewarded show() failed:', error);
      return { reward: false, rendered: false, reason: 'EXCEPTION' };
    }
  }

  /* ------------------------------------------- preloader / fullscreen */

  get preloader() {
    return this.ready ? this.sdk?.ads?.preloader || null : null;
  }

  get fullscreen() {
    return this.ready ? this.sdk?.ads?.fullscreen || null : null;
  }

  get preloaderSupported() {
    return Boolean(this.preloader && this.preloader.isSupported);
  }

  get fullscreenSupported() {
    return Boolean(this.fullscreen && this.fullscreen.isSupported);
  }

  async adAvailable(ad) {
    if (!ad || !ad.isSupported) return false;
    return (await withTimeout(ad.canShow(), CALL_TIMEOUT, false)) === true;
  }

  async showAd(ad) {
    if (!(await this.adAvailable(ad))) return { rendered: false, reason: 'NOT_AVAILABLE' };
    try {
      const result = await withTimeout(ad.show(), 120000, { rendered: false, reason: 'TIMEOUT' });
      return { rendered: result?.rendered === true, reason: result?.reason || null };
    } catch (error) {
      console.warn('[pikabu] ad show() failed:', error);
      return { rendered: false, reason: 'EXCEPTION' };
    }
  }

  /** Entry banner: only allowed on mobile and before sdk.gameStarted(). */
  async showPreloader() {
    return this.showAd(this.preloader);
  }

  /** Break banner: between levels; the platform enforces a 120 s cooldown. */
  async showFullscreen() {
    return this.showAd(this.fullscreen);
  }

  /* --------------------------------------------------------------- player */

  get player() {
    return this.ready ? this.sdk?.player || null : null;
  }

  get playerId() {
    return this.player?.id || null;
  }

  get playerName() {
    return String(this.player?.name || '');
  }

  get playerAuthorized() {
    return this.player?.isAuthorized === true;
  }

  /**
   * The JWT the backend verifies (HS256, the game secret). It proves who the
   * player is — it does not prove that a reported score is honest.
   */
  async signedPlayer() {
    const player = this.player;
    if (!player?.getSignedData) return null;
    return (await withTimeout(player.getSignedData(), CALL_TIMEOUT, null)) || null;
  }

  /** Opens the platform login window; resolves when the player closes it. */
  async openAuthDialog() {
    if (!this.ready || !this.sdk?.auth?.openAuthDialog) return false;
    try {
      await withTimeout(this.sdk.auth.openAuthDialog(), 300000, null);
      return this.playerAuthorized;
    } catch (error) {
      console.warn('[pikabu] auth dialog failed:', error);
      return false;
    }
  }

  /* --------------------------------------------------------------- store */

  get storeApi() {
    return this.ready ? this.sdk?.store || null : null;
  }

  get purchasesSupported() {
    return Boolean(this.storeApi && typeof this.storeApi.purchase === 'function');
  }

  async getProducts() {
    const store = this.storeApi;
    if (!store?.getProducts) return [];
    const products = await withTimeout(store.getProducts(), CALL_TIMEOUT, []);
    return Array.isArray(products) ? products : [];
  }

  /**
   * Opens the platform payment sheet. Returns
   * { success, purchase, reason } and never throws.
   */
  async purchase(productId, developerPayload = '') {
    const store = this.storeApi;
    if (!store?.purchase) return { success: false, reason: 'NOT_SUPPORTED' };
    try {
      const result = await withTimeout(
        store.purchase({ productId, developerPayload }),
        180000,
        { success: false, reason: 'TIMEOUT' },
      );
      return result && typeof result === 'object' ? result : { success: false, reason: 'UNKNOWN' };
    } catch (error) {
      console.warn('[pikabu] purchase failed:', error);
      return { success: false, reason: 'EXCEPTION' };
    }
  }

  async getPurchases() {
    const store = this.storeApi;
    if (!store?.getPurchases) return [];
    const purchases = await withTimeout(store.getPurchases(), CALL_TIMEOUT, []);
    return Array.isArray(purchases) ? purchases : [];
  }

  async consumePurchase(purchaseId) {
    const store = this.storeApi;
    if (!store?.consumePurchase) return false;
    const result = await withTimeout(store.consumePurchase(purchaseId), CALL_TIMEOUT, { success: false });
    return result?.success === true;
  }

  /* --------------------------------------------------------------- cloud */

  readSave() {
    if (!this.ready) return null;
    try {
      const value = this.sdk.storage.get(this.cloudKey);
      return value && typeof value === 'object' ? value : null;
    } catch (error) {
      console.warn('[pikabu] cloud read failed:', error);
      return null;
    }
  }

  writeSave(state) {
    if (!this.ready) return false;
    try {
      this.sdk.storage.set(this.cloudKey, state);
      return true;
    } catch (error) {
      console.warn('[pikabu] cloud write failed:', error);
      return false;
    }
  }

  async flush() {
    if (!this.ready) return false;
    try {
      const result = await withTimeout(this.sdk.storage.flush(), CALL_TIMEOUT, { success: false });
      return result?.success === true;
    } catch (error) {
      return false;
    }
  }
}

export const platform = new Platform();
