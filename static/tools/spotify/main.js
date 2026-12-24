// Spotify supplies the track lists and the server finds each song on YouTube Music. A song's audio is fetched
// from the server once, then lives in Cache Storage, so replays and saved playlists work without the server.
const $ = id => document.getElementById(id);
const CACHE_NAME = "webgfa-spotify-v1";
const INDEX_KEY = "/spotify-cache/index.json";
const PREFS_KEY = "webgfa-spotify-player";
const canCache = "caches" in window;
const audio = $("audio");

let library = { tracks: {}, collections: {} };
const inFlight = new Map();
const artMemo = new Map();
let shownCollection = null;
let offlineJob = null;
// Songs saved in parallel by "Save for offline". Matches MAX_JOBS_PER_USER in src/spotify.ts.
const SAVE_AT_ONCE = 4;
let lastQuery = "";

const player = {
    context: { name: "", tracks: [] },
    order: [],
    pos: -1,
    upNext: [],
    current: null,
    fromQueue: false,
    token: 0,
    failed: 0, // songs of the list that failed in a row
    shuffle: false,
    repeat: "off",
    sourceUrl: null,
    seeking: false,
};

// ---------- Helpers ----------

function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = value;
        else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? "" : value);
    }
    node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
    return node;
}

function svg(path) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    node.setAttribute("viewBox", "0 0 24 24");
    node.setAttribute("aria-hidden", "true");
    node.innerHTML = path;
    return node;
}

