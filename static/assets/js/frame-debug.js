// The hotkey and toolbar share this collector. Only collect structured diagnostics so the same text
// can safely go to the clipboard, a download and the debug reports API.

const MAX_DEPTH = 8;
const MAX_FRAMES = 50;
const origin = new URL(import.meta.url).origin;
const documentUrl = Object.getOwnPropertyDescriptor(Document.prototype, "URL").get;
const MEDIA = "iframe, frame, canvas, embed, object, video, ruffle-player, ruffle-object, ruffle-embed";
const LAYOUT_PROPS = ["display", "position", "width", "height", "min-height", "max-height", "flex",
    "inset", "margin", "padding", "box-sizing", "overflow", "zoom", "transform", "visibility"];

const round = value => Math.round(value * 10) / 10;
const size = (width, height) => `${round(width)}x${round(height)}`;
const rectText = rect => `${size(rect.width, rect.height)} at (${round(rect.left)}, ${round(rect.top)})`;

function shortUrl(href) {
    try {
        const url = new URL(href, origin);
        if (url.protocol === "about:") return "about:blank";
        if (url.protocol === "data:" || url.protocol === "blob:") return url.protocol + "[hidden]";
        if (url.origin !== origin) return "[external URL hidden]";
        if (isProxied(url)) return "[proxied URL hidden]";
        const path = url.pathname.split("/").map(segment => {
            const decoded = decodeURIComponent(segment);
            return /^[\w.~-]{0,100}$/.test(decoded) ? decoded : "[hidden]";
        }).join("/").replace(/(\/(?:reset|token|session|key|auth|code|password|secret)\/).*/i, "$1[redacted]");
        const stamp = url.searchParams.get("v");
        const version = /\.(?:m?js|css|wasm)$|^\/changeLog\/releases\.json$/i.test(path)
            && /^[a-z0-9]{8,10}$/.test(stamp ?? "") ? ` (asset v=${stamp})` : "";
        return url.origin + path + version + (url.search && !version ? " [query hidden]" : "");
    } catch {
        return "[URL unavailable]";
    }
}

function isProxied(url) {
    return /^(?:\/scramjet\/go\/|\/games\/krillion\/play(?:\/|$))/.test(url.pathname);
}

function label(element) {
    const tag = element.localName;
    const id = ["site-frame", "webgfa-page", "canvas"].includes(element.id) ? "#" + element.id : "";
    return (tag.includes("-") && !tag.startsWith("ruffle-") ? "custom element" : tag) + id;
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
        if (/^[\w ().,%+-]{1,100}$/.test(value)) parts.push(`${prop}: ${value}`);
    }
    for (const attr of ["width", "height"]) {
        const value = element.getAttribute(attr);
        if (/^\d{1,6}%?$/.test(value ?? "")) parts.push(`${attr}="${value}"`);
    }
    return parts.join("; ");
}

function extensionHints(doc) {
    const hints = [];
    for (const node of doc.querySelectorAll("link[href], script[src]")) {
        const src = node.href || node.src || "";
        if (/^(chrome|moz|safari-web)-extension:/.test(src)) hints.push(`${node.localName} from an extension`);
        if (/linewize|familyzone|school-manager/i.test(src)) hints.push("possible Linewize resource");
    }
    if (doc.querySelector('[id*="linewize" i], [class*="linewize" i], [data-linewize]')) hints.push("possible Linewize element");
    const extra = [...doc.documentElement.attributes].filter(attr => !["lang", "class", "style", "dir", "data-theme"].includes(attr.name));
    if (extra.length) hints.push(`${extra.length} extra HTML attribute(s)`);
    return [...new Set(hints)].slice(0, 12);
}

