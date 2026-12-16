// The 403 and 502 pages use the site's own panel and buttons, like every other WebGFA page.
export function noticePage(title: string, text: string, actions: string) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${title} · WebGFA</title><link rel="icon" href="/favicon.ico">` +
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&family=Martian+Mono:wght@400;500;600&display=swap">' +
    '<link rel="stylesheet" href="/assets/css/webgfa.css"></head><body>' +
    `<main class="wg-shell wg-page wg-page--form"><section class="wg-panel"><h2>${title}</h2><p>${text}</p><div class="wg-actions">${actions}</div></section></main>` +
    '</body></html>';
}
