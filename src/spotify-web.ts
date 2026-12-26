// The real Spotify (open.spotify.com), TikTok (www.tiktok.com), Instagram (www.instagram.com), GeForce NOW
// (play.geforcenow.com) and Xbox Cloud Gaming (www.xbox.com/play) websites for signed-in users, through Scramjet.
// The browser does all of the work: Scramjet's service worker rewrites their pages, and libcurl.js (TLS inside the
// page) sends the traffic as raw TCP streams over one Wisp websocket. This server only relays those encrypted
// streams, so it sees hostnames and never request contents, cookies or anyone's Spotify or TikTok login.
//
// The Wisp relay is not an open proxy: only signed-in WebGFA users may connect, only to the hosts below, only on
// port 443, and never to private or loopback addresses. Denied hostnames are logged so the list can be tuned.
//
// Served paths:
//   /wisp/                 websocket upgrade, the Wisp relay
//   /scramjet/sw.js        service worker (static/scramjet/sw.js), scope /scramjet/ only
//   /tools/spotify-web/lib/...  Scramjet, bare-mux and libcurl-transport bundles from node_modules. Outside the
//                         worker's scope on purpose: bare-mux's SharedWorker must not load through that worker.
//   /scramjet/go/<url>     proxied pages, answered by the service worker; the server only sends a fallback
//   /tools/spotify-web/, /tools/tiktok/  the pages that set this up and show Spotify or TikTok in one
//                         full-window frame (static; both use static/assets/js/scramjet-app.js)
//   /tools/instagram/      the same for Instagram
//   /tools/geforce-now/    the same for GeForce NOW
//   /tools/xbox/           the same for Xbox Cloud Gaming
import type { FastifyInstance } from "fastify";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";
import { scramjetPath } from "@mercuryworkshop/scramjet/path";
import { baremuxPath } from "@mercuryworkshop/bare-mux/node";
import { libcurlPath } from "@mercuryworkshop/libcurl-transport";
import { users } from "./database.js";
import { LAUNCHER_ORIGIN } from "./launcher.js";
import { startVideoRelay, trackRelaySocket, videoRelayOptions } from "./video-relay.js";

export const WISP_PATH = "/wisp/";
const LIB_PREFIX = "/tools/spotify-web/lib/";
const PROXY_PREFIX = "/scramjet/go/";
const MAX_CONNECTIONS_PER_USER = 4;
const MAX_CONNECTIONS_TOTAL = 200;
const MAX_STREAMS_PER_CONNECTION = 128;
const MAX_STREAMS_PER_HOST = 48;
const SESSION_RECHECK_MS = 60_000;
// WEBGFA_SPOTIFY_WEB_DEBUG=1 also logs each allowed host once and turns on Wisp's per-stream log (which includes
// client IPs), for tuning the lists below. Off by default.
const DEBUG = process.env.WEBGFA_SPOTIFY_WEB_DEBUG === "1";

