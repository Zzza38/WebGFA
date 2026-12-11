import { getTasteVisit } from "./taste-visit.js";

const frameName = "webgfa-page";

function openAboutBlank() {
    if (window !== window.top || navigator.userAgent.includes("Firefox")) return;

    const popup = window.open("about:blank", "_blank");
    if (!popup || popup.closed) return;

    const doc = popup.document;
    doc.documentElement.lang = "en";
    doc.title = window.WebGFA?.filterSafe?.(localStorage.getItem("nameAB") ?? "WеbGFА") ?? "WеbGFА";

    const viewport = doc.createElement("meta");
    viewport.name = "viewport";
    viewport.content = "width=device-width, initial-scale=1";

    const favicon = doc.createElement("link");
    favicon.rel = "icon";
    favicon.href = localStorage.getItem("icoAB") ?? new URL("/favicon.ico", location.href).href;

    const styles = doc.createElement("link");
    styles.rel = "stylesheet";
    // Stamped by the server so a cached copy never outlives a change.
    const cloakAssets = document.querySelector('meta[name="webgfa-cloak-assets"]')?.dataset ?? {};
    styles.href = new URL(cloakAssets.css || "/assets/css/about-blank.css", location.href).href;
    doc.head.append(viewport, favicon, styles);

    // The popup has no server-rendered HTML, so hand it this page's version-stamped Friends script URL.
    const friendsSrc = document.querySelector('script[src*="/assets/js/friends.js"]')?.src
        || (cloakAssets.friends ? new URL(cloakAssets.friends, location.href).href : null);
    if (friendsSrc) doc.documentElement.dataset.friendsSrc = friendsSrc;
    // The panic key must also work while focus is on the popup's toolbar.
    const panic = document.querySelector('script[src*="/assets/js/panic-key.js"]');
    if (panic) {
        const panicScript = doc.createElement("script");
        panicScript.src = panic.src;
        panicScript.dataset.debug = panic.dataset.debug ?? "";
        doc.head.append(panicScript);
    }
    // Keep game saves syncing while the framed page changes. Copy this page's stamped script URL and
    // its import map (which stamps the modules save-sync imports) so the popup never loads a stale copy.
    const saveSrc = document.querySelector('script[src*="/assets/js/save-sync.js"]')?.src;
    const saveMap = document.querySelector("script[type=importmap][data-webgfa-saves]");
    if (saveSrc && saveMap) {
        const map = doc.createElement("script");
        map.type = "importmap";
        // Absolute URLs, so the map doesn't depend on the popup's about:blank base URL.
        const { imports } = JSON.parse(saveMap.textContent);
        map.textContent = JSON.stringify({ imports: Object.fromEntries(Object.entries(imports)
            .map(([from, to]) => [new URL(from, location.href).href, new URL(to, location.href).href])) });
        doc.head.append(map);
    }

    // The popup gets no iframe yet. This script runs inside it (so it survives this tab's redirect),
    // waits until the popup is idle plus one animation frame, then adds the page frame, and only then
    // starts the scripts that look for it: save sync, then the shared text filter and the toolbar.
    const boot = doc.createElement("script");
    boot.textContent = `(${startCloak})(${JSON.stringify({
        frameName,
        title: window.WebGFA?.filterSafe?.("WеbGFА page") ?? "WеbGFА page",
        src: location.href,
        saveSrc: saveSrc && saveMap ? saveSrc : null,
        p2pSrc: new URL("/api/p2p/client", location.href).href,
        siteSrc: new URL("/assets/js/site.js", location.href).href,
        navSrc: new URL(cloakAssets.nav || "/assets/js/about-blank-navigation.js", location.href).href,
    })})`;
    doc.body.append(boot);

    location.replace("https://hwps.schoology.com");
}

// Runs in the popup, not here, so it must not use anything from this module's scope.
function startCloak(options) {
    const whenIdle = callback => "requestIdleCallback" in window
        ? requestIdleCallback(callback, { timeout: 1000 })
        : setTimeout(callback, 50);
    const addFrame = () => {
        const frame = document.createElement("iframe");
        frame.id = options.frameName;
        frame.name = options.frameName;
        frame.title = options.title;
        frame.allowFullscreen = true;
        frame.src = options.src;
        document.body.append(frame);
        // The popup can lack a worker controller. A normal same-origin document can talk to the worker.
        const p2p = document.createElement("iframe");
        p2p.hidden = true;
        p2p.title = "Peer connection";
        p2p.src = options.p2pSrc;
        document.body.append(p2p);
        if (options.saveSrc) {
            const saveSync = document.createElement("script");
            saveSync.type = "module";
            saveSync.src = options.saveSrc;
            document.head.append(saveSync);
        }
        const siteScript = document.createElement("script");
        siteScript.src = options.siteSrc;
        let toolbarStarted = false;
        const startToolbar = () => {
            if (toolbarStarted) return;
            toolbarStarted = true;
            const nav = document.createElement("script");
            nav.type = "module";
            nav.src = options.navSrc;
            document.body.append(nav);
        };
        siteScript.addEventListener("load", startToolbar, { once: true });
        siteScript.addEventListener("error", startToolbar, { once: true });
        document.body.append(siteScript);
    };
    const start = () => whenIdle(() => requestAnimationFrame(addFrame));
    if (document.readyState === "complete") start();
    else addEventListener("load", start, { once: true });
}

if (window === window.top || window.frameElement?.id === "webgfa-page") getTasteVisit();
openAboutBlank();



