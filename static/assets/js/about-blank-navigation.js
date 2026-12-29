import { loadCatalog } from "./offline-catalog.js";

// toolbar.html keeps the page frame in a shadow root, out of reach of styles added to the tab. A copy of the
// toolbar saved for offline use before that still has it in the document.
const frame = document.getElementById("webgfa-page-host")?.shadowRoot?.getElementById("webgfa-page") ?? document.getElementById("webgfa-page");
// What sits in the page's layout in the frame's place: its shadow host, or the frame itself.
const frameSlot = frame.getRootNode().host ?? frame;
// The focused element, followed into shadow roots. For a frame in one, the document names only the host.
const focused = () => {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element;
};
const filterSafe = value => window.WebGFA?.filterSafe?.(value) ?? value;
const home = new URL("/", import.meta.url);
const nav = document.createElement("nav");
nav.className = "toolbar";
nav.setAttribute("aria-label", filterSafe("WеbGFА navigation"));
nav.innerHTML = `
    <button id="page-back" type="button" aria-label="Go back" title="Go back" disabled>
        <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5m7-7-7 7 7 7"/></svg>
    </button>
    <button id="page-home" type="button" aria-label="Go home" title="Go home">
        <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m3 11 9-7 9 7M5 10v10h5v-5h4v5h5V10"/></svg>
    </button>
    <button id="page-forward" type="button" aria-label="Go forward" title="Go forward" disabled>
        <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-7-7 7 7-7 7"/></svg>
    </button>
    <button id="page-reload" type="button" aria-label="Reload page" title="Reload page" disabled>
        <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5v5h-5m5 0a8 8 0 1 0 .2 5"/></svg>
    </button>
    <div class="search">
        <svg class="toolbar-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/></svg>
        <input id="catalog-search" type="search" role="combobox" aria-label="Search apps and games"
            placeholder="Search apps and games" aria-autocomplete="list" aria-expanded="false"
            aria-controls="catalog-results" autocomplete="off">
        <div class="search-panel" hidden>
            <ul id="catalog-results" role="listbox" aria-label="Search results"></ul>
            <p class="search-status" role="status"></p>
        </div>
    </div>
    <button id="page-quasar" type="button" aria-label="Open Quasar" title="Quasar" aria-expanded="false" hidden></button>
    <button id="page-fullscreen" type="button" aria-label="Full screen" title="Full screen (Esc to exit)">
        <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5"/></svg>
    </button>
    <div class="states">
        <button id="page-states" type="button" aria-label="Save states" title="Save states"
            aria-haspopup="dialog" aria-expanded="false" aria-controls="states-panel">
            <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 3v6h8V3M7 21v-7h10v7"/></svg>
        </button>
        <div id="states-panel" class="report-panel states-panel" role="dialog" aria-labelledby="states-heading" hidden>
            <div class="states-head">
                <h2 id="states-heading">Save states</h2>
                <button type="button" class="report-close states-close" aria-label="Close" title="Close (Esc)">
                    <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
                </button>
            </div>
            <p class="report-page states-game"></p>
            <form class="states-form">
                <input id="state-name" type="text" maxlength="80" autocomplete="off" aria-label="Name this save state">
                <button type="submit" class="states-save">Save</button>
            </form>
            <p class="report-status states-status" role="status"></p>
            <ul class="states-list" aria-label="Save states for this game"></ul>
            <a class="states-all" href="/tools/fileSave/" target="webgfa-page">All saves and states</a>
        </div>
    </div>
    <button id="page-leaderboard" type="button" aria-label="Leaderboard" title="Leaderboard" aria-haspopup="dialog" aria-controls="leaderboard-panel" hidden>
        <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4h8v5a4 4 0 0 1-8 0zm0 2H5v1a3 3 0 0 0 3 3m8-4h3v1a3 3 0 0 1-3 3m-4 3v4m-4 3h8m-6 0 .5-3h3l.5 3"/></svg>
    </button>
    <dialog id="leaderboard-panel" class="report-panel" aria-labelledby="leaderboard-title">
        <div class="states-head">
            <h2 id="leaderboard-title"></h2>
            <button class="report-close" type="button" aria-label="Close leaderboard" title="Close (Esc)" autofocus>
                <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
            </button>
        </div>
    </dialog>
    <div class="report">
        <button id="page-report" type="button" aria-label="Report a broken game" title="Report a broken game"
            aria-haspopup="dialog" aria-expanded="false" aria-controls="report-panel">
            <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 21V4m0 0h11l-2 4 2 4H5"/></svg>
        </button>
        <form id="report-panel" class="report-panel report-dialog" role="dialog"
            aria-labelledby="report-heading" aria-describedby="report-page" hidden>
            <div class="report-head">
                <span class="report-badge" aria-hidden="true">
                    <svg class="toolbar-icon" viewBox="0 0 24 24"><path d="M5 21V4m0 0h11l-2 4 2 4H5"/></svg>
                </span>
                <div class="report-titles">
                    <h2 id="report-heading">Report a problem</h2>
                    <p class="report-page" id="report-page"></p>
                </div>
                <button type="button" class="report-close" aria-label="Close" title="Close (Esc)">
                    <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>
                </button>
            </div>
            <fieldset class="report-fieldset">
                <legend class="report-eyebrow">What's wrong?</legend>
                <div class="report-reasons"></div>
            </fieldset>
            <div class="report-note-field">
                <label class="report-eyebrow" for="report-note">
                    <span class="report-note-title">Anything else?</span>
                    <span class="report-optional">Optional</span>
                </label>
                <textarea id="report-note" maxlength="1000" rows="3" placeholder="What happened, or what you clicked"></textarea>
            </div>
            <p class="report-privacy">Technical details about this page (errors, load times, performance) are sent with your report. No passwords, page contents or cookies.</p>
            <p class="report-status" role="status"></p>
            <div class="report-actions">
                <button type="button" class="report-debug" title="Collect browser and site diagnostics">Debug info</button>
                <button type="button" class="report-cancel">Cancel</button>
                <button type="submit" class="report-send">Send report</button>
            </div>
        </form>
    </div>
`;
frameSlot.before(nav);

const back = nav.querySelector("#page-back");
const forward = nav.querySelector("#page-forward");
const reload = nav.querySelector("#page-reload");
const search = nav.querySelector("#catalog-search");
const panel = nav.querySelector(".search-panel");
const results = nav.querySelector("#catalog-results");
const status = nav.querySelector(".search-status");
const visitedPages = [];
let pageIndex = -1;
let pendingPage;
let offsite = false; // A link on the current page took the frame to another site, whose address can't be read.

// Proxied apps report each page they open by replacing their own ?to= address, so those stay separate pages.
const isProxied = url => new URL(url).searchParams.has("to");
const previousIndex = () => offsite ? pageIndex : pageIndex - 1;

function updatePage(event) {
    const url = frame.contentDocument?.location.href;
    reload.disabled = !url || url === "about:blank";
    if (url === "about:blank") return;
    showPageLabel();

    const replaced = event?.navigationType === "replace";
    // The page being left can still change its own address. The next one is recorded when it arrives.
    if (replaced && pendingPage && pendingPage.url !== url) return;

    // Back or Forward opened its page, but the player followed a link there before it finished loading.
    const history = frame.contentDocument?.defaultView?.navigation;
    if (pendingPage?.index !== undefined && url !== pendingPage.url &&
        history?.entries()[history.currentEntry?.index - 1]?.url === pendingPage.url) {
        pageIndex = pendingPage.index;
        visitedPages[pageIndex] = pendingPage.url;
        pendingPage = undefined;
    }

    const destination = url ?? pendingPage?.url;
    const current = visitedPages[pageIndex];
    offsite = !destination && Boolean(current?.startsWith(home.href));
    if (destination && pendingPage?.index !== undefined) {
        pageIndex = pendingPage.index;
        visitedPages[pageIndex] = destination;
    } else if (replaced && destination && current && !pendingPage && !(isProxied(current) && isProxied(destination))) {
        visitedPages[pageIndex] = destination;
    } else if (destination && destination !== current) {
        pageIndex += 1;
        visitedPages.splice(pageIndex, visitedPages.length - pageIndex, destination);
    }
    pendingPage = undefined;
    back.disabled = previousIndex() < 0;
    forward.disabled = pageIndex >= visitedPages.length - 1;
}