const ICON_ADD = '<path d="M12 5v14M5 12h14"/>';
const ICON_REMOVE = '<path d="M5 7h14M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/>';
const ICON_CLOSE = '<path d="M6 6l12 12M18 6L6 18"/>';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "";
    const s = Math.floor(seconds % 60), m = Math.floor(seconds / 60) % 60, h = Math.floor(seconds / 3600);
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function formatSize(bytes) {
    if (!bytes) return "";
    if (bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

async function api(url, options = {}) {
    const res = await fetch(url, { credentials: "same-origin", ...options });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const error = new Error(data.error || `The server answered ${res.status}.`);
        error.status = res.status;
        throw error;
    }
    return data;
}

function setStatus(node, text, tone) {
    node.textContent = text;
    if (tone) node.dataset.tone = tone;
    else delete node.dataset.tone;
}

const looksLikeLink = text => /^(https?:\/\/)?(open\.spotify\.com|play\.spotify\.com|spotify\.link|spotify\.app\.link)\//i.test(text) || /^spotify:/i.test(text);
const artists = track => (track.artists ?? []).join(", ");

function readPrefs() {
    try { return JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}"); } catch { return {}; }
}

function writePrefs() {
    try {
        localStorage.setItem(PREFS_KEY, JSON.stringify({ shuffle: player.shuffle, repeat: player.repeat, volume: audio.volume }));
    } catch { /* private mode */ }
}

// ---------- Saved songs (Cache Storage) ----------

const audioKey = videoId => `/spotify-cache/audio/${videoId}.m4a`;
const openCache = () => caches.open(CACHE_NAME);
const isSaved = track => Boolean(library.tracks[track.key]?.size);

async function readIndex(cache) {
    const res = await cache.match(INDEX_KEY);
    const data = await res?.json().catch(() => null);
    return { tracks: data?.tracks ?? {}, collections: data?.collections ?? {} };
}

async function loadLibrary() {
    if (!canCache) return;
    try { library = await readIndex(await openCache()); } catch { library = { tracks: {}, collections: {} }; }
}

// Other tabs save to the same index. So every change to the library goes through edit(), and a save repeats this tab's
// changes on the index as it is by then.
const edits = new Set();
function edit(change) {
    change(library);
    if (canCache) edits.add(change);
}

async function writeIndex() {
    const cache = await openCache();
    const index = await readIndex(cache);
    const saving = [...edits];
    saving.forEach(change => change(index));
    await cache.put(INDEX_KEY, new Response(JSON.stringify(index), { headers: { "Content-Type": "application/json" } }));
    saving.forEach(change => edits.delete(change));
    edits.forEach(change => change(index));
    library = index;
}

// One at a time across tabs, or within this one where the browser has no locks.
let lastTurn = Promise.resolve();
const inTurn = task => navigator.locks ? navigator.locks.request(CACHE_NAME, task) : lastTurn = lastTurn.then(task, task);

let saveTimer = null;
async function saveLibrary() {
    if (!canCache) return false;
    clearTimeout(saveTimer);
    saveTimer = null;
    try { await inTurn(writeIndex); return true; } catch { return false; /* storage full; the files are still there */ }
}

function saveLibrarySoon() {
    if (!saveTimer) saveTimer = setTimeout(saveLibrary, 2000);
}

// Images come through the server's proxy. Saved ones are read from Cache Storage so they show up offline too.
async function artFor(url) {
    if (!url) return "";
    if (!canCache) return url;
    if (artMemo.has(url)) return artMemo.get(url) ?? url;
    try {
        const res = await (await openCache()).match(url);
        if (res) {
            const blobUrl = URL.createObjectURL(await res.blob());
            artMemo.set(url, blobUrl);
            return blobUrl;
        }
    } catch { /* fall through */ }
    return url;
}

function setArt(img, url) {
    if (!url) { img.removeAttribute("src"); return; }
    artFor(url).then(src => { img.src = src; });
}

async function keepArt(cache, url) {
    if (!url) return;
    try {
        if (await cache.match(url)) return;
        const res = await fetch(url, { credentials: "same-origin" });
        if (res.ok) await cache.put(url, res);
    } catch { /* the network copy still works */ }
}

function artInUse(url) {
    return Object.values(library.tracks).some(entry => entry.track.art === url) ||
        Object.values(library.collections).some(entry => entry.art === url);
}

async function forgetArt(cache, url) {
    if (!url || artInUse(url)) return;
    await cache.delete(url);
    const memo = artMemo.get(url);
    if (memo) URL.revokeObjectURL(memo);
    artMemo.delete(url);
}

async function cachedAudio(videoId) {
    if (!canCache || !videoId) return null;
    try { return (await (await openCache()).match(audioKey(videoId))) ?? null; } catch { return null; }
}

// Gets a song onto this device (or into memory where Cache Storage is missing). Returns the audio as a Blob.
function ensureAudio(track, onProgress = () => {}) {
    if (inFlight.has(track.key)) {
        const pending = inFlight.get(track.key);
        pending.listeners.add(onProgress);
        return pending.promise;
    }
    const listeners = new Set([onProgress]);
    const report = (text, fraction) => listeners.forEach(fn => fn(text, fraction));
    const promise = fetchAudio(track, report).finally(() => inFlight.delete(track.key));
    inFlight.set(track.key, { promise, listeners });
    return promise;
}

// Spotify songs always go to the server by their Spotify ID. The video a saved one was matched to can be out of date.
const songId = track => track.spotifyId ? { spotifyId: track.spotifyId } : { videoId: track.videoId };

async function fetchAudio(track, report) {
    const known = library.tracks[track.key]?.videoId ?? songId(track).videoId;
    const hit = await cachedAudio(known);
    if (hit) {
        const blob = await hit.blob();
        // It was saved as another song: a playlist and a search can both have the same video.
        if (!library.tracks[track.key]) await keepAudio(track, known, blob);
        return blob;
    }
    const { videoId, blob } = await fetchFromServer(track, report);
    await keepAudio(track, videoId, blob);
    return blob;
}

async function fetchFromServer(track, report = () => {}) {
    report("Finding the song…", 0);
    const body = songId(track);
    let job;
    for (let tries = 0; ; tries++) {
        try {
            job = await api("/api/spotify/prepare", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
            break;
        } catch (error) {
            if (error.status !== 429 || tries > 60) throw error;
            report("Waiting for the server…", 0);
            await sleep(2500);
        }
    }
    // The server may have matched this song to one that's already saved under another name.
    const shared = await cachedAudio(job.videoId);
    if (shared) return { videoId: job.videoId, blob: await shared.blob() };
    while (job.state !== "ready") {
        if (job.state === "error") throw new Error(job.error || "The server couldn't get this song.");
        report(job.state === "queued" ? "Waiting for the server…" : job.state === "converting" ? "Almost there…"
            : `Server is fetching the song · ${Math.round(job.progress * 100)}%`, job.progress * 0.7);
        await sleep(700);
        try {
            job = await api(`/api/spotify/prepare/${job.videoId}`);
        } catch (error) {
            // A different server process answered and doesn't know this job yet. Asking again joins or restarts it.
            if (error.status !== 404) throw error;
            job = await api("/api/spotify/prepare", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ videoId: job.videoId }) });
        }
    }

    const res = await fetch(job.url, { credentials: "same-origin" });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "The server lost the song. Play it again.");
    const total = Number(res.headers.get("Content-Length")) || job.size || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        report(`Downloading to this device · ${total ? Math.round((received / total) * 100) : 0}%`, 0.7 + (total ? (received / total) * 0.3 : 0));
    }
    return { videoId: job.videoId, blob: new Blob(chunks, { type: "audio/mp4" }) };
}

// True once the song and the index that lists it are both stored.
async function keepAudio(track, videoId, blob) {
    if (!canCache) return false;
    try {
        const cache = await openCache();
        if (!await cachedAudio(videoId)) await cache.put(audioKey(videoId), new Response(blob, { headers: { "Content-Type": "audio/mp4" } }));
        await keepArt(cache, track.art);
        const saved = await remember(track, videoId, blob.size);
        navigator.storage?.persist?.().catch(() => {});
        return saved;
    } catch (error) {
        console.warn("Couldn't save song", error);
        return false;
    }
}

async function remember(track, videoId, size) {
    const now = Date.now();
    edit(({ tracks }) => {
        const old = tracks[track.key];
        tracks[track.key] = { track: { ...track, videoId }, videoId, size, savedAt: old?.savedAt ?? now, playedAt: old?.playedAt ?? 0 };
    });
    const saved = await saveLibrary();
    renderLibrarySoon();
    return saved;
}

