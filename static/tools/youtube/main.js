// The server fetches each video once and hands it over as a fragmented MP4. While it arrives, Media Source
// Extensions play it, and when it's done the whole file goes into Cache Storage. Replays come from there.
const $ = id => document.getElementById(id);
const CACHE_NAME = "webgfa-youtube-v1";
const INDEX_KEY = "/youtube-cache/index.json";
const QUALITY_PREF = "webgfa-youtube-quality";
const MAX_DURATION_S = 3 * 60 * 60; // matches the server's limit in src/youtube.ts
const canCache = "caches" in window;
const player = $("player");

let library = {};
let current = null;
let sourceUrl = null;
let lastQuery = "";
const thumbUrls = new Map();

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
    node.append(...children.flat().filter(Boolean));
    return node;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "";
    const s = Math.floor(seconds % 60), m = Math.floor(seconds / 60) % 60, h = Math.floor(seconds / 3600);
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function formatSize(bytes) {
    if (!bytes) return "";
    if (bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const formatViews = views => typeof views === "number" ? `${compact.format(views)} views` : "";

function formatDate(yyyymmdd) {
    const match = /^(\d{4})(\d{2})(\d{2})$/.exec(yyyymmdd ?? "");
    if (!match) return "";
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function readPref() {
    try { return Number(localStorage.getItem(QUALITY_PREF)) || 720; } catch { return 720; }
}

function writePref(quality) {
    try { localStorage.setItem(QUALITY_PREF, String(quality)); } catch { /* private mode */ }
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

function videoIdFrom(text) {
    let url;
    try { url = new URL(text.includes("://") ? text : `https://${text}`); } catch { return null; }
    const host = url.hostname.replace(/^(www|m|music)\./, "");
    if (host === "youtu.be") return url.pathname.slice(1, 12).match(/^[\w-]{11}$/)?.[0] ?? null;
    if (host !== "youtube.com" && host !== "youtube-nocookie.com") return null;
    const id = url.searchParams.get("v") ?? url.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? id : null;
}

function setStatus(node, text, tone) {
    node.textContent = text;
    if (tone) node.dataset.tone = tone;
    else delete node.dataset.tone;
}

// ---------- Saved videos (Cache Storage) ----------

const fileKey = (id, quality) => `/youtube-cache/${id}/${quality}.mp4`;
const thumbKey = id => `/youtube-cache/${id}/thumb.jpg`;
const openCache = () => caches.open(CACHE_NAME);

async function readIndex(cache) {
    const res = await cache.match(INDEX_KEY);
    return (await res?.json().catch(() => null))?.videos ?? {};
}

async function loadLibrary() {
    if (!canCache) return;
    try { library = await readIndex(await openCache()); } catch { library = {}; }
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
    const videos = await readIndex(cache);
    const saving = [...edits];
    saving.forEach(change => change(videos));
    await cache.put(INDEX_KEY, new Response(JSON.stringify({ videos }), { headers: { "Content-Type": "application/json" } }));
    saving.forEach(change => edits.delete(change));
    edits.forEach(change => change(videos));
    library = videos;
}

// One at a time across tabs, or within this one where the browser has no locks.
let lastTurn = Promise.resolve();
const inTurn = task => navigator.locks ? navigator.locks.request(CACHE_NAME, task) : lastTurn = lastTurn.then(task, task);

let saveTimer = null;
async function saveLibrary() {
    if (!canCache) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    try { await inTurn(writeIndex); } catch { /* storage full; the files are still there */ }
}

function saveLibrarySoon() {
    if (!saveTimer) saveTimer = setTimeout(saveLibrary, 3000);
}

// Leaves a video alone that another tab removed.
function updateVideo(id, fields) {
    if (!library[id]) return;
    edit(videos => { if (videos[id]) Object.assign(videos[id], fields); });
    saveLibrarySoon();
}

const savedQualities = id => Object.keys(library[id]?.qualities ?? {}).map(Number).sort((a, b) => b - a);

async function saveVideo(id, quality, blob, about) {
    if (!canCache) return false;
    const cache = await openCache();
    try {
        await cache.put(fileKey(id, quality), new Response(blob, { headers: { "Content-Type": "video/mp4" } }));
    } catch (error) {
        console.warn("Couldn't save video", error);
        return false;
    }
    try {
        if (!(await cache.match(thumbKey(id)))) {
            const thumb = await fetch(`/api/youtube/thumb/${id}`);
            if (thumb.ok) await cache.put(thumbKey(id), thumb);
        }
    } catch { /* the library falls back to the network thumbnail */ }
    const now = Date.now();
    edit(videos => {
        const entry = videos[id] ?? {};
        videos[id] = {
            id, title: about.title ?? entry.title ?? "Untitled", channel: about.channel ?? entry.channel ?? "",
            duration: about.duration ?? entry.duration ?? null, qualities: { ...entry.qualities, [quality]: blob.size },
            savedAt: now, watchedAt: now, position: entry.position ?? 0,
        };
    });
    await saveLibrary();
    navigator.storage?.persist?.().catch(() => {});
    renderLibrary();
    return true;
}

async function removeVideo(id) {
    if (!canCache) return;
    const cache = await openCache();
    await saveLibrary(); // picks up qualities another tab saved
    await Promise.all([...savedQualities(id).map(q => cache.delete(fileKey(id, q))), cache.delete(thumbKey(id))]);
    edit(videos => { delete videos[id]; });
    await saveLibrary();
    renderLibrary();
    if (current?.id === id) $("remove").hidden = true;
}

async function libraryThumb(id) {
    if (thumbUrls.has(id)) return thumbUrls.get(id);
    try {
        const res = await (await openCache()).match(thumbKey(id));
        if (res) {
            const url = URL.createObjectURL(await res.blob());
            thumbUrls.set(id, url);
            return url;
        }
    } catch { /* fall through */ }
    return `/api/youtube/thumb/${id}`;
}

async function renderStorage() {
    const estimate = await navigator.storage?.estimate?.().catch(() => null);
    $("storage").textContent = estimate?.quota
        ? `Using ${formatSize(estimate.usage) || "0 KB"} of about ${formatSize(estimate.quota)} this browser allows`
        : "";
}

async function renderLibrary() {
    const grid = $("library");
    const entries = Object.values(library).filter(entry => savedQualities(entry.id).length).sort((a, b) => (b.watchedAt ?? 0) - (a.watchedAt ?? 0));
    $("library-empty").hidden = entries.length > 0;
    $("library-empty").textContent = canCache
        ? "Nothing saved yet. Videos land here after you watch them."
        : "This browser can't save videos on this page (it needs HTTPS), so every watch downloads again.";
    $("clear").hidden = entries.length === 0;
    const cards = await Promise.all(entries.map(async entry => {
        const quality = savedQualities(entry.id)[0];
        const size = Object.values(entry.qualities).reduce((sum, n) => sum + n, 0);
        const watched = entry.duration && entry.position ? Math.min(100, (entry.position / entry.duration) * 100) : 0;
        return el("button", { class: "yt-card", type: "button", onclick: () => openVideo(entry.id, { hint: entry }) },
            el("div", { class: "yt-thumb" },
                el("img", { src: await libraryThumb(entry.id), alt: "", loading: "lazy" }),
                el("span", { class: "yt-badge yt-badge--saved", text: `${quality}p` }),
                entry.duration ? el("span", { class: "yt-badge", text: formatTime(entry.duration) }) : null,
                watched > 1 ? el("span", { class: "yt-progress", style: `width: ${watched}%` }) : null),
            el("span", { class: "yt-card__title", text: entry.title }),
            el("span", { class: "yt-card__meta", text: [entry.channel, formatSize(size)].filter(Boolean).join(" · ") }));
    }));
    grid.replaceChildren(...cards);
    renderStorage();
}

// ---------- Search ----------

function renderResults(results) {
    $("results-section").hidden = false;
    $("results-title").textContent = results.length ? "Results" : "No results";
    $("results").replaceChildren(...results.map(video => el("button", {
        class: "yt-card", type: "button", disabled: video.live || video.duration > MAX_DURATION_S,
        title: video.live ? "Live streams can't be played here" : video.duration > MAX_DURATION_S ? "Videos over 3 hours can't be played here" : undefined,
        onclick: () => openVideo(video.id, { hint: video }),
    },
        el("div", { class: "yt-thumb" },
            el("img", { src: `/api/youtube/thumb/${video.id}`, alt: "", loading: "lazy" }),
            savedQualities(video.id).length ? el("span", { class: "yt-badge yt-badge--saved", text: "Saved" }) : null,
            video.live ? el("span", { class: "yt-badge yt-badge--live", text: "LIVE" })
                : video.duration ? el("span", { class: "yt-badge", text: formatTime(video.duration) }) : null),
        el("span", { class: "yt-card__title", text: video.title }),
        el("span", { class: "yt-card__meta", text: [video.channel, formatViews(video.views)].filter(Boolean).join(" · ") }))));
}

async function runSearch(query, { push = true } = {}) {
    lastQuery = query;
    $("search").value = query;
    if (push) history.pushState({}, "", `?q=${encodeURIComponent(query)}`);
    setStatus($("status"), "Searching…");
    try {
        const { results } = await api(`/api/youtube/search?q=${encodeURIComponent(query)}`);
        if (lastQuery !== query) return;
        setStatus($("status"), "");
        renderResults(results);
    } catch (error) {
        if (lastQuery === query) setStatus($("status"), error.message, "error");
    }
}

// ---------- Player ----------

function setSource(url) {
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    sourceUrl = url;
    player.src = url;
}

function showLoading(label, fraction, detail = "") {
    $("loading").hidden = false;
    $("loading-label").textContent = label;
    $("loading-detail").textContent = detail;
    const pct = Math.round((fraction ?? 0) * 100);
    $("loading-bar").style.width = `${pct}%`;
    $("loading-bar").parentElement.setAttribute("aria-valuenow", String(pct));
}

const hideLoading = () => { $("loading").hidden = true; };

function setAbout(about) {
    $("video-title").textContent = about.title ?? "";
    $("video-meta").textContent = [about.channel, formatViews(about.views), formatDate(about.uploaded)].filter(Boolean).join(" · ");
    document.title = about.title ? `${about.title} · WebGFA` : "YouTube · WebGFA";
    $("description").textContent = about.description ?? "";
    $("description-box").hidden = !about.description;
}

function fillQualities(id, info) {
    const select = $("quality");
    const saved = new Set(savedQualities(id));
    const options = [...new Set([...(info?.qualities ?? []), ...saved])].sort((a, b) => b - a);
    select.replaceChildren(...options.map(q => {
        const size = info?.sizes?.[q] ?? library[id]?.qualities?.[q];
        const note = saved.has(q) ? "saved" : formatSize(size) ? `~${formatSize(size)}` : "";
        return el("option", { value: String(q), text: note ? `${q}p (${note})` : `${q}p` });
    }));
    select.disabled = options.length < 2;
}

function defaultQuality(qualities) {
    const pref = readPref();
    return qualities.filter(q => q <= pref).sort((a, b) => b - a)[0] ?? Math.min(...qualities);
}

function stopCurrent() {
    current?.abort.abort();
    current?.lookup.abort();
    current = null;
    player.pause();
    player.removeAttribute("src");
    player.load();
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    sourceUrl = null;
    hideLoading();
}

// A new source starts where the player is right before the switch, because the person can still pause or move the video
// while the new file loads. With nothing loaded it starts at `at`. A place that no source has started from yet stays.
function switchSource(session, url, at = 0) {
    session.place ??= player.readyState >= 1 ? { at: player.currentTime, paused: player.paused && !player.ended } : { at, paused: false };
    setSource(url);
}

function restorePosition(session) {
    const apply = () => {
        const { place } = session;
        if (current !== session || !place) return;
        session.place = null;
        if (place.at > 5 && (!player.duration || place.at < player.duration - 5)) player.currentTime = place.at;
        if (!place.paused) player.play().catch(() => {});
    };
    if (player.readyState >= 1) apply();
    else player.addEventListener("loadedmetadata", apply, { once: true });
}

// The library lists this file but it wasn't there. Another tab may be saving it, so this looks again when it's this tab's
// turn, and takes the quality off the list only if the file is still missing.
async function findListedFile(id, quality) {
    if (!library[id]?.qualities?.[quality]) return null;
    const forget = videos => { delete videos[id]?.qualities?.[quality]; };
    try {
        return await inTurn(async () => {
            const res = await (await openCache()).match(fileKey(id, quality));
            if (res) return res;
            edit(forget);
            await writeIndex();
            return null;
        });
    } catch {
        edits.delete(forget); // by the next save the file may be back
        return null;
    }
}

async function playFromCache(session, quality) {
    if (!canCache) return false;
    const { id } = session;
    const res = await (await openCache()).match(fileKey(id, quality)) ?? await findListedFile(id, quality);
    const blob = await res?.blob();
    if (current !== session) return true;
    if (!blob) return false;
    switchSource(session, URL.createObjectURL(blob), library[id]?.position);
    hideLoading();
    restorePosition(session);
    setStatus($("video-status"), `Playing ${quality}p from this device.`);
    $("remove").hidden = false;
    updateVideo(id, { watchedAt: Date.now() });
    return true;
}

async function openVideo(id, { push = true, hint } = {}) {
    stopCurrent();
    // `lookup` is for the video's details. A change of quality keeps it going.
    const session = { id, info: null, quality: null, place: null, abort: new AbortController(), lookup: new AbortController() };
    current = session;
    if (push) history.pushState({}, "", `?v=${id}`);
    $("watch").hidden = false;
    $("watch").scrollIntoView({ behavior: "smooth", block: "start" });
    setAbout(hint ?? library[id] ?? { title: "Loading…" });
    setStatus($("video-status"), "");
    $("remove").hidden = !savedQualities(id).length;

    const pref = readPref();
    const saved = savedQualities(id);
    const savedPick = saved.find(q => q <= pref) ?? saved[saved.length - 1];
    fillQualities(id, null);
    let playing = false;
    if (savedPick) {
        session.quality = savedPick;
        $("quality").value = String(savedPick);
        playing = await playFromCache(session, savedPick);
    } else {
        showLoading("Looking the video up…", 0);
    }

    let info = null;
    try {
        info = await api(`/api/youtube/video/${id}`, { signal: session.lookup.signal });
    } catch (error) {
        if (current !== session || error.name === "AbortError") return;
        if (!playing) {
            hideLoading();
            setStatus($("video-status"), error.message, "error");
        }
        return;
    }
    if (current?.lookup !== session.lookup) return;
    current.info = info;
    setAbout(info);
    updateVideo(id, { title: info.title, channel: info.channel });
    fillQualities(id, info);
    // It plays from this device, even if it was removed meanwhile, or the person picked another quality.
    if (playing || current !== session) {
        const { quality } = current;
        if (info.qualities.includes(quality) || savedQualities(id).includes(quality)) $("quality").value = String(quality);
        return;
    }
    if (info.live) {
        hideLoading();
        setStatus($("video-status"), "Live streams can't be played here.", "error");
        return;
    }
    if (!info.qualities.length) {
        hideLoading();
        setStatus($("video-status"), "YouTube didn't offer a playable version of this video.", "error");
        return;
    }
    const quality = defaultQuality(info.qualities);
    $("quality").value = String(quality);
    await loadFromServer(session, quality);
}

async function loadFromServer(session, quality) {
    session.quality = quality;
    const { id } = session;
    const live = () => current === session && session.quality === quality;
    setStatus($("video-status"), "");
    showLoading("Asking the server for the video…", 0);
    try {
        let job = await api("/api/youtube/prepare", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id, quality }), signal: session.abort.signal,
        });
        while (job.state !== "ready") {
            if (!live()) return;
            if (job.state === "error") throw new Error(job.error);
            if (job.state === "queued") showLoading("Waiting for the server…", 0, "Other videos are loading first.");
            else if (job.state === "muxing") showLoading("Almost there…", 1);
            else showLoading(`Server is fetching the video · ${Math.round(job.progress * 100)}%`, job.progress,
                job.size ? `About ${formatSize(job.size)} at ${job.height}p` : "");
            await sleep(800);
            job = await api(`/api/youtube/prepare?id=${id}&quality=${quality}`, { signal: session.abort.signal });
        }
        if (!live()) return;
        await streamToDevice(session, quality, job);
    } catch (error) {
        if (!live() || error.name === "AbortError") return;
        hideLoading();
        setStatus($("video-status"), error.message, "error");
    }
}

async function streamToDevice(session, quality, job) {
    const live = () => current === session && session.quality === quality;
    const res = await fetch(job.url, { credentials: "same-origin", signal: session.abort.signal });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "The server lost the video. Pick it again.");
    const total = Number(res.headers.get("Content-Length")) || job.size || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;

    // Play while downloading when the browser supports this codec in MSE. Otherwise wait for the whole file.
    const mse = window.MediaSource && MediaSource.isTypeSupported(job.mime) ? await openMediaSource(session, job.mime) : null;
    if (!mse) showLoading("Downloading to this device…", 0);

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!live()) { reader.cancel().catch(() => {}); return; }
        chunks.push(value);
        received += value.byteLength;
        const fraction = total ? received / total : 0;
        if (mse) {
            mse.push(value);
            setStatus($("video-status"), `Saving to this device · ${Math.round(fraction * 100)}%`);
        } else {
            showLoading(`Downloading to this device · ${Math.round(fraction * 100)}%`, fraction, total ? `${formatSize(received)} of ${formatSize(total)}` : "");
        }
    }
    const blob = new Blob(chunks, { type: "video/mp4" });
    chunks.length = 0;
    if (!live()) return;

    const intact = mse ? await mse.finish() : false;
    if (!intact) {
        // MSE ran out of room (or wasn't used). The finished file has everything, so play that instead.
        const speed = player.playbackRate;
        switchSource(session, URL.createObjectURL(blob));
        player.playbackRate = speed;
        hideLoading();
        restorePosition(session);
    }
    const about = session.info ?? library[session.id] ?? {};
    const saved = await saveVideo(session.id, quality, blob, about);
    if (!live()) return;
    fillQualities(session.id, session.info);
    $("quality").value = String(quality);
    $("remove").hidden = !saved;
    setStatus($("video-status"), saved ? `Saved on this device at ${quality}p. Replays won't use the server.`
        : canCache ? "Couldn't save this one. The browser may be out of space, so try removing some saved videos."
            : `Playing ${quality}p. This browser can't keep videos here, so it'll download again next time.`, saved || !canCache ? undefined : "error");
}


