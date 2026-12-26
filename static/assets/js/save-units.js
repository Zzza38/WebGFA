// Pure helpers for splitting browser save data into per-game pieces.
// Shared by the browser (save-sync.js, the Save Data Manager) and the server (src/saves.ts),
// so it must not touch the DOM.
//
// Save data shape (same as the old whole-account backup):
//   { localStorage: { key: value }, cookies: { key: value }, databases: [IndexedDB dump] }
// A "unit" is the smallest piece we attribute to a game: one localStorage key, one cookie,
// or one group of IndexedDB records (a whole object store, or one save folder inside an
// Emscripten/Unity file system store, where many games share a single database).

const siteKeys = new Set([
    "username", "hasEmail", "premCount", "loggedIn", "nameAB", "icoAB", "webgfa-recent-openings",
]);

// Scramjet, behind the app tools (Spotify, TikTok, ...), keeps each proxied website's localStorage here as
// "<host>@<key>" and its databases as "<origin>@<name>". Those hold app sign-ins, which sync encrypted on their own
// (static/assets/js/app-logins.js), so game saves must never copy them in plain text.
const proxiedStorageKey = /^([a-z0-9-]+\.)+[a-z]{2,}(:\d+)?@/i;
const proxiedDatabase = /^https?:\/\/[^/@]+@/i;
// EmulatorJS keeps downloaded cartridges, cores and BIOS files here, up to hundreds of MB. Its "states" database and
// the /data/saves folder are the real saves. EM_PRELOAD_CACHE is where Emscripten keeps downloaded game files (400 MB
// for Doom 3).
const emulatorDownloads = /^(?:ejs-(?:roms|system|bios)|EmulatorJS-(?:roms|core|bios)|EM_PRELOAD_CACHE)$/i;

export function isGameStorageKey(key) {
    // Ad scripts and storage feature tests write these on every page; they aren't progress.
    return typeof key === "string" && !siteKeys.has(key) && !/^webgpt-|^webgfa[-.]|^google_|^goog_|^__storage_test__$|^_?ga_/i.test(key)
        && !key.startsWith("gameLinks-") && !key.startsWith("cus-") && !proxiedStorageKey.test(key);
}

export function isGameCookie(key, value) {
    // Analytics and Cloudflare cookies change on every visit and aren't game progress.
    return key !== "uid" && !/^(?:_ga|_gid|_gat|_gcl|_fbp|__utm|__cf|cf_|_cf)/i.test(key) && /^[!#$%&'*+\-.^_`|~\w]+$/.test(key) && typeof value === "string" && !/[;\r\n]/.test(value);
}

export function isGameDatabase(name) {
    // UnityCache stores downloaded builds. Unity player saves live in IDBFS. "$scramjet" and bare-mux's database
    // belong to the Scramjet proxy behind the Spotify and TikTok tools: proxy settings, not game progress, and a
    // restore into them fails because their stores are created by Scramjet, not by the backup.
    return typeof name === "string" && name !== "UnityCache" && !/^webgfa|^webgpt|^\$scramjet|^bare-?mux/i.test(name)
        && !proxiedDatabase.test(name) && !emulatorDownloads.test(name);
}

/** True for a save sent by a page from before emulator downloads were left out. */
export function holdsEmulatorDownloads(input) {
    return Array.isArray(input?.databases) && input.databases.some(database => emulatorDownloads.test(database?.name));
}

export function emptyData() {
    return { localStorage: {}, cookies: {}, databases: [] };
}

function stringMap(value, keep) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([key, entry]) => typeof entry === "string" && keep(key, entry)));
}

function validEncoded(value) {
    return value && typeof value === "object" && Array.isArray(value.nodes) && Object.hasOwn(value, "root");
}

