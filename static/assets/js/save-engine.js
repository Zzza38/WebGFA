// Per-game save tracking for this browser. Used by save-sync.js (runs on every page,
// game, and cloak/launcher wrapper) and by the Save Data Manager.
//
// Everything this file remembers lives in localStorage under "webgfa.saves", inside the
// storage area of the current site address. The main site and the S3 launcher (which
// serves the site on the bucket's own address) each have their own storage area, so each
// one is a separate "device" here.
import { captureGameDatabase, captureGameDatabases, deleteGameRecords, restoreGameDatabases } from "./game-idb.js";
import {
    buildMatcher, cleanData, dataSize, describeUnit, emptyData, groupData, guessGame, hashData,
    isEmptyData, isGameCookie, isGameDatabase, isGameStorageKey, listUnits, mergeData, omitUnits, parseUnitId, pickUnits,
} from "./save-units.js";

export { captureGameDatabase, dataSize, describeUnit, hashData, isEmptyData, listUnits };

const home = new URL("/", import.meta.url);
const STATE_KEY = "webgfa.saves";
const UNSORTED = "";
export const UPLOAD_INTERVAL_MS = 60_000;
export { UNSORTED };

// ---------- Where am I? ----------

function browserName() {
    const ua = navigator.userAgent;
    const brands = navigator.userAgentData?.brands?.map(brand => brand.brand).join(" ") ?? "";
    const browser = /Edg\//.test(ua) || /Edge/.test(brands) ? "Edge"
        : /OPR\//.test(ua) || /Opera/.test(brands) ? "Opera"
        : /Firefox\//.test(ua) ? "Firefox"
        : /CriOS|Chrome\//.test(ua) ? "Chrome"
        : /Safari\//.test(ua) ? "Safari" : "Browser";
    const platform = navigator.userAgentData?.platform || ua;
    const os = /CrOS|Chrome OS/i.test(platform) ? "Chromebook"
        : /Android/i.test(platform) ? "Android"
        : /iPhone|iPad|iOS/i.test(platform) ? "iPhone/iPad"
        : /Win/i.test(platform) ? "Windows"
        : /Mac/i.test(platform) ? "Mac"
        : /Linux/i.test(platform) ? "Linux" : "";
    return os ? `${browser} on ${os}` : browser;
}

function siteName() {
    let topOrigin = null;
    let cloaked = false;
    try {
        if (window.top !== window) {
            topOrigin = window.top.location.origin;
            cloaked = window.top.location.href === "about:blank";
        }
    } catch {
        const ancestors = location.ancestorOrigins;
        topOrigin = ancestors?.length ? ancestors[ancestors.length - 1] : "other";
    }
    if (topOrigin && topOrigin !== "null" && topOrigin !== location.origin) {
        if (/amazonaws\.com|s3[.-]/i.test(topOrigin)) return "S3 launcher";
        try { return `launcher on ${new URL(topOrigin).host}`; } catch { return "a launcher page"; }
    }
    const host = location.hostname;
    const name = /\.s3[.-][\w.-]*amazonaws\.com$/i.test(host) ? "S3 launcher" : location.host || "this site";
    return cloaked ? `${name} (about:blank tab)` : name;
}

let cachedSource;
export function currentSource() {
    cachedSource ??= { site: siteName(), device: browserName() };
    return cachedSource;
}

// ---------- Wording ----------

export function gameLabel(game) {
    return game === UNSORTED ? "Other saves (game not known yet)" : game.replaceAll("**", "");
}

const labels = games => games.map(gameLabel).join(", ");

// The server leaves out copies that hold only a download, or that were deleted meanwhile.
export function noProgress(games, result = "it wasn't loaded") {
    return `The account copy of ${labels(games)} was gone or had no progress in it, so ${result}.`;
}

// Runs work(game, value) for each entry. One that fails doesn't stop the ones after it. `text` says what failed and why.
export async function eachGame(entries, verb, work) {
    const reasons = {};
    for (const [game, value] of entries) {
        await work(game, value).catch(error => (reasons[error?.message || "Something went wrong."] ??= []).push(game));
    }
    const text = Object.entries(reasons).map(([reason, games]) => `Couldn't ${verb} ${labels(games)}. ${reason}`).join(" ");
    return { failed: Object.values(reasons).flat(), text };
}

export function timeAgo(at) {
    if (!at) return "a while ago";
    const seconds = Math.round((Date.now() - at) / 1000);
    if (seconds < 45) return "just now";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    const days = Math.round(hours / 24);
    if (days === 1) return "yesterday";
    if (days < 30) return `${days} days ago`;
    return new Date(at).toLocaleDateString();
}

export function exactTime(at) {
    if (!at) return "";
    return new Date(at).toLocaleString(undefined, {
        year: "numeric", month: "short", day: "numeric",
        hour: "numeric", minute: "2-digit", second: "2-digit",
    });
}

// ---------- Local memory ----------

function blankState() {
    return {
        v: 1, owners: {}, units: {}, gameEvents: {}, synced: {}, linked: {}, answered: {}, log: {}, active: {}, names: {}, renamed: {}, holders: {},
        baselineAt: 0, lastUploadAt: 0, uploadDueAt: 0, lastCheckAt: 0, writeSeq: 0,
        deviceId: crypto.randomUUID?.() ?? String(Math.random()).slice(2),
    };
}

export function armUploadDue(state, now = Date.now()) {
    const last = state.lastUploadAt ?? 0;
    if (state.uploadDueAt && state.uploadDueAt > last) return state.uploadDueAt;
    now = Math.min(now, Date.now());
    state.uploadDueAt = last && now - last < UPLOAD_INTERVAL_MS
        ? last + UPLOAD_INTERVAL_MS
        : now + UPLOAD_INTERVAL_MS;
    return state.uploadDueAt;
}

const SUPPRESS_KEY = Symbol.for("webgfa.saves.suppressDepth");

export function isWriteSuppressed() {
    return (globalThis[SUPPRESS_KEY] ?? 0) > 0;
}

async function runSuppressed(work) {
    globalThis[SUPPRESS_KEY] = (globalThis[SUPPRESS_KEY] ?? 0) + 1;
    try {
        return await work();
    } finally {
        globalThis[SUPPRESS_KEY] = Math.max(0, (globalThis[SUPPRESS_KEY] ?? 1) - 1);
        if (globalThis[SUPPRESS_KEY] === 0 && typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
            window.dispatchEvent(new CustomEvent("webgfa:saves-suppressed-end"));
        }
    }
}

function emitSavesChanged(detail = {}) {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("webgfa:saves-changed", { detail }));
    }
}

export function readState() {
    try {
        const value = JSON.parse(localStorage.getItem(STATE_KEY) ?? "null");
        if (value?.v === 1) {
            const state = { ...blankState(), ...value };
            // Times from before the clock was set back would stop syncing until it caught up. A waiting upload is due now.
            const now = Date.now();
            if (state.uploadDueAt > now + 2 * UPLOAD_INTERVAL_MS) state.uploadDueAt = now;
            for (const key of ["lastUploadAt", "lastCheckAt"]) if (state[key] > now + UPLOAD_INTERVAL_MS) state[key] = 0;
            return state;
        }
    } catch { /* corrupt or blocked: start fresh */ }
    return blankState();
}