// Feeds bytes into a SourceBuffer as they arrive. finish() resolves true if MSE has the whole video.
async function openMediaSource(session, mime) {
    const mediaSource = new MediaSource();
    switchSource(session, URL.createObjectURL(mediaSource));
    await new Promise(resolve => mediaSource.addEventListener("sourceopen", resolve, { once: true }));
    let buffer;
    try {
        buffer = mediaSource.addSourceBuffer(mime);
    } catch {
        return null;
    }
    if (session.info?.duration) {
        try { mediaSource.duration = session.info.duration; } catch { /* set once data arrives */ }
    }
    const pending = [];
    let broken = false;
    let full = false;
    let retry = null;
    let drained = null;

    const done = () => !buffer.updating && !pending.length;
    const feed = () => {
        if (broken || retry || buffer.updating || mediaSource.readyState !== "open") return;
        if (!pending.length) { drained?.(); return; }
        try {
            // One chunk at a time. Joined, they could be more than the browser ever takes at once (about 150 MB).
            buffer.appendBuffer(pending[0]);
            pending.shift();
        } catch (error) {
            if (error.name !== "QuotaExceededError") { broken = true; drained?.(); return; }
            full = true;
            if (drained) { drained(); return; }
            // Drop what's well behind the playhead to make room. If there's nothing to drop yet, try again later.
            const start = buffer.buffered.length ? buffer.buffered.start(0) : 0;
            const end = player.currentTime - 20;
            if (end > start + 1) buffer.remove(start, end);
            else retry = setTimeout(() => { retry = null; feed(); }, 2000);
        }
    };
    buffer.addEventListener("updateend", feed);
    buffer.addEventListener("error", () => { broken = true; drained?.(); });
    player.addEventListener("loadeddata", () => {
        if (current === session) { hideLoading(); restorePosition(session); }
    }, { once: true });
    showLoading("Starting playback…", 0);

    return {
        push(chunk) { pending.push(chunk); feed(); },
        async finish() {
            // Once it has been full, the buffer can't hold the whole video.
            if (!broken && !full && !done()) await new Promise(resolve => { drained = resolve; feed(); });
            if (broken || full || mediaSource.readyState !== "open") return false;
            try { mediaSource.endOfStream(); } catch { return false; }
            return true;
        },
    };
}

