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

    const frame = doc.createElement("iframe");
    frame.id = frameName;
    frame.name = frameName;
    frame.title = window.WebGFA?.filterSafe?.("WеbGFА page") ?? "WеbGFА page";
    frame.src = location.href;

    // Install the shared text filter before the popup toolbar is created.
    const siteScript = doc.createElement("script");
    siteScript.src = new URL("/assets/js/site.js", location.href).href;

    // Run the navigation listener in the popup so it survives the opener's redirect.
    const script = doc.createElement("script");
    script.type = "module";
    script.src = new URL(cloakAssets.nav || "/assets/js/about-blank-navigation.js", location.href).href;
    // The popup has no server-rendered HTML, so hand it this page's version-stamped Friends script URL.
    const friendsSrc = document.querySelector('script[src*="/assets/js/friends.js"]')?.src;
    if (friendsSrc) doc.documentElement.dataset.friendsSrc = friendsSrc;
    // The panic key must also work while focus is on the popup's toolbar.
    const panicSrc = document.querySelector('script[src*="/assets/js/panic-key.js"]')?.src;
    if (panicSrc) {
        const panicScript = doc.createElement("script");
        panicScript.src = panicSrc;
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
        const saveSync = doc.createElement("script");
        saveSync.type = "module";
        saveSync.src = saveSrc;
        doc.head.append(map, saveSync);
    }
    doc.body.append(frame, siteScript);
    let toolbarStarted = false;
    const startToolbar = () => {
        if (toolbarStarted) return;
        toolbarStarted = true;
        doc.body.append(script);
    };
    siteScript.addEventListener("load", startToolbar, { once: true });
    siteScript.addEventListener("error", startToolbar, { once: true });

    location.replace("https://hwps.schoology.com");
}

if (window === window.top || window.frameElement?.id === "webgfa-page") getTasteVisit();
openAboutBlank();



