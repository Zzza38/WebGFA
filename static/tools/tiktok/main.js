// The server fetches each TikTok once and hands it over as a small MP4. The page plays it from memory and
// keeps it in Cache Storage, so rewatching never touches the server. The feed is a vertical scroll-snap list
// with a single <video> element that moves into whichever slide is on screen.
const $ = id => document.getElementById(id);
const CACHE_NAME = "webgfa-tiktok-v1";
const INDEX_KEY = "/tiktok-cache/index.json";
const RECENT_KEY = "webgfa-tiktok-recent";
const MUTED_KEY = "webgfa-tiktok-muted";
const ID = /^\d{8,25}$/;
const HANDLE = /^[\w.]{1,40}$/;
const STARTERS = ["tiktok", "nba", "nasa"];
const canCache = "caches" in window;

let library = {};
let profile = null;
let feed = null;
let activation = 0;
let playerUrl = null;
const loads = new Map();
const thumbUrls = new Map();

const player = document.createElement("video");
player.className = "tt-video";
player.loop = true;
player.playsInline = true;
player.preload = "auto";
player.setAttribute("playsinline", "");

const seek = document.createElement("input");
seek.type = "range";
seek.className = "tt-seek";
seek.min = "0";
seek.max = "1000";
seek.value = "0";
seek.setAttribute("aria-label", "Seek");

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

function icon(path) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", path);
    svg.append(p);
    return svg;
}

const ICONS = {
    sound: "M4 9v6h4l5 4V5L8 9H4zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4z",
    muted: "M4 9v6h4l5 4V5L8 9H4zm12 0l5 6m0-6l-5 6",
    trash: "M5 7h14M10 7V4h4v3m-7 0l1 13h8l1-13",
    person: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm-7 8a7 7 0 0 1 14 0",
    play: "M8 5v14l11-7z",
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const count = (n, word) => typeof n === "number" ? `${compact.format(n)} ${word}` : "";

function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "";
    const s = Math.floor(seconds % 60), m = Math.floor(seconds / 60);
    return `${m}:${String(s).padStart(2, "0")}`;
}

