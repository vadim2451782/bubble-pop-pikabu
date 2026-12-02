/**
 * Leaderboard client for the Pikabu build.
 *
 * The platform backend verifies the signed player token and keeps the totals;
 * the game only sends one finished level and shows the table. Every call is
 * defensive and bounded by a timeout: a dead request must never freeze a win
 * screen or a menu.
 */
const TIMEOUT = 6000;

/** The backend address baked into the platform build (`window.__PIKABU_API__`). */
export function apiBase() {
  if (typeof window === 'undefined') return '';
  return String(window.__PIKABU_API__ || '').replace(/\/+$/, '');
}

/** The table only exists where the platform build configured a backend. */
export const enabled = () => Boolean(apiBase());

async function fetchJson(path, options = {}) {
  const base = apiBase();
  if (!base) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const response = await fetch(`${base}${path}`, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      console.warn('[rating] request failed:', path, response.status, data?.error || '');
      return null;
    }
    return data;
  } catch (error) {
    console.warn('[rating] request failed:', path, error?.name || error?.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** One finished level. Resolves to `{ total, wins, rank }` or null. */
export async function submitScore({ signedData, level, stars, score }) {
  if (!enabled() || !signedData) return null;
  return fetchJson('/api/score', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ signedData, level, stars, score }),
  });
}

/** The public table plus this player's place, or null when the backend is away. */
export async function loadBoard(playerId = '') {
  if (!enabled()) return null;
  const query = playerId ? `?player=${encodeURIComponent(playerId)}` : '';
  return fetchJson(`/api/leaderboard${query}`);
}
