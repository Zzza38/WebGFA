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
    doc.title = window.WebGFA?.filterSafe?.(localStorage.getItem("nameAB") ?? "WеbGFА") ?? "WеbGFА";

    const viewport = doc.createElement("meta");
    viewport.name = "viewport";
    viewport.content = "width=device-width, initial-scale=1";

    const favicon = doc.createElement("link");
    favicon.rel = "icon";
    favicon.href = localStorage.getItem("icoAB") ?? new URL("/favicon.ico", location.href).href;

    doc.head.append(viewport, favicon);
    // Run in the new tab so the opener can redirect before the frame is added.
    const boot = doc.createElement("script");
    boot.textContent = `(${startCloak})(${JSON.stringify(toolbar.href)})`;
    doc.body.append(boot);
    location.replace("https://hwps.schoology.com");
}

function startCloak(toolbar) {
    const whenIdle = callback => "requestIdleCallback" in window
        ? requestIdleCallback(callback, { timeout: 1000 })
        : setTimeout(callback, 50);
    const addFrame = () => {
        const frame = document.createElement("iframe");
        frame.id = "site-frame";
        frame.title = "Game library and navigation";
        frame.allowFullscreen = true;
        frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0";
        frame.src = toolbar;
        document.body.append(frame);
    };
    const start = () => whenIdle(() => requestAnimationFrame(addFrame));
    if (document.readyState === "complete") start();
    else addEventListener("load", start, { once: true });
}

if (window === window.top || window.frameElement?.id === "webgfa-page") getTasteVisit();
openAboutBlank();
