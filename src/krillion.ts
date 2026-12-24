import type { FastifyInstance } from 'fastify';
import { krillionRoute, observeKrillion } from './leaderboards/games/krillion.js';
import { registerProxiedGame } from './proxied-game.js';

// Krillion (https://krillion.io) refuses to be framed by other sites, so WebGFA serves it from its own
// origin under PREFIX through src/proxied-game.ts, the same way as Unkrillion (src/unkrillion.ts).
// Only krillion.io is ever contacted.
export const PREFIX = '/games/krillion/play';

// Puffer Party (multiplayer) can't work from WebGFA's origin: party.krillion.io only answers krillion.io, and
// joining needs a Cloudflare Turnstile check whose site key only runs on krillion.io. Its links are hidden
// and its pages answer with a short explanation instead of a lobby that never connects.
const partyNotice = `<h1>Puffer Party isn't available here</h1>
<p>Krillion's multiplayer only works on krillion.io itself. The daily dive, Unlimited, Archive and Themed packs all work.</p>
<p><a href="${PREFIX}/" target="_self">Back to the daily dive</a></p>`;

export function registerKrillion(app: FastifyInstance) {
  registerProxiedGame(app, {
    name: 'Krillion',
    upstream: 'krillion.io',
    prefix: PREFIX,
    cookieTag: 'krl_',
    background: '#04121f',
    // Krillion is a Next.js app; its router sends these on in-app navigations.
    forwardHeaders: ['rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-router-segment-prefetch', 'next-url',
      'next-action', 'next-hmr-refresh', 'x-nextjs-data'],
    assetPrefix: '/_next/',
    hidden: { paths: ['/party'], notice: partyNotice },
    // Its ads come from Mediavine, set up for krillion.io only. Unkrillion's are off too, and src/unkrillion.ts says why.
    // The load has to fail and not answer with an empty script, or Krillion keeps its ad space open.
    blockedHosts: ['scripts.mediavine.com'],
    siblings: { 'unkrillion.io': '/games/unkrillion/' },
    // Leaderboards: the answers Krillion judges and the games it records pass through here, so the server notes
    // them for the player who sent them (src/leaderboards/games/krillion.ts). It only listens: the request and
    // response bytes flow through untouched and unbuffered, and only small JSON bodies on result routes are kept.
    watch: { route: (path, method) => method === 'POST' && krillionRoute(path), observe: observeKrillion },
  });
}