function formatSize(bytes) {
    if (!bytes) return "";
    if (bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function timeAgo(seconds) {
    if (!seconds) return "";
    const diff = Date.now() / 1000 - seconds;
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
    for (const [unit, size] of [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]]) {
        if (diff >= size) return rtf.format(-Math.floor(diff / size), unit);
    }
    return "just now";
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

function readMuted() {
    try { return localStorage.getItem(MUTED_KEY) === "1"; } catch { return false; }
}

function writeMuted(muted) {
    try { localStorage.setItem(MUTED_KEY, muted ? "1" : "0"); } catch { /* private mode */ }
}

// ---------- Saved videos (Cache Storage) ----------

const fileKey = id => `/tiktok-cache/${id}.mp4`;
const thumbKey = id => `/tiktok-cache/${id}.jpg`;
const openCache = () => caches.open(CACHE_NAME);

async function loadLibrary() {
    if (!canCache) return;
    try {
        const res = await (await openCache()).match(INDEX_KEY);
        library = res ? (await res.json()).videos ?? {} : {};
    } catch {
        library = {};
    }
}

let saveTimer = null;
async function saveLibrary() {
    if (!canCache) return;
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
        await (await openCache()).put(INDEX_KEY, new Response(JSON.stringify({ videos: library }), { headers: { "Content-Type": "application/json" } }));
    } catch { /* storage full; the files are still there */ }
}

function saveLibrarySoon() {
    if (!saveTimer) saveTimer = setTimeout(saveLibrary, 3000);
}

async function cachedBlob(id) {
    if (!canCache || !library[id]) return null;
    try {
        const res = await (await openCache()).match(fileKey(id));
        if (res) return await res.blob();
    } catch { /* fall through */ }
    delete library[id];
    saveLibrarySoon();
    return null;
}

const about = video => ({
    id: video.id, caption: video.caption ?? "", handle: video.handle ?? "", name: video.name ?? "",
    duration: video.duration ?? null, views: video.views ?? null, likes: video.likes ?? null,
    comments: video.comments ?? null, posted: video.posted ?? null, sound: video.sound ?? "",
});

async function saveVideo(video, blob) {
    if (!canCache) return false;
    const cache = await openCache();
    try {
        await cache.put(fileKey(video.id), new Response(blob, { headers: { "Content-Type": "video/mp4" } }));
    } catch (error) {
        console.warn("Couldn't save video", error);
        return false;
    }
    try {
        if (!(await cache.match(thumbKey(video.id)))) {
            const thumb = await fetch(`/api/tiktok/thumb/${video.id}`, { credentials: "same-origin" });
            if (thumb.ok) await cache.put(thumbKey(video.id), thumb);
        }
    } catch { /* the library falls back to the network thumbnail */ }
    library[video.id] = { ...about(video), size: blob.size, savedAt: Date.now(), watchedAt: Date.now() };
    await saveLibrary();
    navigator.storage?.persist?.().catch(() => {});
    renderLibrary();
    return true;
}

async function removeVideo(id) {
    if (!canCache) return;
    const cache = await openCache();
    await Promise.all([cache.delete(fileKey(id)), cache.delete(thumbKey(id))]);
    delete library[id];
    if (thumbUrls.has(id)) { URL.revokeObjectURL(thumbUrls.get(id)); thumbUrls.delete(id); }
    for (const [key, task] of loads) if (key === id && task.done) loads.delete(key);
    await saveLibrary();
    renderLibrary();
    feed?.slides.forEach(slide => slide.video.id === id && slide.refresh());
}

const thumbFor = id => thumbUrls.get(id) ?? `/api/tiktok/thumb/${id}`;

async function loadThumb(id) {
    if (thumbUrls.has(id) || !canCache) return;
    try {
        const res = await (await openCache()).match(thumbKey(id));
        if (res) thumbUrls.set(id, URL.createObjectURL(await res.blob()));
    } catch { /* network thumbnail it is */ }
}

async function renderStorage() {
    const estimate = await navigator.storage?.estimate?.().catch(() => null);
    $("storage").textContent = estimate?.quota
        ? `Using ${formatSize(estimate.usage) || "0 KB"} of about ${formatSize(estimate.quota)} this browser allows`
        : "";
}

const savedEntries = () => Object.values(library).sort((a, b) => (b.watchedAt ?? 0) - (a.watchedAt ?? 0));

async function renderLibrary() {
    const entries = savedEntries();
    $("library-empty").hidden = entries.length > 0;
    $("library-empty").textContent = canCache
        ? "Nothing saved yet. Videos land here after you watch them."
        : "This browser can't save videos on this page (it needs HTTPS), so every watch downloads again.";
    $("clear").hidden = entries.length === 0;
    $("play-saved").hidden = entries.length === 0;
    await Promise.all(entries.map(entry => loadThumb(entry.id)));
    $("library").replaceChildren(...entries.map((entry, index) => card(entry, {
        onplay: () => openFeed(savedEntries(), index, { type: "saved" }),
        meta: [entry.handle && `@${entry.handle}`, formatSize(entry.size)],
        onremove: () => removeVideo(entry.id),
    })));
    renderStorage();
}

// ---------- Cards ----------

function card(video, { onplay, meta, onremove }) {
    const saved = Boolean(library[video.id]);
    return el("div", { class: "tt-card" },
        el("button", { class: "tt-card__open", type: "button", onclick: onplay, "aria-label": video.caption || "Untitled video" },
            el("div", { class: "tt-thumb" },
                el("img", { src: thumbFor(video.id), alt: "", loading: "lazy" }),
                saved && !onremove ? el("span", { class: "tt-badge tt-badge--saved", text: "Saved" }) : null,
                video.views != null ? el("span", { class: "tt-badge tt-badge--views", text: compact.format(video.views) }) : null,
                video.duration ? el("span", { class: "tt-badge", text: formatTime(video.duration) }) : null),
            el("span", { class: "tt-card__title", text: video.caption || "No caption" }),
            el("span", { class: "tt-card__meta", text: meta.filter(Boolean).join(" · ") })),
        onremove ? el("button", { class: "tt-card__remove", type: "button", onclick: onremove, "aria-label": "Remove from device", title: "Remove from device" }, icon(ICONS.trash)) : null);
}

// ---------- Recent profiles ----------

function readRecent() {
    try { return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]").filter(h => HANDLE.test(h)); } catch { return []; }
}

function addRecent(handle) {
    const list = [handle, ...readRecent().filter(h => h.toLowerCase() !== handle.toLowerCase())].slice(0, 10);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* private mode */ }
    renderRecent();
}