// Lenient cleanup of untrusted save data. Drops anything that isn't a game save.
export function cleanData(input) {
    if (typeof input === "string") {
        try { input = JSON.parse(input); } catch { input = null; }
    }
    const databases = [];
    const seen = new Set();
    for (const database of Array.isArray(input?.databases) ? input.databases : []) {
        if (!database || !isGameDatabase(database.name) || seen.has(database.name)) continue;
        if (!Number.isSafeInteger(database.version) || database.version < 1 || !Array.isArray(database.stores)) continue;
        seen.add(database.name);
        const storeNames = new Set();
        const stores = [];
        for (const store of database.stores) {
            if (!store || typeof store.name !== "string" || storeNames.has(store.name) || !Array.isArray(store.records)) continue;
            storeNames.add(store.name);
            stores.push({
                name: store.name,
                keyPath: store.keyPath ?? null,
                autoIncrement: Boolean(store.autoIncrement),
                indexes: Array.isArray(store.indexes) ? store.indexes.filter(index => index && typeof index.name === "string") : [],
                records: store.records.filter(record => validEncoded(record?.key) && validEncoded(record?.value))
                    .map(({ key, value }) => ({ key, value })),
            });
        }
        databases.push({ name: database.name, version: database.version, stores });
    }
    return {
        localStorage: stringMap(input?.localStorage, isGameStorageKey),
        cookies: stringMap(input?.cookies, isGameCookie),
        databases,
    };
}

export function isEmptyData(data) {
    return !data || (!Object.keys(data.localStorage ?? {}).length && !Object.keys(data.cookies ?? {}).length
        && !(data.databases ?? []).some(database => database.stores.some(store => store.records.length)));
}

// Stable JSON so the same save always hashes the same on every device.
export function stableStringify(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

// 32-bit multiply, same results as Math.imul. Some games replace Math.imul (Poly Track swaps in one that throws), and
// save sync runs inside their pages, so the hash can't depend on the global.
function imul(a, b) {
    const al = a & 0xffff, bl = b & 0xffff;
    return (al * bl + ((((a >>> 16) & 0xffff) * bl + al * ((b >>> 16) & 0xffff)) << 16 >>> 0)) | 0;
}

// cyrb53: small, fast, good enough to notice changes. Not for security.
export function hashString(text) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        h1 = imul(h1 ^ ch, 2654435761);
        h2 = imul(h2 ^ ch, 1597334677);
    }
    h1 = imul(h1 ^ (h1 >>> 16), 2246822507) ^ imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = imul(h2 ^ (h2 >>> 16), 2246822507) ^ imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function canonicalData(data) {
    const databases = [...(data.databases ?? [])].map(database => ({
        name: database.name,
        stores: [...database.stores].filter(store => store.records.length).map(store => ({
            name: store.name,
            records: store.records.map(record => stableStringify(record)).sort(),
        })).sort((a, b) => a.name < b.name ? -1 : 1),
    })).filter(database => database.stores.length).sort((a, b) => a.name < b.name ? -1 : 1);
    return stableStringify({ localStorage: data.localStorage ?? {}, cookies: data.cookies ?? {}, databases });
}

export function hashData(data) {
    return isEmptyData(data) ? "" : hashString(canonicalData(data));
}

export function dataSize(data) {
    return isEmptyData(data) ? 0 : JSON.stringify(data).length;
}

function recordGroup(record) {
    const key = record.key?.root;
    if (typeof key !== "string" || !key.startsWith("/")) return "*";
    const parts = key.split("/").filter(Boolean);
    return "/" + parts.slice(0, 2).join("/");
}

export function unitId(kind, ...parts) {
    return kind === "db" ? "db:" + JSON.stringify(parts) : `${kind}:${parts[0]}`;
}

export function parseUnitId(id) {
    if (id.startsWith("ls:")) return { kind: "ls", key: id.slice(3) };
    if (id.startsWith("ck:")) return { kind: "ck", key: id.slice(3) };
    if (id.startsWith("db:")) {
        try {
            const [db, store, group] = JSON.parse(id.slice(3));
            return { kind: "db", db, store, group };
        } catch { /* fall through */ }
    }
    return null;
}