function watchPage() {
    const page = frame.contentDocument?.defaultView;
    if (page?.navigation) {
        page.navigation.addEventListener("currententrychange", updatePage);
    } else {
        page?.addEventListener("hashchange", updatePage);
        page?.addEventListener("popstate", updatePage);
    }
    updatePage();
}

function visit(url, index) {
    if (!url || frame.contentDocument?.location.href === url) return;
    const pending = pendingPage = { url, index };
    // A page can stay open after all, as when the player answers its leave prompt with Cancel.
    const navigation = frame.contentDocument?.defaultView?.navigation;
    const watchCancel = event => event.signal.addEventListener("abort", () => {
        if (pendingPage === pending) pendingPage = undefined;
    });
    navigation?.addEventListener("navigate", watchCancel);
    frame.src = url;
    navigation?.removeEventListener("navigate", watchCancel);
}

back.addEventListener("click", () => visit(visitedPages[previousIndex()], previousIndex()));
forward.addEventListener("click", () => visit(visitedPages[pageIndex + 1], pageIndex + 1));
reload.addEventListener("click", () => frame.contentDocument?.location.reload());
nav.querySelector("#page-home").addEventListener("click", () => visit(home.href));

function catalogEntries(items, category) {
    return Object.entries(items).flatMap(([name, link]) => {
        const url = new URL(link, home);
        if (!["http:", "https:"].includes(url.protocol) || url.pathname === "/404.html") return [];
        const cloudGame = category === "Game" && url.origin === "https://www.xbox.com" && url.pathname.startsWith("/en-US/play/games/");
        const label = name.replaceAll("**", "").trim() +
            (cloudGame ? " · Xbox account, game purchase and controller required" : "");
        return [{ name, label, term: label.toLowerCase(), category, url, cloudGame }];
    });
}

const catalog = catalogEntries({
    "Message board": "/board/",
    Settings: "/settings/",
    "Change Log": "/changeLog/",
    Login: "/login/",
    Account: "/account/",
}, "App");
const pageLabels = new Map([
    ["/", "Home"],
    ["/settings#about-blank", "Settings › Cloaking"],
    ...catalog.map(entry => [pageKey(entry.url), entry.label]),
]);
const searchHint = filterSafe("Search apps and games");
search.placeholder = searchHint;
search.setAttribute("aria-label", searchHint);
let loading = true;
let catalogIncomplete = false;
let suggestions = [];
let suggestionsLoading = false;
let suggestionsFailed = false;
let suggestionRequest = 0;
let matches = [];
let active = -1;

function pageKey(url) {
    const pathname = url.pathname.replace(/\/+$/, "").replace(/\/index\.html$/, "") || "/";
    const params = new URLSearchParams(url.search);
    params.sort();
    return pathname + (params.size ? `?${params}` : "");
}

async function loadSuggestions() {
    const request = ++suggestionRequest;
    suggestionsLoading = true;
    suggestionsFailed = false;
    suggestions = [];
    renderResults();
    try {
        const response = await fetch(new URL("/api/recommendations?parts=search", home), { cache: "no-store" });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (request !== suggestionRequest) return;
        suggestions = data.search.flatMap(item => {
            const [entry] = catalogEntries({ [item.name]: item.url }, item.kind);
            return entry ? [{ ...entry, group: item.group, lane: item.lane }] : [];
        }).slice(0, 5);
    } catch {
        if (request === suggestionRequest) suggestionsFailed = true;
    } finally {
        if (request === suggestionRequest) {
            suggestionsLoading = false;
            if (document.activeElement === search && !search.value) renderResults();
        }
    }
}

function record(event) {
    return fetch(new URL("/api/recommendation-event", home), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event), keepalive: true, signal: AbortSignal.timeout(1500),
    }).catch(() => {});
}

function showPageLabel() {
    if (document.activeElement === search) return;

    const location = frame.contentDocument?.location;
    if (!location || location.href === "about:blank") {
        search.placeholder = location ? "Home" : "External page";
    } else {
        const url = new URL(location.href);
        const key = pageKey(url);
        const title = frame.contentDocument.title.trim();
        search.placeholder = pageLabels.get(key + url.hash) ??
            pageLabels.get(key) ??
            filterSafe(title || "WеbGFА page");
    }
    search.title = filterSafe(search.placeholder) + " · " + searchHint;
}

function hideResults() {
    panel.hidden = true;
    search.setAttribute("aria-expanded", "false");
    search.removeAttribute("aria-activedescendant");
}

function selectResult(index) {
    active = index;
    for (const [position, option] of Array.from(results.querySelectorAll('[role="option"]')).entries()) {
        option.setAttribute("aria-selected", String(position === index));
    }
    const option = results.querySelectorAll('[role="option"]')[index];
    search.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView({ block: "nearest" });
}

function openResult(entry) {
    search.blur();
    if (entry.group) record({ type: "choice", name: entry.name, group: entry.group, lane: entry.lane, fromSearch: true });
    if (entry.category === "App" && entry.url.origin !== home.origin) record({ type: "tool", name: entry.name });
    if (entry.cloudGame) {
        window.open(entry.url.href, "_blank", "noopener,noreferrer");
        return;
    }
    visit(entry.url.href);
}

function renderResults() {
    const query = search.value.trim().toLowerCase();
    const rank = entry => entry.term === query ? 0 : entry.term.startsWith(query) ? 1 : 2;
    matches = query
        ? catalog.filter(entry => entry.term.includes(query))
            .sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label))
            .slice(0, 10)
        : [...suggestions].sort((a, b) => Number(b.group === "favorite") - Number(a.group === "favorite"));
    results.setAttribute("aria-label", filterSafe(query ? "Search results" : "Suggested games and tools"));
    active = -1;
    search.removeAttribute("aria-activedescendant");
    const options = matches.flatMap((entry, index) => {
        const option = document.createElement("li");
        option.id = `catalog-result-${index}`;
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", "false");

        const label = document.createElement("span");
        label.textContent = entry.label;
        const category = document.createElement("small");
        category.textContent = `${filterSafe(entry.category)} →`;
        option.append(category, label);

        option.addEventListener("mousedown", event => event.preventDefault());
        option.addEventListener("click", () => openResult(entry));
        if (!query && entry.group !== matches[index - 1]?.group) {
            const label = document.createElement("li");
            label.className = "result-group";
            label.setAttribute("role", "presentation");
            label.textContent = entry.group === "favorite" ? "Favorites" : "Discoveries";
            return [label, option];
        }
        return [option];
    });
    results.replaceChildren(...options);
    status.hidden = matches.length > 0;
    status.textContent = !query ? (suggestionsLoading ? "Loading suggestions…" : suggestionsFailed ? "Suggestions couldn’t load." : "No suggestions yet.") :
        loading ? "Loading catalog…" :
        catalogIncomplete ? "Some results are unavailable" :
        filterSafe("No apps or games found");
    panel.hidden = false;
    search.setAttribute("aria-expanded", "true");
}

search.addEventListener("input", renderResults);
search.addEventListener("focus", () => {
    search.placeholder = searchHint;
    loadSuggestions();
});
search.addEventListener("blur", () => {
    search.value = "";
    hideResults();
    showPageLabel();
});
search.addEventListener("keydown", event => {
    if (event.key === "Escape" && !panel.hidden) {
        event.preventDefault();
        search.blur();
        return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (panel.hidden) renderResults();
        if (!matches.length || panel.hidden) return;
        event.preventDefault();
        const last = matches.length - 1;
        const next = event.key === "ArrowDown"
            ? (active === last ? 0 : active + 1)
            : (active < 1 ? last : active - 1);
        selectResult(next);
    }
    if (event.key === "Enter" && !panel.hidden && matches.length) {
        event.preventDefault();
        openResult(matches[Math.max(0, active)]);
    }
});