function describeWindow(win, depth, lines, hostElement, frames) {
    const pad = "  ".repeat(depth);
    let doc, href;
    try {
        doc = win.document;
        href = documentUrl.call(doc);
    } catch {
        lines.push(`${pad}[cross-origin frame]`);
        return;
    }
    const url = new URL(href);
    if (isProxied(url) || (url.origin !== origin && url.protocol !== "about:" && url.protocol !== "blob:")) {
        lines.push(`${pad}[proxied or external document; contents hidden]`);
        return;
    }
    if (!doc?.documentElement) {
        lines.push(`${pad}[no document yet]`);
        return;
    }
    const html = doc.documentElement;
    const body = doc.body;
    const vv = win.visualViewport;
    frames.push({ win, doc, href });
    lines.push(`${pad}PAGE ${shortUrl(href)}`);
    lines.push(`${pad}  mode: ${doc.compatMode === "BackCompat" ? "QUIRKS (no doctype)" : "standards"}, readyState: ${doc.readyState}`);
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
    }
    if (depth < MAX_DEPTH) {
        for (const frame of doc.querySelectorAll("iframe, frame")) {
            if (frames.length >= MAX_FRAMES || lines.length >= 900) {
                lines.push(`${pad}  [additional frames omitted]`);
                break;
            }
            if (frame.contentWindow) describeWindow(frame.contentWindow, depth + 1, lines, frame, frames);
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
    const lines = [`user agent: ${nav.userAgent}`];
    const data = await attempt(() => nav.userAgentData?.getHighEntropyValues?.([
        "architecture", "bitness", "formFactors", "fullVersionList", "model", "platformVersion", "wow64",
    ]));
    lines.push(`user agent data: ${JSON.stringify(data ?? nav.userAgentData?.toJSON?.()) ?? "unavailable"}`);
    lines.push(`platform: ${nav.userAgentData?.platform || nav.platform}; ChromeOS hint: ${yes(/CrOS|Chrome ?OS/i.test(nav.userAgent + " " + nav.userAgentData?.platform))}`);
    const top = topReadableWindow();
    const outerRatio = outerWidth && top.innerWidth ? round(outerWidth / top.innerWidth) : "?";
    lines.push(`screen ${size(screen.width, screen.height)} (avail ${size(screen.availWidth, screen.availHeight)}), devicePixelRatio ${devicePixelRatio}, outer window ${size(outerWidth, outerHeight)}, outer/inner width ${outerRatio} (≈ browser zoom if no sidebar)`);
    const supports = feature => (window.CSS?.supports?.(...feature) ? "yes" : "NO");
    lines.push(`css support: dvh ${supports(["height", "100dvh"])}, :has ${supports(["selector(:has(a))"])}, color-mix ${supports(["color", "color-mix(in oklab, red, blue)"])}, inset ${supports(["inset", "0"])}`);
    const media = ["(display-mode: standalone)", "(display-mode: fullscreen)", "(pointer: coarse)", "(prefers-reduced-motion: reduce)"]
        .filter(query => matchMedia(query).matches);
    if (media.length) lines.push(`media: ${media.join(", ")}`);
    lines.push(`language ${nav.language}, cores ${nav.hardwareConcurrency ?? "?"}, memory ${nav.deviceMemory ?? "?"}GB`);
    const connection = nav.connection;
    lines.push(`online: ${yes(nav.onLine)}; connection: ${connection ? JSON.stringify({
        type: connection.type, effectiveType: connection.effectiveType, downlink: connection.downlink,
        rtt: connection.rtt, saveData: connection.saveData,
    }) : "unavailable"}`);
    return lines;
}

const yes = value => value === undefined ? "unavailable" : value ? "yes" : "no";
const time = value => Number.isFinite(value) && value > 0 && value <= 8.64e15 ? new Date(value).toISOString() : "none";
function workerText(worker) {
    if (!worker) return "none";
    const url = new URL(worker.scriptURL);
    const role = url.searchParams.has("launcher") ? "S3 launcher; "
        : url.searchParams.has("scramjet") || url.pathname === "/scramjet/sw.js" ? "Scramjet; " : "";
    return `${shortUrl(worker.scriptURL)} (${role}${worker.state})`;
}

async function attempt(work, ms = 1500) {
    let timer;
    try {
        return await Promise.race([Promise.resolve().then(work), new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}

function askWorker(worker, type) {
    if (!worker) return undefined;
    const { port1, port2 } = new MessageChannel();
    return attempt(() => new Promise(resolve => {
        port1.onmessage = event => resolve(event.data);
        worker.postMessage({ type }, [port2]);
    }), 1100).finally(() => port1.close());
}

async function storageInfo(doc) {
    const [estimate, persisted, databases, access] = await Promise.all([
        attempt(() => navigator.storage?.estimate()),
        attempt(() => navigator.storage?.persisted()),
        attempt(() => indexedDB.databases?.()),
        attempt(() => doc.hasStorageAccess?.()),
    ]);
    const known = new Set(["webgfa-offline-index", "webgfa-app-keys", "webgfa-save-states", "$scramjet", "webgfa-scramjet-cookies"]);
    let localCount;
    const localSizes = [];
    try {
        localCount = localStorage.length;
        // Only measure known settings. Game and proxied app key names can themselves contain user data.
        for (const key of ["panicKey", "panicUrl", "webgfa.saves", "webgfa.saves.active", "webgfa.saves.writes"]) {
            const length = localStorage.getItem(key)?.length;
            if (length !== undefined) localSizes.push(`  ${key}: ${length} UTF-16 code units`);
        }
    } catch { /* blocked storage */ }
    return [
        "Storage and feature support",
        `usage: ${estimate?.usage ?? "?"} bytes of ${estimate?.quota ?? "?"}; persisted: ${yes(persisted)}`,
        `localStorage keys: ${localCount ?? "unavailable"}`, ...localSizes,
        `IndexedDB databases: ${databases?.length ?? "unavailable"}`,
        ...((databases ?? []).filter(database => known.has(database.name)).map(database => `  ${database.name} (version ${database.version})`)),
        `cookies enabled: ${yes(navigator.cookieEnabled)}; Storage Access API: ${yes(typeof doc.hasStorageAccess === "function")}; unpartitioned cookie access hint: ${yes(access)}`,
        `page is embedded: ${yes(window !== window.top)}; secure context: ${yes(isSecureContext)}`,
        `WebGL API: ${yes(typeof WebGLRenderingContext === "function")}; WebGL 2 API: ${yes(typeof WebGL2RenderingContext === "function")}; WebGPU API: ${yes(Boolean(navigator.gpu))}`,
        `WebRTC: ${yes(typeof RTCPeerConnection === "function")}; SharedArrayBuffer: ${yes(typeof SharedArrayBuffer === "function")}; cross-origin isolated: ${yes(crossOriginIsolated)}`,
    ];
}

async function workersInfo() {
    const serviceWorker = navigator.serviceWorker;
    const registrations = await attempt(() => serviceWorker?.getRegistrations());
    const root = registrations?.find(registration => registration.scope === origin + "/");
    const [index, cacheNames] = await Promise.all([
        askWorker(root?.active ?? serviceWorker?.controller, "webgfa-offline-debug"),
        attempt(() => caches.keys()),
    ]);
    const lines = ["Service workers", `controller: ${workerText(serviceWorker?.controller)}`];
    for (const registration of registrations ?? []) {
        lines.push(`scope: ${shortUrl(registration.scope)}`);
        for (const stage of ["active", "waiting", "installing"]) {
            if (registration[stage]) lines.push(`  ${stage}: ${workerText(registration[stage])}`);
        }
    }
    lines.push(`registrations: ${registrations?.length ?? "unavailable"}`, "Offline cache");
    if (!cacheNames) lines.push("Cache Storage unavailable");
    const names = (cacheNames ?? []).filter(name => /^webgfa-offline-[a-z0-9-]{1,40}$/.test(name));
    if (cacheNames && !names.length) lines.push("No WebGFA offline caches");
    const counts = await Promise.all(names.map(async name => {
        const count = await attempt(async () => (await (await caches.open(name)).keys()).length);
        return `  ${name}: ${count ?? "?"} entries`;
    }));
    lines.push(...counts);
    if (index) {
        lines.push(`offline index: ${index.entries} entries, ${index.bytes} bytes; ${index.gameCount} saved game(s)`);
        for (const [game, playedAt] of index.games) lines.push(`  ${shortUrl(game)}; last played ${time(playedAt)}`);
    } else {
        lines.push("Offline index unavailable");
    }
    return lines;
}

function navTiming(win) {
    const entry = win.performance?.getEntriesByType("navigation")?.[0];
    if (!entry) return "";
    const fields = ["redirectCount", "workerStart", "fetchStart", "domainLookupStart", "domainLookupEnd",
        "connectStart", "secureConnectionStart", "connectEnd", "requestStart", "responseStart", "responseEnd",
        "domInteractive", "domContentLoadedEventEnd", "domComplete", "loadEventEnd", "duration",
        "transferSize", "encodedBodySize", "decodedBodySize", "responseStatus"];
    return `navigation (${entry.type}, ms/bytes): ${fields.filter(field => Number.isFinite(entry[field]))
        .map(field => `${field}=${round(entry[field])}`).join(", ")}`;
}

function frameDiagnostics(frames) {
    const lines = ["Assets and recent events"];
    const assets = new Set();
    for (const { doc, win, href } of frames) {
        for (const node of doc.querySelectorAll("script[src], link[href]")) {
            const source = node.src || node.href;
            if (source.startsWith(origin + "/") && new URL(source).searchParams.has("v") && assets.size < 100) {
                assets.add(shortUrl(source));
            }
        }
        lines.push(shortUrl(href));
        const timing = navTiming(win);
        if (timing) lines.push(`  ${timing}`);
        const trace = win.performance.getEntriesByType("navigation")[0]?.serverTiming
            ?.find(entry => entry.name === "webgfa-startup")?.description;
        if (/^(Toolbar|Home) fetch: (?:upstream HTTP \d{3}|(?:TimeoutError|TypeError|AbortError|network failure) (?:before HTTP response|after HTTP \d{3}))(?:, headers \d+ ms)?, fetch \d+ ms, (?:network|saved copy|no saved copy, retry page)(?:, CF-Ray [a-f0-9]{16,20}-[A-Z]{3})?$/i.test(trace || "")) {
            lines.push("  " + trace);
        }
        for (const event of (win.WebGFA?.debug?.events ?? []).slice(-25)) {
            const source = event.source ? ` ${shortUrl(event.source)}` : "";
            const coordinates = event.line ? `:${event.line}:${event.column || 0}` : "";
            const types = event.types?.length ? ` (${event.types.join(", ")})` : "";
            lines.push(`  ${time(event.time)} ${event.kind}${event.tag ? " <" + event.tag + ">" : ""}${source}${coordinates}${types}`);
        }
        for (const entry of (win.__webgfaFrameLog ?? []).slice(-25)) lines.push(`  frame: ${entry}`);
    }
    assets.add(shortUrl(import.meta.url));
    lines.push("Versioned assets:", ...[...assets].map(asset => "  " + asset));
    return lines;
}

async function syncInfo(frames, username) {
    const lines = ["Sync"];
    const app = await attempt(async () => {
        if (!window.WebGFAAppLogins?.debugStatus) await import("/assets/js/app-logins.js");
        return window.WebGFAAppLogins?.debugStatus?.(username);
    });
    lines.push(`app sign-in sync key present: ${yes(app?.keyPresent)}`);
    for (const [name, at] of Object.entries(app?.lastSyncByApp ?? {})) lines.push(`  ${name}: ${time(at)}`);
    const saves = frames.flatMap(({ win }) => win.WebGFA?.saveDebugStatus?.() ?? []);
    if (saves.length) {
        const last = field => time(Math.max(0, ...saves.map(save => Number(save[field]) || 0)));
        lines.push(`save sync: ${[...new Set(saves.map(save => save.status))].join(", ")}`);
        lines.push(`last upload attempt: ${last("lastUploadAt")}; last check: ${last("lastCheckAt")}; upload due: ${last("uploadDueAt")}`);
    } else {
        lines.push("Save sync inactive on these pages");
    }
    return lines;
}

async function transportInfo(frames) {
    const lines = ["P2P"];
    const peers = frames.flatMap(({ win }) => win.WebGFA?.p2pDebugStatus?.() ?? []);
    const p2p = peers.find(peer => peer.connected) ?? peers.find(peer => peer.errors.length) ?? peers[0];
    if (p2p) {
        lines.push(`connected: ${yes(p2p.connected)}; signaling: ${p2p.signaling}; peers: ${p2p.peers}`,
            `sent: ${p2p.sentBytes} bytes; received: ${p2p.receivedBytes} bytes`);
        for (const error of p2p.errors) lines.push(`  ${time(error.time)} ${error.message}`);
    } else {
        lines.push("No P2P client on these pages");
    }
    const tools = frames.flatMap(({ win }) => win.WebGFA?.scramjetDebugStatus?.() ?? []);
    if (tools.length) lines.push("Scramjet");
    for (const tool of tools) {
        lines.push(`stage: ${tool.stage}; transport: ${tool.transport}; worker: ${workerText(tool.worker)}`);
        for (const error of tool.errors) lines.push(`  ${time(error.time)} ${error.message}`);
        const status = await askWorker(tool.worker, "webgfa-scramjet-debug");
        if (status) {
            lines.push(`worker transport: ${status.state}; last checked: ${time(status.lastCheckedAt)}`);
            const error = status.lastError;
            if (error) lines.push(`  ${time(error.time)} ${error.message}`);
        }
    }
    return lines;
}

function redact(report) {
    return report
        .replace(/\bGUEST-ACCOUNT-[\w-]+\b|\b[\da-f]{4}-[\da-f]{4}-[\da-f]{2}-[\da-f]{4}-[\da-f]{6}\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, "[redacted ID]")
        .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*|[a-f\d]{24,}|[\w+-]{32,}={0,2}|[\w+/]{48,}={0,2}/gi, "[redacted token]");
}

export async function collectDebug() {
    const top = topReadableWindow();
    const topUrl = documentUrl.call(top.document);
    const launcher = origin.includes(".s3.");
    const mode = launcher ? (topUrl === "about:blank" ? "S3 launcher's about:blank tab" : "S3 launcher")
        : topUrl === "about:blank" ? "about:blank cloak" : "direct";
    const lines = ["WebGFA debug report", `time: ${new Date().toISOString()}`,
        `page: ${shortUrl(documentUrl.call(document))}`, `opened as: ${mode}`];
    const frames = [];
    const tree = [top === window.top ? "Frame tree" : "Frame tree (top tab is cross-origin)"];
    describeWindow(top, 0, tree, null, frames);
    // The toolbar can outlive a login or logout, and Messages has no account meta tag.
    const userOnPage = frames.find(({ win }) => win === window)?.doc.querySelector('meta[name="webgfa-user"]')?.content;
    const account = attempt(async () => {
        const response = await fetch(origin + "/api/get-user", { signal: AbortSignal.timeout(800) });
        return response.ok ? (await response.json()).user : undefined;
    }, 850).then(value => {
        const username = value ?? userOnPage;
        return typeof username === "string" && /^[a-z\d_-]{1,50}$/i.test(username) ? username : "guest";
    });
    const [username, versionInfo, browser, storage, workers, transport, sync, logs] = await Promise.all([
        account,
        attempt(async () => {
            const response = await fetch(origin + "/api/version", { cache: "no-store", signal: AbortSignal.timeout(1400) });
            const { version, commit } = response.ok ? await response.json() : {};
            return /^\d+\.\d+\.\d+$/.test(version) ? { version, commit: /^[a-f0-9]{40}$/.test(commit) ? commit : undefined } : undefined;
        }),
        attempt(browserInfo, 1800),
        attempt(() => storageInfo(document), 1800),
        attempt(workersInfo, 2800),
        attempt(() => transportInfo(frames), 1600),
        account.then(username => attempt(() => syncInfo(frames, username), 1800)),
        attempt(() => frameDiagnostics(frames)),
    ]);
    lines.push(`version: ${versionInfo?.version ?? "unavailable"}`, `commit: ${versionInfo?.commit ?? "unavailable"}`, `account: ${username}`);
    for (const [name, section] of [
        ["Browser", browser], ["Frames", tree], ["Storage", storage], ["Workers", workers],
        ["Transport", transport], ["Sync", sync], ["Logs", logs],
    ]) lines.push("", ...(section ?? [name + " diagnostics unavailable"]));
    return redact(lines.join("\n"));
}

export async function copyDebug() {
    const text = await collectDebug();
    return { text, copied: await copyText(topReadableWindow().document, text) };
}

async function copyText(doc, text, fallback) {
    try {
        await doc.defaultView.navigator.clipboard.writeText(text);
        return true;
    } catch { /* clipboard blocked (no focus, policy), try the old way */ }
    const area = fallback ?? Object.assign(doc.createElement("textarea"), { value: text });
    if (!fallback) {
        area.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0";
        (doc.body ?? doc.documentElement).append(area);
    }
    area.focus();
    area.select();
    let copied = false;
    try { copied = doc.execCommand("copy"); } catch { /* clipboard unavailable */ }
    if (!fallback) area.remove();
    return copied;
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

function download(doc, text) {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const link = Object.assign(doc.createElement("a"), { href: url, download: "webgfa-debug.txt" });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function upload(text, status) {
    status.textContent = "Uploading to WebGFA…";
    try {
        const response = await fetch(origin + "/api/debug-reports", {
            method: "POST",
            credentials: "same-origin",
            referrerPolicy: "no-referrer",
            headers: { "Content-Type": "text/plain;charset=UTF-8" },
            signal: AbortSignal.timeout(8000),
            body: text,
        });
        if (!response.ok) throw Object.assign(new Error(), { status: response.status });
        const { id } = await response.json();
        if (!/^[a-f0-9]{10}$/.test(id)) throw new Error();
        status.textContent = `Uploaded to WebGFA. Report ID: ${id}`;
    } catch (error) {
        const detail = error.status ? "HTTP " + error.status :
            error.name === "TimeoutError" ? "timed out after 8 seconds" : "no valid receipt";
        status.textContent = "Upload failed: " + detail + (error.status === 429 ? ". Try again in a few minutes. " : ". ");
        const retry = status.ownerDocument.createElement("button");
        retry.className = "wg-btn wg-btn--ghost wg-btn--sm";
        retry.textContent = "Retry upload";
        retry.addEventListener("click", () => upload(text, status), { once: true });
        status.append(retry);
    }
}

// The shell also runs in games and about:blank documents without the shared stylesheet.
const dialogStyle = `
    #webgfa-debug-overlay {
        box-sizing: border-box;
        width: min(100%, 76rem);
        height: min(100%, 58rem);
        max-width: calc(100% - 20px);
        max-height: calc(100% - 20px);
        margin: auto;
        padding: 16px;
        border: 1px solid var(--line, #343b46);
        border-radius: var(--radius-lg, 10px);
        background: var(--bg-2, #0b0d11);
        color: var(--ink, #f1f4f8);
        font: 400 15px/1.55 var(--font-display, system-ui);
    }
    #webgfa-debug-overlay[open] { display: flex; flex-direction: column; gap: 10px; }
    #webgfa-debug-overlay::backdrop { background: var(--backdrop, rgb(0 0 0 / .62)); }
    #webgfa-debug-overlay h2 { margin: 0; font: 750 22px/1.1 var(--font-display, system-ui); }
    #webgfa-debug-overlay header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
    #webgfa-debug-overlay .debug-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    #webgfa-debug-overlay .wg-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-height: 32px;
        padding: 6px 11px;
        border: 1px solid var(--line-2, #343b46);
        border-radius: var(--radius, 6px);
        background: transparent;
        color: inherit;
        font: 650 13px/1.1 var(--font-display, system-ui);
        cursor: pointer;
    }
    #webgfa-debug-overlay .wg-btn:hover { border-color: var(--ink-3, #69707a); background: var(--bg-3, #14171d); }
    #webgfa-debug-overlay .wg-btn:disabled { opacity: .45; cursor: not-allowed; }
    #webgfa-debug-overlay p { margin: 0; }
    #webgfa-debug-overlay .wg-field { min-height: 0; flex: 1; display: flex; }
    #webgfa-debug-overlay textarea {
        box-sizing: border-box;
        flex: 1;
        min-height: 0;
        width: 100%;
        padding: 10px 13px;
        border: 1px solid var(--line-2, #343b46);
        border-radius: var(--radius, 6px);
        background: var(--bg, #000);
        color: inherit;
        font: 12px/1.45 var(--font-mono, ui-monospace, monospace);
        resize: none;
        white-space: pre;
    }
`;

export async function showDebug() {
    const doc = topReadableWindow().document;
    const existing = doc.getElementById("webgfa-debug-overlay");
    if (existing?.open) {
        existing.querySelector('button[data-debug-close]')?.focus();
        return;
    }
    const overlay = doc.createElement("dialog");
    overlay.id = "webgfa-debug-overlay";
    overlay.setAttribute("aria-labelledby", "webgfa-debug-title");
    overlay.innerHTML = `<style>${dialogStyle}</style>
        <header>
            <h2 id="webgfa-debug-title">Debug report</h2>
            <div class="debug-actions">
                <button type="button" class="wg-btn wg-btn--ghost wg-btn--sm" disabled>Copy</button>
                <button type="button" class="wg-btn wg-btn--ghost wg-btn--sm" disabled>Download</button>
                <button type="button" class="wg-btn wg-btn--ghost wg-btn--sm" data-debug-close autofocus>Close</button>
            </div>
        </header>
        <p role="status">Collecting…</p><p role="status" hidden></p>
        <div class="wg-field"><textarea aria-label="Debug report text" readonly></textarea></div>`;
    const [copy, save, close] = overlay.querySelectorAll("button");
    const [note, uploadNote] = overlay.querySelectorAll('p[role="status"]');
    const area = overlay.querySelector("textarea");
    close.addEventListener("click", () => overlay.close());
    overlay.addEventListener("close", () => overlay.remove(), { once: true });

    // Capture the frame tree before adding our own dialog. A promised clipboard item reserves
    // the keypress's activation while the slower storage and service worker checks finish.
    const report = collectDebug();
    (doc.body ?? doc.documentElement).append(overlay);
    overlay.showModal();
    close.focus({ preventScroll: true });
    const clipboard = doc.defaultView.navigator.clipboard;
    const Item = doc.defaultView.ClipboardItem;
    let automaticCopy;
    if (clipboard?.write && Item) {
        try {
            const item = new Item({ "text/plain": report.then(text => new Blob([text], { type: "text/plain" })) });
            automaticCopy = clipboard.write([item]).then(() => true, () => false);
        } catch { /* Older ClipboardItem implementations only accept a Blob. */ }
    }

    let text;
    try {
        text = await report;
    } catch {
        note.textContent = "Couldn't collect debug info.";
        return;
    }
    area.value = text;
    copy.disabled = save.disabled = false;
    const updateCopy = async copied => {
        note.textContent = await copied ? "Copied to clipboard." : "Couldn't copy. You can select the report text.";
    };
    copy.addEventListener("click", () => updateCopy(copyText(doc, text, area)));
    save.addEventListener("click", () => download(doc, text));
    download(doc, text);
    uploadNote.hidden = false;
    uploadNote.textContent = "Uploading to WebGFA…";
    await Promise.all([
        updateCopy(attempt(() => automaticCopy, 1200).then(copied => copied || copyText(doc, text, area))),
        upload(text, uploadNote),
    ]);
}
