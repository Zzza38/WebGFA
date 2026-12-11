// Layout debug report for "the game doesn't fill the page" style bugs. It walks every same-origin
// window from the top tab down through each iframe (launcher, toolbar, game, the game's own frames)
// and records how big each level is, what its CSS says, and what else is in the page.
// Pages load this only when someone asks for it: Ctrl + Alt + Shift + D on any page (panic-key.js),
// the report dialog's "Debug info" button, or webgfaDebug() in the toolbar's console
// (webgfaDebug.outline() outlines every frame).

const MAX_DEPTH = 7;
const MEDIA = "iframe, frame, canvas, embed, object, video, ruffle-player, ruffle-object, ruffle-embed";
const LAYOUT_PROPS = ["display", "position", "width", "height", "min-height", "max-height", "flex",
    "inset", "margin", "padding", "box-sizing", "overflow", "zoom", "transform", "visibility"];

const round = value => Math.round(value * 10) / 10;
const size = (width, height) => `${round(width)}x${round(height)}`;
const rectText = rect => `${size(rect.width, rect.height)} at (${round(rect.left)}, ${round(rect.top)})`;

function shortUrl(href) {
    try {
        const url = new URL(href);
        if (url.protocol === "about:" || url.protocol === "data:" || url.protocol === "blob:") return href.slice(0, 80);
        const query = url.search.length > 60 ? url.search.slice(0, 60) + "…" : url.search;
        return url.host + url.pathname + query;
    } catch {
        return String(href).slice(0, 120);
    }
}

function label(element) {
    let text = element.tagName.toLowerCase();
    if (element.id) text += "#" + element.id;
    const classes = typeof element.className === "string" ? element.className.trim().split(/\s+/).filter(Boolean) : [];
    if (classes.length) text += "." + classes.slice(0, 3).join(".");
    return text;
}

// Only the properties that differ from the boring default, so the report stays readable.
function layoutStyle(element) {
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    const parts = [];
    for (const prop of LAYOUT_PROPS) {
        const value = style.getPropertyValue(prop);
        if (!value || value === "none" && prop !== "display" || value === "normal" || value === "auto" && prop !== "width" && prop !== "height"
            || value === "visible" || value === "static" || value === "0px" || value === "1" && prop === "zoom"
            || value === "0 1 auto" || value === "content-box") continue;
        parts.push(`${prop}: ${value}`);
    }
    const inline = element.getAttribute("style");
    if (inline) parts.push(`inline style="${inline.slice(0, 160)}"`);
    for (const attr of ["width", "height"]) if (element.hasAttribute(attr)) parts.push(`${attr}="${element.getAttribute(attr)}"`);
    return parts.join("; ");
}

function extensionHints(doc) {
    const hints = [];
    for (const node of doc.querySelectorAll("link[href], script[src], style")) {
        const src = node.href || node.src || "";
        if (/^(chrome|moz|safari-web)-extension:/.test(src)) hints.push(`${node.tagName.toLowerCase()} from ${src.split("/").slice(0, 3).join("/")}`);
    }
    for (const element of doc.documentElement.attributes) {
        if (!["lang", "class", "style", "dir", "data-theme"].includes(element.name)) hints.push(`<html ${element.name}>`);
    }
    return [...new Set(hints)].slice(0, 12);
}

