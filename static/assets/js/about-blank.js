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
    // Start loading before the opener leaves, even when the new tab is in the background.
    const frame = doc.createElement("iframe");
    frame.id = "site-frame";
    frame.title = "Game library and navigation";
    frame.allowFullscreen = true;
    frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0";
    frame.src = toolbar.href;
    doc.body.append(frame);
    location.replace("https://hwps.schoology.com");
}

if (window === window.top || window.frameElement?.id === "webgfa-page") getTasteVisit();
openAboutBlank();