// Lists every unit in the data with a hash and size.
export function listUnits(data) {
    const units = [];
    for (const [key, value] of Object.entries(data.localStorage ?? {})) {
        units.push({ id: unitId("ls", key), kind: "ls", name: key, size: key.length + value.length, hash: hashString(value) });
    }
    for (const [key, value] of Object.entries(data.cookies ?? {})) {
        units.push({ id: unitId("ck", key), kind: "ck", name: key, size: key.length + value.length, hash: hashString(value) });
    }
    for (const database of data.databases ?? []) {
        for (const store of database.stores) {
            const groups = new Map();
            for (const record of store.records) {
                const group = recordGroup(record);
                if (!groups.has(group)) groups.set(group, []);
                groups.get(group).push(stableStringify(record));
            }
            for (const [group, records] of groups) {
                const text = records.sort().join("\n");
                units.push({
                    id: unitId("db", database.name, store.name, group), kind: "db",
                    db: database.name, store: store.name, group, name: database.name,
                    records: records.length, size: text.length, hash: hashString(text),
                });
            }
        }
    }
    // A bare mount folder like "/idbfs" sits above every game's own save folder.
    // It holds no progress, so it follows whichever games use that store.
    const mounts = new Set(units.map(mountId));
    for (const unit of units) {
        if (unit.kind !== "db" || unit.group === "*" || unit.group.split("/").length !== 2) continue;
        unit.shared = mounts.has(unit.id);
    }
    return units;
}

// The unit id of the mount folder above a save folder: "/idbfs" for "/idbfs/game". Null for anything else.
function mountId(unit) {
    const parts = unit.kind === "db" ? unit.group.split("/") : [];
    return parts.length === 3 ? unitId("db", unit.db, unit.store, "/" + parts[1]) : null;
}

// Returns only the parts of the data that belong to the given unit ids.
export function pickUnits(data, ids) {
    const wanted = ids instanceof Set ? ids : new Set(ids);
    const result = emptyData();
    for (const [key, value] of Object.entries(data.localStorage ?? {})) {
        if (wanted.has(unitId("ls", key))) result.localStorage[key] = value;
    }
    for (const [key, value] of Object.entries(data.cookies ?? {})) {
        if (wanted.has(unitId("ck", key))) result.cookies[key] = value;
    }
    for (const database of data.databases ?? []) {
        const stores = [];
        for (const store of database.stores) {
            const records = store.records.filter(record => wanted.has(unitId("db", database.name, store.name, recordGroup(record))));
            if (records.length) stores.push({ ...store, records });
        }
        if (stores.length) result.databases.push({ ...database, stores });
    }
    return result;
}

// Everything except the given units.
export function omitUnits(data, ids) {
    const unwanted = ids instanceof Set ? ids : new Set(ids);
    return pickUnits(data, listUnits(data).filter(unit => !unwanted.has(unit.id)).map(unit => unit.id));
}

// Combines two saves. Where both have the same item, `extra` wins.
export function mergeData(base, extra) {
    const result = {
        localStorage: { ...base.localStorage, ...extra.localStorage },
        cookies: { ...base.cookies, ...extra.cookies },
        databases: (base.databases ?? []).map(database => ({ ...database, stores: database.stores.map(store => ({ ...store, records: [...store.records] })) })),
    };
    for (const database of extra.databases ?? []) {
        let target = result.databases.find(entry => entry.name === database.name);
        if (!target) {
            result.databases.push({ ...database, stores: database.stores.map(store => ({ ...store, records: [...store.records] })) });
            continue;
        }
        target.version = Math.max(target.version, database.version);
        for (const store of database.stores) {
            const existing = target.stores.find(entry => entry.name === store.name);
            if (!existing) {
                target.stores.push({ ...store, records: [...store.records] });
                continue;
            }
            const replaced = new Set(store.records.map(record => stableStringify(record.key)));
            existing.records = existing.records.filter(record => !replaced.has(stableStringify(record.key))).concat(store.records);
        }
    }
    return result;
}

