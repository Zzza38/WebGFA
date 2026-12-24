const HOUR = 60 * 60 * 1000;
const PAGE_SIZE = 36;
const byId = id => document.getElementById(id);
const batchId = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');

function stored(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function store(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* The feed still works without persistence. */ }
}
function post(event) {
    return fetch('/api/recommendation-event', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event), keepalive: true,
    }).then(response => {
        if (!response.ok) throw new Error('Could not save that preference.');
    });
}

export function createHomeFeed({ searchInput, createCatalogTile, setGameLink, applyArtwork, plainName, filterGames, playsText, attachStats, getGames, getTools }) {
    const profile = document.querySelector('meta[name="webgfa-player"]')?.content;
    const offline = Boolean(document.querySelector('meta[name="webgfa-catalog"][data-public]'));
    const key = 'webgfa-feed-v2-' + profile;
    const snapshotKey = key + '-cards';
    const state = profile ? stored(key) : null;
    const returning = state && Date.now() - state.lastSeen < HOUR;
    const buttons = [...document.querySelectorAll('[data-browse]')];
    const picks = byId('search-picks');
    const refreshButton = byId('refresh-feed');
    const more = byId('more-feed');
    const favoritesList = byId('favorites-list');
    const discoveryList = byId('discovery-list');
    const grid = byId('personal-grid');
    const feedScroll = byId('feed-scroll');
    const catalogScroll = byId('catalog-scroll');
    let tab = returning && buttons.some(b => b.dataset.browse === state.tab) ? state.tab : 'feed';
    let batch = returning && typeof state.batch === 'string' ? state.batch : batchId();
    let rendered = 0;
    let feed;
    let gridTotal = 0;
    let gridOffset = 0;
    let gridLoading = null;
    let prefetched = null;
    let games;
    let tools;
    let ready = false;
    let requestId = 0;
    let leftAt = document.hidden ? Date.now() : null;
    let wasNavigatedAway = false;
    let saveTimer;
    let liveSuggestions = [];
    const timers = new Map();
    const seen = new Set();
    // Dismissed from this batch. The server only ranks these lower, so later pages can still include them.
    let dismissed = new Set();
    // Discoveries a refresh asked to replace. Later pages must ask the same way, or their order shifts.
    let avoid = [];
    const pending = new Set();
    let flushTimer;
    let observer;

    if (returning) searchInput.value = state.query ?? '';
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

    function savePosition() {
        if (!ready || !profile) return;
        store(key, { tab, batch, lastSeen: leftAt ?? Date.now(), y: scrollY, count: rendered,
            favoritesX: favoritesList.scrollLeft, discoveriesX: discoveryList.scrollLeft,
            feedY: feedScroll.scrollTop, catalogY: catalogScroll.scrollTop, query: searchInput.value });
    }

    function saveCards() {
        if (profile) store(snapshotKey, { batch, feed, gridTotal, gridOffset, dismissed: [...dismissed], avoid });
    }

    function flush() {
        clearTimeout(flushTimer);
        flushTimer = null;
        if (!pending.size) return;
        const items = [...pending].slice(0, 32);
        for (const name of items) pending.delete(name);
        const visit = batch;
        post({ type: 'impressions', items, visit }).catch(() => {
            if (batch === visit) for (const name of items) seen.delete(name);
        });
        if (pending.size) flushTimer = setTimeout(flush, 200);
    }

    function cancelTimers() {
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
    }

    function watchCards() {
        if (!('IntersectionObserver' in window)) return;
        observer ??= new IntersectionObserver(entries => {
            for (const entry of entries) {
                const card = entry.target;
                clearTimeout(timers.get(card));
                timers.delete(card);
                if (document.hidden || byId('feed-panel').hidden || entry.intersectionRatio < .6 || seen.has(card.dataset.name)) continue;
                timers.set(card, setTimeout(() => {
                    timers.delete(card);
                    if (document.hidden || byId('feed-panel').hidden || !card.isConnected || seen.has(card.dataset.name)) return;
                    seen.add(card.dataset.name);
                    pending.add(card.dataset.name);
                    flushTimer ??= setTimeout(() => { flushTimer = null; flush(); }, 500);
                }, 1200));
            }
        }, { threshold: [.6] });
    }

    function updatePanels() {
        const searching = Boolean(searchInput.value.trim());
        byId('feed-panel').hidden = searching || tab !== 'feed';
        byId('catalog-panel').hidden = !searching;
        byId('tools-panel').hidden = !searching && tab !== 'tools';
        refreshButton.hidden = offline || byId('feed-panel').hidden;
        for (const button of buttons) button.setAttribute('aria-pressed', String(!searching && button.dataset.browse === tab));
        updatePicks();
    }

    function choice(item, group, fromSearch = false) {
        savePosition();
        post({ type: 'choice', name: item.name, lane: item.lane ?? '', group, fromSearch }).catch(() => {});
    }

    document.addEventListener('click', event => {
        const link = event.target.closest?.('a');
        if (!link || !tools || link.origin === location.origin) return;
        const tool = [...tools.values()].find(item => new URL(item.link, location.href).href === link.href);
        if (tool) post({ type: 'tool', name: tool.name }).catch(() => {});
    });

    // One tap: fewer games like this one. The card leaves the feed right away.
    async function fewerLike(item, wrapper, button) {
        button.disabled = true;
        try {
            await post({ type: 'similar', game: item.name, source: '' });
            const same = other => other.kind === item.kind && other.name === item.name;
            dismissed.add(item.kind + ':' + item.name);
            feed.discoveries = feed.discoveries.filter(other => !same(other));
            const index = feed.grid.findIndex(same);
            if (index >= 0) {
                feed.grid.splice(index, 1);
                if (index < rendered) rendered--;
            }
            saveCards();
            savePosition();
            wrapper.classList.add('feed-card--dismissed');
            setTimeout(() => wrapper.remove(), 220);
            byId('feed-status').textContent = 'You’ll see fewer games like ' + plainName(item.name) + '.';
        } catch {
            button.disabled = false;
            byId('feed-status').textContent = 'Couldn’t save that. Try again.';
        }
    }

    function card(item, group) {
        const wrapper = document.createElement('div');
        wrapper.className = 'feed-card';
        wrapper.dataset.name = item.name;
        const link = createCatalogTile(item);
        setGameLink(link, item.url);
        link.addEventListener('click', () => choice(item, group));
        const caption = link.querySelector('.tile-caption');
        const reason = document.createElement('span');
        reason.className = 'feed-reason';
        reason.textContent = link.target === '_blank' ? link.title : plainName(item.reason || '');
        caption.append(reason);
        if (item.kind === 'Game' && !link.target) {
            const game = games.get(item.name);
            if (game) {
                link._game = game;
                attachStats(link);
                if (group !== 'favorite') {
                    const meta = document.createElement('span');
                    meta.className = 'tile-meta';
                    meta.textContent = playsText(game, 'monthly');
                    caption.append(meta);
                }
            }
        }
        applyArtwork(link, link.querySelector('.tile-cover'), item.kind === 'App' ? 'tool' : 'game');
        wrapper.append(link);
        if (item.kind === 'Game' && group !== 'favorite') {
            const menu = document.createElement('button');
            menu.type = 'button';
            menu.className = 'card-feedback feed-icon';
            menu.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/></svg>';
            menu.setAttribute('aria-label', 'Fewer games like ' + plainName(item.name));
            menu.title = 'Fewer games like this';
            menu.addEventListener('click', event => { event.preventDefault(); fewerLike(item, wrapper, menu); });
            wrapper.append(menu);
            observer?.observe(wrapper);
        }
        return wrapper;
    }

    async function loadMoreGrid() {
        if (!feed || gridOffset >= gridTotal) return;
        if (gridLoading) return gridLoading;
        const activeBatch = batch;
        const params = new URLSearchParams({ seed: activeBatch, home: 'true', parts: 'grid', offset: String(gridOffset), limit: '180' });
        for (const name of avoid) params.append('avoid', name);
        gridLoading = (async () => {
            try {
                const response = await fetch('/api/recommendations?' + params, { cache: 'no-store' });
                if (!response.ok) return;
                const data = await response.json();
                if (batch !== activeBatch || !Array.isArray(data?.grid)) return;
                gridOffset += data.grid.length;
                if (typeof data.gridTotal === 'number') gridTotal = data.gridTotal;
                const existing = new Set([...dismissed, ...[...feed.favorites, ...feed.discoveries, ...feed.grid].map(i => i.kind + ':' + i.name)]);
                for (const item of data.grid) {
                    if (available(item) && !existing.has(item.kind + ':' + item.name)) {
                        existing.add(item.kind + ':' + item.name);
                        feed.grid.push(item);
                    }
                }
                if (!data.grid.length) gridOffset = gridTotal;
                saveCards();
            } catch { /* keep current grid */ } finally {
                gridLoading = null;
                more.hidden = rendered >= feed.grid.length && gridOffset >= gridTotal;
            }
        })();
        return gridLoading;
    }

    function appendGrid(amount) {
        if (!feed) return;
        const next = feed.grid.slice(rendered, rendered + amount);
        grid.append(...next.map(item => card(item, 'grid')));
        rendered += next.length;
        more.hidden = rendered >= feed.grid.length && gridOffset >= gridTotal;
        if (rendered + PAGE_SIZE >= feed.grid.length && gridOffset < gridTotal) {
            loadMoreGrid();
        }
    }

    function render(count = PAGE_SIZE) {
        observer?.disconnect();
        cancelTimers();
        favoritesList.replaceChildren(...feed.favorites.map(item => card(item, 'favorite')));
        discoveryList.replaceChildren(...feed.discoveries.map(item => card(item, 'discovery')));
        byId('favorites-section').hidden = !feed.favorites.length;
        byId('discoveries-section').hidden = !feed.discoveries.length;
        byId('grid-section').hidden = !feed.grid.length;
        grid.replaceChildren();
        rendered = 0;
        appendGrid(count);
        renderPicks();
        updatePanels();
    }

    function renderPicks() {
        liveSuggestions = feed?.search ?? [];
        const group = document.createDocumentFragment();
        for (const [key, title] of [['favorite', 'Favorites'], ['discovery', 'Discoveries']]) {
            const matches = liveSuggestions.filter(item => item.group === key);
            if (!matches.length) continue;
            const label = document.createElement('div');
            label.className = 'suggest-heading';
            label.textContent = title;
            group.append(label);
            for (const item of matches) {
                const link = document.createElement('a');
                setGameLink(link, item.url);
                link.textContent = item.kind + ' › ' + plainName(item.name) + (link.target ? ' · ' + link.title : '');
                link.addEventListener('click', () => choice(item, key, true));
                group.append(link);
            }
        }
        picks.replaceChildren(group);
        updatePicks();
    }
    function updatePicks() {
        picks.hidden = !(picks.children.length && !searchInput.value && searchInput.parentElement.contains(document.activeElement));
    }
    searchInput.addEventListener('focus', updatePicks);
    searchInput.parentElement.addEventListener('focusout', () => setTimeout(updatePicks, 0));
    searchInput.parentElement.addEventListener('keydown', event => {
        if (event.key === 'Escape') { picks.hidden = true; return; }
        if (!['ArrowDown', 'ArrowUp'].includes(event.key) || picks.hidden) return;
        const links = [...picks.querySelectorAll('a')];
        if (!links.length) return;
        event.preventDefault();
        const current = links.indexOf(document.activeElement);
        const next = (current < 0 && event.key === 'ArrowUp') ? links.length - 1 :
            (current + (event.key === 'ArrowDown' ? 1 : -1) + links.length) % links.length;
        links[next].focus();
    });

    function available(item) {
        const entry = (item?.kind === 'App' ? tools : games)?.get(item?.name);
        return entry && item.url === entry.link;
    }
    function checked(data) {
        const result = {};
        for (const group of ['favorites', 'discoveries', 'grid', 'search']) {
            if (!Array.isArray(data?.[group])) throw new Error('Incomplete recommendations');
            result[group] = data[group].filter(available);
        }
        return result;
    }

    function prefetch() {
        if (offline || prefetched) return;
        const saved = returning ? stored(snapshotKey) : null;
        const canResume = Boolean(returning && saved?.batch === batch && Array.isArray(saved?.feed?.grid) && saved.feed.grid.length > 0);
        const params = new URLSearchParams({ seed: batch, home: 'true' });
        if (canResume) params.set('parts', 'resume');
        else params.set('limit', '108');
        // load() resumes with the same list, so the answer has to leave out the same games.
        if (saved?.batch === batch && Array.isArray(saved.avoid)) for (const name of saved.avoid) params.append('avoid', name);
        const promise = fetch('/api/recommendations?' + params, { cache: 'no-store' })
            .then(response => {
                if (!response.ok) throw new Error('Feed unavailable');
                return response.json();
            });
        // Prevent unhandled rejection if start() never consumes it.
        promise.catch(() => {});
        prefetched = { seed: batch, resumeOnly: canResume, promise };
    }

    async function load({ refresh = false, resume = false } = {}) {
        const id = ++requestId;
        const old = feed;
        const nextBatch = refresh || !resume ? batchId() : batch;
        const resumeWithGrid = Boolean(resume && old?.grid?.length);
        const params = new URLSearchParams({ seed: nextBatch, home: 'true' });
        const nextAvoid = refresh ? (old?.discoveries ?? []).map(item => item.name) : resume ? avoid : [];
        for (const name of nextAvoid) params.append('avoid', name);
        if (resumeWithGrid) params.set('parts', 'resume');
        else params.set('limit', '108');
        refreshButton.disabled = true;
        const status = byId('feed-status');
        try {
            let data;
            const pendingFetch = prefetched;
            prefetched = null;
            if (!refresh && pendingFetch && pendingFetch.seed === nextBatch && pendingFetch.resumeOnly === resumeWithGrid) {
                data = await pendingFetch.promise;
            } else {
                const response = await fetch('/api/recommendations?' + params, { cache: 'no-store' });
                if (!response.ok) throw new Error('Feed unavailable');
                data = await response.json();
            }
            if (id !== requestId) return;
            const fresh = checked(data);
            if (resume && old) {
                const played = new Set(data.played ?? []);
                const retained = old.discoveries.filter(item => !played.has(item.name));
                for (const item of fresh.discoveries) {
                    if (retained.length >= old.discoveries.length) break;
                    if (!dismissed.has(item.kind + ':' + item.name) && !retained.some(oldItem => oldItem.name === item.name)) retained.push(item);
                }
                fresh.discoveries = retained;
                fresh.grid = old.grid.filter(item => !retained.some(pick => pick.name === item.name));
                fresh.favorites = old.favorites.length ? old.favorites : fresh.favorites;
            } else {
                gridOffset = Array.isArray(data.grid) ? data.grid.length : 0;
                gridTotal = typeof data.gridTotal === 'number' ? data.gridTotal : gridOffset;
            }
            const occupied = new Set([...fresh.favorites, ...fresh.discoveries].map(i => i.kind + ':' + i.name));
            fresh.grid = fresh.grid.filter(i => !occupied.has(i.kind + ':' + i.name));
            flush();
            feed = fresh;
            batch = nextBatch;
            avoid = nextAvoid;
            if (!resume) {
                seen.clear();
                dismissed.clear();
            }
            saveCards();
            status.textContent = feed.grid.length || feed.discoveries.length || feed.favorites.length ? '' : 'No games available yet.';
        } catch {
            if (id !== requestId) return;
            status.textContent = 'Recommendations couldn’t update. Use refresh to try again.';
        } finally {
            if (id === requestId) refreshButton.disabled = false;
        }
        if (feed) render(resume ? Math.max(PAGE_SIZE, Number(state?.count) || 0) : PAGE_SIZE);
    }

    function restorePosition() {
        favoritesList.scrollLeft = state.favoritesX || 0;
        discoveryList.scrollLeft = state.discoveriesX || 0;
        feedScroll.scrollTop = state.feedY || 0;
        catalogScroll.scrollTop = state.catalogY || 0;
        window.scrollTo({ top: state.y || 0, behavior: 'instant' });
    }
    async function start() {
        games = new Map(getGames().map(item => [item.name, item]));
        tools = new Map(getTools().map(item => [item.name, item]));
        if (offline) {
            const requests = await caches.open('webgfa-offline-files-v1').then(cache => cache.keys()).catch(() => []);
            const saved = new Set(requests.map(request => request.url));
            const favorites = [...games.values()].flatMap(({ name, link }) => {
                const url = new URL(link, location.origin);
                if (url.origin !== location.origin || !url.pathname.startsWith('/games/')) return [];
                url.hash = '';
                url.pathname = url.pathname.replace(/\/index\.html$/i, '/');
                if (!url.pathname.endsWith('/') && !/\.html?$/i.test(url.pathname)) url.pathname += '/';
                return saved.has(url.href) ? [{ name, url: link, kind: 'Game' }] : [];
            });
            byId('favorites-title').textContent = 'Saved on this device';
            byId('feed-status').textContent = favorites.length ? '' : 'Open a game while you’re online to save it here.';
            feed = { favorites, discoveries: [], grid: [], search: [] };
            render();
            filterGames();
            return;
        }
        watchCards();
        if (returning) {
            const saved = stored(snapshotKey);
            if (saved?.batch === batch) {
                try {
                    dismissed = new Set(Array.isArray(saved.dismissed) ? saved.dismissed : []);
                    avoid = Array.isArray(saved.avoid) ? saved.avoid : [];
                    feed = checked(saved.feed);
                    gridTotal = typeof saved.gridTotal === 'number' ? saved.gridTotal : feed.grid.length;
                    gridOffset = typeof saved.gridOffset === 'number' ? saved.gridOffset : feed.grid.length;
                } catch { /* Request a fresh copy. */ }
            }
        }
        await load({ resume: Boolean(returning) });
        filterGames();
        if (returning) restorePosition();
        ready = true;
        savePosition();
        if ('IntersectionObserver' in window) {
            new IntersectionObserver(entries => {
                if (entries.some(entry => entry.isIntersecting) && !more.hidden) {
                    if (rendered >= feed.grid.length && gridOffset < gridTotal) loadMoreGrid().then(() => appendGrid(PAGE_SIZE));
                    else appendGrid(PAGE_SIZE);
                }
            }, { root: feedScroll, rootMargin: '450px 0px' }).observe(more);
        }
    }
    more.addEventListener('click', () => {
        if (rendered >= feed.grid.length && gridOffset < gridTotal) loadMoreGrid().then(() => appendGrid(PAGE_SIZE));
        else appendGrid(PAGE_SIZE);
    });
    refreshButton.addEventListener('click', async () => {
        if (!ready) return;
        await load({ refresh: true });
        savePosition();
    });
    for (const button of buttons) button.addEventListener('click', () => {
        tab = button.dataset.browse;
        searchInput.value = '';
        filterGames();
        savePosition();
    });

    function queueSave() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(savePosition, 180);
    }
    for (const surface of [window, feedScroll, catalogScroll]) surface.addEventListener('scroll', queueSave, { passive: true });
    function leave() {
        leftAt ??= Date.now();
        savePosition();
        cancelTimers();
        flush();
    }
    async function enter() {
        if (wasNavigatedAway || document.hidden || leftAt === null) return;
        const away = Date.now() - leftAt;
        leftAt = null;
        if (ready && away >= HOUR) {
            tab = 'feed';
            searchInput.value = '';
            filterGames();
            await load({ refresh: true });
            window.scrollTo({ top: 0, behavior: 'instant' });
        } else if (ready) {
            observer?.disconnect();
            for (const card of document.querySelectorAll('#feed-panel .card-feedback')) observer?.observe(card.parentElement);
        }
        savePosition();
    }
    document.addEventListener('visibilitychange', () => document.hidden ? leave() : enter());
    window.addEventListener('pagehide', () => {
        wasNavigatedAway = true;
        leave();
    });
    window.addEventListener('pageshow', event => {
        // Back can revive an old document after gameplay or a change of account.
        // A fresh response supplies the current profile and rechecks played titles.
        if (event.persisted) location.reload();
        else enter();
    });
    return { prefetch, start, updatePanels };
}
