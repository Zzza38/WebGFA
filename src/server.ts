/////////////////////////////////////////////////////////////
//                   IMPORT STATEMENTS                     //
/////////////////////////////////////////////////////////////

// Server
import Fastify, { FastifyReply, FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyCookie from "@fastify/cookie";
import fastifyFormbody from "@fastify/formbody";
import fastifyMultipart from "@fastify/multipart";

// Node Built-ins
import path from "path";
import fs from "fs";
import { exec } from "child_process";
import crypto from "crypto";
import { EventEmitter } from "events";
import { fileURLToPath } from "url";

// Database
import {
  isTestAccount,
  users,
} from "./database.js";
import { playerKey, recordGameView, recordGameActivity } from "./game-activity.js";
import { recordTasteSignal } from "./taste-activity.js";
import { recordTool } from "./recommendations.js";
import { handleRecommendations } from "./recommendation-api.js";

// API
import { handleApiRequest } from "./api.js";
import { registerChat } from "./chat.js";
import { registerSaves } from "./saves.js";
import { registerWebSsh } from "./webssh.js";
import { registerKrillion } from "./krillion.js";
import { shieldGamePage } from "./ad-shield.js";
import { registerSelfplay } from "./selfplay.js";
import { registerRobloxWebPlay } from "./roblox.js";
import { registerLauncher } from "./launcher.js";
import { registerYouTube } from "./youtube.js";
import { registerTikTok } from "./tiktok.js";
import { registerSpotify } from "./spotify.js";
import { registerSpotifyWeb } from "./spotify-web.js";

// Dotenv
import { config } from "dotenv";

config();

// needed to have the directory be at /src, not / (relative to the package.json)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
process.chdir(__dirname);

// custom imports

if (!fs.existsSync("../config.json")) {
  fs.copyFileSync("../default-config.json", "../config.json");
  console.log("Created config file at '../config.json'");
}

const webgfaConfig = (
  await import(`../config.json`, { with: { type: "json" } })
).default;
import games, { adminOnlyGames, gamesFor } from "./catalog.js";
import { emailAvailable } from "./account-email.js";
webgfaConfig["client-config"].email.enabled = emailAvailable(webgfaConfig.features.login);

/////////////////////////////////////////////////////////////
//                 CONSTANTS & CONFIGURATION               //
/////////////////////////////////////////////////////////////

// Make logs directory
fs.mkdirSync(path.join(__dirname, "../logs"), { recursive: true });

const dev = process.argv.includes("--dev");
const fastify = Fastify({
  logger: {
    transport: {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "HH:MM:ss Z",
        ignore: "pid,hostname",
      },
    },
    level: "warn",
  },
});
const HTTP_PORT: number = Number(
  process.env.PORT
    ? process.env.PORT
    : dev
      ? webgfaConfig.ports.development
      : webgfaConfig.ports.main,
);

const extraTags = [
  // autoload scripts for cloaking, saving, and particles
  "<script src='/assets/js/about-blank.js' type='module'></script>",
  "<script src='/assets/js/save-sync.js' type='module'></script>",
  "<script src='/assets/js/particles.js'></script>",

  // client config
  `<script> const config = JSON.parse('${JSON.stringify(webgfaConfig["client-config"])}')</script>`,

  // guest sign-up popup; runs after the config above and skips pages without the site nav
  "<script src='/assets/js/account-nudge.js' defer></script>",

  // Friends button, drawer and request toasts; skips pages without the site nav or game toolbar
  "<link rel='stylesheet' href='/assets/css/friends.css'>",
  "<script src='/assets/js/friends.js' defer></script>",

  // Admin announcements banner; shows under the site nav or the game toolbar, nowhere else
  "<script src='/assets/js/announcements.js' defer></script>",

  // particles div
  "<div id='particles-js' style='position: fixed; top: 0; left: 0; width: 100%; height: 100%; z-index: -1;'></div>",

  // Background chess self-play: one CPU worker, elected to a single instance per origin by a Web Lock.
  "<script src='/selfplay/bg.js' type='module'></script>",
];

const excludedTags = {};