// The server names the same versioned lists the home page asks for, so the browser's copy answers here too.
const lists = document.querySelector('meta[name="webgfa-catalog"]')?.dataset;
const sources = [["games", lists?.games || "/api/getGames", "Game"], ["tools", lists?.tools || "/api/getTools", "App"]];
Promise.allSettled(sources.map(async ([kind, endpoint, category]) => {
    const { base } = await loadCatalog(kind, new URL(endpoint, home));
    return catalogEntries(base, category);
})).then(loaded => {
    for (const source of loaded) {
        if (source.status === "rejected") {
            catalogIncomplete = true;
            continue;
        }
        for (const entry of source.value) {
            const key = pageKey(entry.url) + entry.url.hash;
            if (!pageLabels.has(key)) {
                pageLabels.set(key, entry.category === "Game" ? `${filterSafe("Game")} → ${filterSafe(entry.label)}` : filterSafe(entry.label));
            }
            catalog.push(entry);
        }
    }
    loading = false;
    if (document.activeElement === search && !panel.hidden) renderResults();
    showPageLabel();
});

frame.addEventListener("load", watchPage);
watchPage();

// Tab icons are handed over as data: URLs. Chrome loads favicons outside the service worker, so on the
// S3 launcher a plain path would hit the bare bucket (403) and the tab would show a blank globe.
const iconData = new Map();
function iconDataUrl(url) {
    if (url.startsWith("data:")) return Promise.resolve(url);
    if (!iconData.has(url)) {
        iconData.set(url, fetch(url)
            .then(res => res.ok ? res.blob() : Promise.reject(new Error(`icon ${res.status}`)))
            .then(blob => new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(blob);
            }))
            .catch(() => { iconData.delete(url); return url; }));
    }
    return iconData.get(url);
}

// Reading localStorage at all throws when the browser blocks site data.
function savedSetting(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}

let tabUpdate = 0;
function updateTabAppearance() {
    const name = savedSetting("nameAB");
    const icon = savedSetting("icoAB") ?? "/favicon.ico";
    const onLauncher = location.hostname.includes(".s3.");
    const defaultTitle = onLauncher ? "Education" : "WеbGFА";
    const title = filterSafe(!name || name === "WеbGFА" || (name === "The Site" && icon === "/favicon.ico") ? defaultTitle : name);
    // The launcher's tab says "Education", so it must not show WebGFA's controller icon unless someone picked an icon.
    const iconUrl = onLauncher && icon === "/favicon.ico" ? "data:," : new URL(icon, home).href;
    document.title = title;
    const favicon = document.querySelector('link[rel="icon"]');
    const framed = window !== window.top;
    // A launcher (such as the S3 page) owns the visible tab, so tell it the title right away.
    if (framed) window.parent.postMessage({ type: "webgfa-tab", title }, "*");
    const update = ++tabUpdate;
    iconDataUrl(iconUrl).then(src => {
        if (update !== tabUpdate) return;
        favicon.href = src;
        if (!framed) return;
        // The S3 launcher's tab shares this frame's origin, so set its icon directly.
        // Elsewhere the parent is cross-origin, so fall back to asking it.
        try {
            if (window.parent.location.href === "about:blank") window.parent.document.title = title;
            const tabIcon = window.parent.document.getElementById("site-icon") ?? window.parent.document.querySelector('link[rel="icon"]');
            if (tabIcon) { tabIcon.href = src; return; }
        } catch { /* cross-origin parent */ }
        window.parent.postMessage({ type: "webgfa-tab", title, icon: iconUrl }, "*");
    });
}

window.addEventListener("storage", event => {
    try { if (event.storageArea !== localStorage) return; } catch { return; }
    if ([null, "nameAB", "icoAB"].includes(event.key)) updateTabAppearance();
    // Colors picked in Settings, which is open in the page frame.
    if (event.key === null || event.key.startsWith("cus-")) window.WebGFA?.applyCustomization?.();
});
updateTabAppearance();

// The cloak follows the WebGFA account (Settings saves it to /api/cloak), because each site (the launcher,
// webgfa.ziona.dev) and each browser keeps its own localStorage. The newer of the two wins.
(async () => {
    try {
        const res = await fetch("/api/cloak", { credentials: "same-origin", cache: "no-store" });
        if (!res.ok) return;
        const { cloak, signedIn } = await res.json();
        // The saved copy of this page doesn't say who is signed in. Without a name there is no telling whose cloak
        // this browser has, so leave it for the next normal visit.
        const user = document.querySelector('meta[name="webgfa-user"]')?.content;
        if (signedIn && !user) return;
        const localName = localStorage.getItem("nameAB");
        const localIcon = localStorage.getItem("icoAB");
        // On a shared browser, a cloak that someone else picked must neither outrank this account's own nor be
        // saved to it. A cloak picked as a guest has an empty owner. Without any, an older version saved it for someone.
        // The tab keeps it until this account has one.
        const owner = localStorage.getItem("webgfa-cloak-owner");
        const theirs = Boolean(signedIn && owner && owner !== user);
        const localAt = theirs ? 0 : Number(localStorage.getItem("webgfa-cloak-at")) || 0;
        const synced = at => {
            localStorage.setItem("webgfa-cloak-at", String(at));
            if (user) localStorage.setItem("webgfa-cloak-owner", user);
        };
        // Settings leaves the username here until the account has the cloak.
        const unsent = Boolean(signedIn) && localStorage.getItem("webgfa-cloak-pending") === user;
        if (cloak && cloak.updatedAt > localAt) {
            if (unsent) localStorage.removeItem("webgfa-cloak-pending");
            if (cloak.title === localName && cloak.icon === localIcon) {
                synced(cloak.updatedAt);
                return;
            }
            localStorage.setItem("nameAB", cloak.title);
            localStorage.setItem("icoAB", cloak.icon);
            synced(cloak.updatedAt);
            updateTabAppearance();
        } else if (cloak && cloak.updatedAt === localAt) {
            synced(localAt); // Saved before owners were.
        } else if (localName && localIcon && signedIn && !theirs && (owner !== null || unsent) && (!cloak || (unsent && localAt > cloak.updatedAt))) {
            // A cloak picked before it was saved to the account, or whose upload failed: upload it once.
            const up = await fetch("/api/cloak", {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ title: localName, icon: localIcon }),
            });
            const saved = up.ok ? (await up.json()).cloak : null;
            if (saved) {
                synced(saved.updatedAt);
                if (unsent) localStorage.removeItem("webgfa-cloak-pending");
            } else if (unsent && up.status === 400) {
                localStorage.removeItem("webgfa-cloak-pending"); // Refused for good.
            }
        }
    } catch { /* offline: keep this browser's cloak */ }
})();
const confirmExit = () => "";
window.onbeforeunload = confirmExit;
window.addEventListener("webgfa:panic", () => {
    if (window.onbeforeunload === confirmExit) window.onbeforeunload = null;
});