function writeState(state) {
    try {
        localStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch (error) {
        // Full storage: drop the history log and try once more.
        state.log = {};
        try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch { console.warn("Couldn't save tracking info", error); }
    }
}

// Several tabs and frames share one storage area. The lock keeps their edits from clobbering each other.
async function withLock(task) {
    if (navigator.locks?.request) return navigator.locks.request("webgfa-saves", task);
    return task();
}

export async function updateState(change) {
    return withLock(() => {
        const state = readState();
        const result = change(state);
        writeState(state);
        return result;
    });
}

function addLog(state, game, text, at = Date.now()) {
    const list = state.log[game] ?? [];
    list.unshift({ at, text });
    state.log[game] = list.slice(0, 12);
}

// ---------- Reading and writing this browser's saves ----------

function readCookies() {
    return Object.fromEntries(document.cookie.split(/;\s*/).flatMap(cookie => {
        const at = cookie.indexOf("=");
        return at < 1 ? [] : [[cookie.slice(0, at), cookie.slice(at + 1)]];
    }));
}

export function captureQuick() {
    const local = {};
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (isGameStorageKey(key)) local[key] = localStorage.getItem(key);
    }
    const cookies = Object.fromEntries(Object.entries(readCookies()).filter(([key, value]) => isGameCookie(key, value)));
    return { localStorage: local, cookies, databases: [] };
}

// Everything saved here, plus which databases couldn't be read: unreadable(name) -> boolean.
// An unreadable database still holds progress, so callers must not treat it as deleted.
export async function captureAll() {
    let databases = [];
    const failed = new Set();
    let listed = true;
    try {
        databases = await captureGameDatabases(failed);
    } catch (error) {
        console.warn("Couldn't read game databases", error);
        listed = false;
    }
    // Capture localStorage and cookies after the async IndexedDB read so they aren't stale.
    const quick = captureQuick();
    return { data: cleanData({ ...quick, databases }), unreadable: name => !listed || failed.has(name) };
}

export async function captureData() {
    return (await captureAll()).data;
}

// The second look right before a change. Reading every database again is only needed when one of these copies has any.
function captureAgain(...copies) {
    return copies.some(copy => copy.databases.length) ? captureAll() : { data: captureQuick(), unreadable: () => false };
}

async function removeData(data) {
    for (const key of Object.keys(data.localStorage)) localStorage.removeItem(key);
    for (const key of Object.keys(data.cookies)) document.cookie = `${key}=; path=/; max-age=0`;
    if (data.databases.length) await deleteGameRecords(data.databases);
}

async function writeData(data, replaced, stale) {
    const previous = [];
    try {
        for (const key of Object.keys(stale.localStorage)) {
            previous.push([key, localStorage.getItem(key)]);
            localStorage.removeItem(key);
        }
        for (const [key, value] of Object.entries(data.localStorage)) {
            previous.push([key, localStorage.getItem(key)]);
            localStorage.setItem(key, value);
        }
        if (data.databases.length || replaced.databases.length) {
            await restoreGameDatabases(data.databases, replaced.databases);
        }
    } catch (error) {
        for (const [key, value] of previous.reverse()) {
            if (value === null) localStorage.removeItem(key);
            else localStorage.setItem(key, value);
        }
        if (error?.name === "QuotaExceededError") throw new Error("This browser is out of storage space for game saves.");
        throw error;
    }
    for (const key of Object.keys(stale.cookies)) document.cookie = `${key}=; path=/; max-age=0`;
    for (const [key, value] of Object.entries(data.cookies)) document.cookie = `${key}=${value}; path=/; max-age=31536000`;
}

// ---------- Catalog: names, links and artwork ----------

let catalogPromise;
export function loadCatalog() {
    // Some games replace fetch with one that only takes text, so every address here is passed as text.
    const address = document.querySelector('meta[name="webgfa-catalog"]')?.dataset.games || "/api/getGames";
    catalogPromise ??= fetch(new URL(address, home).href).then(response => response.ok ? response.json() : { base: {} })
        .then(({ base }) => base && typeof base === "object" ? base : {}).catch(() => ({}));
    return catalogPromise;
}

let matcherPromise;
let cachedMatcher = null;
export function loadMatcher() {
    matcherPromise ??= loadCatalog().then(catalog => {
        cachedMatcher = buildMatcher(catalog);
        return cachedMatcher;
    });
    return matcherPromise;
}

function normalizePath(pathname) {
    const trimmed = pathname.replace(/\/+$/, "") || "/";
    if (trimmed === "/") return "/index.html";
    return /\.[a-z0-9]+$/i.test(trimmed.split("/").pop()) ? trimmed : `${trimmed}/index.html`;
}

function launchKey(url) {
    try {
        const parsed = new URL(url, home);
        return normalizePath(parsed.pathname) + parsed.search;
    } catch {
        return null;
    }
}

let urlIndex;
export async function gameForUrl(url) {
    if (!urlIndex) {
        const catalog = await loadCatalog();
        urlIndex = new Map();
        for (const [name, link] of Object.entries(catalog)) {
            const key = launchKey(link);
            if (key && !urlIndex.has(key)) urlIndex.set(key, name);
        }
    }
    return urlIndex.get(launchKey(url)) ?? null;
}

let artworkPromise;
export function loadArtwork() {
    artworkPromise ??= (async () => {
        const art = new Map();
        const addUrl = (name, value) => {
            if (typeof value !== "string") return;
            try {
                const url = new URL(value, home);
                if (url.origin === home.origin || url.protocol === "https:") art.set(name, url.href);
            } catch { /* skip bad links */ }
        };
        const endpoint = document.querySelector('meta[name="webgfa-artwork"]')?.content || "/api/artwork";
        try {
            const response = await fetch(new URL(endpoint, home).href, { headers: { Accept: "application/json" } });
            if (response.ok) {
                const data = await response.json();
                const prefix = typeof data?.cdnPrefix === "string" ? data.cdnPrefix : "";
                if (data?.game && typeof data.game === "object") {
                    for (const [name, value] of Object.entries(data.game)) {
                        if (typeof value !== "string") continue;
                        const resolved = /^(?:https?:|\/)/i.test(value) ? value : prefix + value;
                        addUrl(name, resolved);
                    }
                    return art;
                }
            }
        } catch { /* fall back to individual manifests below */ }
        const manifests = [
            ["/assets/json/catalog-imports.json", true],
            ["/assets/json/game-artwork-sources.json", true],
            ["/assets/json/game-artwork.json", false],
            ["/assets/json/game-artwork-cdn.json", true],
        ];
        const results = await Promise.allSettled(manifests.map(async ([path, records]) => {
            const response = await fetch(new URL(path, home).href);
            if (!response.ok) return [];
            const data = await response.json();
            return Object.entries(data ?? {}).map(([name, value]) => [name, records ? value?.image : value]);
        }));
        // The CDN copies come last so they win, then the local screenshots, same as the homepage.
        for (const result of results) {
            if (result.status !== "fulfilled") continue;
            for (const [name, value] of result.value) addUrl(name, value);
        }
        return art;
    })();
    return artworkPromise;
}

