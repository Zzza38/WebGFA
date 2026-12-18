import { getTasteVisit } from "./taste-visit.js";

function openAboutBlank() {
    if (window !== window.top) return;
    const launcher = location.hostname.includes(".s3.");
    if (location.pathname === "/toolbar.html") return;
    const firefox = navigator.userAgent.includes("Firefox");
    if (firefox && !launcher) return;

    const popup = firefox ? null : window.open("about:blank", "_blank");
    // S3 assets need the launcher's worker. A blank popup can load a controlled
    // document, but its own stylesheet and module requests can go straight to S3.
    const toolbar = new URL("/toolbar.html", location.href);
    toolbar.hash = "page=" + location.href;
    if (launcher && (!popup || popup.closed)) {
        location.replace(toolbar.href);
        return;
    }
    if (!popup || popup.closed) return;

    const doc = popup.document;
    doc.documentElement.lang = "en";
    doc.title = launcher ? "Education" : window.WebGFA?.filterSafe?.(localStorage.getItem("nameAB") ?? "WеbGFА") ?? "WеbGFА";

    const viewport = doc.createElement("meta");
    viewport.name = "viewport";
    viewport.content = "width=device-width, initial-scale=1";

    const favicon = doc.createElement("link");
    favicon.rel = "icon";
    // The launcher's tab says "Education": no WebGFA controller icon there unless someone picked an icon.
    favicon.href = localStorage.getItem("icoAB") ?? (launcher ? "data:," : new URL("/favicon.ico", location.href).href);

    doc.head.append(viewport, favicon);
    // The blank tab paints before the toolbar does. Give it the site's background (custom colors included), so the
    // tab never shows white while the toolbar starts. A dark color scheme also lets the frame stay see-through.
    const themed = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    const background = themed && CSS.supports("color", themed) ? themed : "#000000";
    doc.documentElement.style.cssText = `background:${background};color-scheme:dark`;
    doc.body.style.cssText = `margin:0;background:${background}`;
    // Start loading before the opener leaves, even when the new tab is in the background.
    const frame = doc.createElement("iframe");
    frame.id = "site-frame";
    frame.title = "Game library and navigation";
    frame.allowFullscreen = true;
    frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;background:transparent";
    frame.src = toolbar.href;
    doc.body.append(frame);
    location.replace("https://hwps.schoology.com");
}

// The same moment an extension's document_idle script runs: the DOM is ready, and the page has either finished
// loading or had 200 ms to.
function documentIdle() {
    if (document.readyState === "complete") return Promise.resolve();
    return new Promise(resolve => {
        const ready = () => {
            addEventListener("load", resolve, { once: true });
            setTimeout(resolve, 200);
        };
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready, { once: true });
        else ready();
    });
}

async function animationFrames(count) {
    for (let i = 0; i < count; i++) await new Promise(resolve => requestAnimationFrame(resolve));
}

if (window === window.top || window.frameElement?.id === "webgfa-page") getTasteVisit();
// Let the page settle and paint before the cloak opens. Animation frames only run in a visible tab, so a page
// opened in the background opens its cloak when someone first looks at it.
documentIdle().then(() => animationFrames(5)).then(openAboutBlank);