// Report button: players flag whatever page is open in the frame, and admins see it in the admin panel.
const reportButton = nav.querySelector("#page-report");
const reportPanel = nav.querySelector("#report-panel");
const reportPage = reportPanel.querySelector(".report-page");
const reportNote = reportPanel.querySelector("#report-note");
const reportStatus = reportPanel.querySelector(".report-status");
const reportSend = reportPanel.querySelector(".report-send");
const reportNoteTitle = reportPanel.querySelector(".report-note-title");
const reportReasons = ["Won't load", "Crashes or freezes", "Controls don't work", "No sound", "Wrong language", "Something else"];
// Stroke icons drawn on the toolbar's 24px grid, one per reason.
const reportIcons = {
    "Won't load": '<circle cx="12" cy="12" r="8.5"/><path d="m6 6 12 12"/>',
    "Crashes or freezes": '<path d="M12 3.5 2.8 19.5h18.4z"/><path d="M12 10v4.2m0 2.8h.01"/>',
    "Controls don't work": '<path d="M7 8h10a4.5 4.5 0 0 1 4.4 5.4l-.5 2.6a2.6 2.6 0 0 1-4.6 1.1L14.6 15H9.4l-1.7 2.1a2.6 2.6 0 0 1-4.6-1.1l-.5-2.6A4.5 4.5 0 0 1 7 8z"/><path d="M8 10.5v3m-1.5-1.5h3m5.5-.6h.01m2 2h.01"/>',
    "No sound": '<path d="M11 5 6.5 9H3.5v6h3l4.5 4z"/><path d="m15.5 9.5 5 5m0-5-5 5"/>',
    "Wrong language": '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.3 3.5 5.2 3.5 8.5s-1.1 6.2-3.5 8.5c-2.4-2.3-3.5-5.2-3.5-8.5s1.1-6.2 3.5-8.5z"/>',
    "Something else": '<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.4m0 2.7h.01"/>',
};
reportPanel.querySelector(".report-reasons").replaceChildren(...reportReasons.map((reason, index) => {
    const label = document.createElement("label");
    label.className = "report-reason";
    const input = document.createElement("input");
    Object.assign(input, { type: "radio", name: "report-reason", value: reason, required: true, checked: index === 0 });
    const icon = document.createElement("span");
    icon.className = "report-reason-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = `<svg class="toolbar-icon" viewBox="0 0 24 24">${reportIcons[reason] ?? reportIcons["Something else"]}</svg>`;
    const dot = document.createElement("span");
    dot.className = "report-reason-dot";
    dot.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.className = "report-reason-text";
    text.textContent = reason;
    label.append(input, icon, dot, text);
    return label;
}));
let reportTarget;

// "Something else" needs the note to make sense, so the note asks for it directly.
function updateReportNote() {
    const other = new FormData(reportPanel).get("report-reason") === "Something else";
    reportNoteTitle.textContent = other ? "What's going on?" : "Anything else?";
    reportNote.placeholder = other ? "Tell us what's wrong" : "What happened, or what you clicked";
}
reportPanel.querySelector(".report-reasons").addEventListener("change", updateReportNote);

function currentReportTarget() {
    const location = frame.contentDocument?.location;
    if (!location || location.href === "about:blank") return undefined;
    const url = new URL(location.href);
    const label = pageLabels.get(pageKey(url) + url.hash) ?? pageLabels.get(pageKey(url));
    const title = ((label ?? frame.contentDocument.title.trim()) || url.pathname).trim();
    const kind = title.includes("→") ? title.slice(0, title.indexOf("→")).trim() : filterSafe("Page");
    return { url: url.pathname + url.search, title: title.replace(/^.*?→\s*/, ""), kind };
}

function closeReport(returnFocus = false) {
    if (reportPanel.hidden) return;
    const hadFocus = reportPanel.contains(document.activeElement);
    reportPanel.hidden = true;
    reportButton.setAttribute("aria-expanded", "false");
    if (returnFocus === true || hadFocus) reportButton.focus();
}

function openReport() {
    reportTarget = currentReportTarget();
    reportPage.classList.toggle("is-empty", !reportTarget);
    if (reportTarget) {
        const kind = Object.assign(document.createElement("span"), { className: "report-kind", textContent: reportTarget.kind });
        const name = Object.assign(document.createElement("span"), { className: "report-name", textContent: reportTarget.title });
        name.title = reportTarget.title;
        reportPage.replaceChildren(kind, name);
    } else {
        reportPage.textContent = "Open a game first, then report it here.";
    }
    reportSend.disabled = !reportTarget;
    reportStatus.textContent = "";
    reportStatus.className = "report-status";
    reportNote.value = "";
    updateReportNote();
    reportPanel.hidden = false;
    reportButton.setAttribute("aria-expanded", "true");
    reportPanel.querySelector("input:checked")?.focus();
}

reportButton.addEventListener("click", () => reportPanel.hidden ? openReport() : closeReport());
reportPanel.querySelector(".report-cancel").addEventListener("click", () => closeReport(true));
reportPanel.querySelector(".report-close").addEventListener("click", () => closeReport(true));
nav.querySelector(".report").addEventListener("keydown", event => {
    if (event.key === "Escape" && !reportPanel.hidden) { event.preventDefault(); closeReport(true); }
});
document.addEventListener("pointerdown", event => {
    if (!reportPanel.hidden && !nav.querySelector(".report").contains(event.target)) closeReport();
});
frame.addEventListener("load", closeReport);
reportPanel.addEventListener("submit", async event => {
    event.preventDefault();
    if (!reportTarget) return;
    // The panel can be closed and opened for another report before the answer comes.
    const target = reportTarget;
    const reason = new FormData(reportPanel).get("report-reason");
    reportSend.disabled = true;
    reportStatus.className = "report-status";
    reportStatus.textContent = "Sending…";
    try {
        const response = await fetch(new URL("/api/report-game", home), {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...target, reason, note: reportNote.value }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || "Couldn't send that. Try again.");
        // The debug report rides along afterwards and never holds up (or fails) the report itself.
        if (data.debugTicket) {
            const page = new URL(target.url, home).pathname;
            loadFrameDebug()
                .then(debug => debug.sendWithGameReport({ ticket: data.debugTicket, report: data.report, page, reason, closing: () => pageClosing }))
                .then(result => logFrame(`report #${data.report}: debug report ${result?.sent ? result.id + (result.profile ? " with " + result.profile : "") : "not sent"}`))
                .catch(() => logFrame(`report #${data.report}: debug report not sent`));
        }
        if (reportTarget !== target) return;
        reportStatus.className = "report-status is-done";
        reportStatus.textContent = "Thanks! We'll take a look.";
        setTimeout(() => { if (reportTarget === target) closeReport(); }, 1600);
    } catch (error) {
        if (reportTarget !== target) return;
        reportStatus.className = "report-status is-error";
        reportStatus.textContent = error.message === "Failed to fetch" ? "Couldn't send that. Try again." : error.message;
        reportSend.disabled = false;
    }
});

// A report sent while the tab closes still goes through; its CPU sample doesn't start.
let pageClosing = false;
addEventListener("pagehide", () => { pageClosing = true; });

// Keep recent loads and size changes, since layout bugs often only show up after switching games.
const frameLog = window.__webgfaFrameLog ??= [];
function logFrame(text) {
    frameLog.push(`${new Date().toTimeString().slice(0, 8)} ${text}`);
    if (frameLog.length > 40) frameLog.shift();
}
function frameBox() {
    const rect = frame.getBoundingClientRect();
    return `frame ${Math.round(rect.width)}x${Math.round(rect.height)} in window ${innerWidth}x${innerHeight}`;
}
function biggestMedia(doc) {
    let best = null;
    // A game may keep its frame in a shadow root, which only the helper in panic-key.js looks into.
    const media = "iframe, canvas, embed, object, video, ruffle-player";
    for (const element of window.WebGFA?.frames?.all?.(doc, media) ?? doc.querySelectorAll(media)) {
        const rect = element.getBoundingClientRect();
        if (!best || rect.width * rect.height > best.width * best.height) best = { tag: element.tagName.toLowerCase(), width: rect.width, height: rect.height };
    }
    return best ? `${best.tag} ${Math.round(best.width)}x${Math.round(best.height)}` : "none";
}
frame.addEventListener("load", () => {
    let doc = null;
    try { doc = frame.contentDocument; } catch { /* cross-origin */ }
    logFrame(`load ${doc ? "same-origin" : "cross-origin"}: ${frameBox()}`);
    setTimeout(() => {
        try {
            if (!doc || frame.contentDocument !== doc) return;
            const html = doc.documentElement;
            logFrame(`  +2s page ${html.clientWidth}x${html.clientHeight}${doc.compatMode === "BackCompat" ? " QUIRKS" : ""}, biggest media ${biggestMedia(doc)}`);
        } catch { /* navigated away */ }
    }, 2000);
});
if ("ResizeObserver" in window) new ResizeObserver(() => logFrame(`resize: ${frameBox()}`)).observe(frame);
addEventListener("resize", () => logFrame(`window resize: ${frameBox()}`));
document.addEventListener("fullscreenchange", () => logFrame(`fullscreen ${document.fullscreenElement ? "on" : "off"}: ${frameBox()}`));