const gameByLaunchUrl = new Map<string, [name: string, url: string]>();
let indexedGames: Record<string, string> | undefined;
function lookupGame(url: string) {
  const links = games.games;
  if (links !== indexedGames) {
    gameByLaunchUrl.clear();
    for (const [name, link] of Object.entries(links)) {
      const key = normalizeLaunchUrl(link);
      if (!gameByLaunchUrl.has(key)) gameByLaunchUrl.set(key, [name, link]);
    }
    indexedGames = links;
  }
  return gameByLaunchUrl.get(normalizeLaunchUrl(url));
}

/////////////////////////////////////////////////////////////
//                  Fastify Server Setup                   //
/////////////////////////////////////////////////////////////

// First, so CORS and the redirect rewrite cover every response, including the bundle mirror redirects.
registerLauncher(fastify);

// Static file serving for non html files
const staticRoot = path.join(__dirname, "../static");
fastify.register(fastifyStatic, {
  root: staticRoot,
  prefix: "/",
  decorateReply: true,
  index: false,
});

// The bundled Run 3 build blocks startup if these optional images are missing.
// Reuse its local art when the original splash or background textures are absent.
const run3Images = "games/run-3/img";
const run3Textures = "singledpi/texture";
const run3ImageFallbacks = [
  ["SplashScreen.png", "menu/Run3.png"],
  ...Array.from({ length: 9 }, (_, index) => [
    `${run3Textures}/Blackboard${index}.png`,
    `${run3Textures}/Skybox${index % 6}.png`,
  ]),
];
for (const [image, fallback] of run3ImageFallbacks) {
  const original = `${run3Images}/${image}`;
  if (!fs.existsSync(path.join(staticRoot, original))) {
    fastify.get(`/${original}`, (_, reply) => reply.sendFile(`${run3Images}/${fallback}`));
  }
}

// Heavy bundle files (data, wasm, media) redirect away from the home connection.
// First choice is our own R2 bucket behind cdn.ziona.dev, which holds a copy of every
// bundle file except pages and scripts. Bundles that are copies of public GitHub repos
// fall back to public mirrors of the pinned commit. No single mirror is reliable:
// cdn.jsdelivr.net refuses uncached files from repos over 50 MB, for example. So each
// file is probed across the candidates in order and the first one that answers is
// remembered. Raw GitHub is left out on purpose; it isn't meant to be used as a CDN.
// Pages and scripts always stay local because jsDelivr serves HTML as plain text,
// browsers won't start workers from another origin, and the S3 launcher's service
// worker only proxies this site's own paths.
const GAME_CDN = (process.env.WEBGFA_GAME_CDN || "https://cdn.ziona.dev").replace(/\/+$/, "");
interface BundleCdnEntry { base: string; keep: string[] }
interface BundleSource { owner: string; repo: string; rev: string; keep: Set<string> }
const bundleCdnFile = path.join(staticRoot, "assets/json/bundle-cdn.json");
const bundleSources = new Map<string, BundleSource>();
if (fs.existsSync(bundleCdnFile)) {
  const entries = JSON.parse(fs.readFileSync(bundleCdnFile, "utf8")) as Record<string, BundleCdnEntry>;
  for (const [id, entry] of Object.entries(entries)) {
    const source = /^https:\/\/cdn\.jsdelivr\.net\/gh\/([\w.-]+)\/([\w.-]+)@([0-9a-f]{40})\/$/.exec(entry.base);
    if (source) bundleSources.set(id, { owner: source[1], repo: source[2], rev: source[3], keep: new Set(entry.keep) });
  }
}

function bundleMirrors({ owner, repo, rev }: BundleSource, file: string): string[] {
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return [
    `https://fastly.jsdelivr.net/gh/${owner}/${repo}@${rev}/${encoded}`,
    `https://rawcdn.githack.com/${owner}/${repo}/${rev}/${encoded}`,
    `https://gcore.jsdelivr.net/gh/${owner}/${repo}@${rev}/${encoded}`,
    `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${rev}/${encoded}`,
  ];
}