// A song saved earlier may have been matched to the wrong YouTube video by older matching.
// When a saved Spotify song plays, ask the server once which video it matches now, and swap it if that changed.
// The saved copy stays until the new one is on this device.
const checkedMatches = new Set();
async function checkMatch(track) {
    const entry = library.tracks[track.key];
    if (!track.spotifyId || !entry || checkedMatches.has(track.key)) return;
    checkedMatches.add(track.key);
    let videoId, found;
    try { ({ videoId } = await api(`/api/spotify/match/${track.spotifyId}`)); } catch { return; }
    if (!videoId || videoId === entry.videoId) return;
    try {
        found = await fetchFromServer(track);
    } catch {
        checkedMatches.delete(track.key); // the next play tries again
        return;
    }
    await saveLibrary(); // picks up what other tabs saved or removed
    if (found.videoId === entry.videoId || library.tracks[track.key]?.videoId !== entry.videoId) return;
    if (!await keepAudio(track, found.videoId, found.blob)) return; // no room for it
    await removeUnused(entry);
    if (player.current?.key === track.key && !audio.paused) playTrack(track);
}

// Deletes the files of a song that was removed or replaced, unless another saved song has the same ones.
async function removeUnused({ videoId, track }) {
    const cache = await openCache();
    if (!Object.values(library.tracks).some(other => other.videoId === videoId)) await cache.delete(audioKey(videoId));
    await forgetArt(cache, track.art);
}

// Save the library before and after this. The first save picks up what other tabs saved, which can still need the files.
async function removeTrack(key) {
    const entry = library.tracks[key];
    if (!entry || !canCache) return;
    edit(({ tracks }) => { delete tracks[key]; });
    await removeUnused(entry);
}

// ---------- Rendering track lists ----------

function trackRow(track, index, { onPlay, numbered = true, removable = false } = {}) {
    const img = el("img", { alt: "", loading: "lazy" });
    setArt(img, track.art);
    const saved = isSaved(track);
    const row = el("li", { class: "sp-row", "data-key": track.key, "aria-current": player.current?.key === track.key ? "true" : undefined },
        numbered ? el("span", { class: "sp-row__num", text: String(index + 1) }) : el("span", { class: "sp-row__num" }),
        el("div", { class: "sp-cover" }, img),
        el("button", { class: "sp-row__main", type: "button", onclick: onPlay, "aria-label": `Play ${track.title} by ${artists(track)}` },
            el("span", { class: "sp-row__title", text: track.title }),
            el("span", { class: "sp-row__artist" },
                saved ? el("span", { class: "sp-saved", title: "Saved on this device" }) : null,
                track.explicit ? el("span", { class: "sp-explicit", title: "Explicit", text: "E" }) : null,
                artists(track))),
        el("span", { class: "sp-row__album", text: track.album ?? "" }),
        el("span", { class: "sp-row__time", text: formatTime(track.duration) }),
        el("span", { class: "sp-row__tools" },
            el("button", { class: "sp-icon sp-icon--sm", type: "button", title: "Add to queue", "aria-label": `Add ${track.title} to queue`, onclick: event => { event.stopPropagation(); addToQueue(track); } }, svg(ICON_ADD)),
            removable || saved ? el("button", {
                class: "sp-icon sp-icon--sm", type: "button", title: "Remove from this device", "aria-label": `Remove ${track.title} from this device`, hidden: !saved,
                onclick: async event => {
                    event.stopPropagation();
                    await saveLibrary();
                    await removeTrack(track.key);
                    await saveLibrary();
                    refreshViews();
                },
            }, svg(ICON_REMOVE)) : null));
    row.addEventListener("click", event => { if (event.target === row || !event.target.closest("button")) onPlay(); });
    return row;
}

// Rebuilding a list removes the button someone reached with the keyboard. Focus goes to the same button of the same song
// again, or to the song that took its place.
function replaceRows(list, nodes) {
    const button = list.querySelector("button:focus-visible");
    const row = button?.closest(".sp-row");
    const index = [...list.querySelectorAll(".sp-row")].indexOf(row);
    const place = row && [...row.querySelectorAll("button")].indexOf(button);
    list.replaceChildren(...nodes);
    if (!row) return;
    const rows = [...list.querySelectorAll(".sp-row")];
    const isSame = other => other?.dataset.key === row.dataset.key;
    const same = isSame(rows[index]) ? rows[index] : rows.find(isSame);
    const next = same?.querySelectorAll("button")[place] ?? (same ?? rows[index] ?? rows.at(-1))?.querySelector("button");
    next?.focus({ preventScroll: true });
}

function renderTracks(list, tracks, context) {
    replaceRows(list, tracks.map((track, index) => trackRow(track, index, { onPlay: () => playContext(context, index) })));
}

function markCurrent() {
    for (const row of document.querySelectorAll(".sp-row[data-key]")) {
        if (player.current?.key === row.dataset.key) row.setAttribute("aria-current", "true");
        else row.removeAttribute("aria-current");
    }
}

// ---------- Search and links ----------