function renderRecent() {
    const recent = readRecent();
    const handles = recent.length ? recent : STARTERS;
    $("recent").replaceChildren(
        el("span", { class: "tt-chips__label", text: recent.length ? "Recent" : "Try" }),
        ...handles.map(handle => el("button", { class: "tt-chip", type: "button", text: `@${handle}`, onclick: () => showProfile(handle) })));
}

// ---------- Opening links ----------

async function openInput(text) {
    setStatus($("status"), "Opening…");
    try {
        const target = await api(`/api/tiktok/resolve?url=${encodeURIComponent(text)}`);
        setStatus($("status"), "");
        $("open-input").value = "";
        if (target.id) openSingle(target.id);
        else if (target.handle) showProfile(target.handle);
    } catch (error) {
        setStatus($("status"), error.message, "error");
    }
}

// ---------- Profiles ----------

function hideProfile() {
    profile = null;
    $("profile-section").hidden = true;
}

function renderProfileGrid() {
    if (!profile) return;
    $("profile-grid").replaceChildren(...profile.videos.map((video, index) => card(video, {
        onplay: () => openFeed(profile.videos, index, { type: "profile", state: profile, handle: profile.handle }),
        meta: [count(video.likes, "likes"), timeAgo(video.posted)],
    })));
    $("profile-more").hidden = !profile.more;
}

async function showProfile(handle, { push = true } = {}) {
    handle = handle.replace(/^@/, "");
    if (!HANDLE.test(handle)) return;
    if (push) history.pushState({}, "", `?u=${encodeURIComponent(handle)}`);
    const state = { handle, videos: [], page: 0, more: false, loading: true, details: null };
    profile = state;
    $("profile-section").hidden = false;
    $("profile-name").textContent = `@${handle}`;
    $("profile-handle").textContent = "";
    $("profile-stats").textContent = "";
    $("profile-bio").textContent = "";
    $("profile-avatar").replaceChildren(el("span", { text: handle.slice(0, 1).toUpperCase() }));
    $("profile-grid").replaceChildren();
    $("profile-more").hidden = true;
    setStatus($("profile-status"), "Loading videos… TikTok profiles take a few seconds.");
    $("profile-section").scrollIntoView({ behavior: "smooth", block: "start" });
    try {
        const data = await api(`/api/tiktok/profile/${encodeURIComponent(handle)}`);
        if (profile !== state) return;
        const details = data.profile;
        state.details = details;
        state.handle = details?.handle || handle;
        state.videos.push(...data.videos);
        state.more = data.more;
        state.loading = false;
        $("profile-name").textContent = details?.name || `@${state.handle}`;
        $("profile-handle").textContent = details?.name ? `@${state.handle}${details.verified ? " · verified" : ""}` : "";
        $("profile-stats").textContent = details
            ? [count(details.followers, "followers"), count(details.likes, "likes"), count(details.videoCount, "videos")].filter(Boolean).join(" · ")
            : "";
        $("profile-bio").textContent = details?.bio ?? "";
        if (details?.avatar) {
            const img = el("img", { src: `/api/tiktok/avatar/${encodeURIComponent(state.handle.toLowerCase())}`, alt: "" });
            img.addEventListener("load", () => $("profile-avatar").replaceChildren(img), { once: true });
        }
        addRecent(state.handle);
        setStatus($("profile-status"), state.videos.length ? "" : "No videos here. Photo slideshows are skipped because they have no video.");
        renderProfileGrid();
        // A feed opened from a ?u=&v= link before the list arrived can now keep going through the profile.
        if (feed?.source.type === "single" && feed.items[0]?.handle?.toLowerCase() === state.handle.toLowerCase()) followAuthor(feed);
    } catch (error) {
        if (profile !== state) return;
        state.loading = false;
        setStatus($("profile-status"), error.message, "error");
    }
}

async function loadMoreProfile(state) {
    if (state.loading || !state.more) return false;
    state.loading = true;
    if (profile === state) setStatus($("profile-status"), "Loading more…");
    try {
        const data = await api(`/api/tiktok/profile/${encodeURIComponent(state.handle)}?page=${state.page + 1}`);
        state.page++;
        const seen = new Set(state.videos.map(v => v.id));
        state.videos.push(...data.videos.filter(v => !seen.has(v.id)));
        state.more = data.more && data.videos.length > 0;
        if (profile === state) { setStatus($("profile-status"), ""); renderProfileGrid(); }
        return true;
    } catch (error) {
        if (profile === state) setStatus($("profile-status"), error.message, "error");
        return false;
    } finally {
        state.loading = false;
    }
}