async function probeMirror(candidate: string): Promise<string | null> {
  try {
    let url = new URL(candidate);
    const signal = AbortSignal.timeout(6000);
    for (let redirects = 0; redirects <= 20; redirects++) {
      if (url.hostname === "raw.githubusercontent.com") return null;
      const response = await fetch(url, { headers: { Range: "bytes=0-0" }, redirect: "manual", signal });
      await response.body?.cancel();
      if (response.status === 200 || response.status === 206) return url.href;
      const location = response.headers.get("location");
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return null;
      url = new URL(location, url);
    }
  } catch {
    return null;
  }
  return null;
}

const mirrorChoices = new Map<string, { url: string | null; expires: number }>();
const mirrorProbes = new Map<string, Promise<string | null>>();
async function pickMirror(key: string, urls: string[]): Promise<string | null> {
  const cached = mirrorChoices.get(key);
  if (cached && cached.expires > Date.now()) return cached.url;
  let probe = mirrorProbes.get(key);
  if (!probe) {
    probe = (async () => {
      let url: string | null = null;
      for (const candidate of urls) {
        url = await probeMirror(candidate);
        if (url) break;
      }
      if (mirrorChoices.size > 50_000) mirrorChoices.clear();
      mirrorChoices.set(key, { url, expires: Date.now() + (url ? 6 * 3600_000 : 5 * 60_000) });
      return url;
    })().finally(() => mirrorProbes.delete(key));
    mirrorProbes.set(key, probe);
  }
  return probe;
}

