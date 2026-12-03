/**
 * Application controller: boots the game, wires DOM input, animation loop,
 * screen transitions, boosters, audio and PWA registration.
 */
import { ADS_COIN_PACK, BOOSTERS, BOOSTER_ORDER, BUNDLES, COIN_PACKS, ECONOMY, LOSE_CONTINUE_SHOTS, MAX_LEVEL, QUESTS, RAINBOW, REMOVE_ADS_PRODUCT, REWARD, SCORE, SHARE_URL, TUNING, plural } from './config.js';
import { getLevel, getNextLevel, LEVELS } from './levels.js';
import { createLayout } from './layout.js';
import { Game } from './game.js';
import { Renderer } from './renderer.js';
import { Store } from './storage.js';
import { AudioEngine } from './audio.js';
import * as fullscreen from './fullscreen.js';
import { shareMessage, shareTargets } from './share.js';
import * as ranks from './ranks.js';
import { UI } from './ui.js';
import { platform } from './platform.js';
import { ads } from './ads.js';
import { clientId, iap } from './iap.js';
import { net } from './net.js';
import { vkplay } from './vkplay.js';
import { bubbleAtPoint, clampAimAngle } from './physics.js';

const QA = new URLSearchParams(window.location.search).has('qa');
const canvas = document.getElementById('game');
const stage = document.getElementById('stage');
// On Pikabu the same save object is mirrored into the platform cloud storage.
const cloudSlot = platform.enabled ? { save: (state) => platform.writeSave(state) } : null;
const store = new Store(null, undefined, cloudSlot);
const audio = new AudioEngine(store.settings);
const renderer = new Renderer(canvas);
const ui = new UI({ store, onAction });

let game = null;
let layout = null;
let currentLevelId = 1;
let view = makeView();
let paused = false;
let resultScreenOpen = false;
let resolveTimer = 0;
let rafId = 0;
let lastTs = 0;
let currentMetaBack = 'menu';
/** Board state right before the last shot, for the paid undo. */
let lastShotSnapshot = null;
/**
 * Boosters may cascade (removing a colour can detach the rest of the board).
 * A short pause after one use keeps the falling animation readable and stops a
 * second booster from being applied mid-drop, which looked like a bug.
 */
const BOOSTER_COOLDOWN_MS = 700;
let boosterCooldownUntil = 0;
let currentSettingsBack = 'menu';
let resizeQueued = false;
let activePointerId = null;
let lastBounceSoundAt = 0;

function makeView() {
  return {
    aimAngle: -Math.PI / 2,
    aiming: false,
    aimTrace: null,
    flying: null,
    boosterMode: null,
    hoverCell: null,
    nextHovered: false,
    rainbow: false,
    rocket: false,
  };
}

/* --------------------------------------------------------------- lifecycle */

function startLoop() {
  if (rafId) return;
  lastTs = performance.now();
  const frame = (ts) => {
    rafId = requestAnimationFrame(frame);
    let dt = (ts - lastTs) / 1000;
    lastTs = ts;
    if (!Number.isFinite(dt) || dt <= 0) dt = 1 / 60;
    dt = Math.min(dt, 0.05);
    renderer.update(dt);
    updateGame(dt);
    if (game) renderer.draw(view);
  };
  rafId = requestAnimationFrame(frame);
}

function updateGame(dt) {
  if (!game) return;
  if (view.flying) {
    if (!paused && !resultScreenOpen) {
      const trace = view.flying.trace;
      const traceLength = Math.max(1, trace.length);
      const previous = view.flying.progress;
      const next = Math.min(1, previous + (TUNING.shotSpeed * dt) / traceLength);
      const sparkColor = trace.rainbow ? 'purple' : trace.shotColor || 'blue';
      for (const bounce of trace.bouncePoints || []) {
        const at = bounce.distance / traceLength;
        if (at > previous && at <= next) {
          renderer.addParticles(bounce.x, bounce.y, sparkColor, 4, 0.4);
          if (performance.now() - lastBounceSoundAt > 60) {
            audio.play('bounce');
            lastBounceSoundAt = performance.now();
          }
        }
      }
      view.flying.progress = next;
      if (view.flying.progress >= 1) finishFlight();
    }
    return;
  }
  if (!paused && game.phase === 'aim' && !view.aimTrace) refreshAim();
}

function resizeStage() {
  const rect = stage.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  renderer.resize(rect.width, rect.height);
  if (!game) return;
  layout = createLayout(rect.width, rect.height, game.level.rows.length);
  game.layout = layout;
  renderer.layout = layout;
  // The board may now have room for more rows (window got bigger, or the
  // player opened fullscreen): let the grid grow before anything is drawn.
  game.grid.ensureCapacity(layout.maxRows);
  renderer.sprites.clear();
  renderer.ensureSprites();
  refreshAim();
}

function queueResize() {
  if (resizeQueued) return;
  resizeQueued = true;
  requestAnimationFrame(() => {
    resizeQueued = false;
    resizeStage();
    // The banner is a native view pinned to CSS coordinates: recreate it so it
    // follows the new layout after a resize or a fullscreen switch.
    if (window.__STORE__ && game && !resultScreenOpen && !paused) {
      ads.hideBanner();
      refreshGameBanner();
    }
  });
}

/**
 * Demo build: the store build with a simulated banner, so the layout can be
 * reviewed in a desktop browser instead of installing an APK on a phone.
 */
const DEMO_ADS = window.__DEMO_ADS__ === true;
let demoBannerEl = null;
/** Lazily built overlay with the networks the result can be sent to. */
let shareMenu = null;
/** Last known leaderboard numbers, so the screen opens without a flash of zeros. */
const ratingCache = { rows: [], rank: null, total: 0 };
/** Reward of the level just won, and whether the player already doubled it. */
let winReward = 0;
let winDoubled = false;

function setDemoAdStrip(visible, reserve = true) {
  if (!DEMO_ADS) return;
  if (!demoBannerEl) {
    demoBannerEl = document.createElement('div');
    demoBannerEl.className = 'demo-banner';
    demoBannerEl.innerHTML =
      '<span class="demo-banner__tag">Реклама</span>' +
      '<span class="demo-banner__thumb"></span>' +
      '<span class="demo-banner__text"><b>Демо-баннер</b><small>так выглядит место под рекламу Яндекса</small></span>';
    document.querySelector('.app')?.append(demoBannerEl);
  }
  demoBannerEl.hidden = !visible;
  if (reserve) ui.setBannerReserved(visible);
}

/** Width of the game column the ad has to match. */
function bannerWidth() {
  return Math.min(window.innerWidth || 360, 680);
}

/**
 * Banner strip at the bottom of the screen while a level is played.
 * The strip height is measured once per width and cached: reserving a guessed
 * height first and correcting it later made the whole board jump.
 */
function refreshGameBanner() {
  if (DEMO_ADS) {
    setDemoAdStrip(Boolean(game) && !resultScreenOpen && !paused);
    return;
  }
  if (!window.__STORE__) return;
  if (!game || resultScreenOpen || paused || !ads.bannerSupported || ads.removeAds) {
    ui.setBannerReserved(false);
    ads.hideBanner();
    return;
  }
  const width = bannerWidth();
  const known = ads.bannerHeightCached(width);
  if (known > 0) {
    ui.setBannerReserved(true, known + 10);
    ads.showBanner({ width });
    return;
  }
  // First show for this width: measure, then reserve and show in one step.
  ads.bannerHeight(width).then((height) => {
    if (!game || resultScreenOpen || paused) return;
    ui.setBannerReserved(true, (height > 0 ? height : 58) + 10);
    ads.showBanner({ width });
  });
}

/** Hides the ad but keeps the strip reserved (result screens, no layout jump). */
function pauseGameBanner() {
  if (DEMO_ADS) {
    setDemoAdStrip(false, false);
    return;
  }
  ads.hideBanner();
}

function hideGameBanner() {
  if (DEMO_ADS) {
    setDemoAdStrip(false);
    return;
  }
  ui.setBannerReserved(false);
  ads.hideBanner();
}

/* ------------------------------------------------------------------ audio */

function unlockAudio() {
  // A phone parks the audio context when the app goes to the background (iOS
  // reports `interrupted`, Android `suspended`). Only a fresh gesture brings it
  // back, so every tap gets a chance instead of the one-shot `unlocked` flag.
  if (audio.unlocked) {
    if (!audio.isRunning()) audio.resume().catch(() => false);
    return;
  }
  audio.unlock().catch(() => {});
}

function toggleSound() {
  const next = !store.settings.sound;
  store.setSettings({ sound: next });
  audio.setSettings({ sound: next });
  ui.applySettings();
  if (next) {
    unlockAudio();
    audio.play('click');
  }
}

function toggleMusic() {
  const next = !store.settings.music;
  store.setSettings({ music: next });
  audio.setSettings({ music: next });
  ui.applySettings();
  if (next) {
    unlockAudio();
    audio.play('click');
  }
}

/* ------------------------------------------------------------------ level */

function startLevel(id, { announce = true } = {}) {
  markRatingHintSeen();
  ads.hideBanner();
  const level = getLevel(id);
  clearTimeout(resolveTimer);
  resolveTimer = 0;
  resultScreenOpen = false;
  paused = false;
  currentLevelId = level.id;
  view = makeView();
  activePointerId = null;

  const rect = stage.getBoundingClientRect();
  const width = rect.width || window.innerWidth;
  const height = rect.height || window.innerHeight;
  layout = createLayout(width, height, level.rows.length);
  game = new Game({ level, layout, rng: Math.random });

  renderer.resize(width, height);
  renderer.setLevel(game);
  ui.showScreen(null);
  ui.hideTargetHint();
  ui.syncHud(game);
  if (announce) ui.flashLevelName(`${level.id} · ${level.name}`);
  refreshAim();
  ensureAudioOnGesture();
  startLoop();
  refreshGameBanner();
}

function ensureAudioOnGesture() {
  unlockAudio();
}