const loadFrameDebug = () => window.WebGFA?.debug?.load() ?? import(new URL("/assets/js/frame-debug.js", home).href);
window.webgfaDebug = async () => {
    const { copyDebug } = await loadFrameDebug();
    const { text, copied } = await copyDebug();
    console.log(text);
    return copied ? "copied to clipboard (also printed above)" : "printed above, clipboard was blocked";
};
window.webgfaDebug.outline = async () => (await loadFrameDebug()).outline();

const reportDebug = reportPanel.querySelector(".report-debug");
reportDebug.addEventListener("click", async () => {
    reportDebug.disabled = true;
    reportStatus.className = "report-status";
    reportStatus.textContent = "Collecting…";
    try {
        await (await loadFrameDebug()).showDebug();
        reportStatus.textContent = "";
    } catch {
        reportStatus.className = "report-status is-error";
        reportStatus.textContent = "Couldn't collect debug info.";
    } finally {
        reportDebug.disabled = false;
    }
});

// Full screen: shows just the page in the frame, without the toolbar. Esc leaves it.
const fullscreenButton = nav.querySelector("#page-fullscreen");
if (!document.fullscreenEnabled || !frame.requestFullscreen) {
    fullscreenButton.hidden = true;
} else {
    fullscreenButton.addEventListener("click", () => {
        frame.requestFullscreen().then(() => frame.contentWindow?.focus()).catch(() => {});
    });
}

// Save states: name a snapshot of the open game's save, and load it back later. Loading closes
// the game first, so it can't write over the restored save, then reopens it on the same page.
const statesButton = nav.querySelector("#page-states");
const statesPanel = nav.querySelector("#states-panel");
const statesGame = statesPanel.querySelector(".states-game");
const statesForm = statesPanel.querySelector(".states-form");
const stateName = statesPanel.querySelector("#state-name");
const statesSave = statesPanel.querySelector(".states-save");
const statesStatus = statesPanel.querySelector(".states-status");
const statesList = statesPanel.querySelector(".states-list");
let saveEngine;
let statesGameName = null;
let statesUser = null;
let statesBusy = false;
let statesToken = 0;

function loadSaveEngine() {
    // The page's import map stamps this URL, so it shares the module save-sync already loaded.
    saveEngine ??= import(new URL("/assets/js/save-engine.js", home).href).catch(error => {
        saveEngine = undefined;
        throw error;
    });
    return saveEngine;
}

// The account the open page belongs to, or null for a guest. Signing in or out in the page frame doesn't reload the
// toolbar, and the save engine credits what changes to the account it knows, so it has to hear about a new one.
async function pageAccount(engine) {
    const user = frame.contentDocument?.querySelector('meta[name="webgfa-user"]')?.content;
    const getUser = window.WebGFA?.getUser;
    if (user && getUser) {
        const known = await getUser() === user ? user : await getUser(true);
        if (!known) throw new Error("Couldn't check your account. Try again.");
        if (known !== user) {
            await engine.currentUser();
            throw new Error("A different account is signed in now. Reload the page and try again.");
        }
    }
    return engine.currentUser();
}
// save-sync.js shares the engine and records changes at any time, not only while Save states is open.
frame.addEventListener("load", () => { loadSaveEngine().then(pageAccount).catch(() => {}); });

async function openGameName() {
    let doc;
    try { doc = frame.contentDocument; } catch { return null; }
    if (!doc || doc.location.href === "about:blank") return null;
    const tag = doc.querySelector("script[data-save-game]");
    if (tag) return decodeURIComponent(tag.dataset.saveGame);
    return (await loadSaveEngine()).gameForUrl(doc.location.href);
}

function setStatesStatus(text, tone = "") {
    statesStatus.textContent = text;
    statesStatus.className = "report-status states-status" + (tone ? ` is-${tone}` : "");
}

function setStatesBusy(busy) {
    statesBusy = busy;
    for (const control of statesPanel.querySelectorAll("button, input")) control.disabled = busy;
}

// Same rule save-sync uses: an unexplained change belongs to this game when no other game is open.
function onlyGameOpen(game) {
    try {
        const active = JSON.parse(localStorage.getItem("webgfa.saves.active") ?? "{}") ?? {};
        const now = Date.now();
        return Object.entries(active).every(([other, at]) => other === game || now - at > 30_000);
    } catch {
        return false;
    }
}

// This game's slice of everything saved in this browser.
async function captureOpenGame(engine, game) {
    const { data, unreadable } = await engine.captureAll();
    await engine.assertComplete(game, engine.readState(), unreadable);
    // Credit pieces the game wrote moments ago, before save-sync's own scan gets to them.
    await engine.recordChanges(data, (unit, recent) => recent ?? (onlyGameOpen(game) ? game : null), { scope: "full", unreadable });
    const mine = (await engine.groupLocal(data)).get(game);
    return mine && !engine.isEmptyData(mine) ? mine : null;
}

async function renderStates() {
    const token = ++statesToken;
    const engine = await loadSaveEngine();
    const game = statesGameName;
    statesList.replaceChildren(Object.assign(document.createElement("li"), { className: "states-empty", textContent: "Loading…" }));
    let entries;
    try {
        entries = (await engine.listStates(statesUser)).filter(entry => entry.game === game);
    } catch (error) {
        if (token === statesToken) statesList.replaceChildren(Object.assign(document.createElement("li"), {
            className: "states-empty", textContent: error.message || "Couldn't load your save states.",
        }));
        return;
    }
    if (token !== statesToken) return;
    if (!entries.length) {
        statesList.replaceChildren(Object.assign(document.createElement("li"), { className: "states-empty", textContent: "No save states for this game yet." }));
        return;
    }
    statesList.replaceChildren(...entries.map(entry => {
        const item = document.createElement("li");
        const text = document.createElement("span");
        text.className = "states-text";
        const name = document.createElement("b");
        name.textContent = entry.name;
        name.title = entry.name;
        const when = document.createElement("small");
        when.textContent = engine.timeAgo(entry.createdAt) + (entry.auto ? " · automatic backup" : "") + (statesUser && entry.local ? " · on this device" : "");
        text.append(name, when);
        const actions = document.createElement("span");
        actions.className = "states-actions";
        const showActions = () => {
            const load = Object.assign(document.createElement("button"), { type: "button", className: "states-load", textContent: "Load" });
            const remove = Object.assign(document.createElement("button"), { type: "button", className: "states-delete", textContent: "Delete" });
            load.addEventListener("click", () => confirm("Load", "states-load", () => loadState(entry)));
            remove.addEventListener("click", () => confirm("Delete", "states-delete is-danger", () => deleteState(entry)));
            actions.replaceChildren(load, remove);
        };
        const confirm = (label, className, run) => {
            const yes = Object.assign(document.createElement("button"), { type: "button", className, textContent: `${label} it` });
            const no = Object.assign(document.createElement("button"), { type: "button", className: "states-delete", textContent: "Cancel" });
            yes.addEventListener("click", run);
            no.addEventListener("click", () => { showActions(); setStatesStatus(""); });
            actions.replaceChildren(yes, no);
            yes.focus();
            setStatesStatus(label === "Load"
                ? "Your current progress gets backed up first, so you can come back to it."
                : `"${entry.name}" will be gone for good.`);
        };
        showActions();
        item.append(text, actions);
        return item;
    }));
}