// ---------- Fetching a video ----------

// One task per video, shared by the slide that's playing and the prefetch for the next one.
function getVideo(video) {
    const existing = loads.get(video.id);
    if (existing) return existing;
    const task = { abort: new AbortController(), label: "", progress: 0, detail: "", listeners: new Set(), done: false };
    const signal = task.abort.signal;
    const report = (label, progress, detail = "") => {
        Object.assign(task, { label, progress, detail });
        task.listeners.forEach(fn => fn(task));
    };
    task.promise = (async () => {
        const cached = await cachedBlob(video.id);
        if (cached) return { blob: cached, saved: true, fromCache: true };
        report("Asking the server for the video…", 0);
        let job;
        for (;;) {
            try {
                job = await api("/api/tiktok/prepare", {
                    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: video.id }), signal,
                });
                break;
            } catch (error) {
                // Videos skipped past while swiping still finish on the server, which counts against the limit.
                if (error.status !== 429) throw error;
                report("Waiting for your other videos to finish…", 0);
                await sleep(1500);
            }
        }
        while (job.state !== "ready") {
            if (job.state === "error") throw new Error(job.error);
            if (job.state === "queued") report("Waiting for the server…", 0.02, "Other videos are loading first.");
            else if (job.state === "muxing") report("Almost there…", 0.5);
            else report(`Server is fetching the video · ${Math.round(job.progress * 100)}%`, job.progress * 0.5, job.size ? formatSize(job.size) : "");
            await sleep(500);
            job = await api(`/api/tiktok/prepare?id=${video.id}`, { signal });
        }
        const res = await fetch(job.url, { credentials: "same-origin", signal });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "The server lost the video. Try again.");
        const total = Number(res.headers.get("Content-Length")) || job.size || 0;
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.byteLength;
            const fraction = total ? received / total : 0;
            report(`Downloading to this device · ${Math.round(fraction * 100)}%`, 0.5 + fraction * 0.5, total ? `${formatSize(received)} of ${formatSize(total)}` : "");
        }
        const blob = new Blob(chunks, { type: "video/mp4" });
        const saved = await saveVideo(video, blob);
        return { blob, saved, fromCache: false };
    })();
    task.promise.then(() => {
        task.done = true;
        // Keep a few finished blobs in memory for browsers that can't use Cache Storage.
        const finished = [...loads].filter(([, t]) => t.done);
        for (const [id] of finished.slice(0, Math.max(0, finished.length - 3))) loads.delete(id);
    }, () => loads.delete(video.id));
    loads.set(video.id, task);
    return task;
}

// ---------- Feed ----------