// Exact hosts and whole domains (the domain and every subdomain). TLS is end to end, so a host is either fully
// reachable or not at all: paths can't be limited. Denied hosts are logged (see logDenied), so a missing one shows
// up in the server log.
//
// Spotify, seen in real traffic (December 2026): open.spotify.com, open.spotifycdn.com, encore.scdn.co, i.scdn.co,
// mosaic.scdn.co, image-cdn-fa.spotifycdn.com, pickasso.spotifycdn.com, api-partner.spotify.com,
// spclient.wg.spotify.com, gue1-spclient.spotify.com, gue1-dealer.g2.spotify.com, apresolve.spotify.com,
// clienttoken.spotify.com, www.spotify.com, accounts.spotify.com, accounts.scdn.co. Left out on purpose:
// cdn.cookielaw.org (cookie banner) and *.ingest.sentry.io (error reports); the player works without them.
//
// TikTok, seen in real traffic (December 2026). TikTok picks hosts by the region it sees, which is this server's
// (US), so these are its US hosts. Left out: www.facebook.com (see connect.facebook.net below).
//   tiktok.com      www (pages and APIs), login-us.www and login-eu.www (login), web-sg (settings),
//                   webcast.us (LIVE), im-ws (messages websocket), v16/v19-webapp-prime.us (video files)
//   tiktokcdn-us.com  lf16-tiktok-web (the web app's scripts and styles), lf16-cdn-tos and lf16-tiktok-common
//                   (more scripts and fonts), p16/p19-common-sign (covers and avatars), v16m-webapp (video files)
//   tiktokw.us      mssdk (TikTok's security SDK), verification (its captcha, which it does show through the
//                   relay now and then), mcs (analytics), libraweb, www (APIs)
//   tiktokv.us      mon16-normal-useast5 (monitoring), starling (translations)
//   ttwstatic.com   sf16-website-login.neutral (login page scripts and fonts)
//
// GeForce NOW (play.geforcenow.com, /tools/geforce-now/), seen in real traffic logged out and on the login pages
// (December 2026). Only its pages, login and session APIs come through here. The game stream is WebRTC over UDP,
// which the browser sends straight to NVIDIA's streaming servers, never through this relay.
const GFN_DOMAINS = [
  // play (the web app), pcs (settings), mes (messages)
  "geforcenow.com",
  // img (game art), prod.cloudmatchbeta (session API) and each region's session API (us-new-jersey.cloudmatchbeta
  // and so on). A stream's signaling websocket (wss, port 443) goes to the streaming server's own host under this
  // domain too; that part needs a GeForce NOW account, so it is from NVIDIA's web client code and open-source
  // clients, not seen here.
  "nvidiagrid.net",
  // login and accounts: NVIDIA's login pages and token APIs
  "nvgs.nvidia.com",
  // hCaptcha on NVIDIA's login and sign-up pages (hcaptcha.com, api, newassets, <id>.w). Without it the email step
  // says "Validator failed to load".
  "hcaptcha.com",
];
const GFN_HOSTS = [
  // www (the login hint frame at /auth/hints/), login (old login redirect), images (login page art)
  "www.nvidia.com", "login.nvidia.com", "images.nvidia.com",
  // GeForce NOW's app config and feature flags
  "apps.gxn.nvidia.com", "gx-target-experiments-frontend-api.gx.nvidia.com", "gx-target-rconfig-frontend-api.gx.nvidia.com",
  // The game library (GraphQL) and NVIDIA's cloud settings. Named in the web app's code and only used signed in.
  "public.games.geforce.com", "api.gdn.nvidia.com",
];
// Xbox Cloud Gaming (www.xbox.com/play and play.xbox.com, /tools/xbox/), seen in real traffic logged out and on
// Microsoft's login pages (December 2026). Only its pages, login and session APIs come through here. The game stream
// is WebRTC over UDP, which the browser sends straight to Microsoft's streaming servers, never through this relay.
// Left out: telemetry (browser.events.data.microsoft.com, dc.services.visualstudio.com, *.ingest.us.sentry.io,
// uhf-exp-*.azurefd.net), www.microsoft.com (cart count and ad opt-out frames), cdnjs.cloudflare.com (jQuery for
// Microsoft's hidden site header), df.cfp.microsoft.com and ms-sso.copilot*.com (login extras); the pages and the
// login work without them.
const XBOX_DOMAINS = [
  // www (the old site and the sign-in redirect), play (the new web app), assets.play and assets-xbxweb (scripts)
  "xbox.com",
  // Xbox Live: sign-in tokens (user.auth, xsts.auth, sisu), profiles and friends, and the stream's session APIs
  // (<region>.gssv-play-prod, where a game session is started and its WebRTC offer and ICE candidates are
  // exchanged). Those need a signed-in account, so they come from the web app's code, not seen here.
  "xboxlive.com",
  // emerald, storepages and cms-assets: game details and art
  "xboxservices.com",
  // catalog: the game lists
  "gamepass.com",
];
const XBOX_HOSTS = [
  // Box art and screenshots
  "store-images.s-microsoft.com", "store-images.microsoft.com",
  // Microsoft account sign-in: the pages, their scripts, and the device check frame they load
  "login.live.com", "login.microsoftonline.com", "logincdn.msftauth.net", "fpt.live.com",
  // Microsoft's site header (sign-in state) and cookie consent, both loaded by the old site
  "uhf.microsoft.com", "wcpstatic.microsoft.com",
  // The home page's featured rows and their images
  "arc.msn.com", "res.public.onecdn.static.microsoft",
];
// Netflix (www.netflix.com, /tools/netflix/), seen in real traffic logged out: the home page, a title page with its
// trailer playing, and the login pages (December 2026). Left out: ae.nflximg.net (ad tracking frames) and the ad and
// analytics hosts the home page loads (Snapchat, TikTok, Facebook, Google Ads, Tapad, OneTrust's cookie banner).
const NETFLIX_DOMAINS = [
  // www (pages, the shakti and playapi APIs, MSL), logs (player logs), ichnaea-web and *.perfmetrics (telemetry).
  // From the player's code (cadmium-playercore), not seen logged out: the Widevine licence requests go to
  // www.netflix.com (/msl/playapi/cadmium/, service "pbo_licenses") or over the web.ws.prod.cloud.netflix.com
  // websocket, both under this domain.
  "netflix.com",
  // assets (scripts, styles, the player), help (fonts and icons)
  "nflxext.com",
  // occ-*.1 and occ.a: images, and the muted preview videos on title pages
  "nflxso.net",
  // The video itself: Open Connect servers (ipv4-c<n>-<site>-ix.1.oca) and the speed probes the player sends first
  // (*.ocga, *.vocga). Seen playing a trailer, which is unencrypted; a series or film comes from the same servers.
  "nflxvideo.net",
  // Disney+'s video CDNs
  "media.dssott.com",
  // Prime Video's video CDN
  "pv-cdn.net",
];
// Disney+ (www.disneyplus.com, /tools/disney-plus/), seen in real traffic logged out: the home page and the MyDisney
// login pages (December 2026). Left out: the ad and analytics hosts the home page loads (Google Ads, Adobe, Bing,
// Reddit, Snapchat, TikTok, Yahoo, Amazon ads, Spotify's pixel, Datadog, log.go.com, ESPN's go.web.plus) and
// cdn.cookielaw.org (the cookie banner).
const DISNEY_DOMAINS = [
  // www (pages) and sanalytics (telemetry)
  "disneyplus.com",
  // prod-static: the signed-in web app's scripts
  "disney-plus.net",
  // disney.api.edge (APIs and GraphQL), disney.images.edge (artwork), disney.connections.edge (websocket),
  // static-assets (fonts, icons), client-sdk-configs (the player SDK's settings), cnbl-cdn (images).
  // From that SDK config (client-sdk-configs.bamgrid.com/.../prod.json), not seen logged out: playback and the
  // Widevine licence go to disney.playback.edge.bamgrid.com (/v7/playback/..., /widevine/v1/obtain-license) and its
  // certificate to playback-certs.bamgrid.com, all under this domain.
  "bamgrid.com",
  // The video itself: vod-<cdn>-<region>.media.dssott.com (Akamai, Fastly and other CDNs behind one name). Disney
  // hands these out in each playback response, so they come from Disney's playback setup and DNS (vod-akc-,
  // vod-ftc- and vod-bgc-na-east-1 all resolve), not from traffic: playing anything needs a subscription.
  "dssott.com",
];
const DISNEY_HOSTS = [
  // MyDisney, the login behind Disney+'s own sign-in pages
  "login.disney.com",
  // The logged-out home page's scripts (a Next.js app on CloudFront)
  "d3rvycxfmxcjh.cloudfront.net",
  // MyDisney's sign-in widget (OneID's Bootstrap.js). Without it the sign-in page stays empty.
  "dcf.espn.com",
];
// Prime Video (www.primevideo.com, /tools/prime-video/), seen in real traffic logged out: the home page, a title page
// with its trailer playing (Widevine-encrypted, licence included) and Amazon's sign-in pages (December 2026). Left out:
// Amazon's metrics and telemetry (fls-na and unagi.amazon.com, *.minerva.devices.a2z.com,
// global.telemetry.insights.video.a2z.com, prod.us-east-1.sonar.prime-video.amazon.dev).
const PRIME_DOMAINS = [
  // www (pages), na (sign-in return), atv-ps (the playback API: GetVodPlaybackResources, GetWidevineLicense,
  // StartSession)
  "primevideo.com",
  // The video itself (*.ta.vod-dash.main.amazon.pv-cdn.net and *.mid-pop-vod-dash...) and subtitles and seek
  // previews (cf-timedtext.aux, cf-trickplay.aux), all on CloudFront
  "pv-cdn.net",
  // cloudfront.xp-assets: the player's scripts and styles
  "aiv-cdn.net",
  // ters-draper1.us-east-1: seen during trailer playback
  "aiv-delivery.net",
];
const PRIME_HOSTS = [
  // Amazon's sign-in pages (/ap/signin)
  "www.amazon.com",
  // Scripts, styles and images for Prime Video and Amazon's sign-in
  "m.media-amazon.com", "images-na.ssl-images-amazon.com",
  // RefreshPlaybackSettings, the callback each playback response names
  "atv-guava-us.amazon.com",
  // The sign-in page's script that encrypts the password before it's sent (Amazon's "Siege")
  "static.siege-amazon.com",
  // The backup video CDNs (Fastly and an older Akamai one). Both were refused while someone was watching, after
  // CloudFront slowed down. The rest of fastly-edge.com and akamaihd.net belongs to other companies.
  "vod-dash-pv.amazon.fastly-edge.com", "avoddashs3ww-a.akamaihd.net",
];
// Instagram (www.instagram.com, /tools/instagram/), seen in real traffic logged out: the home and login page, the
// sign-up page, a profile and a reel playing (December 2026). The signed-in hosts come from the web app's code.
// Left out: www.facebook.com ("Log in with Facebook" and a login-status check on every page; Facebook refuses
// proxies, and the page shows a note pointing to Instagram's own login instead, see static/tools/instagram/) and
// scontent.xx.fbcdn.net (an ad blocker check image).
const INSTAGRAM_DOMAINS = [
  // www (pages, GraphQL and /api/v1/ APIs), graph (logging). From the web app's code, used signed in: edge-chat
  // (the DM websocket, wss://edge-chat.instagram.com/chat, and its /mqtt/pull fallback), gateway (realtime),
  // i (photo and video uploads, /rupload_igphoto/ and /rupload_igvideo/), lookaside (audio covers),
  // accountscenter (account settings)
  "instagram.com",
  // static (scripts, styles, icons) and scontent-<site>.cdninstagram.com (images and video, scontent-lga3-1/-2/-3
  // from this server)
  "cdninstagram.com",
];
const INSTAGRAM_HOSTS = [
  // From the web app's code: Meta's captcha frame, which Instagram shows when a login looks unusual. It loads
  // reCAPTCHA from www.google.com and www.gstatic.com, already allowed for Spotify.
  "www.fbsbx.com",
  // Reel audio covers (from the web app's code), and DM photos and attachments (/ig_messaging_cdn/, the address
  // Instagram's DM media links use; DMs need an account, so not seen here)
  "lookaside.fbsbx.com",
];
// Hosts that only a pattern can name. Prime Video's backup video CDN is Akamai, at a<number>vod-dash-pv-ta-amazon
// .akamaized.net (seen: a25, a56, a186, a237). akamaized.net is shared by every Akamai customer, so only that exact
// shape is allowed. Each playback response lists it after CloudFront, and the player switches to it when a CloudFront
// request fails.
const HOST_PATTERNS = [/^a\d{1,4}vod-dash-pv-ta-amazon\.akamaized\.net$/];
const DOMAINS = [
  // Spotify: web player, APIs (spclient, api-partner), dealer websocket, login, images, audio and DRM licences
  "spotify.com", "scdn.co", "spotifycdn.com", "spotifycdn.net", "spotify.net", "pscdn.co",
  // Images on Apple's sign-in page (is1-ssl.mzstatic.com and its siblings)
  "mzstatic.com",
  // TikTok: pages, APIs, login, scripts, images and video (see above)
  "tiktok.com", "tiktokcdn-us.com", "tiktokw.us", "tiktokv.us", "ttwstatic.com",
  // GeForce NOW (see GFN_DOMAINS above)
  ...GFN_DOMAINS,
  // Xbox Cloud Gaming (see XBOX_DOMAINS above)
  ...XBOX_DOMAINS,
  // Netflix (see NETFLIX_DOMAINS above)
  ...NETFLIX_DOMAINS,
  // Disney+ (see DISNEY_DOMAINS above)
  ...DISNEY_DOMAINS,
  // Prime Video (see PRIME_DOMAINS above)
  ...PRIME_DOMAINS,
  // Instagram (see INSTAGRAM_DOMAINS above)
  ...INSTAGRAM_DOMAINS,
];
const HOSTS = [
  // Spotify audio served from Akamai (not seen logged out; playback needs a Spotify login)
  "audio-ak-spotify-com.akamaized.net", "audio-akp-spotify-com.akamaized.net", "audio4-ak-spotify-com.akamaized.net",
  // reCAPTCHA Enterprise on Spotify's login and sign-up pages
  "www.google.com", "www.gstatic.com",
  // "Continue with Google". Google refuses sign-in through any proxy ("This browser or app may not be secure"), so
  // the setup page shows a note pointing to email login instead (static/assets/js/scramjet-app.js). Still allowed
  // so the Google page loads and the note can show.
  "accounts.google.com", "ssl.gstatic.com", "fonts.gstatic.com", "lh3.googleusercontent.com",
  // "Continue with Apple". Needs the cookie and sync-request fixes in static/scramjet/sw.js.
  "appleid.apple.com", "idmsa.apple.com", "appleid.cdn-apple.com", "www.apple.com",
  // Scramjet itself downloads the public suffix list (a static file) to tell same-site requests apart
  "publicsuffix.org",
  // Facebook's JavaScript SDK, which TikTok's "Continue with Facebook" button needs to open its popup. The popup's
  // facebook.com stays blocked; it opening is what shows the note pointing to email login (static/tools/tiktok/).
  "connect.facebook.net",
  // GeForce NOW (see GFN_HOSTS above)
  ...GFN_HOSTS,
  // Xbox Cloud Gaming (see XBOX_HOSTS above)
  ...XBOX_HOSTS,
  // Disney+ (see DISNEY_HOSTS above)
  ...DISNEY_HOSTS,
  // Prime Video (see PRIME_HOSTS above)
  ...PRIME_HOSTS,
  // Instagram (see INSTAGRAM_HOSTS above)
  ...INSTAGRAM_HOSTS,
];
const HOST_SET = new Set(HOSTS);
// The video CDNs of the streaming tools. Only streams to these are counted, and limited when the owner turns that on
// (src/video-relay.ts). Spotify's audio and TikTok's videos are left out on purpose.
const VIDEO_DOMAINS = [
  // Netflix's Open Connect servers
  "nflxvideo.net",
  // Disney+'s video CDNs
  "media.dssott.com",
  // Prime Video's video CDN (subtitles and seek previews on cf-*.aux.pv-cdn.net count too; they're small)
  "pv-cdn.net",
  // Prime Video's Akamai backup (see HOST_PATTERNS). Spotify's audio is on akamaized.net too and stays out.
  ...HOST_PATTERNS,
  // Its other backups (see PRIME_HOSTS)
  "vod-dash-pv.amazon.fastly-edge.com", "avoddashs3ww-a.akamaihd.net",
];
const MAX_DENIED_LOGGED = 500;

