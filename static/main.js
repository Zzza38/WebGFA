import { createHomeFeed } from "./home-feed.js";
import { loadCatalog } from "./assets/js/offline-catalog.js";

async function revealReadyTitle() {
    const images = [...document.querySelectorAll('main img[data-src]')].filter(img => {
        const rect = img.getBoundingClientRect();
        const shelf = img.closest('.feed-shelf, .rank-list, .game-scroll')?.getBoundingClientRect();
        return rect.width && rect.height && rect.bottom > Math.max(0, shelf?.top ?? 0) &&
            rect.top < Math.min(innerHeight, shelf?.bottom ?? innerHeight) &&
            rect.left < Math.min(innerWidth, shelf?.right ?? innerWidth) && rect.right > Math.max(0, shelf?.left ?? 0);
    });
    const coversReady = Promise.allSettled(images.map(img => {
        img.loading = 'eager';
        return img.decode();
    }));
    // A stalled artwork host can leave decode() pending indefinitely.
    let deadline;
    try {
        await Promise.race([coversReady, new Promise(resolve => {
            deadline = setTimeout(resolve, 4000);
        })]);
    } finally {
        clearTimeout(deadline);
    }

    const title = document.querySelector('.home-title');
    const version = title.querySelector('.home-version');
    const effect = version.querySelector('.version-effect');
    const finish = () => {
        effect.remove();
        version.classList.add('is-finished');
    };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) finish();
    else {
        const beam = effect.querySelector('i');
        beam.addEventListener('animationend', finish, { once: true });
        beam.addEventListener('animationcancel', finish, { once: true });
    }
    title.classList.add('art-ready');
}

// Keydown Function (Put any events that happen on a key press here)
document.addEventListener('keydown', function (event) {
    if (event.ctrlKey && event.shiftKey && event.key?.toLowerCase() === 'l') {
        logout();
    }
    // "/" jumps to the catalog search unless the user is already typing somewhere.
    const target = event.target;
    const typing = target instanceof HTMLElement &&
        (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    if (event.key === '/' && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        searchInput.focus();
    }
});


// Fetch stuff from the server
async function logout() {
    const status = document.getElementById('logout-status');
    status.textContent = '';
    const response = await fetch('/api/logout', { method: 'POST' }).catch(() => null);
    if (!response?.ok) {
        status.textContent = 'Couldn’t log you out. Try again.';
        status.scrollIntoView({ block: 'nearest' });
        return;
    }
    localStorage.removeItem('loggedIn');
    // Forget the key that decrypts synced app sign-ins (static/assets/js/app-logins.js).
    await import('/assets/js/app-logins.js').then(() => self.WebGFAAppLogins.forget()).catch(() => {});
    window.location.href = "/login";
}

// ---------- Catalog state ----------
const searchInput = document.getElementById('searchG');
const catalogScroll = document.getElementById('catalog-scroll');
const gameStats = document.getElementById("gameStats");
const periodLabels = { monthly: "this month", weekly: "this week", allTime: "all time" };
const compactNumber = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

let allGames = [];
let allTools = [];
let allPopGames = [];
let gamesState = "loading";
let toolsState = "loading";
const RESULTS_PAGE = 60;
let results = [];
let resultsQuery = "";
let resultsShown = 0;
let resultsObserver;
const gameTiles = new Map();
const toolTiles = new Map();

// ---------- Artwork manifest ----------
const catalogMeta = document.querySelector('meta[name="webgfa-catalog"]')?.dataset ?? {};
const ARTWORK_MANIFESTS = [
    { path: "/assets/json/catalog-imports.json", type: "game", sourceRecords: true },
    { path: "/assets/json/game-artwork-sources.json", type: "game", sourceRecords: true },
    { path: "/assets/json/game-artwork.json", type: "game" },
    { path: "/assets/json/tool-artwork.json", type: "tool" },
    // Copies of the art above, shrunk to WebP and hosted on our own CDN. Last, so they win.
    { path: "/assets/json/game-artwork-cdn.json", type: "game", sourceRecords: true },
];
const artwork = { game: new Map(), tool: new Map() };

function safeArtworkUrl(value, allowRemote) {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const url = new URL(value.trim(), location.href);
        if (allowRemote && url.protocol === "https:" && !url.username && !url.password) return url.href;
        return url.origin === location.origin && ["http:", "https:"].includes(url.protocol) ? url.href : null;
    } catch {
        return null;
    }
}