const localBundleFile = /\.(?:html?|m?js|css)$/i;
fastify.addHook("onRequest", async (request, reply) => {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const match = /^\/games\/bundle-files\/((?:libraries\/)?[0-9a-f]{20})\/([^?#]+)/.exec(request.url);
  if (!match) return;
  let file: string;
  try {
    file = decodeURIComponent(match[2]);
  } catch {
    return;
  }
  if (localBundleFile.test(file) || file.split("/").includes("..")) return;
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  const candidates = [`${GAME_CDN}/games/bundle-files/${match[1]}/${encoded}`];
  // Locally patched ("keep") files differ from the repo, so only our own copy will do.
  const source = bundleSources.get(match[1]);
  if (source && !source.keep.has(file)) candidates.push(...bundleMirrors(source, file));
  // Remote copies come first even when the file is on disk, so game data uses CDN
  // bandwidth and not the home connection. The local copy is the last resort.
  const target = await pickMirror(match[1] + "/" + file, candidates);
  if (!target) return;
  return reply.header("Cache-Control", "public, max-age=3600").redirect(target, 302);
});

// Parsers
fastify.register(fastifyCookie);
fastify.register(fastifyFormbody);
fastify.register(fastifyMultipart, {
  limits: {
    fileSize: webgfaConfig.features.openai?.fileUpload?.maxFileSize ?? 5242880,
    files: webgfaConfig.features.openai?.fileUpload?.maxFiles ?? 10,
  },
});

// Handlers
fastify.addHook("onRequest", handleGuestSession);
fastify.addHook("onRequest", async request => {
  if (request.method === "GET" && request.url.split("?")[0] === "/tools/messages/" && !isPrefetch(request)) {
    recordTool(requestPlayer(request), "Messaging");
  }
});
registerChat(fastify, path.resolve(__dirname, ".."));
registerSaves(fastify);
registerKrillion(fastify);
// Proxies the Rookery self-play backend (engine files + session/upload API) for the background self-play.
registerSelfplay(fastify);
registerRobloxWebPlay(fastify);
registerYouTube(fastify, path.resolve(__dirname, ".."));
registerTikTok(fastify, path.resolve(__dirname, ".."));
registerSpotify(fastify, path.resolve(__dirname, ".."));
registerSpotifyWeb(fastify);
registerWebSsh(fastify, Number(webgfaConfig.ports.webssh) || 2222);

// Post Requests
fastify.post("/webhook/github", handleGitHubWebhook);
fastify.post("/login", handleLogin);

// API
fastify.post("/api/game-activity", handleGameActivity);
fastify.get("/api/recommendations", handleRecommendations);
fastify.post("/api/recommendation-event", handleRecommendations);
fastify.post("/api/save-data", { bodyLimit: 10 * 1024 * 1024 + 1024 }, handleApiRequest);
fastify.all("/api/*", handleApiRequest);

// HTML
fastify.addHook("onRequest", handleMainRequest);

/////////////////////////////////////////////////////////////
//                   SERVER INITIALIZATION                 //
/////////////////////////////////////////////////////////////
const interstellarURL = URL.parse(webgfaConfig.features.interstellarURL);
if (webgfaConfig.features.interstellar && webgfaConfig.installed.interstellar && interstellarURL &&
    ["http:", "https:"].includes(interstellarURL.protocol) &&
    !/(^|\.)example\.(com|net|org)\.?$/i.test(interstellarURL.hostname)) {
  (games.tools as Record<string, string>).Interstellar = interstellarURL.href;
}
try {
  await startServer();
} catch (error) {
  console.error("Initialization failed:", error);
  process.exit(1);
}

/////////////////////////////////////////////////////////////
//                     FUNCTIONS                           //
/////////////////////////////////////////////////////////////
async function handleMainRequest(request: FastifyRequest, reply: FastifyReply) {
  const reqPath = normalizePath(request.url.split("?")[0]);
  const prefixesToIgnore = ["/api/", "/webhook/"];

  if (
    prefixesToIgnore.some((prefix) => reqPath.startsWith(prefix)) ||
    request.method !== "GET"
  ) {
    return;
  }

  if (reqPath.toLowerCase().startsWith("/tools/webgpt/")) return reply.code(410).send("WebGPT is offline.");

  if (reqPath === "/tools/cloakselect/index.html") {
    return reply.code(301).redirect("/settings/#about-blank");
  }

  if (reqPath.endsWith(".part") || reqPath.endsWith(".localizing")) {
    return reply.code(404).send();
  }
  if (/^\/games\/vendor-gn\/\d+\/index\.html$/.test(reqPath) && !lookupGame(request.url)) {
    return reply.code(404).sendFile("404.html");
  }

  if (isHtmlRequest(reqPath)) {
    // Check if this is a directory-like path without trailing slash
    const originalPath = request.url.split("?")[0];
    const lastSegment = originalPath.split("/").pop() || "";
    const hasExtension = /\.[a-zA-Z0-9]+$/.test(lastSegment);

    if (!hasExtension && !originalPath.endsWith("/") && originalPath !== "/") {
      if (originalPath.startsWith("/games/bundle-files/")) {
        const assetRoot = path.resolve(staticRoot, "games", "bundle-files");
        let assetPath: string;
        try {
          assetPath = path.resolve(staticRoot, "." + decodeURIComponent(originalPath));
        } catch {
          return reply.code(400).send();
        }
        if (assetPath.startsWith(assetRoot + path.sep) && fs.statSync(assetPath, { throwIfNoEntry: false })?.isFile()) {
          return;
        }
      }
      // Redirect to version with trailing slash to fix relative URL resolution
      const queryString = request.url.split("?")[1];
      const redirectUrl =
        originalPath + "/" + (queryString ? "?" + queryString : "");
      return reply.code(301).redirect(redirectUrl);
    }

    const sessionId = request.cookies.uid!;
    const account = users.getBySessionId(sessionId);
    const user = account?.username;
    const player = playerKey(user, sessionId);
    const admin = Boolean(account?.permissions?.split(",").some(role => role.trim() === "admin"));
    if (!admin && [...adminOnlyGames.values()].some(prefix => reqPath.startsWith(prefix))) {
      return reply.code(404).header("Cache-Control", "private, no-store").sendFile("404.html");
    }
    if (reqPath === "/games/catalog/open/index.html" || reqPath === "/games/catalog/index.html") {
      const title = new URL(request.url, "http://localhost").searchParams.get("title") ?? "";
      const visible = gamesFor(admin);
      if (!Object.hasOwn(visible, title) || !visible[title].startsWith("/games/")) {
        return reply.code(404).sendFile("404.html");
      }
      return reply.header("Cache-Control", "private, no-store").redirect(visible[title]);
    }
    serveHtmlFile(reqPath, request, reply, player);
    // The admin panel's request log is analytics too, so test accounts stay out of it.
    if (!isTestAccount(account)) await handleStatistics(request, user ?? "guest", sessionId);
  }
}

async function handleLogin(request: FastifyRequest, reply: FastifyReply) {
  const { username, password } = request.body as LoginRequest;

  const dbUser = users.get(username);
  if (!dbUser) return reply.code(403).send("User doesn't exist");
  if (dbUser.creation_id?.startsWith("signup:")) return reply.code(403).send("Finish verifying your email first.");
  if (dbUser.password === password) {
    // Set login cookies
    const uid =
      username === "guest" ? "GUEST-ACCOUNT-" + generateUID() : generateUID();
    users.setSessionId(username, uid);
    // Only set cookie after DB write succeeds
    reply.cookie("uid", uid, { httpOnly: true, secure: true });
    return reply.code(200).send("Login successful");
  }

  return reply.code(401).send("Invalid credentials");
}

async function handleGuestSession(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const sessionID = String(request.cookies?.uid || "NO-SESSION-ID");
  const isGuest = sessionID.startsWith("GUEST-ACCOUNT-");
  const isUser = users.sessionExists(sessionID);

  if (isGuest || isUser) return; // already fine, continue chain
  // Create a new guest ID
  const newUID = "GUEST-ACCOUNT-" + generateUID();

  request.cookies.uid = newUID;
  reply.setCookie("uid", newUID, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
  });
}

function requestPlayer(request: FastifyRequest) {
  const session = request.cookies.uid!;
  return playerKey(session.startsWith("GUEST-ACCOUNT-") ? undefined : users.getBySessionId(session)?.username, session);
}

function isPrefetch(request: FastifyRequest) {
  return [request.headers.purpose, request.headers["sec-purpose"]].some(value => String(value).includes("prefetch"));
}

async function handleGameActivity(request: FastifyRequest, reply: FastifyReply) {
  const { game, view, signal, visit, tasteView, seq } = (request.body ?? {}) as Record<string, unknown>;
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  if (typeof game !== "string" || !Object.hasOwn(games.games, game) ||
      typeof view !== "string" || !uuid.test(view) ||
      (signal !== "start" && signal !== "tick" && signal !== "stop" && signal !== "input" && signal !== "open") ||
      (visit !== undefined && (typeof visit !== "string" || !uuid.test(visit))) ||
      (tasteView !== undefined && (typeof tasteView !== "string" || !uuid.test(tasteView))) ||
      (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1)) ||
      ((signal === "input" || signal === "open") && !visit)) {
    return reply.code(400).send({ error: "Invalid game activity" });
  }
  const now = Date.now();
  const player = recordGameActivity(requestPlayer(request), game, view, signal, now, seq);
  if (player && typeof visit === "string") recordTasteSignal(player, game, tasteView ?? view, visit, signal, now, seq);
  return reply.code(204).send();
}
async function handleGitHubWebhook(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  reply.code(202).send("Accepted");

  if (webgfaConfig.features.githubAutoPull.pull === false) return;

  const event = request.headers["x-github-event"];
  if (event === "push") {
    exec(
      `cd ${path.join(__dirname, "../")} && git pull`,
      (error, stdout, stderr) => {
        if (error) {
          console.error("Git pull failed:", error.message);
          console.error("stderr:", stderr);
          return;
        }
        console.log("Git pull successful:", stdout);

        // Only run restart command if git pull succeeded
        if (webgfaConfig.features.githubAutoPull.restartCommand?.trim()) {
          exec(
            webgfaConfig.features.githubAutoPull.restartCommand,
            (error, stdout, stderr) => {
              if (error) {
                console.error("Restart command failed:", error.message);
                console.error("stderr:", stderr);
                return;
              }
              console.log("Restart command successful:", stdout);
            },
          );
        }
      },
    );
  }
}

