// The debug menu (Ctrl+Alt+Shift+D, or "Debug info" in the toolbar): debug info, a live log view, a CPU
// profiler, and a report that can be downloaded or sent to WebGFA. Everything that goes into a report is
// structured or redacted first, so the same data can safely leave the browser.

const MAX_DEPTH = 8;
const MAX_FRAMES = 50;
const origin = new URL(import.meta.url).origin;
const documentUrl = Object.getOwnPropertyDescriptor(Document.prototype, "URL").get;
const MEDIA = "iframe, frame, canvas, embed, object, video, ruffle-player, ruffle-object, ruffle-embed";

// The site keeps its iframes inside open shadow roots, where the document's own queries can't see them.
// panic-key.js has the shared lookup. This file is also loaded on pages without it, so it keeps its own.
function shadowRoots(node, found = []) {
    const walker = (node.ownerDocument ?? node).createTreeWalker(node, 1); // 1 = elements only
    for (let element = walker.nextNode(); element; element = walker.nextNode()) {
        let root;
        try { root = element.shadowRoot; } catch { continue; } // A page's own getter of that name.
        if (root?.nodeType !== 11) continue; // A page's own property of that name isn't a shadow root.
        found.push(root);
        shadowRoots(root, found);
    }
    return found;
}
// Everything in the document that matches, plus the frames in shadow roots that do. Other things inside a
// shadow root (a Flash player's own canvas, say) belong to whatever made the root and are left alone.
function queryFrameTree(doc, selector) {
    const all = window.WebGFA?.frames?.all;
    const frames = typeof all === "function" ? all(doc, "iframe, frame")
        : [doc, ...shadowRoots(doc)].flatMap(root => [...root.querySelectorAll("iframe, frame")]);
    return [...doc.querySelectorAll(selector), ...frames.filter(frame => frame.getRootNode() !== doc && frame.matches(selector))];
}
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
        if (isProxied(url)) return proxiedPlace(url);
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
    return /^(?:\/scramjet\/go\/|\/games\/(?:un)?krillion\/play(?:\/|$))/.test(url.pathname);
}

// A proxied page's own origin and path (no query, no fragment), decoded from /scramjet/go/.
function proxiedPlace(url) {
    try {
        if (!url.pathname.startsWith("/scramjet/go/")) return "[proxied page]";
        const inner = new URL(decodeURIComponent(url.pathname.slice("/scramjet/go/".length)));
        return "proxied " + scrub(inner.origin + inner.pathname, 300);
    } catch {
        return "[proxied page]";
    }
}

const scrub = (text, limit) => window.WebGFA?.debug?.scrub?.(text, limit) ?? String(text ?? "").slice(0, limit ?? 500);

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
    if (isProxied(url)) {
        lines.push(`${pad}PAGE ${proxiedPlace(url)} (proxied; its contents, cookies and storage aren't read)`);
        return;
    }
    if (url.origin !== origin && url.protocol !== "about:" && url.protocol !== "blob:") {
        lines.push(`${pad}[external document; contents hidden]`);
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
            // A host that only wraps a frame is named with it, so the frame's place on the page still shows.
            const inside = element.shadowRoot?.nodeType === 11 ? [...element.shadowRoot.querySelectorAll("iframe")].slice(0, 3).map(label).join(", ") : "";
            return label(element) + hidden + (element.shadowRoot ? ` [shadow${inside ? ": " + inside : ""}]` : "");
        });
        lines.push(`${pad}  body children (${kids.length}): ${shown.join(", ")}${kids.length > 14 ? ", …" : ""}`);
    }
    const hints = extensionHints(doc);
    if (hints.length) lines.push(`${pad}  possible extension stuff: ${hints.join(", ")}`);
    // For a frame in a shadow root the document names the root's host. The root names the frame.
    let fullscreen = doc.fullscreenElement;
    while (fullscreen?.shadowRoot?.fullscreenElement) fullscreen = fullscreen.shadowRoot.fullscreenElement;
    if (fullscreen) lines.push(`${pad}  fullscreen element: ${label(fullscreen)}`);

    // The biggest media elements on this page, then recurse into its frames.
    const media = queryFrameTree(doc, MEDIA)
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
        for (const frame of queryFrameTree(doc, "iframe, frame")) {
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
            const source = event.source ? ` ${scrub(event.source, 300)}` : "";
            const coordinates = event.line ? `:${event.line}:${event.column || 0}` : "";
            const types = event.types?.length ? ` (${event.types.join(", ")})` : "";
            const message = event.message ? ": " + scrub(event.message) : "";
            lines.push(`  ${time(event.time)} ${event.kind}${event.tag ? " <" + event.tag + ">" : ""}${source}${coordinates}${types}${message}`);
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
        const since = Number.isFinite(tool.stageSince) ? `, for ${Math.round((Date.now() - tool.stageSince) / 1000)} s` : "";
        lines.push(`${tool.name ?? "app"} stage: ${tool.stage}${since}; transport: ${tool.transport}; worker: ${workerText(tool.worker)}`);
        if (tool.page) lines.push(`current page: ${tool.page}`);
        for (const error of tool.errors) lines.push(`  ${time(error.time)} ${scrub(error.message)}`);
        if (tool.navigations?.length) lines.push("recent proxied navigations:", ...tool.navigations.map(nav => `  ${time(nav.time)} ${nav.page}`));
        if (tool.pageErrors?.length) lines.push("errors from the proxied page:", ...tool.pageErrors.map(error => `  ${time(error.time)} ${error.kind}: ${error.message}`));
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
    lines.push(`version: ${versionInfo?.version ?? "unavailable"}`, `commit: ${versionInfo?.commit ?? "unavailable"}`, `signed in: ${username === "guest" ? "no" : "yes"}`);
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
        for (const element of queryFrameTree(doc, MEDIA)) {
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

// ---------- Logs ----------

// Every readable window's captured events (panic-key.js keeps them from page load), oldest first.
function readableWindows() {
    const found = [];
    const walk = (win, depth) => {
        let doc;
        try { doc = win.document; void doc.body; } catch { return; }
        found.push(win);
        if (depth >= MAX_DEPTH || found.length >= MAX_FRAMES) return;
        for (const frame of queryFrameTree(doc, "iframe, frame")) if (frame.contentWindow) walk(frame.contentWindow, depth + 1);
    };
    walk(topReadableWindow(), 0);
    return found;
}

function frameLabel(win) {
    try {
        const url = new URL(documentUrl.call(win.document));
        if (url.protocol === "about:") return "about:blank";
        return isProxied(url) ? proxiedPlace(url) : url.origin === origin ? url.pathname : "[external]";
    } catch {
        return "[frame]";
    }
}

export function collectLogs() {
    const logs = [];
    for (const win of readableWindows()) {
        const frame = frameLabel(win);
        for (const event of win.WebGFA?.debug?.events ?? []) {
            logs.push({
                time: event.time, frame, kind: event.kind,
                message: event.message ? scrub(event.message) : event.types?.length ? `(${event.types.join(", ")})` : "",
                source: event.source ? scrub(event.source, 300) + (event.line ? `:${event.line}:${event.column || 0}` : "") : event.tag ? `<${event.tag}>` : "",
            });
        }
        for (const tool of win.WebGFA?.scramjetDebugStatus?.() ? [win.WebGFA.scramjetDebugStatus()] : []) {
            for (const error of tool.pageErrors ?? []) logs.push({ time: error.time, frame: tool.page ?? "proxied page", kind: "proxied " + error.kind, message: scrub(error.message), source: "" });
            for (const error of tool.errors ?? []) logs.push({ time: error.time, frame, kind: "app startup", message: scrub(error.message), source: "" });
        }
    }
    return logs.sort((a, b) => a.time - b.time).slice(-600);
}

// ---------- CPU profiler ----------

// JS Self-Profiling where the page allows it (WebGFA sends Document-Policy: js-profiling on its HTML),
// otherwise long tasks, frame times and event-loop lag. One session at a time, across every readable frame.
// A recording keeps going with the menu closed (a small marker shows it), and it lives in the outermost WebGFA
// page of the tab (see hostWindow), so a game frame navigating away doesn't end it.
//
// Limits: 10 minutes per recording. Stack samples are collected in 5-second chunks per frame: a frame that goes
// away keeps everything up to its last chunk and loses at most the 5 seconds since (a page that has unloaded can't
// hand in its samples), and frames that appear later are picked up within a second.
// At the limit the recording stops by itself and the result waits for the next time the menu opens.
export const MAX_RECORDING_MS = 10 * 60_000;
const CHUNK_MS = 5_000;
const MAX_CHUNKS = 1_000;
const SAMPLE_INTERVAL = 10;
let profiling = null;
let finished = null;
const stopListeners = new Set();
// Tests set a short limit here to see the automatic stop without waiting ten minutes.
const limitMs = () => Number(window.__webgfaProfilerLimitMs) > 0 ? Number(window.__webgfaProfilerLimitMs) : MAX_RECORDING_MS;
const limitText = ms => ms >= 60_000 ? `${Math.round(ms / 60_000)}-minute` : `${Math.round(ms / 1000)}-second`;

/** The finished recording that hasn't been replaced by a new one yet. */
export const lastProfile = () => finished;
export const isProfiling = () => Boolean(profiling);

function startFrameProfiler(session, win) {
    const doc = win.document;
    const frame = frameLabel(win);
    if (typeof win.Profiler !== "function") {
        if (!session.unavailable.some(entry => entry.frame === frame)) session.unavailable.push({ frame, reason: "unsupported" });
        return null;
    }
    try {
        const entry = { win, doc, frame, profiler: new win.Profiler({ sampleInterval: SAMPLE_INTERVAL, maxBufferSize: 60_000 }) };
        session.sampled = true;
        // A frame that navigates away takes its profiler with it; try to hand in what it has first.
        win.addEventListener("pagehide", () => collectChunk(session, entry, false), { once: true });
        return entry;
    } catch (error) {
        if (!session.unavailable.some(entry => entry.frame === frame)) {
            session.unavailable.push({ frame, reason: error?.name === "NotAllowedError" ? "not allowed" : "failed", error: String(error?.name ?? "Error") });
        }
        return null;
    }
}

/** Stops one frame's profiler and keeps its samples; with `restart`, a fresh profiler takes over. */
function collectChunk(session, entry, restart) {
    const profiler = entry.profiler;
    if (!profiler) return;
    entry.profiler = null;
    if (restart && entry.win.document === entry.doc) {
        try { entry.profiler = new entry.win.Profiler({ sampleInterval: SAMPLE_INTERVAL, maxBufferSize: 60_000 }); } catch { /* the page went away */ }
    }
    // A frame that went away may never answer; give it a few seconds, then count its chunk as lost.
    let timer;
    const stopped = Promise.race([
        Promise.resolve().then(() => profiler.stop()),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 3000); }),
    ]).finally(() => clearTimeout(timer));
    const done = stopped.then(trace => {
        if (session.chunks.length < MAX_CHUNKS) session.chunks.push({ frame: entry.frame, trace });
        else session.droppedChunks++;
    }, () => { session.lostChunks++; }).finally(() => session.pending.delete(done));
    session.pending.add(done);
}