// ---------- Which game owns what ----------

export function ownerOf(state, matcher) {
    return unit => {
        const known = state.owners[unit.id];
        if (known) return known.game;
        return matcher ? guessGame(unit, matcher) ?? UNSORTED : UNSORTED;
    };
}

export function howKnown(state, matcher, unit) {
    const known = state.owners[unit.id];
    if (known?.how === "manual") return "you picked";
    if (known) return "seen while playing";
    return matcher && guessGame(unit, matcher) ? "guessed from the name" : "unknown";
}

// Games with a known database that the capture couldn't read. Their captured data is only part of their save, so it
// must not replace a full copy anywhere.
export async function incompleteGames(state, unreadable) {
    const missing = Object.keys(state.units).filter(id => id.startsWith("db:")).map(unitStubFromId)
        .filter(unit => unit && unreadable(unit.db));
    if (!missing.length) return new Set();
    const matcher = missing.some(unit => !state.owners[unit.id]) ? await loadMatcher() : null;
    return new Set(missing.map(ownerOf(state, matcher)));
}

export async function assertComplete(game, state, unreadable) {
    if ((await incompleteGames(state, unreadable)).has(game)) {
        throw new Error("This browser couldn't read all of this game's saves, so nothing was changed. Reload the page and try again.");
    }
}

export async function groupLocal(data, state = readState()) {
    if (isEmptyData(data)) return new Map();
    const needsMatcher = listUnits(data).some(unit => !state.owners[unit.id]);
    const matcher = needsMatcher ? await loadMatcher() : null;
    return groupData(data, ownerOf(state, matcher));
}

// Facts about one game's copy on this device.
export function localInfo(state, data, game = undefined) {
    const units = listUnits(data);
    let newest = null;
    let sharedNewest = null;
    for (const unit of units) {
        const seen = state.units[unit.id];
        if (!seen) continue;
        if (unit.shared) {
            if (!sharedNewest || seen.at > sharedNewest.at) sharedNewest = seen;
        } else if (!newest || seen.at > newest.at) {
            newest = seen;
        }
    }
    newest ??= sharedNewest;
    if (game !== undefined) {
        const event = state.gameEvents?.[game];
        if (event && (!newest || event.at > newest.at)) newest = event;
    }
    return {
        hash: hashData(data), size: dataSize(data), count: units.length,
        updatedAt: newest?.at || 0,
        source: newest?.src ?? null,
        from: newest?.from ?? "here",
    };
}

const howRank = { manual: 3, seen: 2 };

// `now` is the server's time and `ahead` is how far this device's clock runs ahead of it (see api()).
function mergeOwners(local, incoming, { now = Date.now(), ahead = 0 } = {}) {
    let changed = false;
    for (const [unit, value] of Object.entries(incoming ?? {})) {
        const old = local[unit];
        if (!value || typeof value.game !== "string" || !howRank[value.how]) continue;
        if (old && howRank[old.how] > howRank[value.how]) continue;
        if (old?.how === value.how) {
            if (old.game === value.game && old.at === value.at) continue;
            // Choices made here are dated by this device's clock. Times the server already set also move back, which is
            // harmless because the account has those choices. One still in the future was copied from a device with a
            // fast clock, so the account's copy wins over it.
            const at = old.at - ahead;
            if (at >= value.at && at <= now) continue;
        }
        local[unit] = { game: value.game, how: value.how, at: value.at };
        changed = true;
    }
    return changed;
}

// The server caps times from a fast clock. Taking its time for a choice it accepted lets a later correction from
// another device win, instead of this device sending the old choice as new again. `sent` skips choices made since.
function acceptOwners(local, sent, result) {
    const incoming = result.owners;
    for (const [unit, { game, how, at }] of Object.entries(sent)) {
        const own = local[unit];
        const value = incoming?.[unit];
        if (own?.game !== game || own.how !== how || own.at !== at) continue;
        if (value?.game === game && value.how === how && value.at < at) own.at = value.at;
    }
    mergeOwners(local, incoming, result);
}

export async function assignUnits(unitIds, game) {
    const at = Date.now();
    const owners = {};
    await updateState(state => {
        for (const id of unitIds) {
            state.owners[id] = owners[id] = { game, how: "manual", at };
            if (state.units[id]) state.units[id].at ||= at;
        }
        state.ownersDirty = true; // Sent again with the next sync, in case sending it now fails.
        armUploadDue(state, at);
        addLog(state, game, `You sorted ${unitIds.length === 1 ? "1 item" : unitIds.length + " items"} into this game`, at);
    });
    emitSavesChanged({ reason: "assign", game });
    const user = await currentUser();
    if (!user) return;
    const result = await sendOwners(owners, user).catch(() => null);
    if (result) await updateState(state => acceptOwners(state.owners, owners, result));
}

// ---------- Watching for changes ----------

// Game pages note which keys and databases they wrote, synchronously, in a small separate
// entry. It survives the page closing, so the next scan anywhere can credit the right game
// and preserve the exact millisecond of the mutation.
const WRITES_KEY = "webgfa.saves.writes";
const WRITES_TTL = 15 * 60_000;

function readWrites() {
    try { return JSON.parse(localStorage.getItem(WRITES_KEY) ?? "{}") ?? {}; } catch { return {}; }
}

// `entries` may be an iterable of ids (strings) or a Map / iterable of [id, timestamp] pairs. A game can write a database
// without changing it, so `user` is only the player once a scan finds a change.
export function noteRecentWrites(entries, game, user) {
    const now = Date.now();
    const writes = Object.fromEntries(Object.entries(readWrites()).filter(([, entry]) => entry && now - entry.at < WRITES_TTL));
    for (const item of entries) {
        if (typeof item === "string") {
            const prev = writes[item];
            writes[item] = { game: game ?? prev?.game ?? null, at: now };
        } else if (Array.isArray(item) && typeof item[0] === "string") {
            const at = typeof item[1] === "number" && Number.isFinite(item[1]) ? item[1] : now;
            const prev = writes[item[0]];
            writes[item[0]] = { game: game ?? prev?.game ?? null, at, user: item[0].startsWith("db:") && user || undefined };
        }
    }
    try { localStorage.setItem(WRITES_KEY, JSON.stringify(writes)); } catch { /* full storage */ }
}

// The accounts that changed each game here since it was last synced or loaded, and when each last did. Only the page that
// makes a change says who played, at once, so no other page can be first or take the credit. A page that doesn't know its
// game notes the piece it changed instead.
// Each note is an entry of its own. Tabs that changed one list at the same time would lose each other's notes.
const PLAYER_PREFIX = "webgfa.saves.player:";
const playerKey = (key, user) => PLAYER_PREFIX + JSON.stringify([key, user]);

// { game or piece: { account: when } }
function readPlayers() {
    const players = {};
    try {
        for (const entry of Object.keys(localStorage)) {
            if (!entry.startsWith(PLAYER_PREFIX)) continue;
            const [key, user] = JSON.parse(entry.slice(PLAYER_PREFIX.length));
            (players[key] ??= {})[user] = Number(localStorage.getItem(entry)) || 0;
        }
    } catch { /* blocked storage */ }
    return players;
}