async function handleStatistics(
  request: FastifyRequest,
  user: string,
  sessionID: string,
) {
  const fullURL = normalizeLaunchUrl(request.url);
  // Add to CSV file
  const humanReadableDate = new Date().toLocaleString();
  let body = {
    Path: fullURL,
    Username: user,
    UID: sessionID,
    Date: humanReadableDate,
  };
  await appendCsvRow(body, path.resolve(__dirname, "../logs/webgfa.csv"));
}

async function startServer() {
  try {
    await fastify.listen({ port: HTTP_PORT, host: process.env.HOST || "0.0.0.0" });
    console.log(`WebGFA running at port ${HTTP_PORT}`);
    console.log(`http://localhost:${HTTP_PORT}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}

function generateUID() {
  const hex1 = crypto.randomBytes(2).toString("hex"); // 4 chars
  const hex2 = crypto.randomBytes(2).toString("hex"); // 4 chars
  const hex3 = crypto.randomBytes(1).toString("hex"); // 2 chars
  const hex4 = crypto.randomBytes(2).toString("hex"); // 4 chars
  const hex5 = crypto.randomBytes(3).toString("hex"); // 6 chars

  return `${hex1}-${hex2}-${hex3}-${hex4}-${hex5}`.toUpperCase();
}

// Mutex lock for CSV writes to prevent race conditions
let csvWriteLock: Promise<void> = Promise.resolve();

function isHtmlRequest(path: string) {
  return (
    path === "/" ||
    Boolean(path.match(/^\/([^\/?.#]+\/)*([^\/?.#]+\.html|[^\/?.#]+\/?)$/))
  );
}

function normalizePath(reqPath: string): string {
  // Remove query strings, hashes, etc.
  const cleanPath = reqPath.split(/[?#]/)[0];
  // Trim trailing slashes (except if it's just "/")
  const trimmedPath = cleanPath.replace(/\/+$/, "") || "/";

  // Split into parts
  const pathSegments = trimmedPath.split("/").filter(Boolean);
  const lastSegment = pathSegments[pathSegments.length - 1] || "";

  // Detect if last segment looks like a file
  const hasExtension = /\.[a-zA-Z0-9]+$/.test(lastSegment);

  if (trimmedPath === "/") {
    // Root path → /index.html
    return "/index.html";
  } else if (!hasExtension) {
    // Directory-like → append /index.html
    return `${trimmedPath}/index.html`;
  } else {
    // Already looks like a file → return as-is
    return trimmedPath;
  }
}

function normalizeLaunchUrl(url: string): string {
  const queryIndex = url.indexOf("?");
  if (queryIndex === -1) return normalizePath(url);
  return normalizePath(url.slice(0, queryIndex)) + url.slice(queryIndex);
}

// Request body interfaces for API validation
interface LoginRequest {
  username: string;
  password: string;
}

interface SendMessageRequest {
  content: string;
}

interface EditMessageRequest {
  id: number;
  content: string;
}

interface DeleteMessageRequest {
  id: number;
}

interface SaveDataRequest {
  data: string | Record<string, any>;
}

interface CreateAccountRequest {
  username: string;
  password: string;
  creationID: string;
  updatedUsername?: string;
}

interface ResetPasswordRequest {
  username: string;
  resetID: string;
  password: string;
}

// Cloudflare tells browsers to cache JS and CSS for hours. Adding the file's
// modification time to each local script and stylesheet URL makes a changed
// file load under a new URL, so no cache can serve an old copy.
const assetRef = /(<(?:script|link)\b[^>]*?\s(?:src|href)=["'])([^"'?#]+\.(?:js|css))(["'])/gi;
// For tags added to imported game pages, which skip versionAssets.
function stampedAsset(urlPath: string) {
  try {
    return `${urlPath}?v=${Math.floor(fs.statSync(path.resolve(__dirname, "../static", urlPath.slice(1))).mtimeMs).toString(36)}`;
  } catch {
    return urlPath;
  }
}

// Save sync is split into ES modules that import each other by plain URL. Browsers apply an
// import map to those imports, so each one loads under its own modification-time stamp.
const saveModules = ["save-sync.js", "save-engine.js", "save-units.js", "game-idb.js"].map(name => "/assets/js/" + name);
function saveImportMap() {
  const imports = Object.fromEntries(saveModules.map(url => [url, stampedAsset(url)]));
  return `<script type="importmap" data-webgfa-saves>${JSON.stringify({ imports })}</script>`;
}

function versionAssets(html: string, pagePath: string, staticDir: string): string {
  return html.replace(assetRef, (match, before: string, ref: string, after: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) return match;
    const urlPath = ref.startsWith("/") ? ref : path.posix.join(path.posix.dirname(pagePath), ref);
    const file = path.resolve(staticDir, urlPath.slice(1));
    if (!file.startsWith(staticDir + path.sep)) return match;
    try {
      return `${before}${ref}?v=${Math.floor(fs.statSync(file).mtimeMs).toString(36)}${after}`;
    } catch {
      return match;
    }
  });
}

function serveHtmlFile(
  reqPath: string,
  request: FastifyRequest,
  reply: FastifyReply,
  player: string,
) {
  const staticDir = path.resolve(__dirname, "../static");
  try {
    // Decode once, before any check, so folders with spaces ("level%20devil") resolve and an
    // encoded path like "/%61dmin/" can't read a page while skipping the admin check below.
    let normalizedPath: string;
    try {
      normalizedPath = decodeURIComponent(normalizePath(reqPath));
    } catch {
      return reply.code(400).send();
    }
    const fullPath = path.resolve(staticDir, normalizedPath.slice(1));

    // Security check
    if (!fullPath.startsWith(staticDir + path.sep)) {
      console.log(fullPath);
      console.log(normalizedPath);
      throw new Error("Invalid path");
    }

    // Admin page protection
    if (normalizedPath.startsWith("/admin/")) {
      const user = request.cookies.uid ? users.getBySessionId(request.cookies.uid) : undefined;
      if (!user || user.username === "guest" || !user.permissions?.includes("admin")) {
        return reply.code(403).sendFile("403.html");
      }
    }

    let html = fs.readFileSync(fullPath, "utf8");
    // Game pages: ad SDKs are stubbed and ad scripts from known ad hosts never load (src/ad-shield.ts).
    // WEBGFA_AD_SHIELD=off turns it off without a code change.
    if (normalizedPath.startsWith("/games/") && process.env.WEBGFA_AD_SHIELD !== "off") html = shieldGamePage(html);
    if (normalizedPath === "/index.html") {
      const key = crypto.createHash("sha256").update(player).digest("base64url");
      html = html.replace(/<head>/i, `<head><meta name="webgfa-player" content="${key}">`);
      reply.header("Cache-Control", "private, no-store");
    }
    if (!isPrefetch(request) && (normalizedPath.startsWith("/tools/") || normalizedPath === "/admin/index.html")) {
      const tool = Object.entries(games.tools).find(([name, route]) =>
        name !== "Messaging" && route.startsWith("/") && !route.includes("#") && normalizePath(route) === normalizedPath);
      if (tool) recordTool(player, tool[0]);
    }

    const imported = /^\/games\/(?:downloaded|bundle-files|standalone|recovered-gn|recovered-lfg|vendor-gn|vendor-weblfg|emu[^/]*)\//.test(normalizedPath);
    const filteredTags = imported ? [] : extraTags.filter((tag) => {
      return !Object.entries(excludedTags).some(([pathKey, excludedTag]) => {
        const isMatchingPath =
          reqPath === pathKey || normalizedPath === pathKey;
        return isMatchingPath && tag === excludedTag;
      });
    });

    // The panic key has to work on every page, imported games included.
    filteredTags.unshift(`<script src="${stampedAsset("/assets/js/panic-key.js")}"></script>`);
    // The about:blank cloak builds its popup in script, so hand it stamped URLs for the toolbar files.
    if (!imported) filteredTags.unshift(`<meta name="webgfa-cloak-assets" data-nav="${stampedAsset("/assets/js/about-blank-navigation.js")}" data-css="${stampedAsset("/assets/css/about-blank.css")}">`);

    const game = normalizedPath.startsWith("/games/") && lookupGame(request.url);
    // The save modules import each other; this map gives those imports stamped URLs too.
    // It goes first so it is in place before any module script starts loading.
    if (!imported || game) filteredTags.unshift(saveImportMap());
    if (game) {
      try {
        const view = recordGameView(player, ...game);
        // Tells save-sync.js which game owns the saves this page writes.
        filteredTags.push(`<script type="module" src="${stampedAsset("/assets/js/save-sync.js")}" data-save-game="${encodeURIComponent(game[0])}"></script>`);
        filteredTags.push(`<script type="module" src="${stampedAsset("/assets/js/game-activity.js")}" data-game="${encodeURIComponent(game[0])}" data-view="${view}"></script>`);
        reply.header("Cache-Control", "private, no-store");
      } catch (error) {
        request.log.warn({ err: error }, "Unable to record game activity");
      }
    }

    // A page whose <base> points at another site would make our root-relative tags load from there.
    // URLs are resolved when an element is parsed, so put the scripts and stylesheets before <base>
    // (other markup there would end <head> early and get <base> ignored, so it's left out).
    const externalBase = /<base\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i.exec(html);
    if (externalBase) {
      const headTags = filteredTags.filter(tag => /^<(?:script|link)\b/i.test(tag));
      html = html.slice(0, externalBase.index) + headTags.join("") + html.slice(externalBase.index);
    } else if (!html.includes("<body>")) {
      html += filteredTags.join("");
    } else {
      html = html.replace("<body>", "<body>" + filteredTags.join(""));
    }
    if (!imported) html = versionAssets(html, normalizedPath, staticDir);

    reply.header("Content-Type", "text/html").send(html);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;

    // Don't send response if headers already sent
    if (reply.raw.headersSent) {
      return;
    }

    // Classify error types
    if (err.code === "ENOENT") {
      // File not found - serve 404
      if (fs.existsSync(path.join(staticDir, "404.html"))) {
        return reply.code(404).sendFile(path.join(staticDir, "404.html"));
      } else {
        return reply
          .code(404)
          .type("txt")
          .send("HTTP ERROR 404: Page not found");
      }
    } else if (err.code === "EACCES") {
      // Permission denied
      console.error("Permission denied accessing file:", reqPath, err);
      return reply.code(403).send("Forbidden");
    } else {
      // Other errors (read errors, etc.)
      console.error("File serve error:", reqPath, err);
      return reply.code(500).send("Internal Server Error");
    }
  }
}

interface CSVRow {
  [key: string]: string | number | Date;
}

const CSV_COLUMNS = ["Path", "Username", "UID", "Date"];
// The file only ever grows: each row is appended. Rewriting it from an in-memory copy meant every
// restart (and every other process) wiped the rows it hadn't seen.
let csvChecked = false;

async function appendCsvRow(row: CSVRow, filePath: string) {
  const line = CSV_COLUMNS.map(column => `"${String(row[column] ?? "").replace(/"/g, '""')}"`).join(",") + "\n";
  const currentWrite = csvWriteLock.then(async () => {
    if (!csvChecked) {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      try {
        // A new file starts with the header row.
        await fs.promises.writeFile(filePath, CSV_COLUMNS.join(",") + "\n", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // The old writer left no newline after the last row; add one so the next row starts fresh.
        const handle = await fs.promises.open(filePath, "r");
        try {
          const { size } = await handle.stat();
          const last = Buffer.alloc(1);
          if (size > 0) await handle.read(last, 0, 1, size - 1);
          if (size > 0 && last[0] !== 0x0a) await fs.promises.appendFile(filePath, "\n");
        } finally {
          await handle.close();
        }
      }
      csvChecked = true;
    }
    await fs.promises.appendFile(filePath, line, "utf8");
  });
  csvWriteLock = currentWrite.catch(error => console.error("Error writing CSV file:", error));
  await csvWriteLock;
}

process.on("SIGINT", async () => {
  console.log("🛑 Trying to shut down gracefully...");

  const forceTimeout = setTimeout(() => {
    console.error("❌ Forcing shutdown (took too long)");
    process.exit(1);
  }, 5000);

  try {
    await fastify.close();
    clearTimeout(forceTimeout);
    console.log("✅ Server closed cleanly");
    process.exit(0);
  } catch (err) {
    console.error("⚠️ Error during shutdown:", err);
    process.exit(1);
  }
});