function describeWindow(win, depth, lines, hostElement) {
    const pad = "  ".repeat(depth);
    let doc;
    try {
        doc = win.document;
        void doc.body;
    } catch {
        lines.push(`${pad}[cross-origin frame, can't look inside]`);
        return;
    }
    if (!doc?.documentElement) {
        lines.push(`${pad}[no document yet]`);
        return;
    }
    const html = doc.documentElement;
    const body = doc.body;
    const vv = win.visualViewport;
    lines.push(`${pad}PAGE ${shortUrl(doc.location.href)}`);
    lines.push(`${pad}  title: ${JSON.stringify(doc.title.slice(0, 80))}, mode: ${doc.compatMode === "BackCompat" ? "QUIRKS (no doctype)" : "standards"}, readyState: ${doc.readyState}`);
    lines.push(`${pad}  window inner ${size(win.innerWidth, win.innerHeight)}` +
        (vv ? `, visualViewport ${size(vv.width, vv.height)} scale ${round(vv.scale)}` : "") +
        `, html client ${size(html.clientWidth, html.clientHeight)}, scroll ${size(html.scrollWidth, html.scrollHeight)}, scrolled (${round(win.scrollX)}, ${round(win.scrollY)})`);
    if (hostElement) {
        const host = hostElement.getBoundingClientRect();
        const gapW = round(host.width - win.innerWidth);
        const gapH = round(host.height - win.innerHeight);
        if (Math.abs(gapW) > 4 || Math.abs(gapH) > 4) lines.push(`${pad}  !! window size differs from its iframe box by ${gapW}x${gapH}`);
    }
    lines.push(`${pad}  html: ${rectText(html.getBoundingClientRect())} { ${layoutStyle(html)} }`);
    if (body) {
        lines.push(`${pad}  body: ${rectText(body.getBoundingClientRect())} { ${layoutStyle(body)} }`);
        const kids = [...body.children].filter(element => !["SCRIPT", "STYLE", "LINK", "TEMPLATE", "NOSCRIPT"].includes(element.tagName));
        const shown = kids.slice(0, 14).map(element => {
            const rect = element.getBoundingClientRect();
            const hidden = rect.width === 0 && rect.height === 0 ? " (hidden)" : ` ${size(rect.width, rect.height)}`;
            return label(element) + hidden + (element.shadowRoot ? " [shadow]" : "");
        });
        lines.push(`${pad}  body children (${kids.length}): ${shown.join(", ")}${kids.length > 14 ? ", …" : ""}`);
    }
    const hints = extensionHints(doc);
    if (hints.length) lines.push(`${pad}  possible extension stuff: ${hints.join(", ")}`);
    if (doc.fullscreenElement) lines.push(`${pad}  fullscreen element: ${label(doc.fullscreenElement)}`);

    // The biggest media elements on this page, then recurse into its frames.
    const media = [...doc.querySelectorAll(MEDIA)]
        .map(element => ({ element, rect: element.getBoundingClientRect() }))
        .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height)
        .slice(0, 5);
    if (!media.length) lines.push(`${pad}  (no iframe/canvas/embed on this page)`);
    for (const { element, rect } of media) {
        const vw = win.innerWidth || 1;
        const vh = win.innerHeight || 1;
        const fill = `${Math.round(rect.width / vw * 100)}%w ${Math.round(rect.height / vh * 100)}%h of window`;
        const src = element.src || element.data || element.getAttribute?.("src") || "";
        lines.push(`${pad}  ${label(element)}: ${rectText(rect)} = ${fill}${src ? ` src=${shortUrl(src)}` : ""}`);
        lines.push(`${pad}    { ${layoutStyle(element)} }`);
        if (element.tagName === "CANVAS") lines.push(`${pad}    canvas buffer ${element.width}x${element.height}`);
        if ((element.tagName === "IFRAME" || element.tagName === "FRAME") && depth < MAX_DEPTH && element.contentWindow) {
            describeWindow(element.contentWindow, depth + 2, lines, element);
        }
    }
}

// Climb to the highest window we're allowed to read (the launcher tab or the about:blank cloak).
function topReadableWindow() {
    let win = window;
    for (let i = 0; i < 10 && win.parent !== win; i++) {
        try {
            void win.parent.document.body;
            win = win.parent;
        } catch {
            break;
        }
    }
    return win;
}

async function browserInfo() {
    const nav = navigator;
    const lines = [];
    let brands = "";
    try {
        const data = await nav.userAgentData?.getHighEntropyValues?.(["platformVersion", "fullVersionList", "model"]);
        if (data) brands = `${data.fullVersionList?.map(brand => `${brand.brand} ${brand.version}`).join(", ")} on ${data.platform} ${data.platformVersion ?? ""}`;
    } catch { /* not Chromium, or blocked */ }
    lines.push(`browser: ${brands || nav.userAgent}`);
    if (brands) lines.push(`user agent: ${nav.userAgent}`);
    const outerRatio = window.outerWidth && window.innerWidth ? round(window.outerWidth / topReadableWindow().innerWidth) : "?";
    lines.push(`screen ${size(screen.width, screen.height)} (avail ${size(screen.availWidth, screen.availHeight)}), devicePixelRatio ${devicePixelRatio}, outer window ${size(outerWidth, outerHeight)}, outer/inner width ${outerRatio} (≈ browser zoom if no sidebar)`);
    const supports = feature => (window.CSS?.supports?.(...feature) ? "yes" : "NO");
    lines.push(`css support: dvh ${supports(["height", "100dvh"])}, :has ${supports(["selector(:has(a))"])}, color-mix ${supports(["color", "color-mix(in oklab, red, blue)"])}, inset ${supports(["inset", "0"])}`);
    const media = ["(display-mode: standalone)", "(display-mode: fullscreen)", "(pointer: coarse)", "(prefers-reduced-motion: reduce)"]
        .filter(query => matchMedia(query).matches);
    if (media.length) lines.push(`media: ${media.join(", ")}`);
    lines.push(`language ${nav.language}, cores ${nav.hardwareConcurrency ?? "?"}, memory ${nav.deviceMemory ?? "?"}GB, time ${new Date().toISOString()}`);
    return lines;
}

