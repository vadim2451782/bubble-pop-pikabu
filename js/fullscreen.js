/**
 * Fullscreen mode for the game shell.
 *
 * The platform player hands a phone a landscape window (the desktop player is
 * 888×492), and the board layout is built for a portrait screen: in that window
 * the bubbles shrink to keep twelve rows and the field turns into a narrow strip.
 * Real fullscreen gives the game the portrait viewport it is designed for, and it
 * is the only way to get one when the platform shows no fullscreen button of its
 * own on mobile.
 *
 * Inside a cross-origin iframe the API works only when the frame allows it
 * (`allow="fullscreen"`); everything here is defensive and reports failure
 * instead of throwing.
 */

function root() {
  return document.documentElement;
}

function requestFn(el) {
  return el.requestFullscreen || el.webkitRequestFullscreen || el.msRequestFullscreen || null;
}

function exitFn(doc) {
  return doc.exitFullscreen || doc.webkitExitFullscreen || doc.msExitFullscreen || null;
}

function activeElement() {
  if (typeof document === 'undefined') return null;
  return document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement || null;
}

/** The browser offers the API and the current document is allowed to use it. */
export function supported() {
  if (typeof document === 'undefined' || !document.documentElement) return false;
  if (!requestFn(root())) return false;
  // Set to false inside an iframe without `allow="fullscreen"`.
  if (document.fullscreenEnabled === false) return false;
  if (document.webkitFullscreenEnabled === false) return false;
  return true;
}

export function active() {
  return Boolean(activeElement());
}

/** Enters fullscreen. Resolves to true only when the mode really changed. */
export async function enter() {
  if (!supported() || active()) return active();
  const el = root();
  const request = requestFn(el);
  try {
    // `navigationUI` is ignored by WebKit and by browsers without support.
    await request.call(el, { navigationUI: 'hide' });
    return true;
  } catch (error) {
    return active();
  }
}

export async function exit() {
  if (!active()) return true;
  const quit = exitFn(document);
  if (!quit) return false;
  try {
    await quit.call(document);
    return true;
  } catch (error) {
    return !active();
  }
}

export async function toggle() {
  return active() ? exit() : enter();
}

/** Fires on both directions, including Escape and the system gesture. */
export function onChange(handler) {
  const events = ['fullscreenchange', 'webkitfullscreenchange', 'msfullscreenchange'];
  for (const name of events) document.addEventListener(name, () => handler(active()));
}