function makeSlide(video, index) {
    const loading = el("div", { class: "tt-loading", hidden: true },
        el("p", { class: "tt-loading__label" }),
        el("div", { class: "tt-meter", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" }, el("span")),
        el("p", { class: "tt-muted tt-loading__detail" }));
    const error = el("p", { class: "tt-error", role: "alert", hidden: true });
    const handleBtn = el("button", { class: "tt-handle", type: "button" });
    const caption = el("p", { class: "tt-caption" });
    const meta = el("p", { class: "tt-meta" });
    const soundBtn = el("button", { class: "tt-railbtn", type: "button", "aria-label": "Toggle sound" });
    const removeBtn = el("button", { class: "tt-railbtn", type: "button", "aria-label": "Remove from device", title: "Remove from device" }, icon(ICONS.trash));
    const profileBtn = el("button", { class: "tt-railbtn", type: "button", "aria-label": "Open profile", title: "Open profile" }, icon(ICONS.person));
    const unmute = el("button", { class: "tt-unmute", type: "button", text: "Tap for sound", hidden: true });
    const poster = el("img", { class: "tt-poster", alt: "", src: thumbFor(video.id), loading: "lazy" });
    const tap = el("button", { class: "tt-tap", type: "button", "aria-label": "Play or pause" }, el("span", { class: "tt-tap__icon" }, icon(ICONS.play)));
    const stage = el("div", { class: "tt-stage" }, poster, tap, loading, error, unmute,
        el("div", { class: "tt-info" }, handleBtn, caption, meta),
        el("div", { class: "tt-rail" }, soundBtn, profileBtn, removeBtn));
    const root = el("section", { class: "tt-slide", "data-index": String(index), "aria-label": `Video ${index + 1}` }, stage);

    const slide = {
        video, root, stage, poster,
        showLoading(task) {
            loading.hidden = false;
            loading.querySelector(".tt-loading__label").textContent = task.label || "Loading…";
            loading.querySelector(".tt-loading__detail").textContent = task.detail || "";
            const pct = Math.round((task.progress ?? 0) * 100);
            loading.querySelector(".tt-meter span").style.width = `${pct}%`;
            loading.querySelector(".tt-meter").setAttribute("aria-valuenow", String(pct));
        },
        hideLoading() { loading.hidden = true; },
        showError(message) { loading.hidden = true; error.hidden = false; error.textContent = message; },
        clearError() { error.hidden = true; },
        setPlaying(playing) { root.toggleAttribute("data-playing", playing); },
        setUnmute(show) { unmute.hidden = !show; },
        refresh() {
            const v = slide.video;
            handleBtn.textContent = v.handle ? `@${v.handle}` : "";
            handleBtn.hidden = !v.handle;
            profileBtn.hidden = !v.handle;
            caption.textContent = v.caption ?? "";
            meta.textContent = [count(v.views, "views"), count(v.likes, "likes"), timeAgo(v.posted), v.sound].filter(Boolean).join(" · ");
            removeBtn.hidden = !library[v.id];
            soundBtn.replaceChildren(icon(player.muted ? ICONS.muted : ICONS.sound));
            soundBtn.setAttribute("aria-pressed", String(!player.muted));
        },
    };
    const openProfile = () => {
        const handle = slide.video.handle;
        if (!handle) return;
        closeFeed({ silent: true });
        history.replaceState({}, "", `?u=${encodeURIComponent(handle)}`);
        showProfile(handle, { push: false });
    };
    handleBtn.addEventListener("click", openProfile);
    profileBtn.addEventListener("click", openProfile);
    caption.addEventListener("click", () => caption.classList.toggle("is-open"));
    removeBtn.addEventListener("click", () => removeVideo(slide.video.id));
    soundBtn.addEventListener("click", () => setMuted(!player.muted));
    unmute.addEventListener("click", () => setMuted(false));
    tap.addEventListener("click", togglePlay);
    slide.refresh();
    return slide;
}

function appendSlides() {
    for (let i = feed.slides.length; i < feed.items.length; i++) {
        const slide = makeSlide(feed.items[i], i);
        feed.slides.push(slide);
        $("slides").append(slide.root);
        feed.observer.observe(slide.root);
    }
    updateNav();
}

function updateNav() {
    if (!feed) return;
    $("feed-prev").disabled = feed.index <= 0;
    $("feed-next").disabled = feed.index >= feed.items.length - 1 && !feed.source.state?.more;
}

function urlFor(id) {
    const params = new URLSearchParams();
    if (profile) params.set("u", profile.handle);
    params.set("v", id);
    return `?${params}`;
}

function openFeed(items, index, source, { push = true } = {}) {
    if (!items[index]) return;
    closeFeed({ silent: true });
    const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (entry.isIntersecting && entry.intersectionRatio >= 0.6) activate(Number(entry.target.dataset.index));
        }
    }, { root: $("slides"), threshold: [0.6] });
    feed = { items, index: -1, source, slides: [], observer };
    $("slides").replaceChildren();
    appendSlides();
    $("feed").hidden = false;
    document.documentElement.classList.add("tt-locked");
    if (push) history.pushState({ feed: true }, "", urlFor(items[index].id));
    $("slides").scrollTop = feed.slides[index].root.offsetTop;
    activate(index);
    $("feed").focus({ preventScroll: true });
}

function openSingle(id, { push = true } = {}) {
    const known = library[id] ?? profile?.videos.find(v => v.id === id);
    const items = [known ? { ...known } : { id }];
    openFeed(items, 0, { type: "single" }, { push });
    followAuthor(feed);
}