function refreshAim() {
  if (!game || game.phase !== 'aim' || view.flying) {
    view.aimTrace = null;
    return;
  }
  view.aimAngle = clampAimAngle(view.aimAngle);
  view.aimTrace = game.createShot(view.aimAngle);
  view.rainbow = !!(game && game.isRainbow());
  view.rocket = !!(game && game.isRocket());
}

function finishFlight() {
  if (!game || !view.flying) return;
  const trace = view.flying.trace;
  view.flying = null;
  lastShotSnapshot = snapshotGame();
  const beforePopped = game.stats.popped;
  const result = game.applyShot(trace);
  const poppedNow = Math.max(0, game.stats.popped - beforePopped);
  if (poppedNow > 0) store.questProgress('bubbles', poppedNow);
  if (!result) {
    refreshAim();
    return;
  }
  handleShotResult(result, trace);
}

function handleShotResult(result, trace) {
  const R = layout.radius;
  if (result.rocket) {
    if (result.rocketTarget && result.removed.length) {
      const beamX = layout.cellX(result.rocketTarget.r, result.rocketTarget.c);
      renderer.addStreak(beamX, layout.top, beamX, layout.dangerY, '#ffd27a', 9, 0.55);
      let sx = 0;
      let sy = 0;
      for (const cell of result.removed) {
        const x = layout.cellX(cell.r, cell.c);
        const y = layout.cellY(cell.r);
        sx += x;
        sy += y;
        renderer.addParticles(x, y, cell.color, 8, 1);
        renderer.ring(x, y, cell.color, R * 1.9);
      }
      renderer.addFloater(sx / result.removed.length, sy / result.removed.length, `+${result.scoreGain}`);
    }
    renderer.shake(9);
    renderer.flash(0.15, '#ffe0a8');
    audio.play('rocket');
  } else if (result.popped.length) {
    renderer.popCells(result.popped, result.shotColor);
    const average = result.popped.reduce(
      (acc, cell) => ({
        x: acc.x + layout.cellX(cell.r, cell.c),
        y: acc.y + layout.cellY(cell.r),
      }),
      { x: 0, y: 0 },
    );
    average.x /= result.popped.length;
    average.y /= result.popped.length;
    renderer.addFloater(average.x, average.y - R * 0.4, `+${result.scoreGain}`);
    renderer.shake(3 + Math.min(7, result.popped.length * 0.6));
    audio.play('pop', { combo: result.popped.length });
  } else if (result.placed) {
    const x = layout.cellX(result.placed.r, result.placed.c);
    const y = layout.cellY(result.placed.r);
    renderer.ring(x, y, result.shotColor, R * 1.5);
    renderer.addParticles(x, y, result.shotColor, 3, 0.35);
    audio.play(result.bounces ? 'bounce' : 'place');
  }

  if (result.falling.length) {
    renderer.fallCells(result.falling);
    audio.play('fall');
    const average = result.falling.reduce(
      (acc, cell) => ({
        x: acc.x + layout.cellX(cell.r, cell.c),
        y: acc.y + layout.cellY(cell.r),
      }),
      { x: 0, y: 0 },
    );
    average.x /= result.falling.length;
    average.y /= result.falling.length;
    renderer.addFloater(average.x, average.y, `+${result.falling.length * SCORE.falling}`, '#a9e0ff');
  }

  // Coins are no longer credited shot by shot: the level pays out once, when
  // its outcome is known (see settleLevelReward), so the coin chip and the
  // result screen always agree with the wallet.
  if (result.coinsGain) {
    ui.setCoins(store.coins, { bump: false });
  }
  ui.syncHud(game);
  refreshAim();
  scheduleResult();
}

function scheduleResult() {
  if (!game) return;
  if (game.phase === 'won') {
    clearTimeout(resolveTimer);
    resolveTimer = setTimeout(finishWin, 700);
  } else if (game.phase === 'lost') {
    clearTimeout(resolveTimer);
    resolveTimer = setTimeout(finishLose, 700);
  }
}

/**
 * Pays the level out exactly once.
 *
 * Raw reward = coins collected during the level (1 per 4 bubbles) plus the win
 * bonus (10 + 5 per star). It is then cut down: a won level keeps 1/2.2, a lost
 * one 1/3, rounded down. The guard on the game object makes the payout
 * idempotent: reopening the result screen, returning from the shop or pressing
 * "Заново" never credits the same level twice.
 */
function settleLevelReward(outcome) {
  if (!game || game.rewardPaid !== undefined) return 0;
  const collected = Math.max(0, game.coinsEarned || 0);
  const stars = Math.max(1, game.stars || 1);
  const bonus = outcome === 'win' ? SCORE.winBase + stars * SCORE.winPerStar : 0;
  const raw = collected + bonus;
  const divisor = outcome === 'win' ? REWARD.winDivisor : REWARD.loseDivisor;
  const paid = Math.floor(raw / divisor);
  game.rewardPaid = paid;
  game.rewardRaw = raw;
  if (paid > 0) store.addCoins(paid);
  ui.setCoins(store.coins, { bump: paid > 0 });
  return paid;
}

/** How many turns were missing for the next star tier (win screen hint). */
function starHint(game) {
  if (!game || game.stars >= 3 || !game.startShots) return '';
  const shots = game.shots;
  const three = Math.ceil(game.startShots * 0.4);
  if (three > shots) {
    const missing = three - shots;
    return `До 3★ не хватило ${missing} ${plural(missing, 'хода', 'ходов', 'ходов')}`;
  }
  const two = Math.ceil(game.startShots * 0.15);
  if (two > shots) {
    const missing = two - shots;
    return `До 2★ не хватило ${missing} ${plural(missing, 'хода', 'ходов', 'ходов')}`;
  }
  return '';
}

function finishWin() {
  if (!game || game.phase !== 'won' || resultScreenOpen) return;
  resultScreenOpen = true;
  pauseGameBanner();
  paused = true;
  const level = game.level;
  const stars = Math.max(1, game.stars || 1);
  const paid = settleLevelReward('win');
  store.completeLevel(level.id, stars, game.score);
  store.questProgress('levels', 1);
  store.questProgress('stars', stars);
  ui.setCoins(store.coins);
  ui.renderAll();
  audio.play('win');
  submitLevelScore(game);
  if (level.id >= MAX_LEVEL) {
    const totalStars = LEVELS.reduce((sum, item) => sum + store.getLevelRecord(item.id).stars, 0);
    ui.showComplete({ stars: totalStars, coins: store.coins });
    for (let i = 0; i < 3; i += 1) {
      setTimeout(() => audio.play('star'), 420 + i * 240);
    }
    return;
  }
  const next = getNextLevel(level.id);
  ui.showWin({
    game,
    stars,
    coins: paid,
    nextExists: !!next,
    hint: starHint(game),
  });
  ads.maybeInterstitial();
  winReward = paid;
  winDoubled = false;
  // The rewarded "×2" is opt-in and appears only where the platform can play it.
  ui.setDoubleWinVisible(ads.rewardedSupported && paid > 0);
  for (let i = 0; i < stars; i += 1) {
    setTimeout(() => audio.play('star'), 420 + i * 240);
  }
}

/* --------------------------------------------------------------- rating */

/**
 * Sends one finished level to the platform table. The backend verifies the
 * signed player token; the game never blocks a win screen on this call.
 */
async function submitLevelScore(played) {
  if (!played || !platform.ready || !ranks.enabled()) return;
  const signedData = await platform.signedPlayer();
  if (!signedData) return;
  const result = await ranks.submitScore({
    signedData,
    level: played.level.id,
    stars: Math.max(1, played.stars || 1),
    score: played.score,
  });
  if (result?.ok && result.accepted) {
    ratingCache.rank = result.rank ?? ratingCache.rank;
    ratingCache.total = result.total ?? ratingCache.total;
  }
}

/** The leaderboard screen: public table plus the player's own place. */
let ratingProbed = false;
let ratingHintTimer = 0;

/**
 * One-time nudge towards the new rating. Shown only after the backend answered
 * (otherwise the plate would point at a button that is not there) and only once
 * per player: the flag lives in the save.
 */
function maybeShowRatingHint() {
  if (store.settings.ratingHintShown || ratingHintTimer) return;
  ratingHintTimer = setTimeout(() => {
    ratingHintTimer = 0;
    if (store.settings.ratingHintShown || ui.currentScreen !== 'menu') return;
    if (!ui.showRatingHint()) return;
    ratingHintTimer = setTimeout(markRatingHintSeen, 9000);
  }, 450);
}

function markRatingHintSeen() {
  if (ratingHintTimer) {
    clearTimeout(ratingHintTimer);
    ratingHintTimer = 0;
  }
  ui.hideRatingHint();
  if (!store.settings.ratingHintShown) store.setSettings({ ratingHintShown: true });
}

/**
 * The menu entry is unlocked only after the backend answers, so a build that
 * is published before the cloud function shows no dead button.
 */
async function probeRating() {
  if (!ranks.enabled()) return false;
  const me = platform.playerId || '';
  const data = await ranks.loadBoard(me);
  ratingProbed = true;
  if (!data?.ok) return false;
  ratingCache.rows = Array.isArray(data.rows) ? data.rows : [];
  ratingCache.rank = data.rank ?? null;
  const mine = ratingCache.rows.find((row) => row.id === me);
  if (mine) ratingCache.total = mine.total;
  ui.setRatingAvailable(true);
  maybeShowRatingHint();
  return true;
}

async function openRating() {
  ui.showScreen('rating');
  await refreshRating();
}

async function refreshRating() {
  const available = ranks.enabled();
  const me = platform.playerId || '';
  const authorized = platform.playerAuthorized;
  if (!available) {
    ui.renderRating({ available: false, authorized: true });
    return;
  }
  ui.renderRating({ loading: true, me, authorized });
  const data = await ranks.loadBoard(me);
  if (!data?.ok) {
    ui.renderRating({ error: 'Не удалось загрузить рейтинг. Попробуйте ещё раз.', me, authorized });
    return;
  }
  ratingCache.rows = Array.isArray(data.rows) ? data.rows : [];
  ratingCache.rank = data.rank ?? null;
  const mine = ratingCache.rows.find((row) => row.id === me);
  if (mine) ratingCache.total = mine.total;
  ui.renderRating({
    rows: ratingCache.rows,
    rank: ratingCache.rank,
    me,
    total: ratingCache.total,
    authorized,
    available: true,
  });
}