export function hostAllowed(host: string): boolean {
  host = host.toLowerCase().replace(/\.$/, "");
  if (HOST_SET.has(host)) return true;
  if (HOST_PATTERNS.some(pattern => pattern.test(host))) return true;
  return DOMAINS.some(domain => host === domain || host.endsWith("." + domain));
}

// Every address range that isn't the public internet: loopback, private, link-local, CGNAT, multicast, reserved,
// documentation, IPv4-mapped/translated IPv6 and so on. Wisp also blocks these, so this is a second check.
// Two lists, because a BlockList checks IPv4 addresses against its IPv4-mapped IPv6 rules too.
const nonPublicV4 = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublicV4.addSubnet(address, prefix, "ipv4");
const nonPublicV6 = new net.BlockList();
for (const [address, prefix] of [
  ["::", 127], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) nonPublicV6.addSubnet(address, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !nonPublicV4.check(address, "ipv4");
  if (family === 6) return !nonPublicV6.check(address, "ipv6");
  return false;
}

// One log line per denied host per hour, so a page retrying in a loop can't flood the log.
const deniedLogged = new Map<string, number>();
function logDenied(host: string, why: string) {
  const now = Date.now();
  const last = deniedLogged.get(host);
  if (last && now - last < 60 * 60_000) return;
  if (deniedLogged.size >= MAX_DENIED_LOGGED) deniedLogged.clear();
  deniedLogged.set(host, now);
  console.warn(`[spotify-web] denied ${why}: ${host}`);
}

// Wisp resolves every stream's hostname through this before its own checks, so this is where denials are seen:
// hosts outside the list never get a DNS lookup, and only public addresses come back. A refused host gets
// 0.0.0.0, which Wisp's hostname list and IP checks then both reject, so the browser sees "host blocked".
const REFUSED = "0.0.0.0";
const allowedLogged = new Set<string>();
async function resolveAllowed(hostname: string): Promise<string> {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!hostAllowed(host)) {
    logDenied(host.slice(0, 253), "host");
    return REFUSED;
  }
  if (DEBUG && !allowedLogged.has(host)) { allowedLogged.add(host); console.log(`[spotify-web] allowed host: ${host}`); }
  const addresses = await dns.lookup(host, { all: true, order: "ipv4first" });
  const usable = addresses.find(entry => isPublicAddress(entry.address));
  if (!usable) {
    logDenied(host, "private address");
    return REFUSED;
  }
  return usable.address;
}