// Splits data into { game: data } using ownerOf(unit) -> game name or "" for unsorted.
export function groupData(data, ownerOf) {
    // Unit id -> the games it goes to. A shared mount folder goes to every game with a save folder in it.
    const owners = new Map();
    const groups = new Map();
    for (const unit of listUnits(data)) {
        if (unit.shared) continue;
        const game = ownerOf(unit) || "";
        owners.set(unit.id, new Set([game]));
        if (!groups.has(game)) groups.set(game, emptyData());
        const mount = mountId(unit);
        if (!mount) continue;
        if (!owners.has(mount)) owners.set(mount, new Set());
        owners.get(mount).add(game);
    }
    // One pass over the data. Picking each game's units on its own would read everything once per game.
    for (const [key, value] of Object.entries(data.localStorage ?? {})) {
        for (const game of owners.get(unitId("ls", key))) groups.get(game).localStorage[key] = value;
    }
    for (const [key, value] of Object.entries(data.cookies ?? {})) {
        for (const game of owners.get(unitId("ck", key))) groups.get(game).cookies[key] = value;
    }
    for (const database of data.databases ?? []) {
        const copies = new Map();
        for (const store of database.stores) {
            const parts = new Map();
            for (const record of store.records) {
                for (const game of owners.get(unitId("db", database.name, store.name, recordGroup(record)))) {
                    if (!parts.has(game)) parts.set(game, []);
                    parts.get(game).push(record);
                }
            }
            for (const [game, records] of parts) {
                if (!copies.has(game)) {
                    copies.set(game, { ...database, stores: [] });
                    groups.get(game).databases.push(copies.get(game));
                }
                copies.get(game).stores.push({ ...store, records });
            }
        }
    }
    return groups;
}

// ---------- Guessing which game a save belongs to ----------

const genericWords = new Set([
    "games", "game", "flash", "downloaded", "bundle-files", "standalone", "recovered-gn", "recovered-lfg",
    "vendor-gn", "vendor-weblfg", "index.html", "go.html", "play", "html5", "webgl", "build", "public",
    "files", "data", "save", "saves", "local", "storage", "player", "unity", "emulator", "settings",
]);

function squash(text) {
    const name = String(text).toLowerCase().replace(/\*\*[^*]*\*\*/g, "");
    // Every "(" before the last ")" has an end, so the pattern never searches the rest of a long name for nothing.
    const end = name.lastIndexOf(")") + 1;
    return (name.slice(0, end).replace(/\([^)]*\)/g, "") + name.slice(end)).replace(/[^a-z0-9]/g, "");
}

function candidates(name, url) {
    const words = new Set([squash(name)]);
    try {
        const parsed = new URL(url, "https://webgfa.local");
        for (const segment of parsed.pathname.split("/")) {
            const lower = decodeURIComponent(segment).toLowerCase();
            if (lower && !genericWords.has(lower) && !/^[0-9a-f]{12,}$/.test(lower) && !/\.html?$/.test(lower) && !/^\d+$/.test(lower)) {
                words.add(squash(lower));
            }
        }
        for (const value of parsed.searchParams.values()) {
            if (!/^\d+$/.test(value)) words.add(squash(value));
        }
    } catch { /* bad URL: the name still counts */ }
    return [...words].filter(word => word.length >= 4 && !genericWords.has(word));
}

// Builds a matcher from the catalog ({ name: url }). The matcher returns the game whose name
// or folder appears in a save's key or database name, or null. Longest match wins.
export function buildMatcher(catalog) {
    const words = [];
    for (const [name, url] of Object.entries(catalog ?? {})) {
        for (const word of candidates(name, url)) words.push([word, name]);
    }
    words.sort((a, b) => b[0].length - a[0].length);
    const cache = new Map();
    return text => {
        const key = squash(text);
        if (key.length < 4) return null;
        if (cache.has(key)) return cache.get(key);
        let found = null;
        for (const [word, name] of words) {
            if (word.length > key.length) continue;
            if (word.length >= 5 ? key.includes(word) : key.startsWith(word)) {
                found = name;
                break;
            }
        }
        if (cache.size > 5000) cache.clear();
        cache.set(key, found);
        return found;
    };
}

export function guessGame(unit, matcher) {
    if (!matcher) return null;
    if (unit.kind === "db") {
        const fromGroup = unit.group !== "*" ? matcher(unit.group) : null;
        return fromGroup ?? matcher(unit.db) ?? matcher(unit.store);
    }
    return matcher(unit.name);
}

// Plain-language name for a unit.
export function describeUnit(unit) {
    if (unit.kind === "ls") return `Saved setting "${unit.name}"`;
    if (unit.kind === "ck") return `Cookie "${unit.name}"`;
    const files = unit.records === 1 ? "1 file" : `${unit.records} files`;
    const folder = unit.group === "*" ? "" : unit.group.split("/").filter(Boolean).pop();
    return folder && folder !== unit.db.replace(/^\//, "")
        ? `Save files "${unit.db}" › ${folder} (${files})`
        : `Save files "${unit.db}" (${files})`;
}