async function openStates() {
    statesPanel.hidden = false;
    statesButton.setAttribute("aria-expanded", "true");
    setStatesStatus("");
    statesForm.hidden = true;
    statesList.replaceChildren();
    statesGame.textContent = "Checking…";
    let engine;
    try {
        engine = await loadSaveEngine();
        statesGameName = await openGameName();
        if (statesPanel.hidden) return;
        if (!statesGameName) {
            statesGame.textContent = "Open a game first, then save states for it here.";
            return;
        }
    } catch {
        // Browsers can keep a failed module, so trying again in this tab may not help.
        statesGame.textContent = "Couldn't load save states. Reload this tab and try again.";
        return;
    }
    try {
        statesUser = await pageAccount(engine);
    } catch (error) {
        statesGame.textContent = error.message;
        return;
    }
    if (statesPanel.hidden) return;
    statesGame.textContent = engine.gameLabel(statesGameName) + (statesUser ? "" : " · saved in this browser only");
    stateName.value = "";
    stateName.placeholder = engine.defaultStateName();
    statesForm.hidden = false;
    setStatesBusy(false);
    stateName.focus();
    await renderStates();
}

function closeStates() {
    if (statesBusy) return;
    statesPanel.hidden = true;
    statesButton.setAttribute("aria-expanded", "false");
}

statesForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (statesBusy || !statesGameName) return;
    const engine = await loadSaveEngine();
    const name = stateName.value.trim() || stateName.placeholder;
    setStatesBusy(true);
    setStatesStatus("Saving…");
    try {
        const data = await captureOpenGame(engine, statesGameName);
        if (!data) throw new Error("This game hasn't saved anything yet. Save in the game first, then try again.");
        const { local } = await engine.createState({ user: statesUser, game: statesGameName, name, data });
        stateName.value = "";
        stateName.placeholder = engine.defaultStateName();
        setStatesStatus(statesUser && local ? `Saved "${name}" in this browser only, because this save may be someone else's.` : `Saved "${name}".`, "done");
        await renderStates();
    } catch (error) {
        setStatesStatus(error.message || "Couldn't save that. Try again.", "error");
    } finally {
        setStatesBusy(false);
    }
});

// With a limit, gives up when the page is still open after that long: the player can answer a game's own leave
// prompt with Cancel. Browsers hold the timer while the prompt is showing.
function navigateFrame(url, limit) {
    return new Promise((resolve, reject) => {
        let timer;
        const loaded = () => {
            clearTimeout(timer);
            resolve();
        };
        frame.addEventListener("load", loaded, { once: true });
        // Replaced, so the browser's Back button never lands on the blank page in between.
        if (frame.contentDocument) frame.contentWindow.location.replace(url);
        else frame.src = url;
        if (limit) timer = setTimeout(() => {
            frame.removeEventListener("load", loaded);
            reject(new Error("The game is still open, so nothing was loaded."));
        }, limit);
    });
}

async function closeGame(url) {
    try {
        await navigateFrame("about:blank", 3000);
    } catch (error) {
        // A slow page may still close after this. Open the game again then, unless another load is closing it.
        frame.addEventListener("load", () => {
            if (!statesBusy && frame.contentDocument?.location.href === "about:blank") navigateFrame(url);
        }, { once: true });
        throw error;
    }
}

async function loadState(entry) {
    const engine = await loadSaveEngine();
    const game = statesGameName;
    const url = frame.contentDocument?.location.href;
    setStatesBusy(true);
    setStatesStatus("Loading…");
    let closed = false;
    try {
        const full = await engine.getState(statesUser, entry.id);
        if (!full?.data) throw new Error("That save state is gone.");
        // Close the game so it lets go of its save database and can't save over the restore.
        await closeGame(url);
        closed = true;
        await engine.applyGame(game, full.data, { from: "state", source: full.source, label: `restoring "${entry.name}"` }, statesUser);
        await navigateFrame(url);
        closed = false;
        setStatesStatus(`Loaded "${entry.name}".`, "done");
        await renderStates();
    } catch (error) {
        if (closed && url) await navigateFrame(url);
        setStatesStatus(error.message || "Couldn't load that. Try again.", "error");
    } finally {
        setStatesBusy(false);
    }
}

async function deleteState(entry) {
    const engine = await loadSaveEngine();
    setStatesBusy(true);
    setStatesStatus("Deleting…");
    try {
        await engine.deleteStates(statesUser, [entry.id]);
        setStatesStatus(`Deleted "${entry.name}".`, "done");
        await renderStates();
    } catch (error) {
        setStatesStatus(error.message || "Couldn't delete that. Try again.", "error");
    } finally {
        setStatesBusy(false);
    }
}

statesButton.addEventListener("click", () => statesPanel.hidden ? openStates() : closeStates());
statesPanel.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.preventDefault(); closeStates(); statesButton.focus(); }
});
statesPanel.querySelector(".states-all").addEventListener("click", closeStates);
statesPanel.querySelector(".states-close").addEventListener("click", () => { closeStates(); statesButton.focus(); });
document.addEventListener("pointerdown", event => {
    if (!statesPanel.hidden && !nav.querySelector(".states").contains(event.target)) closeStates();
});
frame.addEventListener("load", closeStates);
// Clicks inside the game never reach this document, but they do take focus away from it.
window.addEventListener("blur", () => setTimeout(() => {
    if (focused() === frame) closeStates();
}));

// Open the score page separately so the running game keeps its frame and state.
const leaderboardButton = nav.querySelector("#page-leaderboard");
const leaderboardPanel = nav.querySelector("#leaderboard-panel");
let leaderboardToken = 0;
let leaderboardUrl;