async function runSearch(query, { push = true } = {}) {
    lastQuery = query;
    $("search").value = query;
    if (push) history.pushState({}, "", `?q=${encodeURIComponent(query)}`);
    $("collection").hidden = true;
    shownCollection = null;
    setStatus($("status"), "Searching…");
    try {
        const { tracks, source } = await api(`/api/spotify/search?q=${encodeURIComponent(query)}`);
        if (lastQuery !== query) return;
        setStatus($("status"), "");
        $("results-section").hidden = false;
        $("results-title").textContent = tracks.length ? "Songs" : "No songs found";
        $("results-source").textContent = source === "spotify" ? "From Spotify" : "From YouTube Music";
        const context = { name: `Search: ${query}`, tracks };
        renderTracks($("results"), tracks, context);
    } catch (error) {
        if (lastQuery === query) setStatus($("status"), error.message, "error");
    }
}

async function openLink(link, { push = true } = {}) {
    lastQuery = link;
    $("search").value = link;
    if (push) history.pushState({}, "", `?link=${encodeURIComponent(link)}`);
    $("results-section").hidden = true;
    setStatus($("status"), "Loading from Spotify…");
    try {
        const collection = await api(`/api/spotify/link?url=${encodeURIComponent(link)}`);
        if (lastQuery !== link) return;
        setStatus($("status"), "");
        showCollection(collection);
    } catch (error) {
        if (lastQuery !== link) return;
        // Offline, a saved playlist can still open from this device.
        const saved = Object.values(library.collections).find(entry => link.includes(entry.id));
        if (saved) { setStatus($("status"), "Couldn't reach Spotify, so this is the copy saved on this device."); showCollection(saved); }
        else setStatus($("status"), error.message, "error");
    }
}

const collectionKey = collection => `${collection.type}:${collection.id}`;

function showCollection(collection) {
    shownCollection = collection;
    $("collection").hidden = false;
    $("collection-type").textContent = collection.type === "artist" ? "Artist · top tracks" : collection.type;
    $("collection-name").textContent = collection.name;
    setArt($("collection-art"), collection.art);
    const length = collection.tracks.reduce((sum, track) => sum + (track.duration ?? 0), 0);
    const shown = collection.tracks.length;
    const note = collection.truncated ? ` (Spotify only shares the first ${shown}${collection.total > shown ? ` of ${collection.total}` : ""})` : "";
    $("collection-meta").textContent = [collection.subtitle, `${collection.tracks.length} song${collection.tracks.length === 1 ? "" : "s"}${note}`, length ? formatTime(length) : ""].filter(Boolean).join(" · ");
    document.title = `${collection.name} · WebGFA`;
    renderCollection();
    $("collection").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderCollection() {
    const collection = shownCollection;
    if (!collection) return;
    const context = { name: collection.name, tracks: collection.tracks, key: collectionKey(collection) };
    renderTracks($("collection-tracks"), collection.tracks, context);
    const savedCount = collection.tracks.filter(isSaved).length;
    const kept = library.collections[collectionKey(collection)];
    const busy = offlineJob?.key === collectionKey(collection);
    $("collection-save").textContent = busy ? "Stop saving" : savedCount === collection.tracks.length && collection.tracks.length ? "Saved for offline" : "Save for offline";
    const waiting = Boolean(offlineJob) && !busy;
    if (saveProblem?.key === collectionKey(collection) && savedCount === collection.tracks.length) saveProblem = null;
    const problem = saveProblem?.key === collectionKey(collection) ? saveProblem : null;
    const missing = problem?.failed.filter(track => !isSaved(track)).length;
    $("collection-save").disabled = !canCache || waiting || (!busy && savedCount === collection.tracks.length && Boolean(kept));
    $("collection-remove").hidden = !kept && !savedCount;
    if (!busy) $("collection-progress").textContent = [
        savedCount ? `${savedCount} of ${collection.tracks.length} songs on this device` : "",
        waiting && savedCount < collection.tracks.length ? "Another playlist is saving right now" : "",
        missing ? `${missing} couldn't be found on YouTube` : "",
        problem?.full ? "The browser may be out of space" : "",
    ].filter(Boolean).join(" · ");
}

// What went wrong the last time a playlist was saved. renderCollection() shows it until every song is on this device.
let saveProblem = null;

async function saveCollection(collection) {
    const key = collectionKey(collection);
    if (offlineJob) {
        if (offlineJob.key === key) offlineJob.stop = true;
        return;
    }
    const job = { key, stop: false, full: false, removed: false };
    offlineJob = job;
    saveProblem = null;
    const entry = {
        type: collection.type, id: collection.id, name: collection.name, subtitle: collection.subtitle, art: collection.art,
        tracks: collection.tracks, total: collection.total, truncated: collection.truncated, savedAt: Date.now(),
    };
    edit(({ collections }) => { collections[key] = entry; });
    if (canCache) await keepArt(await openCache(), collection.art);
    await saveLibrary();
    renderCollection();
    renderLibrary();
    const failed = [];
    let done = 0;
    let nextIndex = 0;
    const todo = collection.tracks.filter(track => !isSaved(track));
    const showProgress = () => {
        if (shownCollection && collectionKey(shownCollection) === key) {
            $("collection-progress").textContent = `Saving ${todo.length} songs · ${done} done`;
        }
    };
    showProgress();
    // Most of each song's time is YouTube making the server wait before the audio link works, so
    // several songs at once finish far sooner than one at a time. The server allows this many per person.
    const saveNext = async () => {
        while (!job.stop && nextIndex < todo.length) {
            const track = todo[nextIndex++];
            try {
                await ensureAudio(track);
                // It arrived but couldn't be kept, so the rest would be fetched for nothing too.
                if (!isSaved(track) && !job.stop) job.full = job.stop = true;
                // The playlist was removed while this song was on its way.
                if (job.removed && !neededSongs().has(track.key) && player.current?.key !== track.key) {
                    await saveLibrary();
                    await removeTrack(track.key);
                    await saveLibrary();
                }
            } catch (error) {
                failed.push(track);
                console.warn(`Couldn't save ${track.title}:`, error.message);
            }
            done++;
            showProgress();
        }
    };
    await Promise.all(Array.from({ length: Math.min(SAVE_AT_ONCE, todo.length) }, saveNext));
    offlineJob = null;
    if (failed.length || job.full) saveProblem = { key, failed, full: job.full };
    renderCollection();
    renderLibrary();
}

// The same confirmation dialog as the Save Data Manager's, instead of the browser's confirm().
function ask(title, detail, action) {
    const dialog = $("confirm");
    $("confirm-title").textContent = title;
    $("confirm-detail").textContent = detail;
    $("confirm-action").textContent = action;
    dialog.returnValue = "";
    dialog.showModal();
    return new Promise(resolve => dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true }));
}