// A deleted piece can be the only one whose game we have to look up by name.
function needsPlayerMatcher(state) {
    return !cachedMatcher && Object.keys(readPlayers()).some(key => !state.owners[key] && parseUnitId(key));
}

// `keys` are games or ids of pieces. `at` is when the player changed them.
export function notePlayer(keys, user, at) {
    try {
        for (const key of keys) {
            const entry = playerKey(key, user);
            localStorage.setItem(entry, String(Math.max(at, Number(localStorage.getItem(entry)) || 0)));
        }
    } catch { /* full storage */ }
}

// Which game a note is about.
function notedGame(state) {
    const gameOf = ownerOf(state, cachedMatcher);
    return key => {
        const unit = unitStubFromId(key);
        return unit ? gameOf(unit) : key;
    };
}

function playersOf(state, game) {
    const gameOf = notedGame(state);
    const names = Object.entries(readPlayers()).filter(([key]) => gameOf(key) === game).flatMap(([, players]) => Object.keys(players));
    return [...new Set(names.map(name => state.renamed[name] ?? name))];
}

// `before` keeps who changed a game after the copy that was synced had been read.
function forgetPlayers(state, games, before = Infinity) {
    const gameOf = notedGame(state);
    for (const [key, players] of Object.entries(readPlayers())) {
        if (!games.includes(gameOf(key))) continue;
        for (const [user, at] of Object.entries(players)) if (at < before) localStorage.removeItem(playerKey(key, user));
    }
}

function writeKeyForUnit(unit) {
    return unit.kind === "db" ? "db:" + unit.db : unit.kind + ":" + unit.name;
}

function writeKeyForId(id) {
    if (id.startsWith("db:")) {
        const parsed = parseUnitId(id);
        return parsed ? "db:" + parsed.db : null;
    }
    return id;
}

function recentWriteEntry(writes, key, now) {
    if (!key) return null;
    const entry = writes[key];
    return entry && typeof entry.at === "number" && now - entry.at < WRITES_TTL ? entry : null;
}