async function loginForRating() {
  const ok = await platform.openAuthDialog();
  if (!ok) {
    ui.toast('Вход не выполнен');
    return;
  }
  ui.toast('Вы вошли в Пикабу');
  await refreshRating();
}

/** Native share sheet first (it lists the real apps), then our own network list. */
async function shareWin() {
  if (!game) return;
  const payload = shareMessage({
    level: game.level.id,
    stars: Math.max(1, game.stars || 1),
    score: game.score,
    url: SHARE_URL,
  });
  // Android WebView has no navigator.share: the Capacitor plugin opens the
  // system chooser (Telegram, WhatsApp, VK, mail - the same list as on iOS).
  const nativeShare = window.Capacitor?.Plugins?.NativeShare;
  if (nativeShare?.share) {
    try {
      await nativeShare.share({ title: payload.title, text: payload.full });
      return;
    } catch (error) {
      console.warn('[share] native sheet failed, falling back:', error);
    }
  }
  if (navigator.share) {
    try {
      await navigator.share({ title: payload.title, text: payload.full });
      return;
    } catch (error) {
      // AbortError means the player closed the sheet — that is not a failure.
      if (error?.name === 'AbortError') return;
      // Otherwise the frame policy (Pikabu) forbade the sheet: our own list of
      // networks still works, and it is what the player wants anyway.
    }
  }
  openShareMenu(payload);
}

/**
 * The network list: a chat, a mail to one person, or a plain copy when the host
 * blocks everything. Built once, then reused.
 */
function openShareMenu(payload) {
  if (!shareMenu) {
    const wrap = document.createElement('div');
    wrap.className = 'share-menu';
    wrap.hidden = true;
    wrap.innerHTML =
      '<div class="share-menu__card" role="dialog" aria-modal="true" aria-labelledby="shareMenuTitle">' +
      '<h2 id="shareMenuTitle">Поделиться результатом</h2>' +
      '<p class="share-menu__hint">Куда отправить?</p>' +
      '<div class="share-menu__list"></div>' +
      '<button class="btn btn--ghost" type="button" data-share="copy">Скопировать текст</button>' +
      '<div class="share-menu__manual" hidden>' +
      '<textarea class="share-menu__area" readonly></textarea>' +
      '<p class="share-menu__hint">Площадка закрыла буфер обмена: выделите текст и скопируйте вручную.</p>' +
      '</div>' +
      '<button class="btn btn--plain" type="button" data-share="close">Закрыть</button>' +
      '</div>';
    document.body.appendChild(wrap);
    const area = wrap.querySelector('.share-menu__area');
    const manual = wrap.querySelector('.share-menu__manual');
    wrap.addEventListener('click', async (event) => {
      const action = event.target.closest('[data-share]')?.dataset.share;
      if (action === 'copy') {
        if (await copyText(area.value)) {
          ui.toast('Скопировано');
          wrap.hidden = true;
        } else {
          manual.hidden = false;
          area.focus();
          area.select();
          ui.toast('Выделите текст и скопируйте вручную');
        }
        return;
      }
      if (action === 'close' || event.target === wrap) {
        wrap.hidden = true;
        audio.play('click');
      }
    });
    shareMenu = { wrap, area, manual, list: wrap.querySelector('.share-menu__list') };
  }
  shareMenu.area.value = payload.full;
  shareMenu.list.innerHTML = '';
  for (const target of shareTargets(payload)) {
    const link = document.createElement('a');
    link.className = 'share-menu__target';
    link.href = target.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.dataset.share = target.id;
    link.innerHTML =
      `<i class="share-menu__dot share-menu__dot--${target.id}" aria-hidden="true"></i>` +
      `<span>${target.label}</span>`;
    // A sandboxed frame can swallow the popup: put the text in the buffer too,
    // so the player still has something to paste when the tab does not open.
    link.addEventListener('click', () => {
      copyText(payload.full).catch(() => false);
      shareMenu.wrap.hidden = true;
    });
    shareMenu.list.append(link);
  }
  shareMenu.manual.hidden = true;
  shareMenu.wrap.hidden = false;
}

function finishLose() {
  if (!game || game.phase !== 'lost' || resultScreenOpen) return;
  resultScreenOpen = true;
  pauseGameBanner();
  paused = true;
  const paid = settleLevelReward('lose');
  audio.play('lose');
  ui.showLose({ game, reason: game.loseReason, coins: paid });
  ui.setContinueAdVisible(ads.rewardedSupported);
  ui.setContinueCoinsVisible(store.coins >= ECONOMY.continueCost);
  ads.maybeInterstitial();
}

/** "+5 шаров" after a loss: one rewarded view, applied once. */
async function continueWithAd() {
  if (!game || game.phase !== 'lost' || !ads.rewardedSupported) return;
  const button = document.getElementById('btnContinueAd');
  if (button) button.disabled = true;
  const canShow = await ads.canShowRewarded();
  if (!canShow) {
    if (button) button.disabled = false;
    ui.setContinueAdVisible(false);
    ui.toast('Реклама сейчас недоступна');
    return;
  }
  audio.pauseAll();
  const result = await ads.showRewarded();
  audio.resumeAll();
  if (!result.reward) {
    if (button) button.disabled = false;
    ui.toast('Реклама не досмотрена — шары не начислены', 2600);
    return;
  }
  game.shots += LOSE_CONTINUE_SHOTS;
  game.phase = 'aim';
  game.loseReason = null;
  resultScreenOpen = false;
  paused = false;
  ui.setContinueAdVisible(false);
  ui.showScreen(null);
  ui.syncHud(game);
  refreshAim();
  ui.toast(`+${LOSE_CONTINUE_SHOTS} шаров`);
}

/**
 * "×2 монеты" on the win card: one rewarded view pays the level reward again.
 * Opt-in only — the button appears when the platform can actually play an ad.
 */
async function doubleWinReward() {
  if (winDoubled || winReward <= 0 || !ads.rewardedSupported) return;
  const button = ui.el.btnDoubleWin;
  if (button) button.disabled = true;

  const canShow = await ads.canShowRewarded();
  if (!canShow) {
    ui.setDoubleWinVisible(false);
    ui.toast('Реклама сейчас недоступна');
    return;
  }

  audio.pauseAll();
  const result = await ads.showRewarded();
  audio.resumeAll();

  if (!result.reward) {
    if (button) button.disabled = false;
    ui.toast('Реклама не досмотрена — награда не начислена', 2600);
    return;
  }

  winDoubled = true;
  const total = winReward;
  store.addCoins(total);
  ui.setCoins(store.coins);
  ui.setDoubledWin(total * 2);
  audio.play('buy');
  ui.toast(`+${total} монет`);
}

/** "+5 шаров" after a loss, paid with coins (no ad needed). */
function continueWithCoins() {
  if (!game || game.phase !== 'lost' || resultScreenOpen === false) return;
  if (store.coins < ECONOMY.continueCost) {
    ui.toast('Не хватает монет — загляните в задания');
    return;
  }
  store.spendCoins(ECONOMY.continueCost);
  ui.setCoins(store.coins);
  game.shots += LOSE_CONTINUE_SHOTS;
  game.phase = 'aim';
  game.loseReason = null;
  resultScreenOpen = false;
  paused = false;
  lastShotSnapshot = null;
  ui.setContinueCoinsVisible(false);
  ui.setContinueAdVisible(false);
  ui.showScreen(null);
  ui.syncHud(game);
  refreshAim();
  audio.play('buy');
  ui.toast(`+${LOSE_CONTINUE_SHOTS} шаров за ${ECONOMY.continueCost} монет`);
}

/* ------------------------------------------------------- undo & shuffle */

function snapshotGame() {
  if (!game) return null;
  const cells = [];
  game.grid.forEachOccupied((color, r, c) => cells.push({ r, c, color }));
  return {
    cells,
    shots: game.shots,
    score: game.score,
    current: game.current,
    next: game.next,
    stats: { ...game.stats },
  };
}

function restoreSnapshot(snapshot) {
  if (!game || !snapshot) return;
  for (const row of game.grid.rows) row.fill(null);
  for (const cell of snapshot.cells) game.grid.set(cell.r, cell.c, cell.color);
  game.shots = snapshot.shots;
  game.score = snapshot.score;
  game.current = snapshot.current;
  game.next = snapshot.next;
  game.stats = { ...snapshot.stats };
  game.phase = 'aim';
  game.loseReason = null;
  view.flying = null;
  view.boosterMode = null;
  resultScreenOpen = false;
  paused = false;
  ui.showScreen(null);
  ui.syncHud(game);
  ui.setCoins(store.coins);
  refreshAim();
}

function undoShot() {
  if (!game || resultScreenOpen) return;
  if (!lastShotSnapshot) {
    ui.toast('Пока нечего отменять');
    return;
  }
  if (store.coins < ECONOMY.undoCost) {
    ui.toast('Не хватает монет');
    return;
  }
  store.spendCoins(ECONOMY.undoCost);
  const snapshot = lastShotSnapshot;
  lastShotSnapshot = null;
  restoreSnapshot(snapshot);
  audio.play('click');
  ui.toast(`Выстрел отменён · −${ECONOMY.undoCost} монет`);
}

function shuffleBoard() {
  if (!game || game.phase !== 'aim' || resultScreenOpen) return;
  if (store.coins < ECONOMY.shuffleCost) {
    ui.toast('Не хватает монет');
    return;
  }
  const cells = [];
  game.grid.forEachOccupied((color, r, c) => cells.push({ r, c }));
  if (cells.length < 2) {
    ui.toast('Поле почти пустое');
    return;
  }
  const colors = cells.map(({ r, c }) => game.grid.get(r, c));
  const noTriples = () => {
    for (const { r, c } of cells) {
      const color = game.grid.get(r, c);
      let same = 0;
      for (const [rr, cc] of game.grid.neighbors(r, c)) {
        if (game.grid.get(rr, cc) === color) same += 1;
      }
      if (same >= 2) return false;
    }
    return true;
  };
  let attempt = 0;
  do {
    for (let i = colors.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [colors[i], colors[j]] = [colors[j], colors[i]];
    }
    cells.forEach((cell, index) => game.grid.set(cell.r, cell.c, colors[index]));
    attempt += 1;
  } while (!noTriples() && attempt < 40);

  store.spendCoins(ECONOMY.shuffleCost);
  lastShotSnapshot = null;
  ui.setCoins(store.coins);
  ui.syncHud(game);
  refreshAim();
  audio.play('click');
  ui.toast(`Поле перемешано · −${ECONOMY.shuffleCost} монет`);
}

