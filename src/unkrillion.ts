import type { FastifyInstance } from 'fastify';
import { observeUnkrillion, unkrillionRoute } from './leaderboards/games/unkrillion.js';
import { registerProxiedGame } from './proxied-game.js';

// Unkrillion (https://unkrillion.io), "Krillion in reverse" from PZL Games, refuses to be framed by other sites
// too, so it runs through the same proxy as Krillion (src/proxied-game.ts). Only unkrillion.io is ever contacted.
export const PREFIX = '/games/unkrillion/play';
const UPSTREAM = 'unkrillion.io';

const prefixPattern = PREFIX.replace(/[/]/g, '\\/');

/**
 * Unkrillion is a Vite app that reads location.pathname to pick its screen (/unlimited, /archive/<n>) and
 * sends players home with location.href = `/...`. Under PREFIX those would miss, so its scripts see the path
 * without the prefix, and its own links keep it. Share links and share images name unkrillion.io itself,
 * the way Krillion's do, since a WebGFA path means nothing outside WebGFA.
 *
 * Its ads are off. They come from Venatus, set up for unkrillion.io only: from WebGFA's address the ad
 * network would count every view as invalid traffic against Unkrillion's own account, and the ad stack loads
 * about 40 tracking and bidding scripts, which slow school Chromebooks down. Krillion's ads are off too
 * (src/krillion.ts), so both games look the same here. If the switch below stops matching a new build, the
 * loader URL still goes nowhere.
 */
export function rewriteUnkrillionScript(_path: string, text: string) {
  return text
    .replace(/\b([\w$]+)=!0(,document\.documentElement\.classList\.toggle\(`ads-on`,\1\))/g, '$1=!1$2')
    .replace(/(["'`])https:\/\/hb\.vntsm\.com\/[^"'`]*\1/g, '"data:text/javascript,"')
    .replace(/(?<![\w$.])(?:window\.)?location\.pathname(?!\s*=(?!=))/g, `(location.pathname.replace(/^${prefixPattern}(?=\\/|$)/,"")||"/")`)
    .replace(/(?<![\w$.])((?:window\.)?location\.href\s*=\s*`)\/(?!\/)/g, `$1${PREFIX}/`)
    .replace(/(?<![\w$.])(?:window\.)?location\.origin\b/g, JSON.stringify(`https://${UPSTREAM}`));
}

export function registerUnkrillion(app: FastifyInstance) {
  registerProxiedGame(app, {
    name: 'Unkrillion',
    upstream: UPSTREAM,
    prefix: PREFIX,
    cookieTag: 'unk_',
    background: '#061322',
    assetPrefix: '/assets/',
    siblings: { 'krillion.io': '/games/krillion/' },
    rewriteScript: rewriteUnkrillionScript,
    // Its judge can be slow, and the game itself waits 55 seconds.
    apiTimeout: 60_000,
    // Leaderboards: rounds Unkrillion judges pass through here (src/leaderboards/games/unkrillion.ts).
    watch: { route: unkrillionRoute, observe: observeUnkrillion },
  });
}