function configureWisp() {
  logging.set_level(DEBUG ? logging.INFO : logging.ERROR);
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  Object.assign(wisp.options, {
    hostname_whitelist: [
      ...DOMAINS.map(domain => new RegExp(`^(?:[a-z0-9-]+\\.)*${escape(domain)}\\.?$`, "i")),
      ...HOSTS.map(host => new RegExp(`^${escape(host)}\\.?$`, "i")),
      ...HOST_PATTERNS.map(pattern => new RegExp(pattern.source.replace(/\$$/, "\\.?$"), "i")),
    ],
    port_whitelist: [443],
    allow_direct_ip: false,
    allow_private_ips: false,
    allow_loopback_ips: false,
    allow_udp_streams: false,
    allow_tcp_streams: true,
    stream_limit_total: MAX_STREAMS_PER_CONNECTION,
    stream_limit_per_host: MAX_STREAMS_PER_HOST,
    dns_method: resolveAllowed,
    dns_ttl: 60,
    // The site's client only speaks version 1. The version 2 handshake reads a text message as a length, so one such as
    // "500000000" would allocate that many bytes.
    wisp_version: 1,
    // The site sits behind a reverse proxy, so don't trust forwarded-for headers for anything here.
    parse_real_ip: false,
  });
}

function sessionFromCookie(header: string | undefined): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index !== -1 && part.slice(0, index).trim() === "uid") {
      try { return decodeURIComponent(part.slice(index + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}

function signedInUsername(session: string | undefined): string | undefined {
  if (!session || session.startsWith("GUEST-ACCOUNT-")) return undefined;
  const user = users.getBySessionId(session);
  return user && user.username !== "guest" ? user.username : undefined;
}

// Websocket requests from other sites carry our cookies too, so only accept ones the site itself opened, or the
// S3 launcher (src/launcher.ts), whose pages are served on the bucket's origin and connect here directly because
// S3 has no websockets. Its uid cookie is SameSite=None and Partitioned, so it does arrive on that request.
function allowedOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  if (origin === LAUNCHER_ORIGIN) return true;
  try { return new URL(origin).host === host; } catch { return false; }
}

interface Connection { user: string; session: string; socket: Duplex }
const connections = new Set<Connection>();

function refuse(socket: Duplex, status: string) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
  if ((req.url ?? "").split("?")[0] !== WISP_PATH) return;
  const session = sessionFromCookie(req.headers.cookie);
  const user = signedInUsername(session);
  if (!user || !session) return refuse(socket, "401 Unauthorized");
  if (!allowedOrigin(req)) return refuse(socket, "403 Forbidden");
  let mine = 0;
  for (const connection of connections) if (connection.user === user) mine++;
  if (mine >= MAX_CONNECTIONS_PER_USER || connections.size >= MAX_CONNECTIONS_TOTAL) return refuse(socket, "429 Too Many Requests");

  const connection: Connection = { user, session, socket };
  connections.add(connection);
  socket.once("close", () => connections.delete(connection));
  socket.on("error", () => {});
  trackRelaySocket(socket);
  // wisp-js picks its mode from the address. "/wisp/?x" would open its plain tunnel, which skips the limits in
  // video-relay.ts and ends the process on an invalid frame.
  req.url = WISP_PATH;
  wisp.routeRequest(req, socket, head, videoRelayOptions(user, socket));
}

// Signing out ends the relay too, not just new connections.
function dropEndedSessions() {
  for (const connection of connections) {
    if (!signedInUsername(connection.session)) connection.socket.destroy();
  }
}

// Inside a tool's own frame this must not load the tool again, or it would nest itself. Otherwise it goes to the
// tool for the page's website: TikTok's for tiktok.com, Spotify's for everything else.
const FALLBACK_PAGE = `<!doctype html><meta charset="utf-8"><title>Reload</title>
<p style="font:16px system-ui;color:#ccc">This page didn't load. Reload the page to try again.</p>
<script>(() => {
  if (["spotify-frame", "tiktok-frame", "geforce-now-frame", "xbox-frame", "netflix-frame", "disney-plus-frame", "prime-video-frame", "instagram-frame"].includes(window.frameElement?.id)) return;
  const tail = location.pathname.slice(${JSON.stringify(PROXY_PREFIX.length)});
  let host = "";
  try { host = new URL(decodeURIComponent(tail)).hostname; } catch {}
  let tool = /(^|\\.)tiktok\\.com$/.test(host) ? "/tools/tiktok/" : "/tools/spotify-web/";
  // GeForce NOW: its own pages and NVIDIA's login pages
  if (/(^|\\.)(geforcenow\\.com|nvidia\\.com)$/.test(host)) tool = "/tools/geforce-now/";
  // Xbox Cloud Gaming: its own pages and Microsoft's login pages
  if (/(^|\\.)(xbox\\.com|live\\.com|microsoftonline\\.com)$/.test(host)) tool = "/tools/xbox/";
  if (/(^|\\.)netflix\\.com$/.test(host)) tool = "/tools/netflix/";
  if (/(^|\\.)(disneyplus\\.com|disney\\.com)$/.test(host)) tool = "/tools/disney-plus/";
  if (/(^|\\.)(primevideo\\.com|amazon\\.com)$/.test(host)) tool = "/tools/prime-video/";
  if (/(^|\\.)instagram\\.com$/.test(host)) tool = "/tools/instagram/";
  location.replace(tool + "?to=" + encodeURIComponent(tail));
})();</script>`;

export function registerSpotifyWeb(app: FastifyInstance) {
  configureWisp();
  startVideoRelay(VIDEO_DOMAINS);
  app.server.on("upgrade", handleUpgrade);
  setInterval(dropEndedSessions, SESSION_RECHECK_MS).unref();

  const files: Record<string, [file: string, type: string]> = {
    "scramjet.all.js": [path.join(scramjetPath, "scramjet.all.js"), "text/javascript"],
    "scramjet.sync.js": [path.join(scramjetPath, "scramjet.sync.js"), "text/javascript"],
    "scramjet.wasm.wasm": [path.join(scramjetPath, "scramjet.wasm.wasm"), "application/wasm"],
    "baremux/index.js": [path.join(baremuxPath, "index.js"), "text/javascript"],
    "baremux/worker.js": [path.join(baremuxPath, "worker.js"), "text/javascript"],
    "libcurl/index.mjs": [path.join(libcurlPath, "index.mjs"), "text/javascript"],
  };
  for (const [file] of Object.values(files)) {
    if (!fs.existsSync(file)) console.warn(`[spotify-web] missing ${file}; run pnpm install`);
  }

  // Under the S3 launcher the page runs on the bucket's origin, so it also needs the site's own origin to reach
  // /wisp/. Only launcher requests get it; the launcher is HTTPS-only, so the site is reached over HTTPS too.
  app.get("/api/spotify-web/me", async (req, reply) => {
    const user = signedInUsername(sessionFromCookie(req.headers.cookie)) ?? null;
    const site = req.headers.origin === LAUNCHER_ORIGIN && req.headers.host ? `https://${req.headers.host}` : undefined;
    return reply.header("Cache-Control", "private, no-store").header("Vary", "Origin").send({ user, site });
  });

  app.addHook("onRequest", async (req, reply) => {
    const url = req.url.split("?")[0];
    // A proxied page the service worker didn't answer: a link opened before the worker existed, a hard reload,
    // or cleared site data. Send the visitor through the setup page, which comes back to the same Spotify page.
    if (url.startsWith(PROXY_PREFIX) && req.method === "GET") {
      return reply.code(200).header("Cache-Control", "no-store").type("text/html; charset=utf-8").send(FALLBACK_PAGE);
    }
    if (!url.startsWith(LIB_PREFIX) || (req.method !== "GET" && req.method !== "HEAD")) return;
    const entry = files[url.slice(LIB_PREFIX.length)];
    if (!entry) return reply.code(404).send();
    const [file, type] = entry;
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return reply.code(404).send();
    const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
    reply.header("Cache-Control", "public, max-age=3600").header("ETag", etag).type(type);
    if (req.headers["if-none-match"] === etag) return reply.code(304).send();
    reply.header("Content-Length", stat.size);
    if (req.method === "HEAD") return reply.send();
    return reply.send(fs.createReadStream(file));
  });
}