// ---------- Wiring ----------

$("search-form").addEventListener("submit", event => {
    event.preventDefault();
    const text = $("search").value.trim();
    if (!text) return;
    const videoId = videoIdFrom(text);
    if (videoId) openVideo(videoId);
    else runSearch(text);
});

$("quality").addEventListener("change", async () => {
    if (!current) return;
    const quality = Number($("quality").value);
    writePref(quality);
    current.abort.abort();
    const session = { ...current, quality, abort: new AbortController() };
    current = session;
    if (await playFromCache(session, quality)) return;
    await loadFromServer(session, quality);
});

$("remove").addEventListener("click", () => current && removeVideo(current.id));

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

$("clear").addEventListener("click", async () => {
    if (!await ask("Remove every saved video?", "They'll be deleted from this device. You can watch them again, but they'll download again first.", "Remove all")) return;
    await inTurn(() => caches.delete(CACHE_NAME));
    edits.clear();
    library = {};
    thumbUrls.forEach(url => URL.revokeObjectURL(url));
    thumbUrls.clear();
    $("remove").hidden = true;
    renderLibrary();
});

let lastPositionSave = 0;
player.addEventListener("timeupdate", () => {
    const entry = current && library[current.id];
    // Emptying the player for another video also ends up here, at 0.
    if (player.readyState < 1 || !player.currentTime) return;
    if (!entry || Date.now() - lastPositionSave < 5000) return;
    lastPositionSave = Date.now();
    updateVideo(current.id, { position: player.currentTime, watchedAt: Date.now() });
});
player.addEventListener("ended", () => {
    if (current) updateVideo(current.id, { position: 0 });
});
window.addEventListener("pagehide", () => { if (saveTimer) saveLibrary(); });

function routeFromUrl() {
    const params = new URLSearchParams(location.search);
    const videoId = params.get("v");
    const query = params.get("q");
    if (query && query !== lastQuery) runSearch(query, { push: false });
    if (videoId && /^[\w-]{11}$/.test(videoId)) {
        if (current?.id !== videoId) openVideo(videoId, { push: false });
    } else {
        stopCurrent();
        $("watch").hidden = true;
        document.title = "YouTube · WebGFA";
    }
}
window.addEventListener("popstate", routeFromUrl);

async function start() {
    let signedIn = true;
    try {
        const res = await fetch("/api/youtube/me", { credentials: "same-origin" });
        signedIn = res.status !== 401;
    } catch { /* offline: saved videos still play */ }
    if (!signedIn) {
        $("gate").hidden = false;
        return;
    }
    $("app").hidden = false;
    await loadLibrary();
    renderLibrary();
    routeFromUrl();
}

start();
