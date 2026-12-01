/**
 * "Share the result": the message and the places it can go.
 *
 * A native share sheet (iOS, Android, Windows) is always preferred — it shows
 * the real list of apps and contacts. Desktop browsers and a platform iframe
 * that blocks `web-share` have no sheet, so the game shows its own list of
 * networks instead: the player still picks where the result goes.
 */

/** The message every network receives. */
export function shareMessage({ level, stars = 1, score = 0, url }) {
  const text = `Я прошёл уровень ${level} в «Лопни пузыри» — ${stars}★ и ${score} очков. Попробуй побить!`;
  return {
    title: 'Лопни пузыри',
    text,
    url,
    /** Text plus link, for a plain copy/paste into any chat. */
    full: `${text} ${url}`,
  };
}

/**
 * Direct links for the networks that accept a pre-filled post.
 * `mailto` opens the mail composer, so "send it to one person" is covered too.
 * Order matters: it is the order of the buttons on screen.
 */
export function shareTargets({ title, text, url }) {
  const u = encodeURIComponent(url);
  const t = encodeURIComponent(text);
  const both = encodeURIComponent(`${text} ${url}`);
  return [
    { id: 'telegram', label: 'Telegram', href: `https://t.me/share/url?url=${u}&text=${t}` },
    { id: 'whatsapp', label: 'WhatsApp', href: `https://wa.me/?text=${both}` },
    { id: 'vk', label: 'ВКонтакте', href: `https://vk.com/share.php?url=${u}&title=${t}` },
    { id: 'ok', label: 'Одноклассники', href: `https://connect.ok.ru/offer?url=${u}&title=${t}` },
    { id: 'mail', label: 'Почта', href: `mailto:?subject=${encodeURIComponent(title)}&body=${both}` },
  ];
}