/* --------------------------------------------------------- quests & shop */

function openQuests() {
  ui.showScreen('quests');
  ui.renderQuests();
  audio.play('click');
}

function claimDaily() {
  const result = store.claimDaily();
  if (!result.ok) {
    ui.toast('Бонус уже получен — приходите завтра');
    return;
  }
  ui.setCoins(store.coins);
  ui.renderQuests();
  ui.renderGift();
  audio.play('buy');
  ui.toast(`Ежедневный бонус: +${result.reward} монет`);
}

function claimQuest(id) {
  const result = store.claimQuest(id);
  if (!result.ok) {
    ui.toast('Задание ещё не выполнено');
    return;
  }
  ui.setCoins(store.coins);
  ui.renderQuests();
  audio.play('buy');
  ui.toast(`Задание выполнено: +${result.reward} монет`);
}

/** Collects the daily bonus and every finished quest in one tap. */
function claimAll() {
  let total = 0;
  const daily = store.claimDaily();
  if (daily.ok) total += daily.reward;
  for (const quest of QUESTS) {
    if (store.questClaimed(quest.id)) continue;
    if (store.questProgressOf(quest) < quest.target) continue;
    const result = store.claimQuest(quest.id);
    if (result.ok) total += result.reward;
  }
  if (!total) {
    ui.toast('Пока нечего забирать');
    return;
  }
  ui.setCoins(store.coins);
  ui.renderQuests();
  ui.renderGift();
  audio.play('buy');
  ui.toast(`Забрали ${total} ${plural(total, 'монету', 'монеты', 'монет')}`);
}

/** Daily bonus from the menu header; the same reward as in "Задания". */
function claimDailyFromMenu() {
  if (store.dailyRewardIndex() === null) {
    ui.toast('Подарок уже получен — заходите завтра');
    return;
  }
  claimDaily();
}

function toggleMotion() {
  const next = !store.settings.reducedMotion;
  store.setSettings({ reducedMotion: next });
  ui.applySettings();
  audio.play('click');
}

function buyBundle(id) {
  const bundle = BUNDLES.find((item) => item.id === id);
  if (!bundle) return;
  if (store.coins < bundle.price) {
    ui.toast('Не хватает монет');
    return;
  }
  store.spendCoins(bundle.price);
  store.addBooster(bundle.booster, bundle.count);
  ui.setCoins(store.coins);
  ui.renderShop();
  ui.syncHud(game);
  audio.play('buy');
  ui.toast(`+${bundle.count} × ${BOOSTERS[bundle.booster].name}`);
}

function useCosmetic(kind, id) {
  if (!store.ownsCosmetic(kind, id)) {
    const result = store.buyCosmetic(kind, id);
    if (!result.ok) {
      ui.toast(result.reason === 'coins' ? 'Не хватает монет' : 'Уже куплено');
      return;
    }
    ui.setCoins(store.coins);
    audio.play('buy');
  }
  store.useCosmetic(kind, id);
  ui.applyTheme();
  renderer.setSkin(store.skin.color);
  ui.renderShopExtras();
  audio.play('click');
  ui.toast('Применено');
}

function pauseGame() {
  if (!game || resultScreenOpen) return;
  cancelBooster();
  paused = true;
  view.aiming = false;
  activePointerId = null;
  ui.showPause(game);
}

function resumeGame() {
  if (!game) return;
  paused = false;
  resultScreenOpen = false;
  ui.showScreen(null);
  ui.syncHud(game);
  refreshAim();
  lastTs = performance.now();
  refreshGameBanner();
}

function returnToMenu() {
  hideGameBanner();
  clearTimeout(resolveTimer);
  resolveTimer = 0;
  // Leaving a level mid-way pays the same reduced reward as losing it, so the
  // coins already collected are not silently thrown away. A settled level
  // (win/lose screen was shown) pays nothing extra.
  if (game) settleLevelReward(game.phase === 'won' ? 'win' : 'lose');
  resultScreenOpen = false;
  paused = false;
  game = null;
  view = makeView();
  ui.hideTargetHint();
  ui.showScreen('menu');
  ui.renderAll();
}

function openLevels() {
  clearTimeout(resolveTimer);
  resultScreenOpen = false;
  paused = true;
  ui.showScreen('levels');
  ui.renderLevels();
  // The screen is visible now, so the map can scroll to the current level.
  requestAnimationFrame(() => ui.scrollLevelsToCurrent());
  currentMetaBack = 'menu';
}

function openShop(from = 'menu') {
  currentMetaBack = from;
  if (from === 'pause' || from === 'game') paused = true;
  view.aiming = false;
  audio.play('click');
  ui.showScreen('shop');
  ui.renderShop();
  ui.setCoins(store.coins, { bump: false });
  refreshAds();
  // Warm the payment function while the player is still choosing a pack.
  iap.warmup();
  refreshStoreShop();
  refreshVkPlayShop();
  // The native rewarded ad may still be loading; check again in a moment.
  setTimeout(() => refreshAds(), 4000);
}

/** Coin packs, "remove ads" and the banner: store builds only. */
async function refreshStoreShop() {
  if (DEMO_ADS) {
    setDemoAdStrip(true);
    return;
  }
  if (!window.__STORE__ && !platform.enabled) return;
  if (!iap.ready) {
    // The player can open the shop before the first health check finishes (or
    // after a failed one). Retry once so the packs are there from the first visit.
    await iap.init();
  }
  if (!iap.ready) {
    ui.renderCoinShop({});
    ui.setBannerSlot(false);
    return;
  }
  await iap.loadPrices();
  ui.renderCoinShop({
    packs: COIN_PACKS.map((pack) => ({ ...pack, price: iap.priceOf(pack.id, pack.price) })),
    hasRemoveAds: store.hasRemoveAds,
    removeAdsPrice: iap.priceOf(REMOVE_ADS_PRODUCT.id, REMOVE_ADS_PRODUCT.price),
  });

  if (ads.bannerSupported && !store.hasRemoveAds) {
    const bannerWidth = Math.min(window.innerWidth || 360, 680);
    const bannerH = await ads.bannerHeight(bannerWidth);
    ui.setBannerReserved(true, bannerH > 0 ? bannerH + 10 : 58);
    const shown = await ads.showBanner({ width: bannerWidth });
    if (!shown) ui.setBannerReserved(false);
    return;
  }
  ui.setBannerReserved(false);
  ads.hideBanner();
}

function applyClaimedPurchases(purchases) {
  if (!Array.isArray(purchases) || !purchases.length) return;
  let granted = false;
  for (const item of purchases) {
    const pack = COIN_PACKS.find((pack) => pack.id === item.productId);
    if (pack) {
      if (!store.grantPurchase(pack.id, item.paymentId, pack.coins)) continue;
      granted = true;
    } else if (item.productId === REMOVE_ADS_PRODUCT.id) {
      if (!store.grantPurchase(item.productId, item.paymentId)) continue;
      ads.setRemoveAds(true);
      granted = true;
    }
  }
  if (!granted) return;
  store.clearPendingPayment();
  ui.setCoins(store.coins);
  ui.setShopStatus('');
  ui.renderShop();
  ui.renderMenu();
  ui.toast('Покупка начислена');
}
/** Progress copy under the coin packs while a purchase is running. */
const PURCHASE_STATUS = {
  opening: 'Открываю страницу оплаты…',
  slow: 'Соединяемся с оплатой — до 15 секунд…',
  open: 'Оплата открыта в браузере — после оплаты вернитесь в игру',
  check: 'Проверяем оплату…',
  pending: 'Проверяем оплату… Если вы отменили её — напишем сразу',
  cancelled: 'Оплата отменена',
  expired: 'Оплата не завершена — можно попробовать ещё раз',
};

/** Watchers by payment id: re-entering the shop must not start a second one. */
const pendingWatchers = new Map();

function stopPendingWatcher(paymentId) {
  const stop = pendingWatchers.get(paymentId);
  if (stop) stop();
  pendingWatchers.delete(paymentId);
}

/** A payment still confirming: keep checking the bank, then grant it in place. */
function watchPendingPayment(paymentId) {
  if (!paymentId) return;
  stopPendingWatcher(paymentId);
  const stop = iap.watchPayment(paymentId, {
    // Fast checks right after returning from the bank: a cancellation must show
    // up in seconds, not after the first 10 s delay.
    delays: [2, 3, 5, 8, 12, 20, 30, 60, 120, 180, 300],
    onPaid: async (id, purchases = []) => {
      stopPendingWatcher(id);
      store.clearPendingPayment();
      // claim() may already have handed the purchases over — apply them at once.
      if (Array.isArray(purchases) && purchases.length) {
        applyClaimedPurchases(purchases);
        refreshStoreShop();
        return;
      }
      // The server may need a moment to record the payment after the bank says yes.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const claimed = await iap.claim();
        if (claimed.length) {
          applyClaimedPurchases(claimed);
          refreshStoreShop();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 4000));
      }
    },
    onCanceled: () => {
      // Cancelled in the bank page: stop pretending the payment is still on its
      // way. The player is already back in the app by now (deep link from
      // pay-return.html).
      stopPendingWatcher(paymentId);
      store.clearPendingPayment();
      ui.setShopStatus(PURCHASE_STATUS.cancelled);
      ui.setShopBusy(false);
      refreshStoreShop();
      ui.toast('Оплата отменена');
      setTimeout(() => ui.setShopStatus(''), 5000);
    },
    onExpired: () => {
      // The checking window ended without an answer from the bank. Do not leave
      // "Платёж ещё обрабатывается" on screen forever.
      stopPendingWatcher(paymentId);
      store.clearPendingPayment();
      ui.setShopStatus(PURCHASE_STATUS.expired);
      ui.setShopBusy(false);
      refreshStoreShop();
      setTimeout(() => ui.setShopStatus(''), 8000);
    },
  });
  pendingWatchers.set(paymentId, stop);
}