const neededSongs = () => new Set(Object.values(library.collections).flatMap(entry => entry.tracks.map(track => track.key)));

async function removeCollection(collection) {
    const key = collectionKey(collection);
    if (!await ask(`Remove "${collection.name}"?`, "Its songs will be deleted from this device, except ones another saved playlist still uses.", "Remove download")) return;
    if (offlineJob?.key === key) offlineJob.stop = offlineJob.removed = true;
    await saveLibrary(); // picks up what other tabs saved
    if (saveProblem?.key === key) saveProblem = null;
    const art = library.collections[key]?.art;
    edit(({ collections }) => { delete collections[key]; });
    // Songs that another saved playlist still needs stay put.
    const stillNeeded = neededSongs();
    for (const track of collection.tracks) if (!stillNeeded.has(track.key)) await removeTrack(track.key);
    if (canCache) await forgetArt(await openCache(), art);
    await saveLibrary();
    refreshViews();
}

// ---------- Library ----------

let libraryTimer = null;
function renderLibrarySoon() {
    clearTimeout(libraryTimer);
    libraryTimer = setTimeout(refreshViews, 300);
}

function refreshViews() {
    renderLibrary();
    renderCollection();
    for (const row of document.querySelectorAll("#results .sp-row[data-key]")) {
        const entry = library.tracks[row.dataset.key];
        const dot = row.querySelector(".sp-saved");
        if (entry && !dot) row.querySelector(".sp-row__artist").prepend(el("span", { class: "sp-saved", title: "Saved on this device" }));
        if (!entry && dot) dot.remove();
    }
    renderQueue();
}

async function renderStorage() {
    const songs = Object.values(library.tracks);
    const ours = songs.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
    const estimate = await navigator.storage?.estimate?.().catch(() => null);
    $("storage").textContent = [
        songs.length ? `${songs.length} song${songs.length === 1 ? "" : "s"} · ${formatSize(ours)}` : "",
        estimate?.quota ? `browser allows about ${formatSize(estimate.quota)}` : "",
    ].filter(Boolean).join(" · ");
}