function getUnitTime(unitTimes, id) {
    if (!unitTimes) return null;
    const value = unitTimes instanceof Map ? unitTimes.get(id) : (Object.hasOwn(unitTimes, id) ? unitTimes[id] : undefined);
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function inScope(id, scope) {
    if (scope === "full") return true;
    if (scope === "quick") return !id.startsWith("db:");
    if (scope && typeof scope === "object" && typeof scope.db === "string") {
        if (!id.startsWith("db:")) return false;
        const parsed = parseUnitId(id);
        return parsed?.kind === "db" && parsed.db === scope.db;
    }
    return false;
}

function unitStubFromId(id) {
    const parsed = parseUnitId(id);
    if (!parsed) return null;
    if (parsed.kind === "db") {
        return { id, kind: "db", db: parsed.db, store: parsed.store, group: parsed.group, name: parsed.db };
    }
    return { id, kind: parsed.kind, name: parsed.key };
}

function guessGameFromId(id, matcher) {
    if (!matcher) return null;
    const stub = unitStubFromId(id);
    return stub ? guessGame(stub, matcher) : null;
}

// Compares the current saves with what was seen last time. New, changed, or deleted pieces get
// their exact change time, the site address, and (when known) the game that wrote them.
// `options` may be a boolean (true = "full", false = "quick") or
// `{ scope?: "full" | "quick" | { db: string }, unitTimes?: Map<string, number> | Record<string, number>, detectedAt?: number, capturedSeq?: number, matcher?: Function, unreadable?: (db: string) => boolean }`.
export async function recordChanges(data, attribute, options = true) {
    const opts = typeof options === "boolean"
        ? { scope: options ? "full" : "quick" }
        : (options && typeof options === "object" ? options : { scope: "full" });
    const scope = opts.scope ?? "full";
    const unitTimes = opts.unitTimes ?? null;
    const detectedAt = typeof opts.detectedAt === "number" && Number.isFinite(opts.detectedAt) && opts.detectedAt > 0
        ? opts.detectedAt : null;
    const capturedSeq = typeof opts.capturedSeq === "number" ? opts.capturedSeq : undefined;
    const matcher = opts.matcher ?? cachedMatcher;
    const unreadable = opts.unreadable ?? (() => false);

    const rawUnits = listUnits(data);
    const units = scope && typeof scope === "object" && typeof scope.db === "string"
        ? rawUnits.filter(unit => unit.kind === "db" && unit.db === scope.db)
        : rawUnits;
    const source = currentSource();
    const label = source.site;
    const changed = [];
    let aborted = false;

    await withLock(() => {
        const state = readState();
        if (capturedSeq !== undefined && (state.writeSeq ?? 0) !== capturedSeq) {
            aborted = true;
            return;
        }
        const now = Date.now();
        const fallbackAt = detectedAt ?? now;
        const writes = readWrites();
        const firstRun = !state.baselineAt;
        let dirty = false;
        let latestLiveAt = 0;

        for (const unit of units) {
            const seen = state.units[unit.id];
            if (seen?.hash === unit.hash) continue;

            const explicitAt = getUnitTime(unitTimes, unit.id);
            const recent = recentWriteEntry(writes, writeKeyForUnit(unit), now);
            const recentFresh = recent && recent.at > (seen?.at ?? 0) ? recent : null;
            const isLive = explicitAt !== null || Boolean(recentFresh);
            const unitAt = explicitAt !== null
                ? explicitAt
                : recentFresh
                    ? recentFresh.at
                    : firstRun ? 0 : fallbackAt;

            const recentGame = recent?.game ?? null;
            const game = (firstRun && !isLive)
                ? null
                : attribute ? attribute(unit, recentGame) : recentGame;

            state.units[unit.id] = { hash: unit.hash, at: unitAt, src: label, from: "here" };
            if (game !== null && state.owners[unit.id]?.how !== "manual") {
                if (state.owners[unit.id]?.game !== game) state.ownersDirty = true;
                state.owners[unit.id] = { game, how: "seen", at: unitAt || now };
            }
            if (unitAt > latestLiveAt) latestLiveAt = unitAt;
            changed.push({ unit, game, at: unitAt, user: recentFresh?.user });
            dirty = true;
        }

        // Only forget units within the scanned scope.
        const present = new Set(units.map(unit => unit.id));
        for (const id of Object.keys(state.units)) {
            if (present.has(id) || !inScope(id, scope)) continue;
            const db = id.startsWith("db:") ? parseUnitId(id)?.db : undefined;
            // An older version tracked databases that no longer count as saves. Nothing changed on this device, so that is no
            // change to record. The entry stays: an old page, or a rollback, that didn't find it would date the database
            // now and let an old save here replace a newer one in the account.
            if (db !== undefined && (unreadable(db) || !isGameDatabase(db))) continue;
            const prev = state.units[id];
            delete state.units[id];
            dirty = true;

            const explicitAt = getUnitTime(unitTimes, id);
            if (firstRun && !(prev?.at > 0) && explicitAt === null) continue;

            const recent = recentWriteEntry(writes, writeKeyForId(id), now);
            const recentFresh = recent && recent.at > (prev?.at ?? 0) ? recent : null;
            const delAt = explicitAt !== null
                ? explicitAt
                : recentFresh
                    ? recentFresh.at
                    : fallbackAt;

            let game = state.owners[id]?.game ?? null;
            if (game === null) {
                const stub = unitStubFromId(id);
                const recentGame = recent?.game ?? null;
                game = (attribute && stub ? attribute(stub, recentGame) : recentGame)
                    ?? guessGameFromId(id, matcher);
            }
            const eventGame = game ?? UNSORTED;
            state.gameEvents ??= {};
            if (!state.gameEvents[eventGame] || delAt >= state.gameEvents[eventGame].at) {
                state.gameEvents[eventGame] = { at: delAt, src: label, from: "here" };
            }
            if (delAt > latestLiveAt) latestLiveAt = delAt;
            changed.push({ id, unit: null, game, at: delAt, deleted: true, user: recentFresh?.user });
        }

        if (scope === "full" && !state.baselineAt) {
            state.baselineAt = now;
            dirty = true;
        }
        if (latestLiveAt > 0) {
            armUploadDue(state, latestLiveAt);
            dirty = true;
        }

        const played = new Map();
        for (const item of changed) {
            if (item.user) played.set(item.game ?? item.id ?? item.unit.id, item);
            if (item.game !== null) addLog(state, item.game, `Changed while playing on ${label}`, item.at || now);
        }
        for (const [key, item] of played) notePlayer([key], item.user, item.at);
        // Log once per game per minute, not once per key.
        for (const game of Object.keys(state.log)) {
            const list = state.log[game];
            if (list.length > 1 && list[0].text === list[1].text && Math.abs(list[0].at - list[1].at) < 60_000) list.splice(1, 1);
        }
        if (dirty) writeState(state);
    });

    if (!aborted && changed.length) emitSavesChanged({ reason: "record", changed });
    return changed;
}

// ---------- Account ----------

// The account this page was opened for.
function pageAccount() {
    const name = document.querySelector('meta[name="webgfa-user"]')?.content;
    return name && name !== "guest" ? name : null;
}

// Who plays on this page when nobody is known to be signed in. A copy kept for offline play names nobody, and people often
// play on after signing out, so then it is whoever signed in here last.
export function lastPlayer() {
    return pageAccount() ?? readState().signedIn?.user ?? null;
}

let userPromise;
export function currentUser(refresh = false) {
    if (window.WebGFA?.getUser) {
        return window.WebGFA.getUser(refresh).then(user => typeof user === "string" && user !== "guest" ? user : null);
    }
    if (!refresh && !userPromise) {
        const meta = document.querySelector('meta[name="webgfa-user"]')?.content;
        if (typeof meta === "string" && meta.length > 0) {
            userPromise = Promise.resolve(meta !== "guest" ? meta : null);
            return userPromise;
        }
    }
    if (refresh) userPromise = undefined;
    userPromise ??= fetch(new URL("/api/get-user", home).href).then(response => response.ok ? response.json() : null)
        .then(data => typeof data?.user === "string" && data.user !== "guest" ? data.user : null).catch(() => null);
    return userPromise;
}

// The account this page was opened for, once someone else turned out to be signed in. It stops syncing until a reload.
let replacedUser = null;
export const isReplaced = user => user === replacedUser;

// Answers with the server's time (`now`) also get `ahead`, how far this device's clock runs ahead of it. Measured from
// when the request started, so a slow connection never makes a correct clock look fast.
async function api(path, payload) {
    const startedAt = Date.now();
    const response = await fetch(new URL(path, home).href, payload === undefined ? { cache: "no-store" } : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    let data = null;
    try { data = await response.json(); } catch { /* not JSON */ }
    if (!response.ok) {
        const error = new Error(data?.error || (response.status === 413 ? "That's too big to upload." : "The server didn't accept that. Try again."));
        error.status = response.status;
        error.data = data;
        if (data?.otherAccount) replacedUser = payload.user;
        throw error;
    }
    if (typeof data?.now === "number") data.ahead = Math.max(0, startedAt - data.now);
    return data;
}

export function accountOverview() {
    return api("/api/saves");
}

// A page can outlive the login it was opened with. `account` is an accountOverview() answer.
function assertAccount(account, user) {
    if (!account.user || account.user === "guest" || account.user === user) return;
    replacedUser = user;
    throw new Error("A different account is signed in now. Reload the page and try again.");
}

export async function downloadAccount(games, user) {
    if (!games.length) return {};
    return (await api("/api/saves/download", { games, user })).games;
}

// Puts account copies on this device. `count` is how many loaded, `text` says what didn't.
export async function loadCopies(games, user) {
    const copies = await downloadAccount(games, user);
    const { failed, text } = await eachGame(Object.entries(copies), "load", (game, { data, source, updatedAt }) =>
        applyGame(game, data, { from: "account", source, updatedAt, label: "loading your account copy" }, user));
    const empty = games.filter(game => !Object.hasOwn(copies, game));
    const problems = [empty.length && noProgress(empty), text].filter(Boolean).join(" ");
    return { failed, count: games.length - empty.length - failed.length, text: problems };
}

// The server's limit for one game (GAME_SAVE_LIMIT in src/saves.ts), in UTF-8 bytes.
const GAME_SAVE_LIMIT = 10 * 1024 * 1024;

// Uploads games. `entries` = [{ game, data, updatedAt, force, baseHash }]. Returns the server's verdicts.
// `baseHash` is the synced hash the caller compared this data with. `readAt` is when it started reading the data.
export async function uploadGames(entries, user, readAt) {
    if (!entries.length) return {};
    const state = readState();
    const synced = state.synced[user] ?? {};
    const payload = entries.map(entry => ({
        game: entry.game, data: entry.data, updatedAt: entry.updatedAt || 0,
        baseHash: entry.baseHash ?? synced[entry.game] ?? "", force: Boolean(entry.force),
    }));
    const results = {};
    // Keep each request comfortably under the server's size limit.
    const batches = [];
    let batch = [];
    let size = 0;
    const encoder = new TextEncoder();
    for (const entry of payload) {
        const entrySize = encoder.encode(JSON.stringify(entry.data)).length;
        if (entrySize > GAME_SAVE_LIMIT) {
            results[entry.game] = { status: "too-large", size: entrySize };
            continue;
        }
        if (batch.length && size + entrySize > 8 * 1024 * 1024) {
            batches.push(batch);
            batch = [];
            size = 0;
        }
        batch.push(entry);
        size += entrySize;
    }
    if (batch.length) batches.push(batch);
    let failure = null;
    for (const part of batches) {
        try {
            const response = await api("/api/saves/upload", { games: part, source: currentSource(), user });
            Object.assign(results, response.results);
        } catch (error) {
            if (error.status !== 413) {
                failure = error;
                break;
            }
            // One game being too big must not hold back the others in its request.
            if (part.length > 1) batches.push(...part.map(entry => [entry]));
            else results[part[0].game] = { status: "too-large" };
        }
    }
    // Record what the server accepted even when a later request failed.
    await updateState(next => {
        for (const [game, result] of Object.entries(results)) {
            if (result.status === "saved" || result.status === "same") {
                markSynced(next, user, { [game]: result.hash }, readAt);
                if (result.status === "saved") addLog(next, game, `Uploaded to your account from ${currentSource().site}`);
            }
        }
    });
    if (failure) throw failure;
    return results;
}

// Returns { deleted, kept }. `kept` lists games the server didn't delete because a copy wouldn't fit. Games that were
// already gone are in neither.
export async function deleteFromAccount(games, user) {
    const { deleted, kept = [] } = await api("/api/saves/delete", { games, user });
    await updateState(state => {
        for (const game of deleted) {
            delete state.synced[user]?.[game];
            addLog(state, game, "Deleted from your account (a copy was kept as a save state)");
        }
    });
    return { deleted, kept };
}

// The server compares `now` with its own clock to work out when each choice was really made.
function sendOwners(owners, user) {
    return api("/api/saves/owners", { owners, now: Date.now(), user });
}

export async function pushOwners(user) {
    const state = readState();
    const result = await sendOwners(state.owners, user);
    await updateState(next => {
        // An owner that changed during the request still has to be sent.
        next.ownersDirty = Object.entries(next.owners).some(([id, { game }]) => state.owners[id]?.game !== game);
        acceptOwners(next.owners, state.owners, result);
    });
    return user;
}

// `account` is an accountOverview() answer.
export async function pullOwners(account) {
    let changed = false;
    await updateState(state => {
        changed = mergeOwners(state.owners, account.owners, account);
        // Another device claimed a piece this one wrote later. The account has to hear that again.
        state.ownersDirty ||= Object.entries(account.owners ?? {}).some(([id, value]) => {
            const own = state.owners[id];
            return own && value && own.game !== value.game && (own.how !== value.how || own.at - (account.ahead ?? 0) > value.at);
        });
    });
    return changed;
}

// ---------- Save states ----------

const localStates = {
    open() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open("webgfa-save-states", 1);
            request.onupgradeneeded = () => request.result.createObjectStore("states", { keyPath: "id", autoIncrement: true });
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    },
    async run(mode, work) {
        const database = await this.open();
        try {
            return await new Promise((resolve, reject) => {
                const transaction = database.transaction("states", mode);
                const result = work(transaction.objectStore("states"));
                transaction.oncomplete = () => resolve(result.result ?? result);
                // Chromium only aborts when the disk space runs out, without an error event.
                transaction.onabort = () => reject(transaction.error?.name === "QuotaExceededError"
                    ? new Error("This browser is out of storage space for game saves.")
                    : transaction.error ?? new Error("Couldn't use the save states in this browser."));
            });
        } finally {
            database.close();
        }
    },
    async list() {
        const all = await this.run("readonly", store => store.getAll());
        return all.map(({ data, ...rest }) => ({ ...rest, size: dataSize(data) })).sort((a, b) => b.createdAt - a.createdAt);
    },
    get(id) { return this.run("readonly", store => store.get(id)); },
    async add(entry) {
        const id = await this.run("readwrite", store => store.add(entry));
        // Keep the newest 5 automatic snapshots per game.
        const all = (await this.list()).filter(state => state.game === entry.game && state.auto);
        for (const old of all.slice(5)) await this.remove(old.id);
        return id;
    },
    async rename(id, name) {
        const entry = await this.get(id);
        if (entry) await this.run("readwrite", store => store.put({ ...entry, name, auto: false }));
    },
    remove(id) { return this.run("readwrite", store => store.delete(id)); },
};

// States kept in this browser are listed for everyone. Their ids get a prefix, because the account counts from 1 too.
const LOCAL_ID = "local:";
const localId = id => typeof id === "string" && id.startsWith(LOCAL_ID) ? Number(id.slice(LOCAL_ID.length)) : null;

export async function listStates(user, account = null) {
    const overview = user ? account ?? await accountOverview() : null;
    if (overview) assertAccount(overview, user);
    const states = overview?.states ?? [];
    const local = await localStates.list().catch(() => []);
    return [...states, ...local.map(state => ({ ...state, id: LOCAL_ID + state.id, local: true }))]
        .sort((a, b) => b.createdAt - a.createdAt);
}

// A copy that may be another player's stays in this browser, where they can find it, instead of going into this account.
export async function createState({ user, game, name, data, auto = false, fromAccount = false }) {
    if (user && !fromAccount && needsPlayerMatcher(readState())) await loadMatcher();
    if (user && (fromAccount || !mayBeAnothers(readState(), user, game, data))) {
        const result = await api("/api/saves/states", {
            action: "create", game, name, auto, source: currentSource(), user,
            ...(fromAccount ? { from: "account" } : { data }),
        });
        if (!result?.id) throw new Error("Your account has no room for a backup. Free some space and try again.");
        return result;
    }
    if (isEmptyData(data)) throw new Error("There's no save to snapshot.");
    return { local: true, id: LOCAL_ID + await localStates.add({ game, name, data, auto, createdAt: Date.now(), source: currentSource(), hash: hashData(data) }) };
}

export async function getState(user, id) {
    if (localId(id) !== null) return localStates.get(localId(id));
    return api(`/api/saves/state?id=${encodeURIComponent(id)}`);
}

export async function renameState(user, id, name) {
    if (localId(id) !== null) return localStates.rename(localId(id), name);
    return api("/api/saves/states", { action: "rename", id, name, user });
}

export async function deleteStates(user, ids) {
    const remote = ids.filter(id => localId(id) === null);
    for (const id of ids) if (localId(id) !== null) await localStates.remove(localId(id));
    if (remote.length) return api("/api/saves/states", { action: "delete", ids: remote, user });
}

export function defaultStateName(date = new Date()) {
    return "Save from " + date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// ---------- Changing this device's copy of a game ----------

// An IDBFS mount such as /idbfs may belong to several games. Keep it while any other game uses it.
function exclusiveData(groups, game) {
    const mine = groups.get(game) ?? emptyData();
    const shared = new Set(listUnits(mine).filter(unit => unit.shared).map(unit => unit.id));
    if (!shared.size) return mine;
    const keep = new Set();
    for (const [other, data] of groups) {
        if (other === game) continue;
        for (const unit of listUnits(data)) if (shared.has(unit.id)) keep.add(unit.id);
    }
    return omitUnits(mine, keep);
}

// Replaces one game's saves on this device. The old copy is kept as an automatic save state first.
// `meta` = { from: "account" | "file" | "state", source, updatedAt, label }. Without `user` that state stays in this browser.
export async function applyGame(game, incoming, meta, user) {
    const clean = cleanData(incoming);
    if (isEmptyData(clean)) throw new Error("That copy has no game progress in it, so nothing was changed.");
    const initialState = readState();
    const { data: initialCurrent, unreadable } = await captureAll();
    await assertComplete(game, initialState, unreadable);
    const initialGroups = await groupLocal(initialCurrent, initialState);
    const initialMine = initialGroups.get(game) ?? emptyData();
    const initialHash = hashData(initialMine);
    if (!isEmptyData(initialMine) && initialHash !== hashData(clean)) {
        try {
            await createState({ user, game, name: `Before ${meta.label ?? "loading another copy"}`, data: initialMine, auto: true });
        } catch (error) {
            console.warn("Couldn't keep a backup snapshot", error);
            throw new Error("Couldn't keep a backup of this device's copy first, so nothing was changed. " + (error.message ?? ""));
        }
    }
    const matcher = await loadMatcher();
    // Offline, only the page still knows who opened it.
    const player = user ?? await currentUser() ?? lastPlayer();
    await withLock(async () => {
        const state = readState();
        const { data: current, unreadable: nowUnreadable } = await captureAgain(clean, initialMine);
        await assertComplete(game, state, nowUnreadable);
        const groups = groupData(current, ownerOf(state, matcher));
        if (hashData(groups.get(game) ?? emptyData()) !== initialHash) {
            throw new Error("This game's save changed during the backup. Close the game and try again.");
        }
        const mine = exclusiveData(groups, game);
        const incomingIds = new Set(listUnits(clean).map(unit => unit.id));
        const stale = omitUnits(mine, incomingIds);
        await runSuppressed(async () => {
            state.writeSeq = (state.writeSeq ?? 0) + 1;
            writeState(state);
            let applied = false;
            try {
                await writeData(clean, mine, stale);
                applied = true;
            } finally {
                const next = readState();
                next.writeSeq = (next.writeSeq ?? 0) + 1;
                if (applied) {
                    const now = Date.now();
                    for (const unit of listUnits(clean)) {
                        next.units[unit.id] = {
                            hash: unit.hash,
                            at: meta.from === "account" ? (meta.updatedAt || now) : now,
                            src: meta.source?.site || null,
                            from: meta.from,
                        };
                        // Unsorted pieces stay open to being sorted later by playing.
                        if (game === UNSORTED) {
                            if (next.owners[unit.id]?.how !== "manual") delete next.owners[unit.id];
                        } else if (next.owners[unit.id]?.game !== game) {
                            next.owners[unit.id] = { game, how: "seen", at: now };
                            next.ownersDirty = true;
                        }
                    }
                    for (const unit of listUnits(stale)) delete next.units[unit.id];
                    if (next.gameEvents) delete next.gameEvents[game];
                    if (player) {
                        next.holders[game] = { user: player, at: now };
                        forgetPlayers(next, [game]);
                        // Their account doesn't have this copy yet.
                        if (meta.from !== "account") notePlayer([game], player, now);
                    }
                    if (meta.from === "account" && user) markSynced(next, user, { [game]: hashData(clean) });
                    else if (meta.from !== "account") armUploadDue(next, now);
                    next.baselineAt ||= now;
                    const label = meta.from === "account" ? "Loaded from your account"
                        : meta.from === "file" ? "Loaded from a file" : `Restored ${meta.label?.replace(/^restoring /, "") ?? "a save state"}`;
                    addLog(next, game, label, now);
                }
                writeState(next);
            }
        });
    });
    emitSavesChanged({ reason: "apply", game });
}

export async function removeGameFromDevice(game, user) {
    const { data: initialCurrent, unreadable } = await captureAll();
    await assertComplete(game, readState(), unreadable);
    const initialMine = (await groupLocal(initialCurrent)).get(game);
    if (!initialMine || isEmptyData(initialMine)) return;
    await createState({ user, game, name: "Before deleting from this device", data: initialMine, auto: true });
    const matcher = await loadMatcher();
    // A guest can be anyone, so nobody is named. Without an answer from the server, asked twice, it is the page's account.
    const ask = () => window.WebGFA?.getUser?.() ?? currentUser();
    const answer = user ?? await ask() ?? await ask();
    const player = answer === "guest" ? null : answer ?? pageAccount();
    await withLock(async () => {
        const state = readState();
        const { data: current, unreadable: nowUnreadable } = await captureAgain(initialMine);
        await assertComplete(game, state, nowUnreadable);
        const mine = exclusiveData(groupData(current, ownerOf(state, matcher)), game);
        if (!mine || isEmptyData(mine)) return;
        await runSuppressed(async () => {
            state.writeSeq = (state.writeSeq ?? 0) + 1;
            writeState(state);
            let removed = false;
            try {
                await removeData(mine);
                removed = true;
            } finally {
                const next = readState();
                next.writeSeq = (next.writeSeq ?? 0) + 1;
                if (removed) {
                    const now = Date.now();
                    for (const unit of listUnits(mine)) delete next.units[unit.id];
                    if (next.gameEvents) delete next.gameEvents[game];
                    next.holders[game] = { user: null, deletedBy: player, at: now };
                    forgetPlayers(next, [game]);
                    addLog(next, game, "Deleted from this device (a copy was kept as a save state)", now);
                }
                writeState(next);
            }
        });
    });
    emitSavesChanged({ reason: "remove", game });
}

// ---------- Files ----------

export function buildExport(entries) {
    return {
        format: "webgfa-saves", version: 2, exportedAt: new Date().toISOString(), source: currentSource(),
        games: Object.fromEntries(entries.map(entry => [entry.game, {
            data: entry.data, updatedAt: entry.updatedAt || null, source: entry.source ?? null,
        }])),
    };
}

// Reads an export file. Also accepts the old single-backup format and splits it by game.
export async function readExport(text) {
    let value;
    try {
        value = JSON.parse(text);
    } catch {
        throw new Error("That file isn't a WebGFA save file.");
    }
    if (value?.format === "webgfa-saves" && value.games && typeof value.games === "object") {
        const games = new Map();
        for (const [game, entry] of Object.entries(value.games)) {
            const data = cleanData(entry?.data);
            if (!isEmptyData(data)) games.set(game, { data, updatedAt: Number(entry.updatedAt) || 0, source: entry.source ?? null });
        }
        return games;
    }
    const data = cleanData(value?.data ?? value);
    if (isEmptyData(data)) throw new Error("That file has no game saves in it.");
    const matcher = await loadMatcher();
    const groups = groupData(data, unit => guessGame(unit, matcher) ?? UNSORTED);
    const updatedAt = Date.parse(value?.savedAt ?? value?.data?.savedAt) || 0;
    return new Map([...groups].map(([game, part]) => [game, { data: part, updatedAt, source: { site: "Old backup file", device: "" } }]));
}

// ---------- Comparing this device with the account ----------

// For each game: what this device has, what the account has, and what to do.
//  same        both copies match
//  upload      only this device changed since the last sync, or this device was changed more recently
//  download    only the account changed since the last sync, or the account was changed more recently
//  conflict    both changed at the same time, or an untracked copy has unknown change time
//  local-only  the account has no copy
//  account-only this device has no copy
export function compareGame({ local, account, base }) {
    if (local && account) {
        if (local.hash === account.hash) return "same";
        if (base === account.hash) return "upload";
        if (base === local.hash) return "download";
        if (local.updatedAt > 0 && account.updatedAt > 0) {
            if (local.updatedAt > account.updatedAt) return "upload";
            if (account.updatedAt > local.updatedAt) return "download";
        }
        return "conflict";
    }
    if (local) return "local-only";
    if (account) return "account-only";
    return "none";
}

// The pieces tracked here so far, and those a page noted writing just before it closed.
export const knownPieces = () => [...new Set([...Object.keys(readState().units), ...Object.keys(readWrites())])];

// Remembers the hashes this account and this browser agree on, and that the copies here are this account's. `readAt` is
// when the copies were read. A slow upload can end after someone else played or synced the game.
export function markSynced(state, user, hashes, readAt = Date.now()) {
    Object.assign(state.synced[user] ??= {}, hashes);
    for (const game of Object.keys(hashes)) if (!(state.holders[game]?.at > readAt)) state.holders[game] = { user, at: readAt };
    forgetPlayers(state, Object.keys(hashes), readAt);
}

// Moves what this browser remembers about an account to its new name.
function renameUser(state, from, to) {
    state.synced[to] = { ...state.synced[from], ...state.synced[to] };
    if (state.linked[from]) state.linked[to] ??= state.linked[from];
    delete state.synced[from];
    delete state.linked[from];
    for (const holder of Object.values(state.holders)) {
        if (holder.user === from) holder.user = to;
        if (holder.deletedBy === from) holder.deletedBy = to;
    }
    // A game left open keeps noting the old name.
    for (const name of Object.keys(state.renamed)) if (state.renamed[name] === from) state.renamed[name] = to;
    state.renamed[from] = to;
    delete state.renamed[to];
    // Every key is three letters for the kind of question, then the name.
    for (const key of Object.keys(state.answered)) {
        if (!key.startsWith(from + ":", 4)) continue;
        state.answered[key.slice(0, 4) + to + key.slice(4 + from.length)] = state.answered[key];
        delete state.answered[key];
    }
}

// Remembers who synced here last. When someone else signs in, the pieces already here may be another player's: sync asks
// before it uploads a game that has one (mayBeAnothers). Older versions kept no name.
// `id` stays the same when an account is renamed, so it tells a new name from another player. Only the account knows it.
// `before` lists the pieces already here. A game page passes the ones from when it opened, without its own first saves.
export const noteUser = (user, { id, before } = {}) => updateState(state => {
    // Someone else had this name before, and their account was renamed or deleted since. What they left here isn't this one's.
    const earlier = id && Object.keys(state.names).find(key => key !== id && state.names[key] === user);
    if (earlier) {
        const name = state.names[earlier] = "#" + earlier;
        retireName(state, user, name);
        if (state.signedIn?.user === user) state.signedIn.user = name;
        for (const [key, players] of Object.entries(readPlayers())) {
            if (players[user] === undefined) continue;
            notePlayer([key], name, players[user]);
            localStorage.removeItem(playerKey(key, user));
        }
    }
    const last = state.signedIn?.user ?? (state.synced[user] ? user : Object.keys(state.synced)[0] ?? user);
    if (last !== user) {
        const previous = state.signedIn?.before ?? [];
        // A game nobody else had saves of here, or that they deleted and started over, is still theirs when they left before
        // it was uploaded.
        const gameOf = notedGame(state);
        const found = new Set(previous.map(gameOf));
        for (const game of new Set(Object.keys(readPlayers()).map(gameOf))) {
            const players = playersOf(state, game);
            const holder = state.holders[game];
            const free = holder ? holder.user === null && holder.deletedBy === last : !found.has(game);
            if (free && players.length === 1 && players[0] === last) state.holders[game] = { user: last, at: Date.now() };
        }
        state.signedIn = { user, last, previous, before: before ?? Object.keys(state.units) };
        state.ownersDirty = true;
        armUploadDue(state);
    }
    // Older versions didn't keep who signed in. With more than one account here, what was never uploaded can be anyone's.
    const shared = Object.keys(state.synced).some(name => name !== user);
    const signedIn = state.signedIn ??= { user, before: shared ? before ?? Object.keys(state.units) : [] };
    const oldName = id && state.names[id] !== user ? state.names[id] : undefined;
    if (id) {
        state.names[id] = user;
        delete state.renamed[user];
    }
    if (oldName) {
        renameUser(state, oldName, user);
        // Not another player after all, so only what was here before the old name still counts.
        if (signedIn.last === oldName) signedIn.before = signedIn.previous ?? [];
    }
    return { signedIn, oldName, earlier: earlier && state.names[earlier], names: state.names };
});

function retireName(state, user, name) {
    renameUser(state, user, name);
    delete state.renamed[user];
}

// True when the copy here may be another player's: someone else played it since the last sync, or it is someone else's
// and not the very copy this account synced too. When nobody is known to have it, a piece from before this account signed
// in counts. A deleted game starts over, which someone with a copy in their account only knows if they deleted it.
export function mayBeAnothers(state, user, game, data) {
    if (playersOf(state, game).some(name => name !== user)) return true;
    const mine = state.synced[user]?.[game];
    const holder = state.holders[game]?.user;
    if (holder === null) return mine !== undefined && state.holders[game].deletedBy !== user;
    if (holder) return holder !== user && (mine === undefined || state.synced[holder]?.[game] !== mine);
    // Older versions kept no holder. If someone else synced this game here, only the very copy this account synced is safe.
    if (Object.entries(state.synced).some(([name, games]) => name !== user && games[game] !== undefined)) return hashData(data) !== mine;
    if (mine !== undefined) return false;
    const before = state.signedIn?.before ?? [];
    return listUnits(data).some(unit => !unit.shared && (before.includes(unit.id) || before.includes(writeKeyForUnit(unit))));
}

// `incomplete` lists games whose data here is only partly readable. Never upload those.
export async function snapshotOverview(user, { record = true, attribute = null } = {}) {
    for (let attempt = 0; ; attempt++) {
        const initialState = readState();
        const capturedSeq = initialState.writeSeq ?? 0;
        const readAt = Date.now();
        const { data, unreadable } = await captureAll();
        // A page that just changed a save takes a moment to say who played (checkPlayed in save-sync.js).
        if (user) await new Promise(done => setTimeout(done, 150));
        if (record) {
            const hasUnowned = listUnits(data).some(unit => !initialState.owners[unit.id])
                || Object.keys(initialState.units ?? {}).some(id => !initialState.owners[id])
                || needsPlayerMatcher(initialState);
            const matcher = hasUnowned ? await loadMatcher().catch(() => null) : null;
            await recordChanges(data, attribute, { scope: "full", capturedSeq, matcher, unreadable });
        }
        const state = readState();
        // The hashes synced before the capture. Later ones may describe a copy another tab uploaded since then.
        state.synced = initialState.synced;
        const account = user ? await accountOverview() : null;
        if (account) assertAccount(account, user);
        if (account?.owners) await pullOwners(account);
        const latest = readState();
        if ((latest.writeSeq ?? 0) !== capturedSeq) {
            // Another tab loaded or deleted a save meanwhile, so this capture is out of date.
            if (attempt < 2) continue;
            throw new Error("Your saves changed while they were being checked. Try again.");
        }
        state.owners = latest.owners;
        state.signedIn = latest.signedIn;
        if (account) {
            const { signedIn, oldName, earlier, names } = await noteUser(user, { id: account.id });
            state.signedIn = signedIn;
            state.names = names;
            if (earlier) retireName(state, user, earlier);
            if (oldName) renameUser(state, oldName, user);
        }
        state.ownersDirty = readState().ownersDirty;
        const groups = await groupLocal(data, state);
        return { state, data, groups, account, readAt, incomplete: await incompleteGames(state, unreadable) };
    }
}

export { mergeData, pickUnits };