// A single pasted video keeps going through the rest of that person's videos.
async function followAuthor(f) {
    const first = f.items[0];
    if (!first.handle) {
        try { Object.assign(first, await api(`/api/tiktok/video/${first.id}`)); } catch { return; }
        if (feed !== f) return;
        f.slides[0].refresh();
    }
    if (!first.handle || f.source.type !== "single") return;
    f.source = { type: "following" };
    const state = profile && profile.handle.toLowerCase() === first.handle.toLowerCase() && !profile.loading ? profile : null;
    let rest;
    if (state) {
        rest = state.videos;
        f.source = { type: "profile", state, handle: state.handle };
    } else {
        try { rest = (await api(`/api/tiktok/profile/${encodeURIComponent(first.handle)}`)).videos; } catch { return; }
        f.source = { type: "author" };
    }
    if (feed !== f) return;
    const seen = new Set(f.items.map(v => v.id));
    f.items.push(...rest.filter(v => !seen.has(v.id)).map(v => ({ ...v })));
    appendSlides();
    if (f.index >= 0) prefetch(f.index + 1);
}

async function maybeExtend() {
    const f = feed;
    const state = f?.source.state;
    if (!state || f.index < f.items.length - 4 || !state.more) return;
    if (await loadMoreProfile(state) && feed === f) {
        // Profile feeds share the profile's list, so new videos are already in f.items.
        appendSlides();
    }
}

function setPlayerSource(url) {
    if (playerUrl) URL.revokeObjectURL(playerUrl);
    playerUrl = url;
    if (url) player.src = url;
    else { player.removeAttribute("src"); player.load(); }
}

function activate(index) {
    if (!feed || index === feed.index || !feed.items[index]) return;
    const f = feed;
    const token = ++activation;
    const isCurrent = () => feed === f && activation === token;
    f.slides[f.index]?.setPlaying(false);
    f.slides[f.index]?.setUnmute(false);
    f.index = index;
    const video = f.items[index];
    const slide = f.slides[index];
    history.replaceState(history.state, "", urlFor(video.id));
    updateNav();
    player.pause();
    setPlayerSource(null);
    seek.value = "0";
    slide.poster.after(player);
    slide.stage.append(seek);
    slide.clearError();
    slide.refresh();
    if (!video.handle && f.source.type !== "single") {
        api(`/api/tiktok/video/${video.id}`).then(info => { Object.assign(video, info); slide.refresh(); }).catch(() => {});
    }
    // Only the video on screen and the next one keep downloading.
    const keep = new Set([video.id, f.items[index + 1]?.id]);
    for (const [id, task] of loads) if (!task.done && !keep.has(id)) { task.abort.abort(); loads.delete(id); }

    const task = getVideo(video);
    const listener = t => { if (isCurrent()) slide.showLoading(t); };
    task.listeners.add(listener);
    if (!task.done) slide.showLoading(task);
    task.promise.then(async ({ blob }) => {
        if (!isCurrent()) return;
        setPlayerSource(URL.createObjectURL(blob));
        slide.hideLoading();
        slide.refresh();
        await startPlayback(slide, isCurrent);
        if (library[video.id]) { library[video.id].watchedAt = Date.now(); saveLibrarySoon(); }
    }, error => {
        if (!isCurrent() || error.name === "AbortError") return;
        slide.showError(error.message);
    }).finally(() => {
        task.listeners.delete(listener);
        if (isCurrent()) prefetch(index + 1);
    });
    maybeExtend();
}

function prefetch(index) {
    const video = feed?.items[index];
    if (!video || loads.has(video.id) || library[video.id]) return;
    getVideo(video).promise.then(() => feed?.slides[index]?.refresh(), () => {});
}

async function startPlayback(slide, isCurrent) {
    player.muted = readMuted();
    try {
        await player.play();
    } catch (error) {
        if (!isCurrent() || error.name !== "NotAllowedError") return;
        // The browser blocked sound without a tap first. Play muted and offer a button.
        player.muted = true;
        slide.setUnmute(true);
        await player.play().catch(() => {});
    }
    if (isCurrent()) slide.refresh();
}

function setMuted(muted) {
    player.muted = muted;
    writeMuted(muted);
    if (!feed) return;
    const slide = feed.slides[feed.index];
    slide?.setUnmute(false);
    slide?.refresh();
    if (!muted && player.paused && player.src) player.play().catch(() => {});
}

function togglePlay() {
    if (!player.src) return;
    if (player.paused) player.play().catch(() => {});
    else player.pause();
}