function artworkFor(name, type) {
    const entries = artwork[type];
    return entries.get(name) ?? entries.get(name.trim()) ?? null;
}

async function loadArtwork() {
    let loaded = false;
    try {
        const response = await fetch(catalogMeta.artwork || "/api/artwork", { headers: { Accept: "application/json" } });
        if (response.ok) {
            const data = await response.json();
            const prefix = typeof data?.cdnPrefix === "string" ? data.cdnPrefix : "";
            if (data?.game && typeof data.game === "object") {
                for (const [label, value] of Object.entries(data.game)) {
                    if (typeof value !== "string") continue;
                    const resolved = /^(?:https?:|\/)/i.test(value) ? value : prefix + value;
                    const url = safeArtworkUrl(resolved, true);
                    if (url) artwork.game.set(label, url);
                }
                if (data.tool && typeof data.tool === "object") {
                    for (const [label, value] of Object.entries(data.tool)) {
                        const url = safeArtworkUrl(value, true);
                        if (url) artwork.tool.set(label, url);
                    }
                }
                loaded = true;
            }
        }
    } catch { /* fall back to individual manifests below */ }
    if (!loaded) {
        const manifests = await Promise.allSettled(ARTWORK_MANIFESTS.map(async ({ path, type, sourceRecords }) => {
            const response = await fetch(path, { headers: { Accept: "application/json" } });
            if (!response.ok) return [];
            const data = await response.json();
            if (!data || typeof data !== "object" || Array.isArray(data)) return [];
            return Object.entries(data).flatMap(([label, value]) => {
                const url = safeArtworkUrl(sourceRecords ? value?.image : value, sourceRecords || type === "tool");
                return url ? [{ type, label, url }] : [];
            });
        }));
        // The local manifest is last so a captured screenshot wins over a remote source.
        for (const result of manifests) {
            if (result.status !== "fulfilled") continue;
            for (const { type, label, url } of result.value) artwork[type].set(label, url);
        }
    }
    for (const tile of gameTiles.values()) applyArtwork(tile, tile.querySelector('.tile-cover'));
    for (const tile of toolTiles.values()) applyArtwork(tile, tile.querySelector('.tile-cover'), "tool");
}

// Keep the title visible until the image loads.
function applyArtwork(host, slot, type = "game") {
    const name = host.dataset.name;
    const src = artworkFor(name, type);
    const current = slot.querySelector('img');
    if (current && current.dataset.src === src) return;
    current?.remove();
    host.classList.remove('has-art');
    if (!src) return;

    const img = document.createElement('img');
    const isCover = slot.classList.contains('tile-cover');
    img.className = isCover ? 'tile-art' : '';
    img.alt = '';
    // Rank thumbnails stay hidden until they load, and hidden lazy images never start loading.
    img.loading = isCover ? 'lazy' : 'eager';
    img.decoding = 'async';
    img.draggable = false;
    img.dataset.src = src;
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('load', () => {
        if (img.naturalWidth > 0) host.classList.add('has-art');
    }, { once: true });
    img.addEventListener('error', () => {
        img.hidden = true;
        host.classList.remove('has-art');
    }, { once: true });
    img.src = src;
    slot.append(img);
}

