// Site announcements from the admin panel, shown as a dismissible banner.
// Runs on site pages (under the masthead) and in the game toolbar (under the toolbar, so it
// shows while playing). Pages inside the toolbar's frame leave it to the toolbar.
(() => {
    if (window.WebGFA?.announcements) return;
    window.WebGFA = Object.assign(window.WebGFA ?? {}, { announcements: true });

    const DISMISSED_KEY = "webgfa.announcements.dismissed";
    const REFRESH_MS = 5 * 60_000;
    const scriptUrl = document.currentScript?.src || location.href;
    const home = new URL("/", scriptUrl.startsWith("about:") ? location.href : scriptUrl);
    const filterSafe = value => window.WebGFA?.filterSafe?.(value) ?? value;

    let inSiteFrame = false;
    try { inSiteFrame = window.frameElement?.id === "webgfa-page"; } catch { inSiteFrame = false; }
    if (inSiteFrame) return;

    // An admin can reload every open WebGFA page at once (Admin > Announcements) to roll out an update. The first
    // check only remembers the current signal; a later, newer one reloads this page. The about:blank cloak leaves it
    // to the toolbar or site page inside it, since reloading about:blank would empty the tab.
    if (location.href !== "about:blank") {
        let reloadSeen = null;
        const reloadPage = () => {
            // The toolbar's frame. A copy saved for offline use can still have it in the document.
            const frame = document.getElementById("webgfa-page-host")?.shadowRoot?.getElementById("webgfa-page") ?? document.getElementById("webgfa-page");
            if (frame) {
                // Come back to the page that is open now, not the one this tab started on.
                try {
                    const address = frame.contentDocument?.location.href;
                    if (address && address !== "about:blank") history.replaceState(null, "", "#page=" + address);
                } catch { /* A page on another site. */ }
                // Skip the toolbar's own leave prompt. The game can still ask, and if the player stays, put ours back.
                const prompt = window.onbeforeunload;
                window.onbeforeunload = null;
                setTimeout(() => { window.onbeforeunload ??= prompt; }, 3000);
            }
            location.reload();
        };
        const checkReload = async () => {
            try {
                const response = await fetch(new URL("/api/reload-signal", home).href, { cache: "no-cache" });
                if (!response.ok) return;
                const { at } = await response.json();
                if (typeof at !== "number") return;
                if (reloadSeen !== null && at > reloadSeen) reloadPage();
                reloadSeen = at;
            } catch { /* offline: check again later */ }
        };
        checkReload();
        setInterval(checkReload, 60_000);
    }

    const css = `
.wg-announcements{display:grid;gap:1px;flex:none;position:relative;z-index:5}
.wg-announcement{display:flex;align-items:center;gap:12px;padding:9px 12px 9px 16px;
 background:color-mix(in oklab,var(--accent,#007bff),#000 55%);color:#fff;
 font:500 14px/1.4 "Bricolage Grotesque","Trebuchet MS",system-ui,sans-serif}
.wg-announcement[data-tone=warning]{background:#5c4206;color:#fff4d6}
.wg-announcement__icon{flex:none;width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.wg-announcement__text{flex:1;min-width:0;margin:0;overflow-wrap:anywhere}
.wg-announcement__text a{color:inherit;font-weight:700;text-decoration:underline;text-underline-offset:2px;margin-left:6px;white-space:nowrap}
.wg-announcement__close{flex:none;display:grid;place-items:center;width:30px;height:30px;padding:0;border:0;border-radius:6px;
 background:transparent;color:inherit;opacity:.8;cursor:pointer}
.wg-announcement__close:hover{opacity:1;background:rgb(255 255 255 / .12)}
.wg-announcement__close:focus-visible{outline:2px solid currentColor;outline-offset:-2px}
.wg-announcement__close svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round}
`;

    function readDismissed() {
        try {
            const list = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
            return new Set(Array.isArray(list) ? list.filter(Number.isInteger) : []);
        } catch {
            return new Set();
        }
    }

    function dismiss(id) {
        const ids = readDismissed();
        ids.add(id);
        try { localStorage.setItem(DISMISSED_KEY, JSON.stringify([...ids].slice(-100))); } catch { /* storage off */ }
    }

    // Where the banner goes: under the game toolbar, or under the site masthead.
    function mountPoint() {
        const toolbar = document.querySelector("nav.toolbar");
        if (toolbar) return { after: toolbar };
        const masthead = document.querySelector(".wg-masthead");
        if (masthead) return { after: masthead };
        return null;
    }

    let box = null;
    function ensureBox() {
        if (box?.isConnected) return box;
        const spot = mountPoint();
        if (!spot) return null;
        if (!document.getElementById("wg-announcements-css")) {
            const style = document.createElement("style");
            style.id = "wg-announcements-css";
            style.textContent = css;
            document.head.append(style);
        }
        box = document.createElement("div");
        box.className = "wg-announcements";
        box.setAttribute("role", "region");
        box.setAttribute("aria-label", "Announcements");
        spot.after.after(box);
        return box;
    }

    function icon(tone) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("class", "wg-announcement__icon");
        svg.setAttribute("aria-hidden", "true");
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", tone === "warning"
            ? "M12 4 2.5 20h19L12 4zm0 6v4m0 3h.01"
            : "M4 10v4h3l5 4V6L7 10H4zm12-1a4 4 0 0 1 0 6m2.5-8.5a7.5 7.5 0 0 1 0 11");
        svg.append(path);
        return svg;
    }

    function render(list) {
        const dismissed = readDismissed();
        const visible = list.filter(item => !dismissed.has(item.id));
        if (!visible.length) {
            box?.remove();
            box = null;
            return;
        }
        const target = ensureBox();
        if (!target) return;
        target.replaceChildren(...visible.map(item => {
            const row = document.createElement("div");
            row.className = "wg-announcement";
            row.dataset.tone = item.tone === "warning" ? "warning" : "info";
            const text = document.createElement("p");
            text.className = "wg-announcement__text";
            text.textContent = filterSafe(item.message);
            if (item.link) {
                const link = document.createElement("a");
                link.href = new URL(item.link, home).href;
                link.textContent = "Open";
                // In the toolbar, site links open in the frame; outside links get their own tab.
                const external = link.origin !== home.origin;
                if (external) { link.target = "_blank"; link.rel = "noopener"; }
                else if (document.getElementById("webgfa-page-host") || document.getElementById("webgfa-page")) link.target = "webgfa-page";
                text.append(link);
            }
            const close = document.createElement("button");
            close.type = "button";
            close.className = "wg-announcement__close";
            close.setAttribute("aria-label", "Dismiss announcement");
            close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
            close.addEventListener("click", () => {
                dismiss(item.id);
                row.remove();
                if (!target.childElementCount) { target.remove(); box = null; }
            });
            row.append(icon(row.dataset.tone), text, close);
            return row;
        }));
    }

    async function load() {
        try {
            const response = await fetch(new URL("/api/announcements", home).href);
            if (!response.ok) return;
            const { announcements } = await response.json();
            if (Array.isArray(announcements)) render(announcements);
        } catch { /* offline: try again on the next refresh */ }
    }

    // The toolbar script creates its nav after this may run; wait for a place to put the banner.
    function start() {
        if (mountPoint()) {
            load();
            setInterval(load, REFRESH_MS);
            return;
        }
        // Only the wrappers (the about:blank cloak and toolbar.html) get a toolbar later; anything else has nowhere to show it.
        const wrapper = location.href === "about:blank" || location.pathname === "/toolbar.html";
        if (!wrapper && !document.getElementById("webgfa-page-host") && !document.getElementById("webgfa-page")) return;
        const watcher = new MutationObserver(() => {
            if (!mountPoint()) return;
            watcher.disconnect();
            start();
        });
        watcher.observe(document.body, { childList: true });
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
    else start();
})();