function go(delta) {
    if (!feed) return;
    const target = feed.slides[feed.index + delta];
    if (target) target.root.scrollIntoView({ behavior: "smooth", block: "start" });
}

function closeFeed({ silent = false } = {}) {
    if (!feed) return;
    feed.observer.disconnect();
    for (const [id, task] of loads) if (!task.done) { task.abort.abort(); loads.delete(id); }
    player.pause();
    setPlayerSource(null);
    player.remove();
    seek.remove();
    feed = null;
    activation++;
    $("feed").hidden = true;
    $("slides").replaceChildren();
    document.documentElement.classList.remove("tt-locked");
    if (!silent) {
        if (history.state?.feed) history.back();
        else history.replaceState({}, "", profile ? `?u=${encodeURIComponent(profile.handle)}` : location.pathname);
    }
}

// ---------- Wiring ----------

player.addEventListener("play", () => feed?.slides[feed.index]?.setPlaying(true));
player.addEventListener("pause", () => feed?.slides[feed.index]?.setPlaying(false));
player.addEventListener("volumechange", () => feed?.slides[feed.index]?.refresh());
player.addEventListener("timeupdate", () => {
    if (player.duration) seek.value = String(Math.round((player.currentTime / player.duration) * 1000));
});
seek.addEventListener("input", () => {
    if (player.duration) player.currentTime = (Number(seek.value) / 1000) * player.duration;
});
seek.addEventListener("change", () => seek.blur());

$("open-form").addEventListener("submit", event => {
    event.preventDefault();
    const text = $("open-input").value.trim();
    if (text) openInput(text);
});

$("profile-close").addEventListener("click", () => {
    hideProfile();
    history.pushState({}, "", location.pathname);
});
$("profile-more").addEventListener("click", () => profile && loadMoreProfile(profile));

$("play-saved").addEventListener("click", () => openFeed(savedEntries(), 0, { type: "saved" }));
$("clear").addEventListener("click", async () => {
    if (!confirm("Remove every saved TikTok from this device?")) return;
    await caches.delete(CACHE_NAME);
    library = {};
    thumbUrls.forEach(url => URL.revokeObjectURL(url));
    thumbUrls.clear();
    renderLibrary();
});

$("feed-close").addEventListener("click", () => closeFeed());
$("feed-prev").addEventListener("click", () => go(-1));
$("feed-next").addEventListener("click", () => go(1));

document.addEventListener("keydown", event => {
    if (!feed || event.altKey || event.ctrlKey || event.metaKey) return;
    const typing = event.target instanceof HTMLInputElement && event.target !== seek;
    if (typing) return;
    const key = event.key;
    if (key === "Escape") closeFeed();
    else if (key === "ArrowDown" || key === "PageDown" || key === "j") go(1);
    else if (key === "ArrowUp" || key === "PageUp" || key === "k") go(-1);
    else if (key === " " && event.target === seek) return;
    else if (key === " ") togglePlay();
    else if (key === "m") setMuted(!player.muted);
    else return;
    event.preventDefault();
});

window.addEventListener("pagehide", () => { if (saveTimer) saveLibrary(); });

function route() {
    const params = new URLSearchParams(location.search);
    const handle = params.get("u");
    const id = params.get("v");
    if (handle && HANDLE.test(handle)) {
        if (profile?.handle.toLowerCase() !== handle.toLowerCase()) showProfile(handle, { push: false });
    } else if (profile) {
        hideProfile();
    }
    if (id && ID.test(id)) {
        if (feed?.items[feed.index]?.id === id) return;
        const index = profile && !profile.loading ? profile.videos.findIndex(v => v.id === id) : -1;
        if (index >= 0) openFeed(profile.videos, index, { type: "profile", state: profile, handle: profile.handle }, { push: false });
        else openSingle(id, { push: false });
    } else if (feed) {
        closeFeed({ silent: true });
    }
}
window.addEventListener("popstate", route);

async function start() {
    let signedIn = true;
    try {
        const res = await fetch("/api/tiktok/me", { credentials: "same-origin" });
        signedIn = res.status !== 401;
    } catch { /* offline: saved videos still play */ }
    if (!signedIn) {
        $("gate").hidden = false;
        return;
    }
    $("app").hidden = false;
    renderRecent();
    await loadLibrary();
    renderLibrary();
    route();
}

start();