// ---------- Helpers ----------
// Names use **text** to mark a bold suffix such as **HACKED**.
function nameFragment(name) {
    const fragment = document.createDocumentFragment();
    name.trim().split('**').forEach((part, index) => {
        if (!part) return;
        if (index % 2 === 1) {
            const bold = document.createElement('b');
            bold.textContent = part;
            fragment.append(bold);
        } else {
            fragment.append(part);
        }
    });
    return fragment;
}

function plainName(name) {
    return name.replaceAll('**', '').trim();
}

function playsText(game, period) {
    const plays = Number(game[period]) || 0;
    const playsLabel = `${compactNumber.format(plays)} ${plays === 1 ? "play" : "plays"} ${periodLabels[period]}`;
    // Skip "0s total playtime" for games nobody has played long enough to log time.
    if (!(Number(game.playtimeMs) >= 1000)) return playsLabel;
    return `${playsLabel} · ${window.WebGFA.formatPlaytime(game.playtimeMs)} total playtime`;
}

function isPlayable(link) {
    return Boolean(link) && link !== '/404.html';
}

const cloudRequirements = "Xbox account, game purchase and controller required. Cloud access varies by region.";
function setGameLink(anchor, link) {
    anchor.href = link;
    if (anchor.origin === "https://www.xbox.com" && anchor.pathname.startsWith("/en-US/play/games/")) {
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.title = cloudRequirements;
    }
}

function showStats(game) {
    const rows = [["Monthly plays", game.monthly || 0], ["Weekly plays", game.weekly || 0],
        ["All time plays", game.allTime || 0], ["Total playtime", window.WebGFA.formatPlaytime(game.playtimeMs)]];
    gameStats.replaceChildren(...rows.map(([label, value]) => {
        const row = document.createElement('div');
        const name = document.createElement('span');
        name.textContent = label;
        const strong = document.createElement('strong');
        strong.textContent = typeof value === 'number' ? value.toLocaleString() : value;
        row.append(name, strong);
        return row;
    }));
    gameStats.style.display = "block";
}

function hideStats() {
    gameStats.style.display = "none";
}

function attachStats(element) {
    element.addEventListener("mouseenter", () => element._game && showStats(element._game));
    element.addEventListener("mouseleave", hideStats);
}

function sortGames(games, sortBy) {
    const sorted = [...games];
    if (sortBy == "alphabetical") sorted.sort((a, b) => plainName(a.name).localeCompare(plainName(b.name)));
    else sorted.sort((a, b) => (b[sortBy] || 0) - (a[sortBy] || 0) || plainName(a.name).localeCompare(plainName(b.name)));
    return sorted;
}