/** Keeps every readable frame profiled: new frames start, navigated ones restart, removed ones hand in what they have. */
function followFrames(session) {
    const seen = new Set();
    for (const win of readableWindows()) {
        seen.add(win);
        const entry = session.profilers.get(win);
        let doc;
        try { doc = win.document; } catch { continue; }
        if (entry && entry.doc === doc && entry.profiler) continue;
        if (entry) collectChunk(session, entry, false);
        const fresh = startFrameProfiler(session, win);
        if (fresh) session.profilers.set(win, fresh);
        else session.profilers.delete(win);
    }
    for (const [win, entry] of session.profilers) {
        if (seen.has(win)) continue;
        collectChunk(session, entry, false);
        session.profilers.delete(win);
    }
}

export function startProfiler({ quiet = false } = {}) {
    if (profiling) {
        if (!quiet) profiling.quiet = false; // The sample after a game report becomes the player's own recording.
        return profiling.kind;
    }
    finished = null;
    const started = performance.now();
    const session = {
        kind: "sampler", startedAt: Date.now(), started, quiet, profilers: new Map(), chunks: [], pending: new Set(), sampled: false,
        lostChunks: 0, droppedChunks: 0, cleanups: [], longTasks: [], frames: [], lags: [], seconds: [], unavailable: [],
    };
    // Per second of recording: how long the main thread was blocked, and how many frames were drawn.
    const second = at => (session.seconds[Math.floor(at / 1000)] ??= { blocked: 0, long: 0, frames: 0 });
    // Adds blocked time to every second it covers, not only the one it started or ended in.
    const spread = (kind, from, to) => {
        for (let at = Math.max(0, from); at < to;) {
            const end = Math.min(to, (Math.floor(at / 1000) + 1) * 1000);
            second(at)[kind] += end - at;
            at = end;
        }
    };
    // Browsers slow a hidden tab's timers and stop its frames. Those gaps aren't the page being busy.
    let skipLag = document.hidden, skipFrame = document.hidden;
    const onVisibility = () => { skipLag = skipFrame = true; };
    document.addEventListener("visibilitychange", onVisibility);
    session.cleanups.push(() => document.removeEventListener("visibilitychange", onVisibility));
    // Every readable frame gets its own profiler; one that can't (the about:blank cloak itself, a page served
    // without Document-Policy: js-profiling) doesn't stop the others.
    followFrames(session);
    if (session.sampled) session.kind = "js-self-profiling";
    // The sampler runs either way: lag and frame times show stalls the stack samples can't. Same-origin frames
    // share this event loop, so one long-task observer here sees theirs too (attributed to the frame's element).
    try {
        const observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
                const container = entry.attribution?.[0];
                const where = container?.containerSrc ? shortUrl(container.containerSrc) : container?.containerType === "window" ? "this page" : container?.containerName || "this tab";
                const at = Math.round(entry.startTime - started);
                if (session.longTasks.length < 20_000) session.longTasks.push({ frame: where, at, ms: Math.round(entry.duration) });
                spread("long", at, at + entry.duration);
            }
        });
        observer.observe({ type: "longtask" });
        session.cleanups.push(() => observer.disconnect());
    } catch { /* long tasks unsupported */ }
    let last = performance.now();
    let raf;
    const tick = now => {
        if (skipFrame) skipFrame = document.hidden;
        else if (session.frames.length < 150_000) session.frames.push(Math.round((now - last) * 10) / 10);
        second(now - started).frames++;
        last = now;
        raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    session.cleanups.push(() => cancelAnimationFrame(raf));
    let expected = performance.now() + 50;
    const lag = setInterval(() => {
        const now = performance.now();
        if (skipLag || document.hidden) {
            skipLag = document.hidden;
            expected = now + 50;
            return;
        }
        const ms = Math.max(0, Math.round(now - expected));
        session.lags.push({ at: Math.round(now - started), ms });
        // The timer was due at `expected`; anything after that, the main thread was busy with something else.
        spread("blocked", now - started - ms, now - started);
        expected = now + 50;
    }, 50);
    session.cleanups.push(() => clearInterval(lag));
    // Once a second: follow frames, hand in a chunk every 5 seconds, update the marker, enforce the limit.
    let nextChunk = started + CHUNK_MS;
    const watch = setInterval(() => {
        const now = performance.now();
        if (now - started >= limitMs()) {
            void finishProfiler("time");
            return;
        }
        if (session.chunks.length + session.pending.size >= MAX_CHUNKS) {
            void finishProfiler("samples");
            return;
        }
        followFrames(session);
        if (session.sampled) session.kind = "js-self-profiling";
        if (now >= nextChunk) {
            nextChunk = now + CHUNK_MS;
            for (const entry of session.profilers.values()) collectChunk(session, entry, true);
        }
        updateMarker();
    }, 1000);
    session.cleanups.push(() => clearInterval(watch));
    profiling = session;
    updateMarker();
    return session.kind;
}

// Share of one second the main thread was blocked, 0 to 100. Timer delay catches everything that held up the
// thread; long tasks fill in what the timer can't see once the page is throttled. Not system CPU.
const busyPercent = entry => entry ? Math.min(100, Math.round(Math.max(entry.blocked, entry.long) / 10)) : 0;

/** Why no frame could sample JS stacks, in plain words. Null when at least one could. */
export function samplingUnavailable(session) {
    if (!session || session.sampled || session.kind === "js-self-profiling") return null;
    const reasons = new Set(session.unavailable.map(entry => entry.reason));
    if (!reasons.size || (reasons.size === 1 && reasons.has("unsupported"))) return "this browser doesn't support JS stack sampling";
    if (reasons.has("not allowed")) return "the page wasn't served with permission for it (Document-Policy: js-profiling)";
    return "the browser refused to start it";
}