export async function collectDebug() {
    const lines = ["WebGFA layout debug"];
    lines.push(...await browserInfo());
    const top = topReadableWindow();
    const where = top === window.top ? "top tab" : "highest readable frame (the tab above is cross-origin)";
    let mode = "a site page opened directly in the tab (no wrapper)";
    try {
        const topUrl = top.location.href;
        if (topUrl === "about:blank") mode = top.document.getElementById("site-frame") ? "S3 launcher's about:blank tab" : "site's own about:blank cloak";
        else if (top.document.getElementById("site-frame")) mode = "S3 launcher page itself";
        else if (top.location.pathname === "/toolbar.html") mode = "toolbar.html opened directly";
    } catch { /* unreadable */ }
    lines.push(`opened as: ${mode}`);
    const worker = navigator.serviceWorker?.controller;
    lines.push(`service worker: ${worker ? shortUrl(worker.scriptURL) + " (" + worker.state + ")" : "none controlling this page"}`);
    lines.push(`walking from the ${where}:`);
    describeWindow(top, 0, lines, null);
    const log = window.__webgfaFrameLog;
    if (log?.length) {
        lines.push("recent frame events (newest last):");
        for (const entry of log.slice(-25)) lines.push(`  ${entry}`);
    }
    return lines.join("\n");
}

export async function copyDebug() {
    const text = await collectDebug();
    try {
        await navigator.clipboard.writeText(text);
        return { text, copied: true };
    } catch { /* clipboard blocked (no focus, policy), try the old way */ }
    const area = Object.assign(document.createElement("textarea"), { value: text });
    area.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0";
    document.body.append(area);
    area.select();
    let copied = false;
    try { copied = document.execCommand("copy"); } catch { copied = false; }
    area.remove();
    return { text, copied };
}

// Draws a labeled outline around every frame in every readable window. Run it again to remove them.
export function outline() {
    const marked = [];
    const walk = (win, depth) => {
        let doc;
        try { doc = win.document; void doc.body; } catch { return; }
        for (const element of doc.querySelectorAll(MEDIA)) {
            if (element.dataset.webgfaDebugOutline) {
                element.style.outline = element.dataset.webgfaDebugOutline === "-" ? "" : element.dataset.webgfaDebugOutline;
                delete element.dataset.webgfaDebugOutline;
                marked.push(false);
            } else {
                element.dataset.webgfaDebugOutline = element.style.outline || "-";
                element.style.outline = `3px dashed hsl(${depth * 70} 90% 55%)`;
                element.style.outlineOffset = "-3px";
                marked.push(true);
            }
            if (depth < MAX_DEPTH && element.contentWindow) walk(element.contentWindow, depth + 1);
        }
    };
    walk(topReadableWindow(), 0);
    return marked.some(Boolean) ? "outlined every frame (color changes with depth). run again to clear." : "cleared outlines.";
}

// Copies the report and shows it over the whole tab, so it can be read or screenshotted even when the
// clipboard is blocked. Esc or Close removes it.
export async function showDebug() {
    const { text, copied } = await copyDebug();
    const doc = topReadableWindow().document;
    doc.getElementById("webgfa-debug-overlay")?.remove();
    const overlay = doc.createElement("div");
    overlay.id = "webgfa-debug-overlay";
    overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;gap:10px;padding:16px;"
        + "background:#0b0d11f2;color:#f1f4f8;font:14px/1.4 system-ui,sans-serif;box-sizing:border-box";
    const head = doc.createElement("div");
    head.style.cssText = "display:flex;align-items:center;gap:10px";
    const note = doc.createElement("p");
    note.style.cssText = "margin:0;flex:1";
    note.textContent = copied ? "Debug info copied. Paste it to whoever's fixing this." : "Couldn't copy it. Select the text below and copy it, or screenshot it.";
    const close = doc.createElement("button");
    close.type = "button";
    close.textContent = "Close";
    close.style.cssText = "height:36px;padding:0 14px;border:1px solid #343b46;border-radius:6px;background:#14171d;color:inherit;font:inherit;font-weight:650;cursor:pointer";
    const area = doc.createElement("textarea");
    area.readOnly = true;
    area.value = text;
    area.style.cssText = "flex:1;min-height:0;width:100%;box-sizing:border-box;padding:10px;border:1px solid #343b46;border-radius:8px;"
        + "background:#000;color:#f1f4f8;font:12px/1.45 ui-monospace,monospace;resize:none;white-space:pre;overflow:auto";
    const remove = () => { overlay.remove(); doc.removeEventListener("keydown", onKey, true); };
    const onKey = event => { if (event.key === "Escape") { event.preventDefault(); remove(); } };
    close.addEventListener("click", remove);
    doc.addEventListener("keydown", onKey, true);
    head.append(note, close);
    overlay.append(head, area);
    (doc.body ?? doc.documentElement).append(overlay);
    close.focus();
}