/** The app may have been killed on the bank page: finish what was started. */
async function resumePendingPayment() {
  const paymentId = store.pendingPaymentId();
  if (!paymentId || !iap.ready) return;
  const status = await iap.paymentStatus(paymentId);
  if (status === 'canceled') {
    store.clearPendingPayment();
    ui.setShopStatus(PURCHASE_STATUS.cancelled);
    ui.toast('Оплата отменена');
    setTimeout(() => ui.setShopStatus(''), 5000);
    return;
  }
  if (status === 'succeeded') {
    store.clearPendingPayment();
    applyClaimedPurchases(await iap.claim());
    return;
  }
  // Still pending (or unknown): keep watching instead of leaving the state in limbo.
  ui.setShopStatus(PURCHASE_STATUS.pending);
  watchPendingPayment(paymentId);
}

/** One place that turns a purchase failure into a message a player understands. */
function purchaseFailureMessage(result) {
  switch (result?.reason) {
    case 'BUSY':
      return 'Оплата уже идёт — подождите немного';
    case 'CANCELLED':
      return 'Оплата отменена';
    case 'PENDING':
      return 'Платёж ещё обрабатывается — монеты придут автоматически';
    case 'NETWORK':
      return 'Нет связи с оплатой — попробуйте ещё раз';
    case 'TIMEOUT':
      return 'Оплата не открылась — проверьте интернет и попробуйте ещё раз';
    case 'NOT_READY':
    case 'NOT_CONFIGURED':
    case 'NATIVE_BILLING_NOT_CONFIGURED':
    case 'BACKEND_NOT_CONFIGURED':
    case 'NO_BRIDGE':
    case 'NO_BACKEND':
      return 'Покупки недоступны в этой сборке';
    default:
      return 'Не удалось совершить покупку';
  }
}

function purchasesUnavailableMessage() {
  return iap.unavailableReason === 'BACKEND_UNREACHABLE'
    ? 'Нет связи с оплатой — попробуйте ещё раз'
    : 'Покупки недоступны в этой сборке';
}

/** Starts a purchase and routes every outcome (success / pending / cancel). */
async function runPurchase(productId, onSuccess) {
  if (!iap.ready) {
    ui.toast(purchasesUnavailableMessage());
    return;
  }
  // One payment at a time: a second pack while the first is still confirming made
  // claim() return both and left the status line ambiguous.
  if (store.pendingPaymentId()) {
    ui.toast('Платёж ещё обрабатывается — дождитесь результата');
    return;
  }
  // Platform payments (Pikabu) open the platform sheet; no bank page, no polling.
  if (iap.mode === 'pikabu') {
    ui.setShopBusy(true);
    const result = await iap.buy(productId);
    ui.setShopBusy(false);
    if (!result.ok) {
      if (result.reason === 'VERIFY_FAILED') ui.toast('Не удалось подтвердить покупку');
      else ui.toast(result.reason === 'CANCELLED' ? 'Покупка отменена' : 'Не удалось совершить покупку');
      return;
    }
    onSuccess(result);
    return;
  }
  ui.setShopBusy(true);
  ui.setShopStatus(PURCHASE_STATUS.opening);
  const slowWarmup = setTimeout(() => ui.setShopStatus(PURCHASE_STATUS.slow), 5000);
  const result = await iap.buy(productId, {
    onOpen: () => ui.setShopStatus(PURCHASE_STATUS.open),
    onCheck: () => ui.setShopStatus(PURCHASE_STATUS.check),
  });
  clearTimeout(slowWarmup);
  ui.setShopBusy(false);
  if (result.ok) {
    store.clearPendingPayment();
    ui.setShopStatus('');
    onSuccess(result);
    return;
  }
  // A pending payment is not an error: keep a calm status line, no toast.
  if (result.reason === 'PENDING') {
    ui.setShopStatus(PURCHASE_STATUS.pending);
    store.setPendingPayment(result.paymentId);
    watchPendingPayment(result.paymentId);
    return;
  }
  ui.setShopStatus('');
  ui.toast(purchaseFailureMessage(result));
}

/** Grants purchases the platform kept after an interrupted payment. */
async function restorePlatformPurchases() {
  if (!platform.enabled || !iap.ready) return;
  const purchases = await iap.restore();
  if (!purchases.length) return;
  let granted = false;
  for (const item of purchases) {
    const pack = COIN_PACKS.find((pack) => pack.id === item.productId);
    if (pack) {
      if (store.grantPurchase(item.productId, item.purchaseId)) {
        store.addCoins(pack.coins);
        granted = true;
      }
    } else if (item.productId === REMOVE_ADS_PRODUCT.id) {
      if (store.grantPurchase(item.productId, item.purchaseId)) {
        ads.setRemoveAds(true);
        granted = true;
      }
    }
    // A consumable leaves the platform list only after we confirm it.
    if (item.isConsumable) await platform.consumePurchase(item.purchaseId);
  }
  if (!granted) return;
  ui.setCoins(store.coins);
  ui.renderAll();
  ui.toast('Покупка начислена');
}
async function buyCoinsPack(productId) {
  const pack = COIN_PACKS.find((item) => item.id === productId);
  if (!pack) return;
  await runPurchase(productId, (result) => {
    // No synthetic id fallback: an empty id would key the purchase by product,
    // which is safer than a fresh Date.now() that could grant twice.
    if (!store.grantPurchase(productId, result.purchaseId || '', pack.coins)) {
      ui.toast('Эта покупка уже учтена');
      return;
    }
    unlockAudio();
    audio.play('buy');
    ui.setCoins(store.coins);
    ui.renderShop();
    ui.renderMenu();
    refreshStoreShop();
    ui.toast(`+${pack.coins} монет`);
    // A consumable must leave the platform purchase list after we granted it.
    if (result.isConsumable) platform.consumePurchase(result.purchaseId);
  });
}

async function buyRemoveAds() {
  if (store.hasRemoveAds) return;
  await runPurchase(REMOVE_ADS_PRODUCT.id, (result) => {
    store.grantPurchase(REMOVE_ADS_PRODUCT.id, result.purchaseId || '');
    ads.setRemoveAds(true);
    ui.setBannerReserved(false);
    ui.setBannerSlot(false);
    ui.renderShop();
    ui.renderMenu();
    refreshStoreShop();
    ui.toast('Реклама отключена');
  });
}

function backFromShop() {
  ads.hideBanner();
  // Do not carry a purchase status line into the next visit of the shop.
  ui.setShopStatus('');
  if (currentMetaBack === 'pause' && game) {
    ui.showScreen('pause');
    paused = true;
  } else if (currentMetaBack === 'lose' && game) {
    ui.showScreen('lose');
  } else if (currentMetaBack === 'game' && game) {
    ui.showScreen(null);
    paused = false;
    ui.syncHud(game);
    refreshAim();
  } else {
    returnToMenu();
  }
}

function openSettings(from = 'menu') {
  currentSettingsBack = from;
  if (from === 'pause') paused = true;
  ui.showScreen('settings');
  ui.applySettings();
  ui.renderStats();
  const idNode = document.getElementById('clientId');
  if (idNode) idNode.textContent = clientId() || '—';
  audio.play('click');
}

function backFromSettings() {
  if (currentSettingsBack === 'pause' && game) {
    ui.showScreen('pause');
    paused = true;
  } else {
    returnToMenu();
  }
}

let platformLevelsSinceAd = 0;
let platformAdBusy = false;

async function nextLevel() {
  const next = getNextLevel(currentLevelId);
  const hasNext = Boolean(next && next.id <= store.unlocked);
  // Fullscreen between levels: the platform allows it in breaks only and
  // throttles it to one show per 120 seconds; we add a two-level rhythm.
  if (hasNext && platform.enabled && !store.hasRemoveAds && !platformAdBusy && platform.fullscreenSupported) {
    platformLevelsSinceAd += 1;
    if (platformLevelsSinceAd >= 2) {
      platformLevelsSinceAd = 0;
      platformAdBusy = true;
      paused = true;
      try {
        await platform.showFullscreen();
      } finally {
        paused = false;
        platformAdBusy = false;
      }
    }
  }
  if (hasNext) {
    startLevel(next.id);
  } else {
    openLevels();
  }
}

function buyBooster(id) {
  const booster = BOOSTERS[id];
  if (!booster) return;
  const result = store.buyBooster(id, booster.price);
  if (!result.ok) {
    ui.toast('Не хватает монет — лопайте шарики!');
    audio.play('click');
    return;
  }
  unlockAudio();
  audio.play('buy');
  ui.setCoins(store.coins);
  ui.renderShop();
  ui.renderMenu();
  ui.syncBoosters();
  ui.toast(`${booster.name} куплен!`);
}

/**
 * Alternative way to get a booster: watch one rewarded ad, get one item.
 * Buying with coins always stays available, the ad is only an option.
 */
async function buyBoosterByAd(id) {
  const booster = BOOSTERS[id];
  if (!booster || ui.adsBusy) return;
  if (!ads.rewardedSupported) {
    ui.toast('Реклама недоступна — купите за монеты');
    return;
  }

  ui.setAdsBusy(true);
  const canShow = await ads.canShowRewarded();
  if (!canShow) {
    ui.setAdsBusy(false);
    ui.setAdsAvailable(false);
    ui.toast('Реклама сейчас недоступна — попробуйте позже');
    return;
  }

  audio.pauseAll();
  const result = await ads.showRewarded();
  audio.resumeAll();
  ui.setAdsBusy(false);

  if (!result.reward) {
    console.warn('[ads] rewarded not completed:', result.reason || 'closed early');
    ui.toast('Реклама не досмотрена — награда не начислена', 2600);
    refreshAds();
    return;
  }

  store.addBooster(id, 1);
  unlockAudio();
  audio.play('buy');
  ui.setCoins(store.coins, { bump: false });
  ui.syncBoosters();
  ui.renderShop();
  ui.renderMenu();
  ui.toast(`+1 ${booster.name} за просмотр рекламы`);
  refreshAds();
}

