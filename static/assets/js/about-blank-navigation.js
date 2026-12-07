const frame = document.querySelector("#webgfa-page");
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
    <div class="report">
        <button id="page-report" type="button" aria-label="Report a broken game" title="Report a broken game"
            aria-haspopup="dialog" aria-expanded="false" aria-controls="report-panel">
            <svg class="toolbar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 21V4m0 0h11l-2 4 2 4H5"/></svg>
        </button>
        <form id="report-panel" class="report-panel" role="dialog" aria-labelledby="report-heading" hidden>
            <h2 id="report-heading">Report a problem</h2>
            <p class="report-page"></p>
            <fieldset>
                <legend>What's wrong?</legend>
                <div class="report-reasons"></div>
            </fieldset>
            <label class="report-note-label" for="report-note">Anything else? <span>(optional)</span></label>
            <textarea id="report-note" maxlength="1000" rows="3" placeholder="What happened, or what you clicked"></textarea>
            <p class="report-status" role="status"></p>
            <div class="report-actions">
                <button type="button" class="report-cancel">Cancel</button>
                <button type="submit" class="report-send">Send report</button>
            </div>
        </form>
    </div>
`;
frame.before(nav);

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

function updatePage() {
    const url = frame.contentDocument?.location.href;
    reload.disabled = !url || url === "about:blank";
    if (url === "about:blank") return;
    showPageLabel();

    const destination = url ?? pendingPage?.url;
    if (destination && pendingPage?.index !== undefined) {
        pageIndex = pendingPage.index;
        visitedPages[pageIndex] = destination;
    } else if (destination && destination !== visitedPages[pageIndex]) {
        pageIndex += 1;
        visitedPages.splice(pageIndex, visitedPages.length - pageIndex, destination);
    }
    pendingPage = undefined;
    back.disabled = pageIndex < 1;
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
    pendingPage = { url, index };
    frame.src = url;
}

back.addEventListener("click", () => visit(visitedPages[pageIndex - 1], pageIndex - 1));
forward.addEventListener("click", () => visit(visitedPages[pageIndex + 1], pageIndex + 1));
reload.addEventListener("click", () => frame.contentDocument?.location.reload());
nav.querySelector("#page-home").addEventListener("click", () => visit(home.href));

function catalogEntries(items, category) {
    return Object.entries(items).flatMap(([name, link]) => {
        const url = new URL(link, home);
        if (!["http:", "https:"].includes(url.protocol) || url.pathname === "/404.html") return [];
        const label = name.replaceAll("**", "").trim();
        return [{ name, label, term: label.toLowerCase(), category, url }];
    });
}

const catalog = catalogEntries({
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

async function openResult(entry) {
    search.blur();
    const events = [];
    if (entry.group) events.push(record({ type: "choice", name: entry.name, group: entry.group, lane: entry.lane, fromSearch: true }));
    if (entry.category === "App" && entry.url.origin !== home.origin) events.push(record({ type: "tool", name: entry.name }));
    await Promise.all(events);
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

const sources = [["getGames", "Game"], ["getTools", "App"]];
Promise.allSettled(sources.map(async ([endpoint, category]) => {
    const response = await fetch(new URL(`/api/${endpoint}`, home));
    if (!response.ok) throw new Error(`Could not load ${category.toLowerCase()} catalog`);
    const { base } = await response.json();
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

let tabUpdate = 0;
function updateTabAppearance() {
    const name = localStorage.getItem("nameAB");
    const icon = localStorage.getItem("icoAB") ?? "/favicon.ico";
    const title = filterSafe(name === "The Site" && icon === "/favicon.ico" ? "WеbGFА" : name ?? "WеbGFА");
    const iconUrl = new URL(icon, home).href;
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
            const tabIcon = window.parent.document.getElementById("site-icon") ?? window.parent.document.querySelector('link[rel="icon"]');
            if (tabIcon) { tabIcon.href = src; return; }
        } catch { /* cross-origin parent */ }
        window.parent.postMessage({ type: "webgfa-tab", title, icon: iconUrl }, "*");
    });
}

window.addEventListener("storage", event => {
    if (event.storageArea === localStorage && [null, "nameAB", "icoAB"].includes(event.key)) {
        updateTabAppearance();
    }
});
updateTabAppearance();
window.onbeforeunload = () => "";

// Report button: players flag whatever page is open in the frame, and admins see it in the admin panel.
const reportButton = nav.querySelector("#page-report");
const reportPanel = nav.querySelector("#report-panel");
const reportPage = reportPanel.querySelector(".report-page");
const reportNote = reportPanel.querySelector("#report-note");
const reportStatus = reportPanel.querySelector(".report-status");
const reportSend = reportPanel.querySelector(".report-send");
const reportReasons = ["Won't load", "Crashes or freezes", "Controls don't work", "No sound", "Wrong language", "Something else"];
reportPanel.querySelector(".report-reasons").replaceChildren(...reportReasons.map((reason, index) => {
    const label = document.createElement("label");
    const input = document.createElement("input");
    Object.assign(input, { type: "radio", name: "report-reason", value: reason, required: true, checked: index === 0 });
    label.append(input, document.createTextNode(reason));
    return label;
}));
let reportTarget;

function currentReportTarget() {
    const location = frame.contentDocument?.location;
    if (!location || location.href === "about:blank") return undefined;
    const url = new URL(location.href);
    const label = pageLabels.get(pageKey(url) + url.hash) ?? pageLabels.get(pageKey(url));
    const title = (label ?? frame.contentDocument.title.trim()) || url.pathname;
    return { url: url.pathname + url.search, title: title.replace(/^.*?→s*/, "") };
}

function closeReport() {
    reportPanel.hidden = true;
    reportButton.setAttribute("aria-expanded", "false");
}

function openReport() {
    reportTarget = currentReportTarget();
    reportPage.textContent = reportTarget ? reportTarget.title : "Open a game first, then report it here.";
    reportSend.disabled = !reportTarget;
    reportStatus.textContent = "";
    reportStatus.className = "report-status";
    reportNote.value = "";
    reportPanel.hidden = false;
    reportButton.setAttribute("aria-expanded", "true");
    reportPanel.querySelector("input:checked")?.focus();
}

reportButton.addEventListener("click", () => reportPanel.hidden ? openReport() : closeReport());
reportPanel.querySelector(".report-cancel").addEventListener("click", closeReport);
reportPanel.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.preventDefault(); closeReport(); reportButton.focus(); }
});
document.addEventListener("pointerdown", event => {
    if (!reportPanel.hidden && !nav.querySelector(".report").contains(event.target)) closeReport();
});
frame.addEventListener("load", closeReport);
reportPanel.addEventListener("submit", async event => {
    event.preventDefault();
    if (!reportTarget) return;
    reportSend.disabled = true;
    reportStatus.className = "report-status";
    reportStatus.textContent = "Sending…";
    try {
        const response = await fetch(new URL("/api/report-game", home), {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...reportTarget, reason: new FormData(reportPanel).get("report-reason"), note: reportNote.value }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || "Couldn't send that. Try again.");
        reportStatus.className = "report-status is-done";
        reportStatus.textContent = "Thanks! We'll take a look.";
        setTimeout(closeReport, 1600);
    } catch (error) {
        reportStatus.className = "report-status is-error";
        reportStatus.textContent = error.message === "Failed to fetch" ? "Couldn't send that. Try again." : error.message;
        reportSend.disabled = false;
    }
});

// Friends button, drawer and friend request toasts, so they stay reachable while playing.
const friendsScript = document.createElement("script");
friendsScript.src = document.documentElement.dataset.friendsSrc
    || new URL("/assets/js/friends.js" + new URL(import.meta.url).search, import.meta.url).href;
document.body.append(friendsScript);
