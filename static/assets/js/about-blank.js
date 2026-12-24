import { getTasteVisit } from "./taste-visit.js";

// Reading localStorage at all throws when the browser blocks site data.
function savedSetting(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}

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
    doc.title = launcher ? "Education" : window.WebGFA?.filterSafe?.(savedSetting("nameAB") ?? "WеbGFА") ?? "WеbGFА";

    const viewport = doc.createElement("meta");
    viewport.name = "viewport";
    viewport.content = "width=device-width, initial-scale=1";

    const favicon = doc.createElement("link");
    favicon.rel = "icon";
    // The launcher's tab says "Education": no WebGFA controller icon there unless someone picked an icon.
    favicon.href = savedSetting("icoAB") ?? (launcher ? "data:," : new URL("/favicon.ico", location.href).href);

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
    const host = doc.createElement("div");
    host.id = "site-frame-host";
    host.style.setProperty("display", "contents", "important");
    host.attachShadow({ mode: "open" }).append(frame);
    doc.body.append(host);
    location.replace("https://hwps.schoology.com");
}

if (window === window.top || window.frameElement?.id === "webgfa-page") getTasteVisit();
openAboutBlank();