/** "+N монет за рекламу" — a new rewarded placement of the Play build. */
async function buyCoinsByAd() {
  if (ui.coinsAdBusy) return;
  if (!ads.rewardedSupported) {
    ui.setCoinsAdAvailable(false);
    ui.toast('Реклама недоступна');
    return;
  }
  ui.coinsAdBusy = true;
  ui.setCoinsAdBusy(true);
  const canShow = await ads.canShowRewarded();
  if (!canShow) {
    ui.coinsAdBusy = false;
    ui.setCoinsAdBusy(false);
    ui.setCoinsAdAvailable(false);
    ui.toast('Реклама сейчас недоступна — попробуйте позже');
    return;
  }
  audio.pauseAll();
  const result = await ads.showRewarded();
  audio.resumeAll();
  ui.coinsAdBusy = false;
  ui.setCoinsAdBusy(false);
  if (!result.reward) {
    ui.toast('Реклама не досмотрена — монеты не начислены', 2600);
    refreshAds();
    return;
  }
  store.addCoins(ADS_COIN_PACK);
  unlockAudio();
  audio.play('buy');
  ui.setCoins(store.coins);
  ui.renderShop();
  ui.renderMenu();
  ui.toast(`+${ADS_COIN_PACK} монет за просмотр рекламы`);
  refreshAds();
}

/** Ask the platform whether the rewarded button may be shown right now. */
async function refreshAds() {
  if (!ads.enabled) return;
  if (!ads.rewardedSupported) {
    ui.setAdsAvailable(false);
    ui.setCoinsAdAvailable(false);
    return;
  }
  const canShow = await ads.canShowRewarded();
  ui.setAdsAvailable(canShow);
  ui.setCoinsAdAvailable(canShow);
}

/* ---------------------------------------------------------------- boosters */

function cancelBooster() {
  view.boosterMode = null;
  view.hoverCell = null;
  ui.hideTargetHint();
}

function onBoosterClick(type) {
  if (!game || game.phase !== 'aim' || view.flying || paused || resultScreenOpen) return;
  if (performance.now() < boosterCooldownUntil) return;
  if (!BOOSTER_ORDER.includes(type)) return;
  unlockAudio();

  if (view.boosterMode === type) {
    cancelBooster();
    return;
  }
  if (store.boosterCount(type) <= 0) {
    cancelBooster();
    openShop('game');
    return;
  }

  if (game.isRocket() && type !== 'rocket') {
    ui.toast('Сначала выстрелите ракетой', 1200);
    return;
  }

  if (type === 'rocket') {
    if (game.isRocket()) {
      ui.toast('Ракета уже заряжена', 1200);
      return;
    }
    if (game.isRainbow()) {
      ui.toast('Сначала выстрелите радужным шаром', 1200);
      return;
    }
    if (!game.armRocket()) return;
    store.consumeBooster('rocket');
    cancelBooster();
    view.rocket = true;
    ui.syncHud(game);
    ui.syncBoosters();
    ui.toast('Ракета заряжена!', 1200);
    audio.play('click');
    refreshAim();
    return;
  }

  if (type === 'rainbow') {
    if (!game.canUseBooster('rainbow')) return;
    if (game.isRainbow()) {
      ui.toast('Радужный шар уже заряжен', 1200);
      return;
    }
    store.consumeBooster('rainbow');
    game.useBooster('rainbow');
    view.rainbow = true;
    cancelBooster();
    ui.syncHud(game);
    ui.syncBoosters();
    ui.toast('Радужный шар заряжен!', 1400);
    audio.play('rainbow');
    refreshAim();
    return;
  }

  cancelBooster();
  view.boosterMode = type;
  view.aiming = false;
  ui.showTargetHint(type);
  audio.play('click');
}

function applyBoosterAt(cell) {
  const type = view.boosterMode;
  if (!type || !game || game.phase !== 'aim') return;
  if (performance.now() < boosterCooldownUntil) return;
  if (store.boosterCount(type) <= 0) {
    cancelBooster();
    ui.toast('Бустеры закончились');
    return;
  }
  const result = game.useBooster(type, cell);
  if (!result) return;
  boosterCooldownUntil = performance.now() + BOOSTER_COOLDOWN_MS;
  store.consumeBooster(type);
  cancelBooster();
  ui.syncHud(game);
  handleBoosterResult(result, type);
}

function handleBoosterResult(result, type) {
  const R = layout.radius;
  const targetColor = result.target?.color || 'blue';

  if (type === 'bomb') {
    for (const cell of result.removed) {
      const x = layout.cellX(cell.r, cell.c);
      const y = layout.cellY(cell.r);
      renderer.ring(x, y, cell.color, R * 2.2);
      renderer.addParticles(x, y, cell.color, 8, 1.1);
    }
    renderer.shake(10);
    renderer.flash(0.16, '#ffd3a1');
    audio.play('bomb');
  } else if (type === 'lightning') {
    const seen = new Set();
    // A lightning can remove 20+ bubbles at once; drawing a ring on every one
    // flooded the screen with colour flashes (looked like falling bubbles were
    // highlighted red). Keep the streaks, sample the rings.
    let rings = 0;
    for (const cell of result.removed) {
      const x = layout.cellX(cell.r, cell.c);
      const y = layout.cellY(cell.r);
      if (!seen.has(cell.c)) {
        renderer.addStreak(x, layout.top, x, y, '#bdefff', 3.2, 0.45);
        seen.add(cell.c);
      }
      renderer.addParticles(x, y, cell.color, 4, 0.9);
      if (rings < 10) {
        renderer.ring(x, y, cell.color, R * 1.9);
        rings += 1;
      }
    }
    renderer.flash(0.22, '#c9f2ff');
    renderer.shake(8);
    audio.play('lightning');
  } else if (type === 'rocket') {
    const beamX = layout.cellX(result.target.r, result.target.c);
    renderer.addStreak(beamX, layout.top, beamX, layout.dangerY, '#ffd27a', 9, 0.55);
    for (const cell of result.removed) {
      const x = layout.cellX(cell.r, cell.c);
      const y = layout.cellY(cell.r);
      renderer.addParticles(x, y, cell.color, 8, 1);
      renderer.ring(x, y, cell.color, R * 1.9);
    }
    renderer.shake(9);
    renderer.flash(0.15, '#ffe0a8');
    audio.play('rocket');
  }

  if (result.falling.length) {
    renderer.fallCells(result.falling);
    audio.play('fall');
  }

  renderer.addFloater(
    layout.cellX(result.target.r, result.target.c),
    layout.cellY(result.target.r) - R * 0.6,
    `+${result.scoreGain}`,
  );

  ui.syncHud(game);
  refreshAim();
  scheduleResult();
}

/* ------------------------------------------------------------------ input */

function canvasPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
  };
}

function angleFromPoint(point) {
  const dx = point.x - layout.shooterX;
  const dy = point.y - layout.shooterY;
  let angle = Math.atan2(dy, dx);
  if (angle >= 0) {
    angle = dx >= 0 ? -0.08 : -Math.PI + 0.08;
  }
  return clampAimAngle(angle);
}

function nearNextBubble(point) {
  const next = renderer.getNextBubblePosition();
  return Math.hypot(point.x - next.x, point.y - (next.y - next.radius * 0.15)) < next.radius * 1.75;
}

function swapBubbles() {
  if (!game || game.phase !== 'aim' || view.flying) return;
  if (!game.swap()) return;
  unlockAudio();
  audio.play('swap');
  ui.syncHud(game);
  refreshAim();
}

function shoot() {
  if (!game || game.phase !== 'aim' || view.flying || paused || resultScreenOpen) return;
  const trace = game.createShot(view.aimAngle);
  if (!trace) return;
  unlockAudio();
  view.aiming = false;
  view.aimTrace = null;
  view.flying = { trace, progress: 0 };
  audio.play('shoot');
}

function handlePointerDown(event) {
  if (!game || paused || resultScreenOpen) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const point = canvasPoint(event);

  if (view.boosterMode) {
    const cell = bubbleAtPoint(game.grid, layout, point.x, point.y, 1.08);
    if (cell) applyBoosterAt(cell);
    else ui.toast('Нажмите на шарик');
    return;
  }

  if (nearNextBubble(point)) {
    swapBubbles();
    return;
  }

  if (game.phase !== 'aim' || view.flying) return;
  if (activePointerId !== null) return;
  activePointerId = event.pointerId;
  unlockAudio();
  view.aiming = true;
  view.aimAngle = angleFromPoint(point);
  refreshAim();
}

function handlePointerMove(event) {
  if (!game) return;
  if (view.aiming && activePointerId !== null && event.pointerId !== activePointerId) return;
  const point = canvasPoint(event);
  view.nextHovered = nearNextBubble(point);

  if (view.boosterMode) {
    const cell = bubbleAtPoint(game.grid, layout, point.x, point.y, 1.08);
    view.hoverCell = cell;
    updateCursor(cell ? 'pointer' : 'crosshair');
    return;
  }

  if (view.aiming && !paused) {
    const previous = view.aimAngle;
    const next = angleFromPoint(point);
    if (Math.abs(previous - next) > 0.002) {
      view.aimAngle = next;
      refreshAim();
    }
  }
  updateCursor(view.nextHovered ? 'pointer' : 'crosshair');
}

function updateCursor(value) {
  if (canvas.style.cursor !== value) canvas.style.cursor = value;
}

function handlePointerUp(event) {
  if (!view.aiming || !game) return;
  if (activePointerId !== null && event.pointerId !== activePointerId) return;
  const point = canvasPoint(event);
  view.aiming = false;
  activePointerId = null;
  view.aimAngle = angleFromPoint(point);
  refreshAim();

  // Release below the dashed line cancels; release above it shoots.
  if (point.y >= layout.dangerY) {
    return;
  }
  shoot();
}