function renderLibrary() {
    const entries = Object.values(library.tracks).sort((a, b) => (b.playedAt || b.savedAt) - (a.playedAt || a.savedAt));
    const tracks = entries.map(entry => entry.track);
    const context = { name: "On this device", tracks };
    replaceRows($("library"), tracks.map((track, index) => trackRow(track, index, { onPlay: () => playContext(context, index), removable: true })));
    const collections = Object.values(library.collections).sort((a, b) => b.savedAt - a.savedAt);
    $("saved-collections").replaceChildren(...collections.map(entry => {
        const img = el("img", { alt: "", loading: "lazy" });
        setArt(img, entry.art);
        const saved = entry.tracks.filter(isSaved).length;
        return el("button", { class: "sp-card", type: "button", onclick: () => { history.pushState({}, "", `?link=${encodeURIComponent(`https://open.spotify.com/${entry.type}/${entry.id}`)}`); lastQuery = ""; setStatus($("status"), ""); $("results-section").hidden = true; showCollection(entry); } },
            el("div", { class: "sp-cover" }, img),
            el("span", { class: "sp-card__name", text: entry.name }),
            el("span", { class: "sp-card__meta", text: `${saved} of ${entry.tracks.length} saved` }));
    }));
    const empty = !entries.length && !collections.length;
    $("library-empty").hidden = !empty;
    $("library-empty").textContent = canCache
        ? "Nothing saved yet. Songs land here after you play them."
        : "This browser can't save songs on this page (it needs HTTPS), so every play downloads again.";
    $("clear").hidden = empty;
    renderStorage();
}

// ---------- Player ----------

function shuffled(list) {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function buildOrder(startIndex) {
    const all = player.context.tracks.map((_, i) => i);
    if (!player.shuffle) { player.order = all; player.pos = Math.max(0, startIndex); return; }
    const rest = shuffled(all.filter(i => i !== startIndex));
    player.order = startIndex >= 0 ? [startIndex, ...rest] : rest;
    player.pos = 0;
}

function playContext(context, index, { shuffle } = {}) {
    if (shuffle !== undefined) { player.shuffle = shuffle; syncModeButtons(); writePrefs(); }
    player.context = { name: context.name, tracks: [...context.tracks], key: context.key };
    buildOrder(shuffle && index < 0 ? -1 : index);
    if (player.shuffle && index < 0) player.pos = 0;
    playAt(player.pos);
}

function playAt(pos, { auto = false } = {}) {
    const track = player.context.tracks[player.order[pos]];
    if (!track) return;
    player.pos = pos;
    player.fromQueue = false;
    playTrack(track, { auto });
}

async function playTrack(track, { auto = false } = {}) {
    const token = ++player.token;
    if (!auto) player.failed = 0;
    player.current = track;
    $("bar").hidden = false;
    $("now-title").textContent = track.title;
    $("now-artist").textContent = artists(track);
    setArt($("now-art"), track.art);
    document.title = `${track.title} · ${artists(track)}`;
    setLoading(true);
    setStatus($("bar-status"), "");
    // Unload the last song too, or the play button would start it again under this one's title.
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (player.sourceUrl) URL.revokeObjectURL(player.sourceUrl);
    player.sourceUrl = null;
    markCurrent();
    renderQueue();
    updateMediaSession(track);
    try {
        const blob = await ensureAudio(track, (text, fraction) => {
            if (token === player.token) setStatus($("bar-status"), text);
            if (token === player.token) setFill($("seek"), fraction * 100);
        });
        if (token !== player.token) return;
        player.failed = 0;
        player.sourceUrl = URL.createObjectURL(blob);
        audio.src = player.sourceUrl;
        await audio.play().catch(() => {});
        setLoading(false);
        checkMatch(track);
        const saved = Boolean(library.tracks[track.key]);
        setStatus($("bar-status"), saved ? "" : canCache ? "Couldn't save this one. The browser may be out of space." : "");
        if (saved) {
            const playedAt = Date.now();
            edit(({ tracks }) => { if (tracks[track.key]) tracks[track.key].playedAt = playedAt; });
            saveLibrarySoon();
            renderLibrarySoon();
        }
        prefetchNext();
    } catch (error) {
        if (token !== player.token) return;
        setLoading(false);
        setStatus($("bar-status"), error.message, "error");
        // Keep a playlist going when one song can't be found, but not when none of them can.
        // Once the login ended, only the songs on this device still play.
        const loggedOut = error.status === 401;
        if (!player.fromQueue) player.failed++;
        if (player.failed >= player.order.length && !(loggedOut ? player.upNext.some(isSaved) : player.upNext.length)) return;
        if (auto || player.context.tracks.length > 1) setTimeout(() => {
            if (token !== player.token) return;
            if (loggedOut) nextSaved();
            else next({ auto: true, skipping: true });
        }, 1800);
    }
}

// Goes on to the next song that is on this device. Does nothing when there is none.
function nextSaved() {
    const queued = player.upNext.findIndex(isSaved);
    if (queued >= 0) {
        player.fromQueue = true;
        playTrack(player.upNext.splice(queued, 1)[0], { auto: true });
        return;
    }
    const saved = index => isSaved(player.context.tracks[index]);
    let pos = player.order.findIndex((index, at) => at > player.pos && saved(index));
    if (pos < 0 && player.repeat !== "off") pos = player.order.findIndex(saved);
    if (pos >= 0) playAt(pos, { auto: true });
}

function upcoming() {
    if (player.upNext.length) return player.upNext[0];
    if (player.pos + 1 < player.order.length) return player.context.tracks[player.order[player.pos + 1]];
    if (player.repeat === "all") return player.context.tracks[player.order[0]];
    return null;
}

// Ask the server to start on the next song so it's ready by the time this one ends.
async function prefetchNext() {
    const track = upcoming();
    if (!track || isSaved(track) || inFlight.has(track.key)) return;
    const body = songId(track);
    fetch("/api/spotify/prepare", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
}

function next({ auto = false, skipping = false } = {}) {
    if (auto && !skipping && player.repeat === "one" && player.current) {
        audio.currentTime = 0;
        audio.play().catch(() => {});
        return;
    }
    if (player.upNext.length) {
        player.fromQueue = true;
        playTrack(player.upNext.shift(), { auto });
        return;
    }
    if (player.pos + 1 < player.order.length) return playAt(player.pos + 1, { auto });
    if (player.repeat !== "off" && player.order.length) {
        if (player.shuffle) buildOrder(-1);
        return playAt(0, { auto });
    }
    if (auto) { audio.pause(); audio.currentTime = 0; setPlaying(false); }
}

function prev() {
    if (audio.currentTime > 3 || player.pos <= 0 && !player.fromQueue) {
        audio.currentTime = 0;
        return;
    }
    playAt(player.fromQueue ? player.pos : player.pos - 1);
}

function addToQueue(track) {
    player.upNext.push(track);
    if (!player.current) {
        player.context = { name: "Queue", tracks: [] };
        player.order = [];
        player.pos = -1;
        next();
    } else {
        setStatus($("bar-status"), `Added "${track.title}" to the queue.`);
        renderQueue();
        if (player.upNext.length === 1) prefetchNext();
    }
}

function resume() {
    if (player.sourceUrl) audio.play().catch(() => {});
    // Nothing is loaded after a song failed, so try it again.
    else if (player.current && $("icon-load").hidden) playTrack(player.current);
}

function togglePlay() {
    if (!player.current) return;
    if (audio.paused) resume();
    else audio.pause();
}

function setLoading(loading) {
    $("icon-load").hidden = !loading;
    if (loading) for (const id of ["icon-play", "icon-pause"]) $(id).toggleAttribute("hidden", true);
    else setPlaying(!audio.paused);
}

function setPlaying(playing) {
    if (!$("icon-load").hidden) return;
    // An <svg> has no `hidden` property, only the attribute.
    $("icon-play").toggleAttribute("hidden", playing);
    $("icon-pause").toggleAttribute("hidden", !playing);
    $("play").setAttribute("aria-label", playing ? "Pause" : "Play");
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
}

function setFill(input, percent) {
    input.style.setProperty("--fill", `${Math.max(0, Math.min(100, percent))}%`);
}

function syncModeButtons() {
    $("shuffle").setAttribute("aria-pressed", String(player.shuffle));
    $("repeat").dataset.mode = player.repeat;
    $("repeat").setAttribute("aria-label", `Repeat: ${player.repeat}`);
}

function updateMediaSession(track) {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title, artist: artists(track), album: track.album ?? player.context.name ?? "",
        artwork: track.art ? [{ src: new URL(track.art, location.href).href, sizes: "300x300" }] : [],
    });
}

function renderQueue() {
    if ($("queue-panel").hidden) return;
    const rows = [];
    if (player.current) {
        rows.push(el("h3", { class: "sp-section-title", text: "Now playing" }), queueRow(player.current, null));
    }
    if (player.upNext.length) {
        rows.push(el("h3", { class: "sp-section-title", text: "Next in queue" }));
        player.upNext.forEach((track, i) => rows.push(queueRow(track, () => { player.upNext.splice(i, 1); renderQueue(); }, () => {
            player.upNext.splice(i, 1);
            player.fromQueue = true;
            playTrack(track);
        })));
    }
    const later = player.order.slice(player.pos + 1, player.pos + 51);
    if (later.length) {
        rows.push(el("h3", { class: "sp-section-title", text: `Next from ${player.context.name}` }));
        later.forEach((index, offset) => rows.push(queueRow(player.context.tracks[index], null, () => playAt(player.pos + 1 + offset))));
    }
    if (!rows.length) rows.push(el("p", { class: "sp-muted", text: "Nothing queued. Use + on a song to add it." }));
    replaceRows($("queue-list"), rows);
}

function queueRow(track, onRemove, onPlay) {
    const img = el("img", { alt: "", loading: "lazy" });
    setArt(img, track.art);
    return el("div", { class: "sp-row", "data-key": track.key, "aria-current": track === player.current ? "true" : undefined },
        el("div", { class: "sp-cover" }, img),
        el("button", { class: "sp-row__main", type: "button", onclick: onPlay ?? (() => {}), "aria-label": `Play ${track.title}` },
            el("span", { class: "sp-row__title", text: track.title }),
            el("span", { class: "sp-row__artist", text: artists(track) })),
        onRemove ? el("button", { class: "sp-icon sp-icon--sm", type: "button", "aria-label": `Remove ${track.title} from the queue`, onclick: onRemove }, svg(ICON_CLOSE)) : el("span"));
}

// ---------- Wiring ----------

$("search-form").addEventListener("submit", event => {
    event.preventDefault();
    const text = $("search").value.trim();
    if (!text) return;
    if (looksLikeLink(text)) openLink(text);
    else runSearch(text);
});

$("collection-play").addEventListener("click", () => shownCollection?.tracks.length && playContext({ name: shownCollection.name, tracks: shownCollection.tracks, key: collectionKey(shownCollection) }, 0, { shuffle: false }));
$("collection-shuffle").addEventListener("click", () => shownCollection?.tracks.length && playContext({ name: shownCollection.name, tracks: shownCollection.tracks, key: collectionKey(shownCollection) }, -1, { shuffle: true }));
$("collection-save").addEventListener("click", () => shownCollection && saveCollection(shownCollection));
$("collection-remove").addEventListener("click", () => shownCollection && removeCollection(shownCollection));

$("clear").addEventListener("click", async () => {
    if (!await ask("Remove every saved song?", "Every song and playlist will be deleted from this device. They'll download again the next time you play them.", "Remove all")) return;
    if (offlineJob) offlineJob.stop = offlineJob.removed = true;
    await inTurn(() => caches.delete(CACHE_NAME));
    edits.clear();
    library = { tracks: {}, collections: {} };
    saveProblem = null;
    artMemo.forEach(url => url && URL.revokeObjectURL(url));
    artMemo.clear();
    refreshViews();
});

$("play").addEventListener("click", togglePlay);
$("next").addEventListener("click", () => next());
$("prev").addEventListener("click", prev);
$("shuffle").addEventListener("click", () => {
    player.shuffle = !player.shuffle;
    if (player.context.tracks.length) buildOrder(player.order[player.pos] ?? -1);
    syncModeButtons();
    writePrefs();
    renderQueue();
});
$("repeat").addEventListener("click", () => {
    player.repeat = { off: "all", all: "one", one: "off" }[player.repeat];
    syncModeButtons();
    writePrefs();
});
$("queue-toggle").addEventListener("click", () => {
    $("queue-panel").hidden = !$("queue-panel").hidden;
    $("queue-toggle").setAttribute("aria-pressed", String(!$("queue-panel").hidden));
    renderQueue();
});
$("queue-close").addEventListener("click", () => {
    $("queue-panel").hidden = true;
    $("queue-toggle").setAttribute("aria-pressed", "false");
});
$("queue-clear").addEventListener("click", () => { player.upNext = []; renderQueue(); });

$("seek").addEventListener("input", () => {
    player.seeking = true;
    setFill($("seek"), $("seek").value / 10);
    if (audio.duration) $("time-now").textContent = formatTime((audio.duration * $("seek").value) / 1000);
});
$("seek").addEventListener("change", () => {
    if (audio.duration) audio.currentTime = (audio.duration * $("seek").value) / 1000;
    player.seeking = false;
});
$("volume").addEventListener("input", () => {
    audio.volume = Number($("volume").value);
    setFill($("volume"), audio.volume * 100);
    writePrefs();
});

audio.addEventListener("play", () => setPlaying(true));
audio.addEventListener("playing", () => setPlaying(true));
audio.addEventListener("pause", () => setPlaying(false));
audio.addEventListener("ended", () => next({ auto: true }));
audio.addEventListener("timeupdate", () => {
    // Safari can deliver "play" while the loading spinner is still up, which setPlaying ignores,
    // leaving ▶ on a playing song. Fix the button from the real state on every tick.
    if ($("icon-load").hidden && $("icon-pause").hasAttribute("hidden") !== audio.paused) setPlaying(!audio.paused);
    if (player.seeking || !audio.duration) return;
    $("seek").value = String(Math.round((audio.currentTime / audio.duration) * 1000));
    setFill($("seek"), (audio.currentTime / audio.duration) * 100);
    $("time-now").textContent = formatTime(audio.currentTime);
    if ("mediaSession" in navigator && navigator.mediaSession.setPositionState) {
        try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: audio.currentTime, playbackRate: audio.playbackRate }); } catch { /* not ready */ }
    }
});
audio.addEventListener("loadedmetadata", () => { $("time-total").textContent = formatTime(audio.duration); });
audio.addEventListener("emptied", () => { $("time-now").textContent = "0:00"; $("time-total").textContent = formatTime(player.current?.duration); });