// Game Link Loading Code
async function loadGames() {
    try {
        const { base } = await loadCatalog('games', catalogMeta.public ? null : catalogMeta.games || '/api/getGames');
        allGames = Object.entries(base).map(([name, link]) => ({ name, link }));
        gamesState = "ready";
        applyPopularity();
        filterGames();
    } catch (e) {
        gamesState = "failed";
        console.error(e);
        filterGames();
    }
}
async function loadTools() {
    try {
        const toolsJSON = await loadCatalog('tools', catalogMeta.public ? null : catalogMeta.tools || '/api/getTools');
        const tools = toolsJSON.base;
        let names = Object.keys(tools);
        let links = Object.values(tools);
        allTools = names.map((name, index) => ({
            name,
            link: links[index],
        }));
        allTools.sort((a, b) => a.name.localeCompare(b.name));
        toolsState = "ready";
        filterGames();
    } catch (e) {
        toolsState = "failed";
        console.error(e);
        filterGames();
    }
}
async function loadPopGames() {
    try {
        const response = await fetch('/api/getPopGames');
        if (!response.ok) throw new Error(`HTTP error! Status: ${response.status}`);
        const games = await response.json();

        allPopGames = Object.keys(games).map(name => ({
            name,
            allTime: games[name].allTime,
            monthly: games[name].monthly,
            weekly: games[name].weekly,
            playtimeMs: games[name].playtimeMs ?? 0,
        }));
        applyPopularity();
        filterGames();
    } catch (e) {
        console.error(e);
    }
}
function applyPopularity() {
    const byName = new Map(allPopGames.map(game => [game.name, game]));
    allGames = allGames.map(({ name, link }) => ({ ...byName.get(name), name, link }));
}
// Phones type curly apostrophes, and the names have straight ones.
const plainKey = text => text.toLowerCase().replace(/[‘’]/g, "'");
const looseKey = text => text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const nameKeys = new Map();
function nameKey(name) {
    if (!nameKeys.has(name)) nameKeys.set(name, { plain: plainKey(plainName(name)), loose: looseKey(plainName(name)) });
    return nameKeys.get(name);
}
function filterGames() {
    // The tile under the pointer can go away without a mouseleave.
    hideStats();
    const query = plainKey(searchInput.value.trim());
    // "papas" finds Papa's and "spiderman" finds Spider-Man. Shorter text would match across words, like "eat" in "the attic".
    const loose = looseKey(query);
    const matches = item => nameKey(item.name).plain.includes(query) ||
        loose.length >= 4 && nameKey(item.name).loose.includes(loose);
    feed.updatePanels();
    if (document.querySelector('#catalog-panel').hidden) resultsQuery = ""; // Typing the same text again starts at the top.
    else renderGames(allGames.filter(matches));
    if (!document.querySelector('#tools-panel').hidden) renderTools(query ? allTools.filter(matches) : allTools);
}

// ---------- Rendering ----------
function createCatalogTile(item) {
    const a = document.createElement('a');
    a.className = 'game-link game-tile';
    a.dataset.name = item.name;

    const cover = document.createElement('span');
    cover.className = 'tile-cover';
    const face = document.createElement('span');
    face.className = 'tile-face';
    face.setAttribute('aria-hidden', 'true');
    const faceTitle = document.createElement('span');
    faceTitle.className = 'tile-face-title';
    faceTitle.append(nameFragment(item.name));
    face.append(faceTitle);
    cover.append(face);

    const caption = document.createElement('span');
    caption.className = 'tile-caption';
    const name = document.createElement('span');
    name.className = 'tile-name';
    name.append(nameFragment(item.name));
    caption.append(name);

    a.append(cover, caption);
    return a;
}