canvas.addEventListener('pointerdown', handlePointerDown, { passive: false });
window.addEventListener('pointermove', handlePointerMove, { passive: true });
window.addEventListener('pointerup', handlePointerUp, { passive: true });
window.addEventListener('pointercancel', (event) => {
  if (activePointerId !== null && event.pointerId !== activePointerId) return;
  view.aiming = false;
  activePointerId = null;
});

canvas.addEventListener('touchmove', (event) => event.preventDefault(), { passive: false });
document.addEventListener('gesturestart', (event) => event.preventDefault());
document.addEventListener('dblclick', (event) => {
  if (event.target.closest('#game') || event.target.closest('.screen')) event.preventDefault();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (ui.installOpen) {
      ui.closeInstall();
      return;
    }
    if (ui.currentScreen === 'settings') backFromSettings();
    else if (ui.currentScreen === 'shop') backFromShop();
    else if (ui.currentScreen === 'levels') openLevelsBack();
    else if (ui.currentScreen === 'pause') resumeGame();
    else if (ui.currentScreen) returnToMenu();
    else if (game) pauseGame();
    return;
  }
  if (!game || paused || resultScreenOpen || ui.currentScreen) return;
  if (event.key === 'ArrowLeft') {
    view.aimAngle = clampAimAngle(view.aimAngle - 0.07);
    refreshAim();
    event.preventDefault();
  } else if (event.key === 'ArrowRight') {
    view.aimAngle = clampAimAngle(view.aimAngle + 0.07);
    refreshAim();
    event.preventDefault();
  } else if (event.key === ' ' || event.key === 'ArrowUp') {
    event.preventDefault();
    unlockAudio();
    shoot();
  } else if (event.key === 's' || event.key === 'S') {
    swapBubbles();
  }
});

function openLevelsBack() {
  returnToMenu();
}

/* ----------------------------------------------------------------- actions */

function onAction(action, data = {}) {
  switch (action) {
    case 'play':
      // The store build needs the network (ads), so it does not start offline.
      if (window.__STORE__ && !net.online) {
        ui.showOffline();
        net.check().then((ok) => {
          if (ok) ui.hideOffline();
        });
        break;
      }
      unlockAudio();
      startLevel(store.unlocked);
      break;
    case 'levels':
      openLevels();
      break;
    case 'quests':
      openQuests();
      break;
    case 'questsBack':
      returnToMenu();
      break;
    case 'rating':
      markRatingHintSeen();
      openRating();
      break;
    case 'doubleWin':
      doubleWinReward();
      break;
    case 'ratingBack':
      ui.showScreen('menu');
      audio.play('click');
      break;
    case 'ratingRefresh':
      audio.play('click');
      refreshRating();
      break;
    case 'ratingLogin':
      loginForRating();
      break;
    case 'claimDaily':
      claimDaily();
      break;
    case 'claimAll':
      claimAll();
      break;
    case 'claimQuest':
      claimQuest(data.quest);
      break;
    case 'buyBundle':
      buyBundle(data.bundle);
      break;
    case 'cosmetic':
      useCosmetic(data.kind === 'theme' ? 'theme' : 'skin', data.id);
      break;
    case 'continueCoins':
      continueWithCoins();
      break;
    case 'undoShot':
      undoShot();
      break;
    case 'shuffleBoard':
      shuffleBoard();
      break;
    case 'toggleAllWorlds':
      ui.toggleAllWorlds();
      audio.play('click');
      break;
    case 'completeClose':
      returnToMenu();
      break;
    case 'resetProgress':
      store.resetProgress();
      resultScreenOpen = false;
      ui.renderAll();
      ui.setCoins(store.coins);
      ui.toast('Прогресс стёрт — начинаем с первого уровня');
      audio.play('click');
      returnToMenu();
      break;
    case 'levelsBack':
      returnToMenu();
      break;
    case 'shop':
      openShop(ui.currentScreen === 'pause' ? 'game' : 'menu');
      break;
    case 'hudShop':
      if (game && !resultScreenOpen) {
        pauseGame();
        openShop('game');
      } else {
        openShop('menu');
      }
      break;
    case 'shopBack':
      backFromShop();
      break;
    case 'settings':
      openSettings('menu');
      break;
    case 'settingsBack':
      backFromSettings();
      break;
    case 'pauseSettings':
      openSettings('pause');
      break;
    case 'pauseShop':
      openShop('pause');
      break;
    case 'loseShop':
      openShop('lose');
      break;
    case 'install':
      ui.showInstall();
      break;
    case 'installBack':
      ui.closeInstall();
      break;
    case 'resume':
      resumeGame();
      break;
    case 'retry':
      startLevel(currentLevelId);
      break;
    case 'next':
      nextLevel();
      break;
    case 'shareWin':
      shareWin();
      break;
    case 'menu':
      returnToMenu();
      break;
    case 'level':
      startLevel(Number(data.level) || 1);
      break;
    case 'lockedLevel':
      ui.toast('Уровень закрыт — пройдите предыдущие');
      break;
    case 'buy':
      buyBooster(data.booster);
      break;
    case 'buyAd':
      buyBoosterByAd(data.booster);
      break;
    case 'buyCoins':
      buyCoinsByAd();
      break;
    case 'buyCoinsPack':
      buyCoinsPack(data.product);
      break;
    case 'vkBuy':
      buyViaVkPlay(data.product);
      break;
    case 'buyRemoveAds':
      buyRemoveAds();
      break;
    case 'continueAd':
      continueWithAd();
      break;
    case 'reset':
      ui.showConfirm();
      break;
    default:
      break;
  }
}

/** Clipboard with an execCommand fallback for iframes (Pikabu). */
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (error) {
    /* permissions policy may block it inside an iframe */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch (error) {
    return false;
  }
}
/* ------------------------------------------------------------------- boot */

document.getElementById('btnPause').addEventListener('click', pauseGame);
document.getElementById('btnSound').addEventListener('click', toggleSound);
document.getElementById('btnMusic').addEventListener('click', toggleMusic);
document.getElementById('toggleSound').addEventListener('click', toggleSound);
document.getElementById('toggleMusic').addEventListener('click', toggleMusic);
document.getElementById('toggleMotion')?.addEventListener('click', toggleMotion);
document.getElementById('dailyGift')?.addEventListener('click', claimDailyFromMenu);
document.getElementById('copyClientId')?.addEventListener('click', async () => {
  const value = clientId();
  if (!value) return;
  if (await copyText(value)) {
    ui.toast('ID скопирован');
    return;
  }
  // In an iframe the clipboard API can be blocked: fall back to manual copy.
  const node = document.getElementById('clientId');
  if (node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  ui.toast('Скопируйте ID вручную (Ctrl+C)');
});
document.getElementById('btnCancelBooster').addEventListener('click', () => {
  // The cross only hides the hint bar (it covers the top row). The booster
  // itself stays armed and is cancelled by tapping its button again.
  ui.hideTargetHintOnly();
});
document.getElementById('boosterBar').addEventListener('click', (event) => {
  const button = event.target.closest('[data-booster]');
  if (button) onBoosterClick(button.dataset.booster);
});
document.getElementById('confirmResetYes').addEventListener('click', () => {
  store.resetProgress();
  ui.hideConfirm();
  returnToMenu();
  ui.renderAll();
  ui.toast('Прогресс сброшен', 1800);
});
document.getElementById('confirmResetNo').addEventListener('click', () => {
  ui.hideConfirm();
});

window.addEventListener('resize', queueResize);
window.addEventListener('orientationchange', () => setTimeout(resizeStage, 250));
// The platform resizes the player (fullscreen, wide screen) through the
// container, and the transition can end without a window resize event.
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => queueResize()).observe(stage);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    // Platform requirement: no sound while the tab is hidden.
    audio.pauseAll();
    if (game && !paused && !resultScreenOpen && !ui.currentScreen) {
      pauseGame();
    }
    platform.flush();
    return;
  }
  // The browser parked the audio context while the app was in the background.
  // A resume without a gesture may be refused (iOS): the next tap finishes the
  // job through unlockAudio(), which runs on every pointerdown.
  if (audio.unlocked) audio.resume().catch(() => false);
});

// Back/forward cache: the page is restored with the audio context parked.
window.addEventListener('pageshow', (event) => {
  if (event.persisted && audio.unlocked) audio.resume().catch(() => false);
});

/* ------------------------------------------------------------- fullscreen */

let autoFullscreenTried = false;

/**
 * A phone gets the platform player in a small landscape window, where the board
 * collapses into a narrow strip; a desktop browser already has the room. The
 * Pikabu frame is treated as mobile even when the pointer is emulated.
 */
function needsFullscreen() {
  const coarse = window.matchMedia?.('(pointer: coarse)')?.matches === true;
  const framed = (() => {
    try {
      return window.self !== window.top;
    } catch (error) {
      return true;
    }
  })();
  return coarse || framed;
}

function syncFullscreenUi() {
  ui.setFullscreenAvailable(fullscreen.supported());
}

/** First gesture only: the API requires one and asking twice is rude. */
function maybeAutoFullscreen() {
  if (autoFullscreenTried) return;
  autoFullscreenTried = true;
  if (!store.settings.autoFullscreen) return;
  if (fullscreen.active() || !fullscreen.supported()) return;
  if (!needsFullscreen()) return;
  fullscreen.enter().then(syncFullscreenUi);
}

/** Any tap may be the gesture the browser wants before it lets sound through. */
document.addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
document.addEventListener('pointerdown', maybeAutoFullscreen, { capture: true, passive: true });
/** A tap anywhere means the nudge was seen: stop the pulse and drop the plate. */
document.addEventListener('pointerdown', () => {
  if (ui.ratingHintVisible) markRatingHintSeen();
}, { capture: true, passive: true });
document.getElementById('toggleFullscreen')?.addEventListener('click', () => {
  const next = !store.settings.autoFullscreen;
  store.setSettings({ autoFullscreen: next });
  ui.applySettings();
  unlockAudio();
  audio.play('click');
  autoFullscreenTried = true;
  const action = next ? fullscreen.enter() : fullscreen.exit();
  action.then(syncFullscreenUi);
});
fullscreen.onChange(syncFullscreenUi);