if ("mediaSession" in navigator) {
    const handlers = {
        play: resume,
        pause: () => audio.pause(),
        previoustrack: prev,
        nexttrack: () => next(),
        seekto: details => { audio.currentTime = details.seekTime; },
    };
    for (const [action, handler] of Object.entries(handlers)) {
        try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* unsupported action */ }
    }
}

document.addEventListener("keydown", event => {
    if (event.code !== "Space" || event.target.closest("input, textarea, select, button")) return;
    if (!player.current) return;
    event.preventDefault();
    togglePlay();
});

window.addEventListener("pagehide", () => { if (saveTimer) saveLibrary(); });

function routeFromUrl() {
    const params = new URLSearchParams(location.search);
    const query = params.get("q");
    const link = params.get("link");
    if (link && link !== lastQuery) openLink(link, { push: false });
    else if (query && query !== lastQuery) runSearch(query, { push: false });
    else if (!link && !query) {
        lastQuery = "";
        setStatus($("status"), "");
        $("results-section").hidden = true;
        $("collection").hidden = true;
        shownCollection = null;
        $("search").value = "";
    }
}
window.addEventListener("popstate", routeFromUrl);

async function start() {
    let signedIn = true;
    try {
        const res = await fetch("/api/spotify/me", { credentials: "same-origin" });
        signedIn = res.status !== 401;
    } catch { /* offline: saved songs still play */ }
    if (!signedIn) {
        $("gate").hidden = false;
        return;
    }
    $("app").hidden = false;
    const prefs = readPrefs();
    player.shuffle = Boolean(prefs.shuffle);
    player.repeat = ["off", "all", "one"].includes(prefs.repeat) ? prefs.repeat : "off";
    audio.volume = typeof prefs.volume === "number" ? Math.min(1, Math.max(0, prefs.volume)) : 1;
    $("volume").value = String(audio.volume);
    setFill($("volume"), audio.volume * 100);
    syncModeButtons();
    await loadLibrary();
    renderLibrary();
    routeFromUrl();
}

start();