// Game Link Rendering Code
function gameTile(game) {
    const key = `${game.name}\u0000${game.link}`;
    let tile = gameTiles.get(key);
    if (!tile) {
        tile = createCatalogTile(game);
        const meta = document.createElement('span');
        meta.className = 'tile-meta';
        tile.querySelector('.tile-caption').append(meta);
        if (!game.link.startsWith("https://www.xbox.com/")) attachStats(tile);
        gameTiles.set(key, tile);
    }
    tile._game = game;
    setGameLink(tile, game.link);
    tile.querySelector('.tile-meta').textContent = tile.target === "_blank" ? tile.title : playsText(game, "monthly");
    applyArtwork(tile, tile.querySelector('.tile-cover'));
    return tile;
}
// One letter matches most of the catalog, so the rest of the tiles wait until the last one comes near.
function showMoreResults(amount = RESULTS_PAGE) {
    const gameLinks = document.getElementById('game-links');
    gameLinks.append(...results.slice(resultsShown, resultsShown + amount).map(gameTile));
    resultsShown = Math.min(results.length, resultsShown + amount);
    resultsObserver.disconnect();
    if (resultsShown < results.length) resultsObserver.observe(gameLinks.lastElementChild);
}
function showResultsTo(top) {
    while (resultsShown < results.length && catalogScroll.scrollHeight < top + catalogScroll.clientHeight) showMoreResults();
}
function renderGames(games) {
    const visible = sortGames(games, "alphabetical").filter(game => isPlayable(game.link));
    resultsObserver ??= new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) showMoreResults();
    }, { root: catalogScroll, rootMargin: '450px 0px' });
    // Popularity and artwork arrive later and draw the same search again. Keep what was already on the page then.
    const sameQuery = searchInput.value === resultsQuery;
    if (!sameQuery) catalogScroll.scrollTop = 0;
    const amount = sameQuery ? Math.max(RESULTS_PAGE, resultsShown) : RESULTS_PAGE;
    results = visible;
    resultsQuery = searchInput.value;
    resultsShown = 0;
    document.getElementById('game-links').replaceChildren();
    showMoreResults(amount);

    const total = allGames.filter(game => isPlayable(game.link)).length || visible.length;
    const query = searchInput.value.trim();
    document.getElementById('games-count').textContent = query ? `${visible.length} of ${total}` : String(total || '');
    const empty = document.getElementById('games-empty');
    empty.hidden = visible.length > 0 || !query;
    if (allGames.length === 0 && gamesState === "loading") {
        empty.textContent = "Loading games…";
    } else if (allGames.length === 0 && gamesState === "failed") {
        empty.textContent = "Games couldn't load. Reload to try again.";
    } else {
        empty.textContent = `No games match "${query}". Try the request form below.`;
    }
    reloadCustomization();
}
function renderTools(tools) {
    const toolLinks = document.getElementById('tool-links');
    const visible = tools.filter(tool => isPlayable(tool.link));

    const tiles = visible.map(tool => {
        const key = `${tool.name}\u0000${tool.link}`;
        let a = toolTiles.get(key);
        if (!a) {
            a = createCatalogTile(tool);
            a.classList.add("tool-tile");
            toolTiles.set(key, a);
        }
        a.href = tool.link;
        applyArtwork(a, a.querySelector('.tile-cover'), "tool");
        return a;
    });
    toolLinks.replaceChildren(...tiles);

    const query = searchInput.value.trim();
    document.getElementById('tools-count').textContent = query ? `${visible.length} of ${allTools.filter(t => isPlayable(t.link)).length}` : String(visible.length || '');
    const empty = document.getElementById('tools-empty');
    empty.hidden = visible.length > 0;
    if (allTools.length === 0 && toolsState === "loading") {
        empty.textContent = "Loading tools…";
    } else if (allTools.length === 0 && toolsState === "failed") {
        empty.textContent = "Tools couldn't load. Reload to try again.";
    } else {
        empty.textContent = query ? `No tools match "${query}".` : "No tools available.";
    }
    reloadCustomization();
}
function reloadCustomization() {
    window.WebGFA?.applyCustomization?.();
}




// Follows the pointer, and flips to the other side of it near the right or bottom edge so it stays on screen.
document.addEventListener("mousemove", (event) => {
    if (gameStats.style.display !== "block") return;
    const gap = 14;
    const { offsetWidth: width, offsetHeight: height } = gameStats;
    const left = event.clientX + gap + width > innerWidth - 8 ? event.clientX - gap - width : event.clientX + gap;
    const top = event.clientY + gap + height > innerHeight - 8 ? event.clientY - gap - height : event.clientY + gap;
    gameStats.style.left = `${Math.max(8, left)}px`;
    gameStats.style.top = `${Math.max(8, top)}px`;
});

// Run all the necessary functions to initialize
const feed = createHomeFeed({
    searchInput, createCatalogTile, setGameLink, applyArtwork, plainName, filterGames, playsText, attachStats, hideStats, showResultsTo,
    getGames: () => allGames, getTools: () => allTools,
});
searchInput.addEventListener('input', filterGames);
searchInput.addEventListener('keydown', event => {
    if (event.key === 'Escape' && searchInput.value) {
        searchInput.value = '';
        filterGames();
    }
});
reloadCustomization();
feed.prefetch();
Promise.allSettled([loadTools(), loadGames(), loadPopGames(), loadArtwork()])
    .then(() => feed.start())
    .finally(revealReadyTitle)
    .catch(error => console.error('Homepage initialization failed', error));