async function updateLeaderboardButton() {
    const token = ++leaderboardToken;
    leaderboardPanel.close();
    leaderboardButton.hidden = true;
    leaderboardUrl = null;
    try {
        const game = await openGameName();
        if (!game || token !== leaderboardToken) return;
        const url = new URL("/api/leaderboards/public/resolve", home);
        url.searchParams.set("game", game);
        const response = await fetch(url);
        if (!response.ok) return;
        const board = await response.json();
        if (token !== leaderboardToken || !/^\/leaderboards\/[a-z0-9-]+\/$/.test(board?.url)) return;
        leaderboardUrl = new URL(board.url, home).href;
        const label = filterSafe(`${board.title} leaderboard`);
        leaderboardButton.title = label;
        leaderboardButton.setAttribute("aria-label", label);
        leaderboardButton.hidden = false;
    } catch { /* No board available. Check again on the next navigation. */ }
}
// Links out of the scores open in the page frame. In the panel, Play would run a second copy of the game.
async function leaveScores(url) {
    leaderboardPanel.close();
    // The game's link can differ from the address it is open on. Leave a game that is already running alone.
    const running = await Promise.all([openGameName(), loadSaveEngine().then(engine => engine.gameForUrl(url))])
        .then(([open, linked]) => Boolean(open) && open === linked, () => false);
    if (!running) visit(url);
}
leaderboardButton.addEventListener("click", () => {
    if (!leaderboardUrl || leaderboardPanel.open) return;
    const scores = document.createElement("iframe");
    scores.title = leaderboardButton.title;
    scores.src = leaderboardUrl;
    // In a shadow root like the page frame, so it carries its own styles.
    scores.style.cssText = "flex:1;min-height:0;width:100%;border:0;background:var(--bg)";
    const host = document.createElement("div");
    host.className = "leaderboard-frame-host";
    host.dataset.frameHost = "";
    host.style.setProperty("display", "contents", "important");
    host.attachShadow({ mode: "open" }).append(scores);
    leaderboardPanel.querySelector("h2").textContent = scores.title;
    scores.addEventListener("load", () => {
        scores.contentDocument?.addEventListener("keydown", event => {
            if (event.key === "Escape" && !event.defaultPrevented) leaderboardPanel.close();
        });
        scores.contentDocument?.addEventListener("click", event => {
            const link = event.target.closest?.("a[href]");
            if (!link || event.defaultPrevented || event.button || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
            if (link.target || link.hasAttribute("download")) return;
            const url = new URL(link.href, home);
            if (url.origin !== home.origin || /^\/leaderboards(?:\/|$)/.test(url.pathname)) return;
            event.preventDefault();
            leaveScores(url.href);
        });
    });
    leaderboardPanel.append(host);
    leaderboardPanel.showModal();
});
leaderboardPanel.querySelector("button").onclick = () => leaderboardPanel.close();
leaderboardPanel.addEventListener("close", () => leaderboardPanel.querySelector(".leaderboard-frame-host")?.remove());
frame.addEventListener("load", updateLeaderboardButton);
updateLeaderboardButton();

// The server loads Messages separately, sometimes before the toolbar exists.
document.dispatchEvent(new Event("webgfa:toolbar-ready"));

// Admin announcements show under the toolbar, so players see them while in a game.
const announcementsScript = document.createElement("script");
announcementsScript.src = new URL("/assets/js/announcements.js" + new URL(import.meta.url).search, import.meta.url).href;
document.body.append(announcementsScript);

// First-visit tour: the first time someone sees this toolbar, thin lines point from each control to a short
// label. It shows once (remembered in this origin's localStorage, so the cloak and the S3 launcher each keep
// their own). Clicking anywhere, Escape or "Got it" closes it, and a click on a toolbar control still goes through.
const tourKey = "webgfa-toolbar-tour-v1";
const tourStops = [
    { id: "nav", title: "Back · Home · Forward · Reload", hint: "Get around without leaving this tab",
        targets: ["#page-back", "#page-home", "#page-forward", "#page-reload"] },
    { id: "search", title: "Search games and apps", hint: "Type a name, or click for picks", targets: ["#catalog-search"] },
    { id: "fullscreen", title: "Full screen", hint: "Just the game. Esc to exit", targets: ["#page-fullscreen"], cluster: true },
    { id: "states", title: "Save states", hint: "Snapshot your progress, load it later", targets: ["#page-states"], cluster: true },
    { id: "leaderboard", title: "Leaderboard", hint: "See who's on top in this game", targets: ["#page-leaderboard"], cluster: true },
    { id: "report", title: "Report a problem", hint: "Tell us when a game is broken", targets: ["#page-report"], cluster: true },
    { id: "messages", title: "Messages", hint: "Open your inbox or message anyone", targets: [".wgf-trigger--toolbar"], cluster: true },
];
let tourShown = false; // Covers browsers that block storage: at most once per toolbar page load.

function tourSeen() {
    try { return localStorage.getItem(tourKey) !== null; } catch { return false; }
}

function markTourSeen() {
    try { localStorage.setItem(tourKey, String(Date.now())); } catch { /* storage blocked: tourShown covers it */ }
}

function showTour() {
    if (tourShown || tourSeen() || document.fullscreenElement || !nav.getBoundingClientRect().width) return;
    tourShown = true;
    markTourSeen();

    const root = document.createElement("div");
    root.className = "tour is-entering";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "false");
    root.setAttribute("aria-labelledby", "tour-title");
    root.setAttribute("aria-describedby", "tour-text");
    root.innerHTML = `
        <div class="tour-scrim"></div>
        <svg class="tour-lines" aria-hidden="true"></svg>
        <ol class="tour-list" aria-label="Toolbar controls"></ol>
        <div class="tour-card">
            <h2 id="tour-title">Here's your toolbar</h2>
            <p id="tour-text">It stays up top on every page. This tip only shows once.</p>
            <button type="button" class="tour-done">Got it</button>
        </div>`;
    const lines = root.querySelector(".tour-lines");
    const list = root.querySelector(".tour-list");
    const card = root.querySelector(".tour-card");
    const done = root.querySelector(".tour-done");
    let listKey = "";
    let frameRequest = 0;
    const previousFocus = focused();

    // Only point at controls people can see: not hidden, and not covered by something else.
    const visible = element => {
        if (!element || element.closest("[hidden]")) return false;
        const rect = element.getBoundingClientRect();
        if (!rect.width) return false;
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return Boolean(hit && element.contains(hit));
    };
    const px = value => Math.round(value) + .5; // 1px strokes land on whole device pixels.

    function currentStops() {
        return tourStops.flatMap(stop => {
            const elements = stop.targets.map(selector => nav.querySelector(selector)).filter(visible);
            if (!elements.length) return [];
            const rects = elements.map(element => element.getBoundingClientRect());
            const box = {
                left: Math.min(...rects.map(rect => rect.left)), right: Math.max(...rects.map(rect => rect.right)),
                top: Math.min(...rects.map(rect => rect.top)), bottom: Math.max(...rects.map(rect => rect.bottom)),
            };
            // Groups and the search box get an outline; single buttons are clear from the line alone.
            return [{ ...stop, box, x: (box.left + box.right) / 2, outlined: elements.length > 1 || stop.id === "search" }];
        });
    }

    function renderList(stops) {
        const key = stops.map(stop => stop.id).join();
        if (key === listKey) return;
        listKey = key;
        list.replaceChildren(...stops.map((stop, index) => {
            const item = document.createElement("li");
            item.className = "tour-stop";
            item.dataset.stop = stop.id;
            const number = Object.assign(document.createElement("span"), { className: "tour-num", textContent: String(index + 1) });
            number.setAttribute("aria-hidden", "true");
            const copy = document.createElement("span");
            copy.className = "tour-copy";
            copy.append(Object.assign(document.createElement("b"), { textContent: stop.title }),
                Object.assign(document.createElement("small"), { textContent: stop.hint }));
            item.append(number, copy);
            return item;
        }));
    }

    const ring = ({ box, outlined }) => !outlined ? "" : `<rect class="tour-ring" x="${px(box.left - 3)}" y="${px(box.top - 3)}" width="${Math.round(box.right - box.left + 5)}" height="${Math.round(box.bottom - box.top + 5)}" rx="9"/>`;
    const overlaps = (a, b, pad = 8) => a.left < b.right + pad && b.left < a.right + pad && a.top < b.bottom + pad && b.top < a.bottom + pad;

    // Labels sit under the toolbar with a line up to each control. Returns false when they don't fit.
    function layoutCallouts(stops, width, height, toolbarBottom) {
        root.classList.add("tour-callouts");
        root.classList.remove("tour-list-mode");
        if (list.parentElement !== root) root.insertBefore(list, card);
        for (const item of list.children) item.style.left = item.style.top = "";
        const items = new Map([...list.children].map(item => [item.dataset.stop, item]));
        const size = id => ({ w: items.get(id).offsetWidth, h: items.get(id).offsetHeight });
        const firstTop = Math.round(toolbarBottom + 30);
        const rowGap = 12;
        const placed = []; // { id, rect }
        const obstacles = []; // Line segments, as thin rects.
        const paths = [];
        const edge = 10;

        // Right-hand buttons: labels stack in a column to their left, joined by elbow lines that never cross.
        const cluster = stops.filter(stop => stop.cluster);
        const columnRight = Math.min(...cluster.map(stop => stop.box.left)) - 22;
        let nextTop = firstTop;
        cluster.forEach(stop => {
            const { w, h } = size(stop.id);
            const rect = { left: columnRight - w, top: nextTop, right: columnRight, bottom: nextTop + h };
            nextTop = rect.bottom + rowGap;
            const x = px(stop.x);
            const y = px(rect.top + h / 2);
            const r = Math.min(6, x - columnRight);
            paths.push(`<path class="tour-line" pathLength="1" d="M${x} ${px(stop.box.bottom + 3)}V${y - r}Q${x} ${y} ${x - r} ${y}H${columnRight}"/>`,
                `<circle class="tour-dot" cx="${columnRight}" cy="${y}" r="2.5"/>`);
            obstacles.push({ left: x, right: x, top: stop.box.bottom, bottom: y }, { left: columnRight, right: x, top: y, bottom: y });
            placed.push({ id: stop.id, rect });
        });

        // Back/home/forward/reload and search: a straight line down to the label's top edge.
        for (const stop of stops.filter(stop => !stop.cluster)) {
            const { w, h } = size(stop.id);
            const x = stop.id === "search"
                ? Math.min(stop.box.left + Math.min(200, (stop.box.right - stop.box.left) * .3), stop.box.right - 24)
                : stop.x;
            let spot;
            // Try the top row, then just under each label already placed.
            const tops = [firstTop, ...placed.map(other => other.rect.bottom + rowGap)].sort((a, b) => a - b);
            for (const top of tops) {
                if (spot) break;
                for (const left of [stop.box.left, x - 26, x - w + 26]) {
                    const rect = { left, top, right: left + w, bottom: top + h };
                    const line = { left: x, right: x, top: stop.box.bottom, bottom: top };
                    if (rect.left < edge || rect.right > width - edge || x < rect.left + 14 || x > rect.right - 14) continue;
                    if (placed.some(other => overlaps(rect, other.rect) || overlaps(line, other.rect, 4))) continue;
                    if (obstacles.some(other => overlaps(rect, other, 6))) continue;
                    spot = rect;
                    break;
                }
            }
            if (!spot) return false;
            paths.push(`<path class="tour-line" pathLength="1" d="M${px(x)} ${px(stop.box.bottom + 3)}V${Math.round(spot.top)}"/>`,
                `<circle class="tour-dot" cx="${px(x)}" cy="${Math.round(spot.top)}" r="2.5"/>`);
            obstacles.push({ left: x, right: x, top: stop.box.bottom, bottom: spot.top });
            placed.push({ id: stop.id, rect: spot });
        }

        if (placed.some(({ rect }) => rect.left < edge || rect.right > width - edge)) return false;
        const cardTop = Math.max(...placed.map(({ rect }) => rect.bottom)) + 30;
        if (cardTop + card.offsetHeight > height - edge) return false;

        for (const { id, rect } of placed) Object.assign(items.get(id).style, { left: `${rect.left}px`, top: `${rect.top}px` });
        Object.assign(card.style, { left: `${Math.round((width - card.offsetWidth) / 2)}px`, top: `${cardTop}px` });
        root.style.setProperty("--tour-card-top", `${cardTop}px`);
        lines.innerHTML = stops.map(ring).join("") + paths.join("");
        return true;
    }

    // Narrow screens: a numbered dot under each control, and the same numbers in a list on the card.
    function layoutList(stops, width, toolbarBottom) {
        root.classList.add("tour-list-mode");
        root.classList.remove("tour-callouts");
        if (list.parentElement !== card) card.insertBefore(list, done);
        for (const item of list.children) item.style.left = item.style.top = "";
        const markerY = Math.round(toolbarBottom + 20);
        let previous = -Infinity;
        const xs = stops.map(stop => (previous = Math.max(Math.round(stop.x), previous + 22)));
        const overflow = Math.max(0, xs.at(-1) - (width - 14));
        const markers = stops.map((stop, index) => {
            const x = xs[index] - overflow;
            const from = Math.round(stop.x);
            const top = px(stop.box.bottom + 3);
            const d = from === x ? `M${px(x)} ${top}V${markerY - 9}` : `M${px(from)} ${top}V${top + 4}L${px(x)} ${markerY - 9}`;
            return `<path class="tour-line" pathLength="1" d="${d}"/>` +
                `<g class="tour-marker"><circle cx="${px(x)}" cy="${markerY}" r="9"/><text x="${px(x)}" y="${markerY}">${index + 1}</text></g>`;
        });
        const cardTop = markerY + 22;
        Object.assign(card.style, { left: `${Math.round((width - card.offsetWidth) / 2)}px`, top: `${cardTop}px` });
        root.style.setProperty("--tour-card-top", `${cardTop}px`);
        lines.innerHTML = stops.map(ring).join("") + markers.join("");
    }

    function layout() {
        frameRequest = 0;
        const width = document.documentElement.clientWidth;
        const height = window.innerHeight;
        const toolbarBottom = nav.getBoundingClientRect().bottom;
        root.style.setProperty("--tour-top", `${toolbarBottom}px`);
        // Hidden while measuring, so the tour's own card and backdrop never count as covering a control.
        root.style.visibility = "hidden";
        const stops = currentStops();
        root.style.visibility = "";
        lines.setAttribute("viewBox", `0 0 ${width} ${height}`);
        lines.setAttribute("width", width);
        lines.setAttribute("height", height);
        renderList(stops);
        if (width < 640 || !layoutCallouts(stops, width, height, toolbarBottom)) layoutList(stops, width, toolbarBottom);
    }
    const scheduleLayout = () => { frameRequest ||= requestAnimationFrame(layout); };

    // The toolbar can change under the tour: the Messages button appears once sign-in is known, windows resize.
    const resizeWatch = new ResizeObserver(scheduleLayout);
    resizeWatch.observe(nav);
    const mutationWatch = new MutationObserver(scheduleLayout);
    mutationWatch.observe(nav, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
    window.addEventListener("resize", scheduleLayout);

    function close(restoreFocus) {
        if (!root.isConnected) return;
        cancelAnimationFrame(frameRequest);
        resizeWatch.disconnect();
        mutationWatch.disconnect();
        window.removeEventListener("resize", scheduleLayout);
        document.removeEventListener("pointerdown", onPointerDown, true);
        document.removeEventListener("keydown", onKeyDown, true);
        document.removeEventListener("focusin", onFocusIn, true);
        document.removeEventListener("fullscreenchange", onFullscreen);
        root.remove();
        if (restoreFocus && previousFocus instanceof HTMLElement && previousFocus.isConnected && previousFocus !== document.body) {
            previousFocus.focus({ preventScroll: true });
        }
    }
    // A press on the toolbar closes the tour but isn't stopped, so the button still does its job.
    function onPointerDown(event) { close(root.contains(event.target)); }
    function onKeyDown(event) {
        if (event.key !== "Escape") return;
        event.preventDefault();
        close(true);
    }
    function onFocusIn(event) { if (!root.contains(event.target)) close(false); }
    function onFullscreen() { close(false); }
    done.addEventListener("click", () => close(true));
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("fullscreenchange", onFullscreen);

    document.body.append(root);
    layout();
    done.focus({ preventScroll: true });
    // Later layouts redraw the lines, so they only animate in the first time.
    setTimeout(() => root.classList.remove("is-entering"), 700);
}

// Wait for the first page in the frame (so the toolbar has settled and sign-in has had a moment to show the
// Messages button), then for the tab to be in front.
function startTourWhenReady() {
    if (tourSeen()) return;
    let started = false;
    const begin = () => {
        if (started) return;
        started = true;
        setTimeout(function whenVisible() {
            // The tour takes the keyboard, which would clear what someone is typing in search. Look again a moment
            // after they finish, so it doesn't cover the result they just opened either.
            if (document.activeElement === search) {
                search.addEventListener("blur", () => setTimeout(whenVisible, 900), { once: true });
                return;
            }
            if (!document.hidden) return showTour();
            document.addEventListener("visibilitychange", whenVisible, { once: true });
        }, 900);
    };
    let loaded = false;
    try {
        loaded = frame.contentDocument?.readyState === "complete" && frame.contentDocument.location.href !== "about:blank";
    } catch { /* cross-origin page: wait for its load event */ }
    if (loaded) begin();
    else frame.addEventListener("load", begin, { once: true });
    setTimeout(begin, 6000);
}
startTourWhenReady();
document.documentElement.dataset.toolbarReady = "true";

// Quasar is optional. Never make toolbar startup wait for its assets, API or account setup.
async function startQuasar({ controller, island, css }) {
    const trigger = nav.querySelector("#page-quasar");
    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.href = css;
    const styled = new Promise((resolve, reject) => {
        style.onload = resolve;
        style.onerror = reject;
    });
    document.head.append(style);
    const [{ createQuasarController }, { mountQuasarIsland }] = await Promise.all([
        import(controller), import(island), styled,
    ]);
    const data = createQuasarController({
        frame,
        openQuasar() {
            popup.close();
            visit(new URL("/tools/quasar", home).href);
        },
    });
    const popup = mountQuasarIsland({
        trigger, controller: data,
        onOpen() {
            hideResults();
            closeReport();
            closeStates();
        },
    });
    trigger.hidden = false;
    window.addEventListener("pagehide", event => {
        if (event.persisted) return;
        data.destroy();
        popup.destroy();
    });
}
const quasar = document.querySelector('meta[name="webgfa-quasar"]');
if (quasar) startQuasar(quasar.dataset).catch(() => logFrame("Quasar toolbar assets failed to load."));