/** Live numbers while recording, for the menu. Cheap: it only reads what the sampler already collected. */
export function profilerLive() {
    const session = profiling;
    if (!session) return null;
    const elapsedMs = performance.now() - session.started;
    const done = Math.floor(elapsedMs / 1000);
    const last = session.seconds[done - 1];
    const busy = Array.from({ length: done }, (_, index) => busyPercent(session.seconds[index]));
    return {
        kind: session.kind, elapsedMs, reason: samplingUnavailable(session),
        fps: last?.frames ?? 0,
        busyNow: busy.at(-1) ?? 0,
        busy,
        worstLag: session.lags.reduce((most, lag) => Math.max(most, lag.ms), 0),
        longTasks: session.longTasks.length,
        frames: session.profilers.size,
    };
}

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/** Top functions for one frame, across all of its chunks. */
function summarizeTraces(traces, frame) {
    const counts = new Map();
    let total = 0;
    for (const trace of traces) {
        for (const sample of trace.samples ?? []) {
            total++;
            let key = "(idle)";
            if (sample.stackId !== undefined && sample.stackId !== null) {
                const leaf = trace.frames[trace.stacks[sample.stackId]?.frameId];
                if (leaf) {
                    const resource = leaf.resourceId !== undefined ? shortUrl(trace.resources[leaf.resourceId]) : "";
                    key = `${leaf.name || "(anonymous)"}${resource ? " " + resource + (leaf.line ? ":" + leaf.line : "") : ""}`;
                }
            }
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
    const top = [...counts].filter(([key]) => key !== "(idle)").sort((a, b) => b[1] - a[1]).slice(0, 15)
        .map(([name, samples]) => ({ name: scrub(name, 300), samples, percent: total ? Math.round(samples / total * 1000) / 10 : 0 }));
    return { frame, samples: total, idlePercent: total ? Math.round((counts.get("(idle)") ?? 0) / total * 1000) / 10 : 0, top };
}

// Keeps the trace's structure but only paths for its script URLs.
function cleanTrace(trace) {
    return {
        resources: (trace.resources ?? []).map(url => shortUrl(url)),
        frames: (trace.frames ?? []).map(({ name, resourceId, line, column }) => ({ name: scrub(name ?? "", 200), resourceId, line, column })),
        stacks: trace.stacks ?? [],
        samples: (trace.samples ?? []).map(({ timestamp, stackId }) => ({ timestamp: Math.round(timestamp * 10) / 10, stackId })),
    };
}

const stopReason = reason => reason === "time" ? `Stopped by itself at the ${limitText(limitMs())} limit.`
    : reason === "samples" ? "Stopped by itself: it collected as many stack samples as it keeps." : null;

/** Ends the recording (also used for the automatic stop) and keeps the result for the menu. */
async function finishProfiler(reason = null) {
    const session = profiling;
    if (!session) return finished;
    profiling = null;
    const elapsed = Math.min(performance.now() - session.started, limitMs());
    for (const cleanup of session.cleanups) cleanup();
    for (const entry of session.profilers.values()) collectChunk(session, entry, false);
    await Promise.allSettled([...session.pending]);
    const durationMs = Math.round(elapsed);
    const lagValues = session.lags.map(lag => lag.ms);
    // One point per second: the worst event-loop lag in it.
    const timeline = [];
    for (const lag of session.lags) {
        const second = Math.floor(lag.at / 1000);
        timeline[second] = Math.max(timeline[second] ?? 0, lag.ms);
    }
    const byFrame = new Map();
    for (const { frame, trace } of session.chunks) (byFrame.get(frame) ?? byFrame.set(frame, []).get(frame)).push(trace);
    const summary = {
        kind: session.kind, durationMs, limitMs: limitMs(),
        stoppedBy: stopReason(reason),
        stackSampling: samplingUnavailable(session) ? "unavailable: " + samplingUnavailable(session) : "on",
        lostChunks: session.lostChunks, droppedChunks: session.droppedChunks,
        // Whole seconds only: a cut-off last second would look like a sudden drop.
        mainThreadBusyPerSecond: Array.from({ length: Math.floor(elapsed / 1000) }, (_, index) => busyPercent(session.seconds[index])),
        frameTimes: { count: session.frames.length, p50: percentile(session.frames, 0.5), p95: percentile(session.frames, 0.95), max: session.frames.reduce((most, value) => Math.max(most, value), 0) },
        eventLoopLag: { p95: percentile(lagValues, 0.95), max: lagValues.reduce((most, value) => Math.max(most, value), 0), worstPerSecond: Array.from(timeline, value => value ?? 0) },
        longTasks: { count: session.longTasks.length, totalMs: session.longTasks.reduce((sum, task) => sum + task.ms, 0), longest: [...session.longTasks].sort((a, b) => b.ms - a.ms).slice(0, 10) },
        functions: [...byFrame].map(([frame, traces]) => summarizeTraces(traces, frame)),
    };
    finished = { summary, raw: { traces: session.chunks.map(({ frame, trace }) => ({ frame, trace: cleanTrace(trace) })), lags: session.lags, frameTimes: session.frames.slice(-5000) } };
    updateMarker();
    for (const listener of stopListeners) {
        try { listener(finished); } catch { /* a closed menu */ }
    }
    return finished;
}

export const stopProfiler = () => finishProfiler(null);

// ---------- Recording marker ----------
// While a recording runs with the menu closed, a small pill in the corner of this page says so. It never takes
// focus and only covers its own few pixels; clicking it reopens the menu.

function menuOpen() {
    try { return Boolean(topReadableWindow().document.getElementById("webgfa-debug-overlay")?.open); } catch { return false; }
}

function updateMarker() {
    const existing = document.getElementById("webgfa-debug-recording");
    // The short sample after a game report runs without the pill: the player didn't start it.
    if (!profiling || profiling.quiet || menuOpen()) {
        existing?.remove();
        return;
    }
    const marker = existing ?? Object.assign(document.createElement("button"), { id: "webgfa-debug-recording", type: "button", tabIndex: -1 });
    if (!existing) {
        marker.setAttribute("aria-label", "CPU profile recording. Open the debug menu");
        marker.title = "CPU profile recording. Click to open the debug menu.";
        marker.style.cssText = "position:fixed;left:10px;bottom:10px;z-index:2147483646;display:inline-flex;align-items:center;gap:6px;" +
            "padding:4px 9px;border:1px solid rgb(255 255 255 / .18);border-radius:999px;background:rgb(11 13 17 / .78);color:#f1f4f8;" +
            "font:600 12px/1.2 system-ui,sans-serif;cursor:pointer;opacity:.85;box-shadow:0 2px 8px rgb(0 0 0 / .35)";
        marker.addEventListener("mousedown", event => event.preventDefault()); // keep keyboard focus in the game
        marker.addEventListener("click", () => { void showDebug(); });
        (document.body ?? document.documentElement).append(marker);
    }
    const seconds = Math.floor((performance.now() - profiling.started) / 1000);
    const dot = Object.assign(document.createElement("span"), { textContent: "●" });
    dot.style.color = "#ff5a5a";
    marker.replaceChildren(dot, `Profiling ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);
}

function profileText(profile) {
    if (!profile) return ["No CPU profile recorded."];
    const { summary } = profile;
    const lines = [`CPU profile (${summary.kind}, ${Math.round(summary.durationMs / 100) / 10} s)`,
        `JS stack sampling: ${summary.stackSampling ?? (summary.kind === "js-self-profiling" ? "on" : "unavailable")}`,
        ...(summary.stoppedBy ? [summary.stoppedBy] : []),
        ...(summary.lostChunks || summary.droppedChunks ? [`stack samples lost: ${summary.lostChunks ?? 0} chunk(s) from frames that went away, ${summary.droppedChunks ?? 0} over the limit`] : []),
        ...(summary.mainThreadBusyPerSecond ? [`main thread busy per second (%): ${summary.mainThreadBusyPerSecond.join(" ")}`] : []),
        `frame times: ${summary.frameTimes.count} frames, p50 ${summary.frameTimes.p50} ms, p95 ${summary.frameTimes.p95} ms, max ${summary.frameTimes.max} ms`,
        `event-loop lag: p95 ${summary.eventLoopLag.p95} ms, max ${summary.eventLoopLag.max} ms; worst per second: ${summary.eventLoopLag.worstPerSecond.join(" ")}`,
        `long tasks: ${summary.longTasks.count}, ${summary.longTasks.totalMs} ms in total`];
    for (const task of summary.longTasks.longest) lines.push(`  ${task.ms} ms at ${task.at} ms in ${task.frame}`);
    for (const frame of summary.functions) {
        lines.push(`top functions in ${frame.frame} (${frame.samples} samples, ${frame.idlePercent}% idle):`);
        for (const fn of frame.top) lines.push(`  ${fn.percent}% ${fn.name}`);
    }
    return lines;
}

// ---------- Network ----------
// Every request the page and its readable frames made, and how it was delivered. Resource Timing gives sizes,
// times, protocol, status and browser-cache hits; the service worker's log (static/assets/sw/offline.js, also run
// by the school launcher's worker) tells peer, this device's offline copy and the network apart.

export const DELIVERY = {
    peer: "From another player's browser",
    device: "Saved on this device",
    "browser-cache": "Browser cache",
    server: "WebGFA's server",
    cdn: "Game file CDN",
    proxy: "Through the proxy",
    launcher: "Through the school launcher",
    other: "Another site",
    failed: "Failed or blocked",
};
const NET_BUNDLE_HOSTS = new Set(["cdn.ziona.dev", "fastly.jsdelivr.net", "gcore.jsdelivr.net", "cdn.jsdelivr.net", "rawcdn.githack.com"]);

/** Paths only: the menu's usual scrubbing, but public game files on the CDN keep their host and path. */
export function networkFile(href) {
    try {
        const url = new URL(href, origin);
        if (/^\/(?:scramjet\/go|wisp)(?:\/|$)/.test(url.pathname)) return url.pathname.startsWith("/scramjet/go/") ? proxiedPlace(url) : "proxy connection";
        if (url.origin !== origin && NET_BUNDLE_HOSTS.has(url.hostname)) {
            const path = url.pathname.split("/").map(segment => {
                try { return /^[\w.~ -]{0,120}$/.test(decodeURIComponent(segment)) ? decodeURIComponent(segment) : "[hidden]"; } catch { return "[hidden]"; }
            }).join("/");
            return scrub(url.hostname + path, 300);
        }
        return shortUrl(url.href).replace(/ \[query hidden\]$/, "");
    } catch {
        return "[URL unavailable]";
    }
}

/**
 * How one request was delivered. `entry` is a Resource Timing entry reduced to plain numbers, `log` the service
 * worker's deliveries, `pageOrigin` the origin the page runs on (the launcher's bucket or the site).
 */
export function classifyDelivery(entry, log, pageOrigin) {
    let url;
    try { url = new URL(entry.href); } catch { return { type: "other" }; }
    const launcherPage = /\.s3\./.test(new URL(pageOrigin).hostname);
    if (/^\/(?:scramjet\/go|wisp)(?:\/|$)/.test(url.pathname)) return { type: "proxy", launcher: launcherPage };
    let match = null;
    for (const item of log ?? []) {
        if (item.href !== entry.href || item.at < entry.startAbs - 250 || item.at > entry.endAbs + 3000) continue;
        if (!match || Math.abs(item.at - entry.endAbs) < Math.abs(match.at - entry.endAbs)) match = item;
    }
    if (match) {
        if (match.source === "failed") return { type: "failed", status: match.status, detail: match.detail, launcher: match.launcher };
        if (match.source === "peer" || match.source === "device") return { type: match.source, launcher: match.launcher, detail: match.detail };
        if (match.launcher) return { type: "launcher", via: match.source === "cdn" ? "cdn" : "server" };
        return { type: match.source === "cdn" ? "cdn" : "server" };
    }
    if (entry.status >= 400) return { type: "failed", status: entry.status };
    const sameOrigin = url.origin === pageOrigin;
    if (entry.deliveryType === "cache" || (entry.transfer === 0 && entry.decoded > 0 && (sameOrigin || entry.encoded > 0))) return { type: "browser-cache" };
    if (sameOrigin) return launcherPage ? { type: "launcher" } : { type: "server" };
    if (NET_BUNDLE_HOSTS.has(url.hostname)) return { type: "cdn" };
    if (url.origin === origin) return { type: "server" };
    return { type: "other" };
}

function deliveryText(row) {
    let text = DELIVERY[row.type] ?? row.type;
    if (row.type === "launcher" && row.via) text += row.via === "cdn" ? ", from the game file CDN" : ", from WebGFA's server";
    else if (row.launcher && (row.type === "peer" || row.type === "device")) text += " (school launcher)";
    if (row.type === "failed" && row.status) text += ` (HTTP ${row.status})`;
    return text;
}

async function deliveryLog() {
    const worker = navigator.serviceWorker?.controller;
    const answer = await askWorker(worker, "webgfa-network-log");
    return Array.isArray(answer?.deliveries) ? answer.deliveries : [];
}

export async function collectNetwork() {
    const log = await deliveryLog().catch(() => []);
    const rows = [];
    for (const win of readableWindows()) {
        let entries;
        try {
            entries = [...win.performance.getEntriesByType("navigation"), ...win.performance.getEntriesByType("resource")];
        } catch { continue; }
        const frame = frameLabel(win);
        const pageOrigin = win.location.origin === "null" ? origin : win.location.origin;
        const base = win.performance.timeOrigin;
        for (const timing of entries) {
            if (!/^https?:/.test(timing.name)) continue;
            const entry = {
                href: timing.name, startAbs: base + timing.startTime, endAbs: base + (timing.responseEnd || timing.startTime + timing.duration),
                transfer: timing.transferSize ?? 0, encoded: timing.encodedBodySize ?? 0, decoded: timing.decodedBodySize ?? 0,
                status: timing.responseStatus || 0, deliveryType: timing.deliveryType ?? "",
            };
            const delivery = classifyDelivery(entry, log, pageOrigin);
            rows.push({
                time: Math.round(entry.startAbs), frame, file: networkFile(timing.name), kind: timing.initiatorType || timing.entryType,
                ...delivery,
                size: entry.decoded || entry.encoded || entry.transfer || null, transfer: entry.transfer || 0,
                ms: Math.round(timing.duration), status: entry.status || delivery.status || null, protocol: timing.nextHopProtocol || "",
            });
        }
    }
    return rows.sort((a, b) => b.time - a.time);
}

export function networkTotals(rows) {
    const totals = {};
    let bytes = 0;
    for (const row of rows) {
        const entry = totals[row.type] ??= { count: 0, bytes: 0 };
        entry.count++;
        entry.bytes += row.size ?? 0;
        bytes += row.size ?? 0;
    }
    return {
        requests: rows.length, bytes,
        byType: Object.fromEntries(Object.entries(totals).sort((a, b) => b[1].bytes - a[1].bytes || b[1].count - a[1].count)
            .map(([type, entry]) => [type, { ...entry, share: bytes ? Math.round(entry.bytes / bytes * 1000) / 10 : 0 }])),
    };
}

const bytesText = value => value == null ? "?" : value < 1024 ? value + " B" : value < 1024 * 1024 ? (value / 1024).toFixed(1) + " KB" : (value / 1024 / 1024).toFixed(1) + " MB";

function networkLine(row) {
    return `${time(row.time)} [${row.frame}] ${deliveryText(row)}: ${row.file} ${bytesText(row.size)}, ${row.ms} ms${row.status ? ", HTTP " + row.status : ""}${row.protocol ? ", " + row.protocol : ""}`;
}

function networkText(network) {
    if (!network) return ["Network: not collected."];
    const lines = [`Network (${network.totals.requests} requests, ${bytesText(network.totals.bytes)}; the newest ${network.rows.length} listed)`];
    for (const [type, entry] of Object.entries(network.totals.byType)) lines.push(`  ${DELIVERY[type] ?? type}: ${entry.count} requests, ${bytesText(entry.bytes)} (${entry.share}%)`);
    return [...lines, ...network.rows.map(networkLine)];
}

function p2pText() {
    const peers = readableWindows().flatMap(win => { try { return win.WebGFA?.p2pDebugStatus?.() ?? []; } catch { return []; } });
    const p2p = peers.find(peer => peer.connected) ?? peers.find(peer => peer.errors?.length) ?? peers[0];
    if (!p2p) return "P2P: no P2P client on these pages.";
    const errors = (p2p.errors ?? []).slice(-3).map(error => `${time(error.time)} ${scrub(error.message, 200)}`);
    return `P2P: ${p2p.disabled ? "turned off by WebGFA" : p2p.connected ? "connected" : "not connected"}, ${p2p.peers} peers, sent ${bytesText(p2p.sentBytes)}, received ${bytesText(p2p.receivedBytes)}` +
        (errors.length ? `. Recent errors: ${errors.join("; ")}` : ".");
}

// ---------- Report ----------

const REPORT_LIMIT = 1_800_000; // under the server's 2 MB body limit, with room for its own redaction

function logText(log) {
    return `${time(log.time)} [${log.frame}] ${log.kind}${log.source ? " " + log.source : ""}${log.message ? ": " + log.message : ""}`;
}

// Human-readable sections first (that's what the admin panel shows), then the same data as JSON.
function reportText(report) {
    const build = data => [
        data.info, "",
        "Note from the player", data.note || "(none)", "",
        `Logs (${data.logs.length}${data.logsTrimmed ? `, ${data.logsTrimmed} older entries left out to fit` : ""})`,
        ...data.logs.map(logText), "",
        ...profileText(data.profile), "",
        ...networkText(data.network), "",
        "JSON", JSON.stringify({ schema: "webgfa-debug/2", createdAt: data.createdAt, note: data.note, logs: data.logs, profile: data.profile, network: data.network }),
    ].join("\n");
    let data = { ...report, logsTrimmed: 0 };
    let text = build(data);
    // Too big: drop the raw profile first, then the oldest logs.
    if (text.length > REPORT_LIMIT && data.profile?.raw) {
        data = { ...data, profile: { ...data.profile, raw: { trimmed: "raw profile left out to fit the size limit" } } };
        text = build(data);
    }
    while (text.length > REPORT_LIMIT && data.logs.length) {
        const drop = Math.max(1, Math.ceil(data.logs.length / 4));
        data = { ...data, logs: data.logs.slice(drop), logsTrimmed: data.logsTrimmed + drop };
        text = build(data);
    }
    return redact(text);
}

async function buildReport(note, profile) {
    const info = await collectDebug();
    return {
        createdAt: new Date().toISOString(),
        info,
        note: scrub(note ?? "", 500),
        logs: collectLogs(),
        profile,
        network: await collectNetwork().then(rows => ({ totals: networkTotals(rows), rows: rows.slice(0, 300) })).catch(() => null),
    };
}

// ---------- With a game report ----------
// The toolbar's "Report a problem" sends this right after the report itself is saved, with the one-time ticket the
// server gave it (src/debug-reports.ts), so the two are linked. It never holds up the report: the toolbar doesn't
// wait for it, and every failure here just means the report arrives without details.
// A recording that is running or finished and not yet sent goes along. With none, a 5-second sample of this tab
// (stack samples where the page allows them, busy share, frame times, lag, long tasks) is taken afterwards and
// added to the same debug report, unless the page is being closed.
export const GAME_REPORT_SAMPLE_MS = 5_000;
let sentProfile = null;

export async function sendWithGameReport({ ticket, report, page, reason, closing = () => false, sampleMs = GAME_REPORT_SAMPLE_MS }) {
    if (typeof ticket !== "string" || !/^[a-f0-9]{32}$/.test(ticket)) return { sent: false };
    const headers = { "Content-Type": "text/plain;charset=UTF-8", "X-WebGFA-Game-Report": ticket };
    const post = (path, body) => fetch(origin + path, {
        method: "POST", credentials: "same-origin", referrerPolicy: "no-referrer", keepalive: body.length < 60_000,
        headers, body, signal: AbortSignal.timeout(20_000),
    });
    let profile = null;
    if (isProfiling() && !profiling.quiet) profile = await stopProfiler();
    else if (finished && finished !== sentProfile) profile = finished;
    const data = await buildReport(`Sent automatically with game report #${Number(report) || "?"}: "${reason}" on ${shortUrl(page ?? "")}.`, profile);
    const response = await post("/api/debug-reports", reportText(data));
    if (!response.ok) return { sent: false, status: response.status };
    const { id } = await response.json();
    if (!/^[a-f0-9]{10}$/.test(id)) return { sent: false };
    if (profile) {
        sentProfile = profile;
        return { sent: true, id, profile: "recording" };
    }
    if (closing() || document.visibilityState !== "visible" || isProfiling()) return { sent: true, id, profile: null };
    startProfiler({ quiet: true });
    await new Promise(resolve => setTimeout(resolve, sampleMs));
    if (!profiling?.quiet) return { sent: true, id, profile: null };
    const sample = await stopProfiler();
    if (!sample) return { sent: true, id, profile: null };
    sentProfile = sample;
    let body = [`Short CPU sample taken after game report #${Number(report) || "?"}`, ...profileText(sample), "",
        "JSON", JSON.stringify({ schema: "webgfa-debug-sample/1", profile: sample })].join("\n");
    if (body.length > REPORT_LIMIT / 2) {
        body = [`Short CPU sample taken after game report #${Number(report) || "?"}`, ...profileText(sample), "",
            "JSON", JSON.stringify({ schema: "webgfa-debug-sample/1", profile: { summary: sample.summary } })].join("\n");
    }
    const added = await post(`/api/debug-reports/${id}/append`, redact(body)).catch(() => null);
    return { sent: true, id, profile: added?.ok ? "sample" : null };
}

function saveFile(doc, name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const link = Object.assign(doc.createElement("a"), { href: url, download: name });
    (doc.body ?? doc.documentElement).append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function upload(text, status) {
    status.textContent = "Sending to WebGFA…";
    try {
        const response = await fetch(origin + "/api/debug-reports", {
            method: "POST",
            credentials: "same-origin",
            referrerPolicy: "no-referrer",
            headers: { "Content-Type": "text/plain;charset=UTF-8" },
            signal: AbortSignal.timeout(15000),
            body: text,
        });
        if (!response.ok) throw Object.assign(new Error(), { status: response.status });
        const { id } = await response.json();
        if (!/^[a-f0-9]{10}$/.test(id)) throw new Error();
        status.textContent = `Sent to WebGFA. Report ID: ${id}`;
        status.dataset.reportId = id;
        return id;
    } catch (error) {
        const detail = error.status ? "HTTP " + error.status :
            error.name === "TimeoutError" ? "timed out after 15 seconds" : "no valid receipt";
        status.textContent = "Upload failed: " + detail + (error.status === 429 ? ". Try again in a few minutes. " : error.status === 413 ? ". The report is too large. " : ". ");
        const retry = status.ownerDocument.createElement("button");
        retry.className = "wg-btn wg-btn--sm";
        retry.type = "button";
        retry.textContent = "Retry upload";
        retry.addEventListener("click", () => upload(text, status), { once: true });
        status.append(retry);
        return null;
    }
}

// ---------- Menu ----------

// The menu also runs in games and about:blank documents without the shared stylesheet.
const dialogStyle = `
    #webgfa-debug-overlay {
        box-sizing: border-box; width: min(100%, 76rem); height: min(100%, 58rem);
        max-width: calc(100% - 20px); max-height: calc(100% - 20px); margin: auto; padding: 16px;
        border: 1px solid var(--line, #343b46); border-radius: var(--radius-lg, 10px);
        background: var(--bg-2, #0b0d11); color: var(--ink, #f1f4f8);
        font: 400 15px/1.55 var(--font-display, "Bricolage Grotesque", system-ui, sans-serif);
    }
    #webgfa-debug-overlay[open] { display: flex; flex-direction: column; gap: 10px; }
    #webgfa-debug-overlay::backdrop { background: var(--backdrop, rgb(0 0 0 / .62)); }
    #webgfa-debug-overlay * { box-sizing: border-box; }
    #webgfa-debug-overlay h2 { margin: 0; font: 750 22px/1.1 var(--font-display, "Bricolage Grotesque", system-ui, sans-serif); }
    #webgfa-debug-overlay header, #webgfa-debug-overlay footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
    #webgfa-debug-overlay .debug-actions, #webgfa-debug-overlay [role=tablist] { display: flex; flex-wrap: wrap; gap: 8px; }
    #webgfa-debug-overlay .wg-btn {
        display: inline-flex; align-items: center; justify-content: center; min-height: 32px; padding: 6px 11px;
        border: 1px solid var(--line-2, #343b46); border-radius: var(--radius, 6px); background: transparent; color: inherit;
        font: 650 13px/1.1 var(--font-display, "Bricolage Grotesque", system-ui, sans-serif); cursor: pointer;
    }
    #webgfa-debug-overlay .wg-btn:hover { border-color: var(--ink-3, #69707a); background: var(--bg-3, #14171d); }
    #webgfa-debug-overlay .wg-btn--primary { background: var(--accent, #007bff); border-color: var(--accent, #007bff); color: var(--on-accent, #fff); }
    #webgfa-debug-overlay .wg-btn:disabled { opacity: .45; cursor: not-allowed; }
    #webgfa-debug-overlay [role=tab][aria-selected=true] { border-color: var(--accent, #007bff); background: var(--accent-soft, rgb(0 123 255 / .16)); }
    #webgfa-debug-overlay p { margin: 0; }
    #webgfa-debug-overlay .debug-muted { color: var(--ink-2, #aeb6c2); font-size: 13px; }
    #webgfa-debug-overlay [role=tabpanel] { min-height: 0; flex: 1; display: flex; flex-direction: column; gap: 8px; }
    #webgfa-debug-overlay [role=tabpanel][hidden] { display: none; }
    #webgfa-debug-overlay textarea, #webgfa-debug-overlay .debug-pre {
        flex: 1; min-height: 0; width: 100%; margin: 0; padding: 10px 13px; overflow: auto;
        border: 1px solid var(--line-2, #343b46); border-radius: var(--radius, 6px); background: var(--bg, #000); color: inherit;
        font: 12px/1.45 var(--font-mono, "Martian Mono", ui-monospace, monospace); resize: none; white-space: pre;
    }
    #webgfa-debug-overlay .debug-log-error { color: #ff8a8a; }
    #webgfa-debug-overlay .debug-log-warn { color: #ffd27a; }
    #webgfa-debug-overlay input[type=text] {
        flex: 1 1 18rem; min-height: 32px; padding: 6px 10px; border: 1px solid var(--line-2, #343b46);
        border-radius: var(--radius, 6px); background: var(--bg, #000); color: inherit; font: inherit; font-size: 14px;
    }
    #webgfa-debug-overlay .debug-note { display: flex; flex: 1 1 22rem; gap: 8px; align-items: center; }
    #webgfa-debug-overlay [data-panel=profile], #webgfa-debug-overlay [data-panel=network] { overflow: auto; }
    #webgfa-debug-overlay .debug-net-totals { display: grid; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); gap: 6px 14px; font-size: 13px; }
    #webgfa-debug-overlay .debug-net-totals strong { grid-column: 1 / -1; }
    #webgfa-debug-overlay .debug-net-total { display: flex; flex-direction: column; gap: 3px; }
    #webgfa-debug-overlay .debug-net-total i { display: block; height: 4px; border-radius: 2px; background: var(--net-color, var(--accent, #4aa3ff)); }
    #webgfa-debug-overlay [data-type=peer] { --net-color: #b48cff; }
    #webgfa-debug-overlay [data-type=device] { --net-color: #5ad08a; }
    #webgfa-debug-overlay [data-type=browser-cache] { --net-color: #8fd3c8; }
    #webgfa-debug-overlay [data-type=cdn] { --net-color: #ffb454; }
    #webgfa-debug-overlay [data-type=proxy], #webgfa-debug-overlay [data-type=launcher] { --net-color: #6fb6ff; }
    #webgfa-debug-overlay [data-type=other] { --net-color: #9aa3ad; }
    #webgfa-debug-overlay [data-type=failed] { --net-color: #ff7a7a; }
    #webgfa-debug-overlay .debug-select, #webgfa-debug-overlay .debug-search {
        min-height: 32px; padding: 4px 8px; border: 1px solid var(--line-2, #343b46); border-radius: var(--radius, 6px);
        background: var(--bg, #000); color: inherit; font: inherit; font-size: 13px; max-width: 100%;
    }
    #webgfa-debug-overlay .debug-search { flex: 1 1 12rem; }
    #webgfa-debug-overlay .debug-net-list { flex: none; min-height: 12rem; max-height: 30rem; white-space: normal; }
    #webgfa-debug-overlay .debug-net-row { display: grid; grid-template-columns: minmax(9rem, 15rem) minmax(0, 1fr) auto; gap: 10px; padding: 2px 0; border-bottom: 1px solid rgb(255 255 255 / .05); }
    #webgfa-debug-overlay .debug-net-type { color: var(--net-color, inherit); }
    #webgfa-debug-overlay .debug-net-file { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #webgfa-debug-overlay .debug-net-meta { color: var(--ink-2, #aeb6c2); white-space: nowrap; }
    @media (max-width: 640px) {
        #webgfa-debug-overlay .debug-net-row { grid-template-columns: minmax(0, 1fr); gap: 0; padding: 4px 0; }
    }
    #webgfa-debug-overlay [data-panel=profile] .debug-pre { flex: none; min-height: 7rem; max-height: 16rem; }
    #webgfa-debug-overlay [data-panel=profile] .debug-pre[hidden] { display: none; }
    #webgfa-debug-overlay .debug-wrap { flex: 1 1 16rem; min-width: 0; white-space: normal; overflow: visible; text-overflow: clip; overflow-wrap: anywhere; }
    #webgfa-debug-overlay .debug-cpu { display: flex; flex-wrap: wrap; gap: 10px; }
    #webgfa-debug-overlay .debug-card {
        border: 1px solid var(--line-2, #343b46); border-radius: var(--radius, 6px); background: var(--bg, #000); padding: 10px 12px;
    }
    #webgfa-debug-overlay .debug-cpu-graph { flex: 3 1 18rem; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
    #webgfa-debug-overlay .debug-cpu-title { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-weight: 650; }
    #webgfa-debug-overlay .debug-cpu-title b { font: 650 20px/1 var(--font-mono, "Martian Mono", ui-monospace, monospace); color: var(--accent, #4aa3ff); }
    #webgfa-debug-overlay canvas { display: block; width: 100%; }
    #webgfa-debug-overlay [data-cpu] { height: 120px; }
    #webgfa-debug-overlay .debug-stats { flex: 1 1 12rem; margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; align-content: start; }
    #webgfa-debug-overlay .debug-stats dt { color: var(--ink-2, #aeb6c2); font-size: 13px; }
    #webgfa-debug-overlay .debug-stats dd { margin: 0; font: 600 13px/1.5 var(--font-mono, "Martian Mono", ui-monospace, monospace); overflow-wrap: anywhere; }
    #webgfa-debug-overlay .debug-flame { display: flex; flex-direction: column; gap: 8px; }
    #webgfa-debug-overlay .debug-flame[hidden] { display: none; }
    #webgfa-debug-overlay .debug-flame select {
        min-height: 32px; max-width: 100%; padding: 4px 8px; border: 1px solid var(--line-2, #343b46); border-radius: var(--radius, 6px);
        background: var(--bg, #000); color: inherit; font: inherit; font-size: 13px;
    }
    #webgfa-debug-overlay .debug-flame-scroll { position: relative; max-height: 22rem; overflow: auto; padding: 0; }
    #webgfa-debug-overlay [data-flame-canvas] { cursor: pointer; touch-action: manipulation; }
    #webgfa-debug-overlay .debug-flame-tip {
        position: absolute; z-index: 2; max-width: min(28rem, 90%); padding: 6px 9px; pointer-events: none; white-space: pre-wrap; overflow-wrap: anywhere;
        border: 1px solid var(--line-2, #343b46); border-radius: var(--radius, 6px); background: var(--bg-2, #0b0d11); color: inherit;
        font: 12px/1.4 var(--font-mono, "Martian Mono", ui-monospace, monospace); box-shadow: 0 6px 20px rgb(0 0 0 / .45);
    }
`;

// ---------- Profiler graphs ----------
// Drawn only when there's something new (once a second while recording, once after Stop), so they don't add
// the lag they measure. No libraries: plain canvas.

function sizeCanvas(canvas, height) {
    const ratio = canvas.ownerDocument.defaultView.devicePixelRatio || 1;
    const width = Math.max(1, canvas.clientWidth);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    canvas.style.height = height + "px";
    const context = canvas.getContext("2d");
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    return { context, width, height };
}

function accentOf(element) {
    return element.ownerDocument.defaultView.getComputedStyle(element).getPropertyValue("--accent").trim() || "#4aa3ff";
}

/** Task Manager style, newest on the right, 0 to 100%: the last 60 seconds, or the whole recording when it's longer. */
export function drawBusyGraph(canvas, values) {
    const { context, width, height } = sizeCanvas(canvas, 120);
    context.clearRect(0, 0, width, height);
    context.strokeStyle = "rgb(255 255 255 / .08)";
    context.lineWidth = 1;
    for (let i = 1; i < 10; i++) {
        const y = Math.round(height * i / 10) + 0.5;
        context.beginPath(); context.moveTo(0, y); context.lineTo(width, y); context.stroke();
    }
    for (let i = 1; i < 6; i++) {
        const x = Math.round(width * i / 6) + 0.5;
        context.beginPath(); context.moveTo(x, 0); context.lineTo(x, height); context.stroke();
    }
    // The last minute at Task Manager's scale; a longer recording is squeezed to show all of it since Start.
    const shown = values.slice(-Math.max(60, values.length));
    if (!shown.length) return;
    const step = width / Math.max(59, shown.length - 1);
    const x = index => width - (shown.length - 1 - index) * step;
    const y = value => height - Math.max(0, Math.min(100, value)) / 100 * (height - 2) - 1;
    const accent = accentOf(canvas);
    context.beginPath();
    context.moveTo(x(0), height);
    shown.forEach((value, index) => context.lineTo(x(index), y(value)));
    context.lineTo(x(shown.length - 1), height);
    context.closePath();
    context.globalAlpha = 0.25;
    context.fillStyle = accent;
    context.fill();
    context.globalAlpha = 1;
    context.beginPath();
    shown.forEach((value, index) => index ? context.lineTo(x(index), y(value)) : context.moveTo(x(index), y(value)));
    context.strokeStyle = accent;
    context.lineWidth = 1.5;
    context.stroke();
}

/** Call tree from one JS Self-Profiling trace (already cleaned: paths only). Idle samples are left out. */
export function flameTree(trace) {
    const root = { name: "All JS", file: "", line: 0, count: 0, children: new Map() };
    const paths = new Map();
    const pathOf = stackId => {
        if (paths.has(stackId)) return paths.get(stackId);
        const list = [];
        for (let id = stackId, guard = 0; id !== undefined && guard < 500; guard++) {
            const entry = trace.stacks?.[id];
            if (!entry) break;
            list.push(entry.frameId);
            id = entry.parentId;
        }
        list.reverse();
        paths.set(stackId, list);
        return list;
    };
    for (const sample of trace.samples ?? []) {
        if (sample.stackId === undefined || sample.stackId === null) continue;
        root.count++;
        let node = root;
        for (const frameId of pathOf(sample.stackId)) {
            const frame = trace.frames?.[frameId] ?? {};
            const name = frame.name || "(anonymous)";
            const file = frame.resourceId !== undefined ? trace.resources?.[frame.resourceId] ?? "" : "";
            const key = `${name}\n${file}\n${frame.line ?? 0}`;
            let child = node.children.get(key);
            if (!child) {
                child = { name, file, line: frame.line ?? 0, count: 0, children: new Map(), parent: node };
                node.children.set(key, child);
            }
            child.count++;
            node = child;
        }
    }
    return root;
}

/** Adds one call tree into another (chunks of the same frame), matching functions by name, file and line. */
export function mergeTree(target, source) {
    target.count += source.count;
    for (const [key, child] of source.children) {
        let mine = target.children.get(key);
        if (!mine) {
            mine = { name: child.name, file: child.file, line: child.line, count: 0, children: new Map(), parent: target };
            target.children.set(key, mine);
        }
        mergeTree(mine, child);
    }
    return target;
}

function depthOf(node) {
    let most = 0;
    for (const child of node.children.values()) most = Math.max(most, depthOf(child) + 1);
    return most;
}

function flameColor(name) {
    let hash = 0;
    for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) | 0;
    const hue = 8 + Math.abs(hash) % 44;
    return `hsl(${hue} 78% ${48 + Math.abs(hash >> 8) % 12}%)`;
}

function createFlameView(overlay) {
    const box = overlay.querySelector("[data-flame]");
    const select = overlay.querySelector("[data-flame-frame]");
    const zoomOut = overlay.querySelector("[data-flame-out]");
    const crumb = overlay.querySelector("[data-flame-crumb]");
    const canvas = overlay.querySelector("[data-flame-canvas]");
    const tip = overlay.querySelector(".debug-flame-tip");
    const ROW = 20;
    let trees = [];
    let root = null;
    let focus = null;
    let boxes = [];
    const hint = crumb.textContent;

    const describe = node => {
        const share = root.count ? Math.round(node.count / root.count * 1000) / 10 : 0;
        const where = node.file ? `${node.file}${node.line ? ":" + node.line : ""}` : node === root ? "every frame on the stack" : "(no script file)";
        return `${node.name}\n${where}\n${share}% of JS samples (${node.count})`;
    };
    const draw = () => {
        const depth = depthOf(focus) + 1;
        const { context, width, height } = sizeCanvas(canvas, Math.max(ROW * 3, depth * ROW));
        context.clearRect(0, 0, width, height);
        context.font = '11px "Martian Mono", ui-monospace, monospace';
        context.textBaseline = "middle";
        boxes = [];
        // Callers at the bottom, the functions they called stacked above.
        const place = (node, x, w, level) => {
            if (w < 0.5) return;
            const y = height - (level + 1) * ROW;
            context.fillStyle = node === focus && focus !== root ? "#6b7280" : flameColor(node.name);
            context.fillRect(x + 0.5, y + 0.5, Math.max(0.5, w - 1), ROW - 1);
            if (w > 36) {
                context.save();
                context.beginPath(); context.rect(x + 3, y, w - 6, ROW); context.clip();
                context.fillStyle = "#14110f";
                context.fillText(node.name, x + 4, y + ROW / 2 + 0.5);
                context.restore();
            }
            boxes.push({ x, y, w, h: ROW, node });
            let offset = x;
            for (const child of [...node.children.values()].sort((a, b) => b.count - a.count)) {
                const childWidth = w * child.count / Math.max(1, node.count);
                place(child, offset, childWidth, level + 1);
                offset += childWidth;
            }
        };
        place(focus, 0, width, 0);
        zoomOut.disabled = focus === root;
        crumb.textContent = focus === root ? hint : `Zoomed into ${focus.name}. Zoom out to go back.`;
    };
    const hit = event => {
        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        return boxes.find(item => x >= item.x && x < item.x + item.w && y >= item.y && y < item.y + item.h);
    };
    const showTip = event => {
        const item = hit(event);
        if (!item) { tip.hidden = true; return; }
        tip.textContent = describe(item.node);
        tip.hidden = false;
        const scroller = canvas.parentElement;
        const rect = scroller.getBoundingClientRect();
        const left = Math.min(event.clientX - rect.left + scroller.scrollLeft + 12, scroller.scrollWidth - tip.offsetWidth - 4);
        tip.style.left = Math.max(4, left) + "px";
        tip.style.top = Math.max(4, event.clientY - rect.top + scroller.scrollTop - tip.offsetHeight - 10) + "px";
    };
    canvas.addEventListener("pointermove", showTip);
    canvas.addEventListener("pointerdown", showTip);
    canvas.addEventListener("pointerleave", () => { tip.hidden = true; });
    canvas.addEventListener("click", event => {
        const item = hit(event);
        if (!item || item.node === focus || !item.node.children.size && item.node.count === focus.count) return;
        focus = item.node;
        tip.hidden = true;
        draw();
    });
    zoomOut.addEventListener("click", () => {
        focus = focus.parent ?? root;
        tip.hidden = true;
        draw();
    });
    select.addEventListener("change", () => {
        root = focus = trees[Number(select.value)].root;
        draw();
    });
    return {
        /** Draws the busiest frame's flame graph. False when no frame has any JS samples. */
        show(traces) {
            // A long recording comes in chunks; one tree per frame for the whole run.
            const byFrame = new Map();
            for (const { frame, trace } of traces) {
                const tree = flameTree(trace);
                if (byFrame.has(frame)) mergeTree(byFrame.get(frame), tree);
                else byFrame.set(frame, tree);
            }
            trees = [...byFrame].map(([frame, root]) => ({ frame, root })).filter(entry => entry.root.count > 0);
            if (!trees.length) { box.hidden = true; return false; }
            const busiest = trees.reduce((best, entry, index) => entry.root.count > trees[best].root.count ? index : best, 0);
            select.replaceChildren(...trees.map((entry, index) => Object.assign(overlay.ownerDocument.createElement("option"), {
                value: String(index), textContent: `${entry.frame} (${entry.root.count} samples)`,
            })));
            select.value = String(busiest);
            select.hidden = trees.length < 2;
            root = focus = trees[busiest].root;
            box.hidden = false;
            draw();
            return true;
        },
        hide() {
            box.hidden = true;
            tip.hidden = true;
        },
    };
}

// What the menu remembers between closing and reopening on this page.
const ui = { tab: "info", note: "", netFilter: "", netSearch: "" };

/**
 * The outermost frame of this tab that runs WebGFA's scripts (the toolbar in the cloak or launcher, otherwise the
 * page). The menu and any recording live there, so they outlast the game frame navigating or closing.
 */
function hostWindow() {
    let host = window;
    for (let win = window, i = 0; i < 10; i++) {
        try { if (win.WebGFA?.debug?.show) host = win; } catch { break; }
        if (win === win.parent) break;
        win = win.parent;
    }
    return host;
}

export async function showDebug() {
    const host = hostWindow();
    if (host !== window) return host.WebGFA.debug.show();
    const doc = topReadableWindow().document;
    const existing = doc.getElementById("webgfa-debug-overlay");
    if (existing?.open) {
        existing.querySelector("button[data-debug-close]")?.focus();
        return;
    }
    const overlay = doc.createElement("dialog");
    overlay.id = "webgfa-debug-overlay";
    overlay.setAttribute("aria-labelledby", "webgfa-debug-title");
    overlay.innerHTML = `<style>${dialogStyle}</style>
        <header>
            <h2 id="webgfa-debug-title">Debug menu</h2>
            <div role="tablist" aria-label="Debug sections">
                <button type="button" class="wg-btn" role="tab" aria-selected="true" data-tab="info">Debug info</button>
                <button type="button" class="wg-btn" role="tab" aria-selected="false" data-tab="logs">Logs</button>
                <button type="button" class="wg-btn" role="tab" aria-selected="false" data-tab="network">Network</button>
                <button type="button" class="wg-btn" role="tab" aria-selected="false" data-tab="profile">CPU profiler</button>
            </div>
            <button type="button" class="wg-btn" data-debug-close>Close</button>
        </header>
        <section role="tabpanel" data-panel="info">
            <p class="debug-muted" data-info-status role="status">Collecting…</p>
            <textarea aria-label="Debug info" readonly></textarea>
        </section>
        <section role="tabpanel" data-panel="logs" hidden>
            <p class="debug-muted">Errors, warnings, failed requests and failed loads from every WebGFA frame on this tab, since it opened. Messages are redacted.</p>
            <div class="debug-pre" data-logs aria-live="off"></div>
        </section>
        <section role="tabpanel" data-panel="network" hidden>
            <p class="debug-muted debug-wrap">Every file this tab loaded, newest first, and how it reached you. Paths only.</p>
            <div class="debug-card debug-net-totals" data-net-totals></div>
            <p class="debug-muted debug-wrap" data-net-p2p></p>
            <div class="debug-actions">
                <select class="debug-select" data-net-filter aria-label="Show deliveries of one kind"><option value="">All deliveries</option></select>
                <input type="search" class="debug-search" data-net-search placeholder="Search files" aria-label="Search files">
            </div>
            <div class="debug-pre debug-net-list" data-net-list aria-live="off"></div>
        </section>
        <section role="tabpanel" data-panel="profile" hidden>
            <div class="debug-actions"><button type="button" class="wg-btn wg-btn--primary" data-profile-toggle>Start profiling</button>
            <p class="debug-muted debug-wrap" data-profile-status role="status">Records which functions use the CPU, plus frame times and lag. Start it, close this menu and play until the problem happens, then come back and stop. It keeps recording while the menu is closed, for up to ${MAX_RECORDING_MS / 60_000} minutes.</p></div>
            <div class="debug-cpu">
                <div class="debug-card debug-cpu-graph">
                    <div class="debug-cpu-title"><span>Main thread busy</span><b data-busy-now>–</b></div>
                    <canvas data-cpu aria-label="Main thread busy since the recording started"></canvas>
                    <p class="debug-muted">Share of each second the page's main thread was blocked, from timer delays and long tasks. It isn't system CPU.</p>
                </div>
                <dl class="debug-card debug-stats" data-live-stats>
                    <dt>Mode</dt><dd data-stat="mode">not recording</dd>
                    <dt>Elapsed</dt><dd data-stat="elapsed">–</dd>
                    <dt>Limit</dt><dd data-stat="limit">${MAX_RECORDING_MS / 60_000} min</dd>
                    <dt>Frame rate</dt><dd data-stat="fps">–</dd>
                    <dt>Worst lag</dt><dd data-stat="lag">–</dd>
                    <dt>Long tasks</dt><dd data-stat="long">–</dd>
                </dl>
            </div>
            <div class="debug-flame" data-flame hidden>
                <div class="debug-actions">
                    <strong>Flame graph</strong>
                    <select data-flame-frame aria-label="Frame to show"></select>
                    <button type="button" class="wg-btn" data-flame-out disabled>Zoom out</button>
                    <span class="debug-muted debug-wrap" data-flame-crumb>Wide bars took the most time; callers sit under the functions they called. Hover or tap a bar for details, click to zoom.</span>
                </div>
                <div class="debug-card debug-flame-scroll"><canvas data-flame-canvas aria-label="Flame graph of JS stack samples"></canvas><div class="debug-flame-tip" hidden></div></div>
            </div>
            <p class="debug-muted debug-wrap" data-flame-reason hidden></p>
            <div class="debug-pre" data-profile-summary hidden></div>
        </section>
        <footer>
            <label class="debug-note"><span class="debug-muted">Note</span><input type="text" maxlength="500" placeholder="Optional: what went wrong?" aria-label="Optional note for the report"></label>
            <div class="debug-actions">
                <button type="button" class="wg-btn" data-download>Download report</button>
                <button type="button" class="wg-btn wg-btn--primary" data-send>Send to WebGFA</button>
            </div>
            <p class="debug-muted" data-send-status role="status"></p>
        </footer>`;
    const $ = selector => overlay.querySelector(selector);
    const close = $("[data-debug-close]");
    const infoArea = $("textarea");
    const infoStatus = $("[data-info-status]");
    const logsView = $("[data-logs]");
    const profileToggle = $("[data-profile-toggle]");
    const profileStatus = $("[data-profile-status]");
    const profileView = $("[data-profile-summary]");
    const note = $("input[type=text]");
    const sendStatus = $("[data-send-status]");
    let refresh;
    note.value = ui.note;
    note.addEventListener("input", () => { ui.note = note.value; });

    const renderLogs = () => {
        const logs = collectLogs();
        if (!logs.length) {
            logsView.textContent = "Nothing logged yet.";
            return;
        }
        const atBottom = logsView.scrollTop + logsView.clientHeight >= logsView.scrollHeight - 8;
        logsView.replaceChildren(...logs.map(log => {
            const line = doc.createElement("div");
            line.textContent = logText(log);
            if (/error|failed|rejection/.test(log.kind)) line.className = "debug-log-error";
            else if (/warn/.test(log.kind)) line.className = "debug-log-warn";
            return line;
        }));
        if (atBottom) logsView.scrollTop = logsView.scrollHeight;
    };
    const netTotals = $("[data-net-totals]");
    const netP2p = $("[data-net-p2p]");
    const netFilter = $("[data-net-filter]");
    const netSearch = $("[data-net-search]");
    const netList = $("[data-net-list]");
    for (const [type, label] of Object.entries(DELIVERY)) netFilter.append(Object.assign(doc.createElement("option"), { value: type, textContent: label }));
    let netRows = [];
    const drawNetworkList = () => {
        const wanted = netFilter.value;
        const query = netSearch.value.trim().toLowerCase();
        const shown = netRows.filter(row => (!wanted || row.type === wanted) && (!query || row.file.toLowerCase().includes(query))).slice(0, 1000);
        const scrolled = netList.scrollTop;
        netList.replaceChildren(...shown.map(row => {
            const line = doc.createElement("div");
            line.className = "debug-net-row";
            line.dataset.type = row.type;
            const cell = (text, className) => Object.assign(doc.createElement("span"), { textContent: text, className });
            line.append(cell(deliveryText(row), "debug-net-type"), cell(row.file, "debug-net-file"),
                cell(`${bytesText(row.size)} · ${row.ms} ms${row.status ? " · " + row.status : ""}${row.protocol ? " · " + row.protocol : ""}`, "debug-net-meta"));
            line.title = `${time(row.time)} in ${row.frame}`;
            return line;
        }));
        if (!shown.length) netList.textContent = netRows.length ? "Nothing matches." : "No requests recorded yet.";
        netList.scrollTop = scrolled;
    };
    const renderNetwork = async () => {
        netRows = await collectNetwork().catch(() => []);
        const totals = networkTotals(netRows);
        netTotals.replaceChildren(Object.assign(doc.createElement("strong"), { textContent: `${totals.requests} requests, ${bytesText(totals.bytes)}` }),
            ...Object.entries(totals.byType).map(([type, entry]) => {
                const item = doc.createElement("div");
                item.className = "debug-net-total";
                item.dataset.type = type;
                const bar = doc.createElement("i");
                bar.style.width = Math.max(1, entry.share) + "%";
                item.append(Object.assign(doc.createElement("span"), { textContent: `${DELIVERY[type] ?? type}: ${entry.count} · ${bytesText(entry.bytes)} · ${entry.share}%` }), bar);
                return item;
            }));
        netP2p.textContent = p2pText();
        drawNetworkList();
    };
    netFilter.value = ui.netFilter;
    netSearch.value = ui.netSearch;
    netFilter.addEventListener("change", () => { ui.netFilter = netFilter.value; drawNetworkList(); });
    netSearch.addEventListener("input", () => { ui.netSearch = netSearch.value; drawNetworkList(); });
    for (const tab of overlay.querySelectorAll("[role=tab]")) {
        tab.addEventListener("click", () => {
            ui.tab = tab.dataset.tab;
            for (const other of overlay.querySelectorAll("[role=tab]")) other.setAttribute("aria-selected", String(other === tab));
            for (const panel of overlay.querySelectorAll("[role=tabpanel]")) panel.hidden = panel.dataset.panel !== tab.dataset.tab;
            clearInterval(refresh);
            if (tab.dataset.tab === "logs") {
                renderLogs();
                refresh = setInterval(renderLogs, 1000);
            }
            if (tab.dataset.tab === "network") {
                renderNetwork();
                refresh = setInterval(renderNetwork, 1500);
            }
            // The graphs have no width while this panel is hidden, so draw them now that it shows.
            if (tab.dataset.tab === "profile") {
                if (isProfiling()) {
                    startProfiler(); // Makes a quiet sample the player's own, since the panel says it keeps going.
                    showRecording();
                } else if (lastProfile()) showFinished(lastProfile());
            }
        });
    }
    const cpuCanvas = $("[data-cpu]");
    const busyNow = $("[data-busy-now]");
    const stat = name => $(`[data-stat="${name}"]`);
    const flame = createFlameView(overlay);
    const flameReason = $("[data-flame-reason]");
    let liveTimer;
    const renderLive = () => {
        const live = profilerLive();
        if (!live) return;
        busyNow.textContent = live.busy.length ? live.busyNow + "%" : "…";
        stat("mode").textContent = live.kind === "js-self-profiling" ? "JS stack samples + timing" : "timing only";
        stat("elapsed").textContent = (Math.round(live.elapsedMs / 100) / 10).toFixed(1) + " s";
        stat("fps").textContent = live.busy.length ? live.fps + " fps" : "…";
        stat("lag").textContent = live.worstLag + " ms";
        stat("long").textContent = String(live.longTasks);
        drawBusyGraph(cpuCanvas, live.busy);
    };
    const stopLive = () => { clearInterval(liveTimer); liveTimer = undefined; };
    const showRecording = () => {
        profileToggle.dataset.running = "1";
        profileToggle.textContent = "Stop profiling";
        flame.hide();
        flameReason.hidden = true;
        const reason = samplingUnavailable(profiling);
        profileStatus.textContent = (profilerLive()?.kind === "js-self-profiling"
            ? "Recording JS stack samples, frame times and lag."
            : `Can't sample JS stacks: ${reason}. Recording long tasks, frame times and lag instead.`) +
            ` It keeps going with this menu closed and stops by itself after ${MAX_RECORDING_MS / 60_000} minutes.`;
        profileView.textContent = "";
        profileView.hidden = true;
        renderLive();
        stopLive();
        liveTimer = setInterval(renderLive, 1000);
    };
    const showFinished = result => {
        stopLive();
        delete profileToggle.dataset.running;
        profileToggle.disabled = false;
        profileToggle.textContent = "Start profiling";
        if (!result) return;
        const { summary } = result;
        const reason = summary.stackSampling?.startsWith("unavailable: ") ? summary.stackSampling.slice(13) : null;
        profileStatus.textContent = (summary.stoppedBy ? summary.stoppedBy + " " : "") +
            "Stopped. The graphs and summary below, and the raw data, go into the report. Starting again replaces them.";
        stat("mode").textContent = "stopped";
        stat("elapsed").textContent = (Math.round(summary.durationMs / 100) / 10).toFixed(1) + " s";
        stat("lag").textContent = summary.eventLoopLag.max + " ms";
        stat("long").textContent = String(summary.longTasks.count);
        const busy = summary.mainThreadBusyPerSecond ?? [];
        busyNow.textContent = busy.length ? busy.at(-1) + "%" : "–";
        drawBusyGraph(cpuCanvas, busy);
        const shown = flame.show(result.raw?.traces ?? []);
        flameReason.hidden = shown;
        flameReason.textContent = shown ? "" : "No flame graph: " + (reason ? reason + "." : "no JS ran in any frame while recording.") + " The timing summary below still applies.";
        profileView.textContent = profileText(result).join("\n");
        profileView.hidden = false;
    };
    // An automatic stop while the menu is open shows up right away.
    const onStop = result => { if (overlay.isConnected) showFinished(result); };
    stopListeners.add(onStop);
    profileToggle.addEventListener("click", async () => {
        if (profileToggle.dataset.running) {
            profileToggle.disabled = true;
            renderLive();
            showFinished(await stopProfiler());
        } else {
            startProfiler();
            showRecording();
        }
    });

    close.addEventListener("click", () => overlay.close());
    // The menu can live in a document without panic-key.js (the about:blank cloak), so it handles its own shortcut.
    overlay.addEventListener("keydown", event => {
        if (event.code === "KeyD" && event.ctrlKey && event.altKey && event.shiftKey && !event.metaKey && !event.repeat) {
            event.preventDefault();
            event.stopPropagation();
            overlay.close();
        }
    });
    overlay.addEventListener("close", () => {
        clearInterval(refresh);
        stopLive();
        stopListeners.delete(onStop);
        overlay.remove();
        // Closing never stops a recording: it carries on, and a small marker says so.
        updateMarker();
    }, { once: true });

    // Capture the frame tree before adding our own dialog.
    const info = collectDebug();
    (doc.body ?? doc.documentElement).append(overlay);
    overlay.showModal();
    updateMarker();
    close.focus({ preventScroll: true });
    // Back where it was left: the same tab, and a recording still running or its finished result.
    if (isProfiling()) showRecording();
    else showFinished(lastProfile());
    if (ui.tab !== "info") overlay.querySelector(`[role=tab][data-tab="${ui.tab}"]`)?.click();
    try {
        infoArea.value = await info;
        infoStatus.textContent = "Paths only: no query strings, cookies, storage values or sign-in data.";
    } catch {
        infoStatus.textContent = "Couldn't collect debug info.";
    }

    const report = async () => {
        if (isProfiling()) showFinished(await stopProfiler());
        return buildReport(note.value, lastProfile());
    };
    $("[data-download]").addEventListener("click", async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
            const data = await report();
            const text = reportText(data);
            const json = { schema: "webgfa-debug/2", ...data, text };
            saveFile(doc, `webgfa-debug-${data.createdAt.replace(/[:.]/g, "-")}.json`, redact(JSON.stringify(json, null, 2)), "application/json");
            sendStatus.textContent = "Downloaded the report.";
        } finally {
            button.disabled = false;
        }
    });
    $("[data-send]").addEventListener("click", async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
            const data = await report();
            if (await upload(reportText(data), sendStatus) && data.profile) sentProfile = data.profile;
        } finally {
            button.disabled = false;
        }
    });
}