/* PWA ---------------------------------------------------------------- */

async function initServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    ui.setOfflineReady(false);
    return;
  }
  if (!window.isSecureContext) {
    ui.setOfflineReady(false);
    return;
  }
  ui.setOfflineReady(false);
  try {
    const registration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
    const ready = await navigator.serviceWorker.ready;
    ui.setOfflineReady(Boolean(ready.active));
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) {
          ui.toast('Игра обновилась — перезапустите её', 3200);
        }
      });
    });
  } catch (error) {
    console.warn('BubblePop: service worker registration failed.', error);
    ui.setOfflineReady(false);
  }
}

// The PWA build keeps offline caching; the platform build drops it, because a
// cache-first worker would serve moderators a stale build.
if (!platform.enabled && !window.__STORE__ && !window.__VKPLAY__) window.addEventListener('load', initServiceWorker);
window.addEventListener('beforeinstallprompt', (event) => {
  // Safari does not use this, but Chrome/Edge can offer an install prompt.
  event.preventDefault();
  window.__installPrompt = event;
});

startLoop();

// The fullscreen row in the settings stays hidden wherever the API is refused
// (desktop Chrome without the permission, an iframe without allow="fullscreen").
syncFullscreenUi();

/* Platform boot (Pikabu Games) ---------------------------------------- */

async function bootPlatform() {
  if (!platform.enabled) return;
  await platform.init();
  if (!platform.ready) return;

  // Cloud save wins only when it is newer than the local one.
  if (store.hydrate(platform.readSave())) {
    ui.renderAll();
    ui.toast('Прогресс загружен из облака', 2600);
  }
  await refreshAds();
  // Platform store (Pikabu): prices and pending purchases come from the SDK.
  await iap.init();
  await restorePlatformPurchases();
  applyClaimedPurchases(await iap.claim());
  refreshStoreShop();
  // The rating appears only once the backend answers (see probeRating).
  probeRating();
  // Entry banner: must run before the platform is told the game is ready.
  const preloader = store.hasRemoveAds ? { rendered: false } : await platform.showPreloader();
  if (preloader.rendered) console.info('[pikabu] preloader shown');
  platform.markStarted();
  console.info('[pikabu] SDK ready, gameStarted() sent.');
}

platform.onConflict = () => {
  ui.toast('Сохранение откроется после перезагрузки игры', 4000);
};

bootPlatform();

// Cosmetics apply from the very first frame.
renderer.setSkin(store.skin.color);
ui.applyTheme();

/* Store build (Google Play): native ads + internet gate ------------------ */

async function bootStoreBuild() {
  if (!window.__STORE__) return;
  // Start the payment health check immediately: ads init can take seconds, and
  // the shop must already have its packs the first time the player opens it.
  const iapReady = iap.init();
  await ads.init();
  // Measure the banner strip once at boot: reserving a guessed height later
  // made the whole board jump when the real ad height arrived.
  ads.bannerHeight(bannerWidth());
  await iapReady;
  ads.setRemoveAds(store.hasRemoveAds);
  // Keep the payment function warm: its cold start used to add 5-15 s to the
  // first tap on "buy" (T-021).
  iap.warmup();
  setInterval(() => {
    if (document.visibilityState === 'visible') iap.warmup();
  }, 10 * 60 * 1000);
  if (iap.ready) {
    const owned = await iap.restore();
    for (const purchase of owned) {
      if (purchase?.productId === REMOVE_ADS_PRODUCT.id) {
        store.grantPurchase(REMOVE_ADS_PRODUCT.id, purchase.purchaseId || '');
      }
    }
    ads.setRemoveAds(store.hasRemoveAds);
  }
  await refreshAds();
  // Purchases paid earlier but not applied (app was closed on the payment
  // page) are handed back by the server for this device and granted here.
  applyClaimedPurchases(await iap.claim());
  // A payment that was still confirming when the app was killed: finish it.
  await resumePendingPayment();
  // The bank may finish after our polling window: whenever the player comes
  // back to the app, ask the server again instead of showing a failure.
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || !iap.ready) return;
    applyClaimedPurchases(await iap.claim());
    if (store.pendingPaymentId()) resumePendingPayment();
  });
  net.onChange(async (online) => {
    if (online) {
      ui.hideOffline();
      // A purchase recorded while offline is claimed as soon as the link is back.
      if (iap.ready) applyClaimedPurchases(await iap.claim());
    } else {
      if (game && !resultScreenOpen) pauseGame();
      ui.showOffline();
    }
  });
  net.start();
  const online = await net.check();
  if (!online) ui.showOffline();
}

bootStoreBuild();

/* VK Play: in-game purchases (browser build) ----------------------------- */

async function bootVkPlay() {
  if (window.__VKPLAY__ !== true) return;
  // VK Play rejects projects with ad integrations: drop the rewarded block
  // from the DOM entirely, not just hide it.
  document.getElementById('shopCoinsAd')?.remove();
  await vkplay.init();
  if (!vkplay.available) {
    console.info('[vkplay] payments are not configured — the shop stays hidden.');
    return;
  }
  vkplay.onPaid = (productId) => {
    const pack = COIN_PACKS.find((item) => item.id === productId);
    if (!pack) return;
    store.addCoins(pack.coins);
    unlockAudio();
    audio.play('buy');
    ui.setCoins(store.coins);
    ui.renderShop();
    ui.renderMenu();
    ui.toast(`+${pack.coins} монет`);
  };
  vkplay.onAuth = () => refreshVkPlayShop();
  refreshVkPlayShop();
}

function refreshVkPlayShop() {
  if (window.__VKPLAY__ !== true) return;
  if (!vkplay.available) {
    ui.renderCoinShop({});
    return;
  }
  ui.renderCoinShop({
    packs: COIN_PACKS.map((pack) => ({ id: pack.id, coins: pack.coins, price: pack.price })),
    action: 'vkBuy',
    hasRemoveAds: true,
  });
}

async function buyViaVkPlay(productId) {
  const result = await vkplay.buy(productId);
  if (result.ok) {
    ui.toast('Открываем окно оплаты…');
    return;
  }
  if (result.reason === 'AUTH_REQUIRED') {
    ui.toast('Войдите в аккаунт VK Play');
    return;
  }
  if (result.reason === 'NOT_AVAILABLE') {
    ui.toast('Оплата недоступна');
    return;
  }
  ui.toast('Не удалось открыть оплату');
}

bootVkPlay();

document.getElementById('btnOfflineRetry')?.addEventListener('click', async () => {
  const online = await net.check();
  if (online) ui.hideOffline();
  else ui.toast('Интернет не появился — проверьте соединение', 2400);
});

/* Debug/QA hooks ------------------------------------------------------ */

const debugApi = {
  startLevel,
  aim(angle) {
    if (!game) return;
    view.aimAngle = clampAimAngle(Number(angle));
    refreshAim();
  },
  shoot(angle) {
    if (angle !== undefined) {
      view.aimAngle = clampAimAngle(Number(angle));
      refreshAim();
    }
    shoot();
  },
  swap: swapBubbles,
  onBoosterClick,
  nextBubblePosition: () => renderer.getNextBubblePosition(),
};

if (QA) {
  debugApi.debug = {
    addCoins(amount) {
      store.addCoins(Number(amount) || 0);
      ui.setCoins(store.coins);
      ui.renderAll();
    },
    giveBoosters(amount = 1) {
      for (const id of BOOSTER_ORDER) store.addBooster(id, amount);
      ui.syncBoosters();
      ui.renderShop();
    },
    setShots(value) {
      if (!game) return;
      game.shots = Number(value) || 0;
      game.phase = game.evaluatePhase();
      ui.syncHud(game);
    },
    setCurrent(color) {
      if (!game) return;
      game.current = color;
      ui.syncHud(game);
      refreshAim();
    },
    clearBoard() {
      if (!game) return null;
      const cells = [];
      game.grid.forEachOccupied((color, r, c) => cells.push({ r, c }));
      game.grid.removeCells(cells);
      game.phase = game.evaluatePhase();
      game.stars = 3;
      ui.syncHud(game);
      refreshAim();
      return game.getState();
    },
    winNow(stars = 3) {
      if (!game) return;
      debugApi.debug.clearBoard();
      game.phase = 'won';
      game.stars = Math.max(1, Math.min(3, Number(stars) || 3));
      finishWin();
    },
    loseNow() {
      if (!game) return;
      game.shots = 0;
      game.phase = 'lost';
      game.loseReason = 'shots';
      ui.syncHud(game);
      finishLose();
    },
    instantShot(angle) {
      if (!game) return null;
      view.aimAngle = clampAimAngle(Number(angle));
      const trace = game.createShot(view.aimAngle);
      if (!trace) return null;
      lastShotSnapshot = snapshotGame();
      const result = game.applyShot(trace);
      handleShotResult(result, trace);
      return result;
    },
    state: () => (game ? game.getState() : null),
  };
}

// Kept out of the platform build (unless ?qa) so players cannot tamper with the save.
if (QA || !platform.enabled) window.__bubblePop = {
  ...debugApi,
  get state() {
    return game ? game.getState() : null;
  },
  get layout() {
    return layout;
  },
  get view() {
    return {
      aimAngle: view.aimAngle,
      aiming: view.aiming,
      flying: !!view.flying,
      boosterMode: view.boosterMode,
      aimTrace: view.aimTrace,
    };
  },
  get screen() {
    return ui.currentScreen;
  },
  get save() {
    return JSON.parse(JSON.stringify(store.state));
  },
  /** QA only: the live Game instance, for tests that inspect the grid. */
  get game() {
    return game;
  },
  /** QA only: purchase bridge, for payment flow tests. */
  get iap() {
    return iap;
  },
  /** QA only: canvas renderer, for visual checks. */
  get renderer() {
    return renderer;
  },
  /** QA only: audio engine, for the background-resume checks. */
  get audio() {
    return audio;
  },
  /** QA only: asks the rating backend whether the table is available. */
  probeRating: () => probeRating(),
  get paused() {
    return paused;
  },
  get levelId() {
    return currentLevelId;
  },
  ui,
  store,
};
