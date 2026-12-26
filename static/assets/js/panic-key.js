// Panic key: pressing the key or combo chosen in Settings sends the whole tab to the chosen site.
// The server injects this on every page (games included), and the about:blank toolbar loads it too.
// Settings live in localStorage: panicKey = {code, key, ctrl, alt, shift, meta}, panicUrl = "https://...".
(() => {
    const WebGFA = (window.WebGFA = window.WebGFA ?? {});
    if (WebGFA.panic) return;

    const script = document.currentScript;
    const debugModule = new URL(script?.dataset.debug || "/assets/js/frame-debug.js", script?.src || location.href).href;
    // Ring buffer of what went wrong on this page, kept from page load so a debug report opened later has it.
    // Messages keep their text (redacted, capped), which is what makes a report useful.
    const events = [];
    const MAX_EVENTS = 300;
    // The debug menu's Network tab lists this page's requests from Resource Timing, which keeps only 250 by default.
    // A long game session loads more; 1500 still keeps memory small.
    try { performance.setResourceTimingBufferSize?.(1500); } catch { /* not supported */ }
    const errorTypes = new Set(["Error", "TypeError", "SyntaxError", "ReferenceError", "RangeError", "URIError",
        "AbortError", "NotAllowedError", "SecurityError", "NetworkError", "QuotaExceededError", "InvalidStateError"]);
    const errorType = error => {
        try { return errorTypes.has(error?.name) ? error.name : typeof error; }
        catch { return "unknown"; }
    };
    // Same rules as the server's redact() in src/debug-reports.ts, plus emails. Applied when an event is
    // recorded, so a secret never sits in the buffer.
    function scrub(value, limit = 500) {
        let text = String(value ?? "");
        if (text.length > limit * 4) text = text.slice(0, limit * 4);
        text = text
            .replace(/^\s*(?:set-cookie|cookie|authorization|proxy-authorization)\s*[:=].*$/gim, "[redacted header]")
            .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
            .replace(/([?&][^?&=\s#]+)=([^&#\s]*)/g, "$1=[redacted]")
            .replace(/(\b["']?(?:password|passwd|pass|token|access[_-]?token|refresh[_-]?token|csrf(?:[_-]?token)?|session(?:[_-]?id)?|sid|uid|auth|code|reset[_-]?id|creation[_-]?id|cookie|(?:api[_-]?)?key|secret)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/gi, "$1[redacted]")
            .replace(/\bBearer\s+[\w.+/=-]+/gi, "Bearer [redacted]")
            .replace(/\bGUEST-ACCOUNT-[\w-]+\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, "[redacted ID]")
            .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*|[a-f\d]{24,}|[\w+-]{32,}={0,2}|[\w+/]{48,}={0,2}/gi, "[redacted token]");
        return text.length > limit ? text.slice(0, limit) + "…" : text;
    }
    // Origin and path only: query strings and fragments can carry tokens.
    function place(href) {
        try {
            const url = new URL(href, location.href);
            if (url.protocol === "data:" || url.protocol === "blob:") return url.protocol;
            return scrub(url.origin + url.pathname, 300);
        } catch {
            return "";
        }
    }
    // A copy of a logged object with only as much as a log line shows. Turning a whole typed array, mesh or
    // game state into JSON would stall the game.
    function shorten(value, budget = { left: 300 }) {
        if (typeof value === "string") return value.slice(0, 300);
        if (value === null || typeof value !== "object") return value;
        if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
            return `${value.constructor?.name}(${value.length ?? value.byteLength})`;
        }
        if (Array.isArray(value)) {
            const items = [];
            for (let i = 0; i < value.length && budget.left-- > 0; i++) items.push(shorten(value[i], budget));
            return items;
        }
        const copy = {};
        let empty = true;
        for (const key in value) {
            if (!Object.hasOwn(value, key)) continue;
            empty = false;
            if (budget.left-- <= 0) break;
            const item = value[key];
            if (typeof item !== "function") copy[key] = shorten(item, budget); // JSON leaves functions out.
        }
        // Dates, URLs and other browser objects keep nothing of their own and describe themselves.
        return empty && typeof value.toJSON === "function" ? value.toJSON() : copy;
    }
    function printable(value) {
        try {
            if (value instanceof Error || (value && typeof value.message === "string" && typeof value.name === "string")) {
                return `${value.name}: ${value.message}`;
            }
            if (typeof value === "string") return value;
            if (value === undefined || value === null || typeof value !== "object") return String(value);
            if (value instanceof Event) return `${value.type} event` + (value.target?.localName ? ` on <${value.target.localName}>` : "");
            return JSON.stringify(shorten(value))?.slice(0, 300) ?? String(value);
        } catch {
            return "[unprintable " + typeof value + "]";
        }
    }
    function record(kind, fields = {}) {
        events.push({ time: Date.now(), kind, ...fields });
        if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    }
    WebGFA.debug = {
        events,
        scrub,
        place,
        record,
        load: () => import(debugModule),
        show: () => import(debugModule).then(debug => debug.showDebug()),
        handleHotkey: onDebugKeyDown,
    };
    for (const method of ["error", "warn"]) {
        const original = console[method];
        console[method] = function (...args) {
            try {
                // Console format strings ("%s", "%o") are kept as written, then the arguments follow.
                record("console." + method, { types: args.slice(0, 5).map(errorType), message: scrub(args.slice(0, 6).map(printable).join(" ")) });
            } catch { /* never break the page's own logging */ }
            return Reflect.apply(original, this, args);
        };
    }
    window.addEventListener("error", event => {
        if (event.target === window) {
            record("error", { source: place(event.filename), line: event.lineno, column: event.colno, types: [errorType(event.error)],
                message: scrub(event.error ? printable(event.error) : event.message) });
        } else {
            const target = event.target;
            record("resource failed", { tag: target?.localName, source: place(target?.currentSrc || target?.src || target?.href) });
        }
    }, true);
    window.addEventListener("unhandledrejection", event => record("unhandled rejection", { types: [errorType(event.reason)], message: scrub(printable(event.reason)) }));
    // Failed fetches: HTTP errors and network failures, by origin and path. The response itself is untouched.
    if (typeof window.fetch === "function") {
        const originalFetch = window.fetch;
        window.fetch = function (input, init) {
            const promise = Reflect.apply(originalFetch, this, arguments);
            try {
                const target = place(input instanceof Request ? input.url : input);
                const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase().slice(0, 10);
                promise.then(response => {
                    if (response.status >= 400) record("fetch failed", { source: target, message: `${method} HTTP ${response.status}` });
                }, error => {
                    if (error?.name !== "AbortError") record("fetch failed", { source: target, message: scrub(`${method} ${printable(error)}`) });
                });
            } catch { /* odd input: the real fetch already has it */ }
            return promise;
        };
    }

    // Every game loads this script. The bucket already has a root worker, and
    // the popup's about:blank document inherits the worker from its opener.
    if (navigator.serviceWorker && /^https?:$/.test(location.protocol) && !location.pathname.startsWith("/scramjet/")) {
        const worker = navigator.serviceWorker;
        const scope = new URL("/", location.href).href;
        const visit = () => worker.controller?.postMessage({ type: "webgfa-offline-visit" });
        worker.addEventListener("controllerchange", visit);
        worker.getRegistration(scope).then(registration =>
            registration || worker.register("/sw.js", { scope: "/", updateViaCache: "none" })
        ).then(visit).catch(() => {});
        navigator.storage?.persist?.().catch(() => {});
    }

    const defaultUrl = "https://classroom.google.com";
    const modifierCodes = /^(?:Control|Shift|Alt|Meta|OS)(?:Left|Right)?$/;

    function read() {
        try {
            const combo = JSON.parse(localStorage.getItem("panicKey") ?? "null");
            if (!combo || typeof combo.code !== "string" || !combo.code) return null;
            return { combo, url: normalizeUrl(localStorage.getItem("panicUrl")) ?? defaultUrl };
        } catch {
            return null;
        }
    }

    function normalizeUrl(value) {
        const text = String(value ?? "").trim();
        if (!text) return null;
        try {
            const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(text) ? text : "https://" + text);
            return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
        } catch {
            return null;
        }
    }

    function matches(event, combo) {
        return event.code === combo.code && event.ctrlKey === Boolean(combo.ctrl) && event.altKey === Boolean(combo.alt)
            && event.shiftKey === Boolean(combo.shift) && event.metaKey === Boolean(combo.meta);
    }

    function isTyping(target) {
        // Sliders, checkboxes and buttons are inputs too, but nobody types in them.
        return Boolean(target?.closest?.("input:not([type=button], [type=checkbox], [type=color], [type=file], [type=image], " +
            "[type=radio], [type=range], [type=reset], [type=submit]), textarea, select, [contenteditable=''], [contenteditable='true']"));
    }

    function leave(url) {
        // Only our toolbar opts out of its leave prompt. Preserve any game's own unsaved-work warning.
        for (let win = window; ; win = win.parent) {
            try {
                win.dispatchEvent(new win.Event("webgfa:panic"));
                if (win === win.parent) break;
            } catch { break; } // Cross-origin parent.
        }
        // In the cloak or S3 launcher the top window is the visible tab. A keypress counts as user activation,
        // which browsers require before a frame may navigate a top window from another origin.
        try {
            window.top.location.replace(url);
        } catch {
            try {
                window.top.location.href = url;
            } catch {
                location.replace(url);
            }
        }
    }

    function onDebugKeyDown(event) {
        if (event.key === "Escape" && event.isTrusted) {
            // A game or app iframe can keep keyboard focus even with the parent dialog open.
            for (let win = window; ; win = win.parent) {
                try {
                    const dialog = win.document.getElementById("webgfa-debug-overlay");
                    if (dialog?.open) {
                        event.preventDefault();
                        event.stopImmediatePropagation();
                        dialog.close();
                        return true;
                    }
                    if (win === win.parent) break;
                } catch { break; }
            }
        }
        if (event.code === "KeyD" && event.ctrlKey && event.altKey && event.shiftKey && !event.metaKey && !event.__webgfaDebug) {
            if (event.isTrusted && !event.repeat) {
                event.__webgfaDebug = true;
                event.preventDefault();
                event.stopImmediatePropagation();
                // The same shortcut closes the menu again, from whichever frame has focus.
                for (let win = window; ; win = win.parent) {
                    try {
                        const dialog = win.document.getElementById("webgfa-debug-overlay");
                        if (dialog?.open) return dialog.close(), true;
                        if (win === win.parent) break;
                    } catch { break; }
                }
                WebGFA.debug.show().catch(() => alert("Couldn't load the debug menu."));
            }
            return true;
        }
        return false;
    }

    function onKeyDown(event) {
        if (onDebugKeyDown(event)) return;
        if (event.__webgfaPanic || WebGFA.panic.capturing) return;
        if (modifierCodes.test(event.code)) return;
        const settings = read();
        if (!settings || !matches(event, settings.combo)) return;
        // A bare key (no Ctrl/Alt/Meta) shouldn't fire while someone is typing in a text box.
        if (!settings.combo.ctrl && !settings.combo.alt && !settings.combo.meta && isTyping(event.target)) return;
        event.__webgfaPanic = true;
        event.preventDefault();
        event.stopImmediatePropagation();
        leave(settings.url);
    }

    // Frames in shadow roots. The site keeps its iframes inside open shadow roots so that styles added from
    // outside the page cannot hide or resize them. The document cannot find such a frame: querySelectorAll
    // skips it, and its load event stops at the shadow root. Every script that follows frames (this one, save
    // sync, game activity, the debug menu) asks these helpers instead. Each takes the document to look in, so
    // a page can also follow a child document that runs no WebGFA scripts.
    const frames = (() => {
        // One registry per window, shared by every copy of this script that watches it (a page's own copy and
        // its parent's), so attachShadow is wrapped once however many watchers there are.
        const ROOTS = Symbol.for("webgfa.frames.roots");

        // Open shadow roots under a node, nested ones included.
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

        function all(doc, selector = "iframe") {
            const found = [...doc.querySelectorAll(selector)];
            try {
                for (const root of shadowRoots(doc)) found.push(...root.querySelectorAll(selector));
            } catch { /* The light DOM result still stands. */ }
            return found;
        }

        function active(doc = document) {
            let element = doc.activeElement;
            while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
            return element;
        }

        // Nothing announces a new shadow root: no event fires and no mutation record is made. Wrapping
        // attachShadow is the only way to learn of one the moment it exists, and it costs nothing until a
        // page calls it. The other choices are a MutationObserver on every document, which runs on every DOM
        // change a game makes and still misses a root attached to an element already on the page, or
        // rescanning the whole tree on a timer.
        // The wrapper is a Proxy so the page sees the native function: same name, length and property, same
        // this and arguments, same return value, same thrown error. Its text still reads "[native code]",
        // though without the function's name.
        function rootListeners(win) {
            const proto = win.Element.prototype;
            if (proto[ROOTS]) return proto[ROOTS];
            const listeners = new Set();
            const original = proto.attachShadow;
            if (typeof original === "function") {
                proto.attachShadow = new Proxy(original, {
                    apply(target, self, args) {
                        const root = Reflect.apply(target, self, args);
                        for (const listener of listeners) {
                            try { listener(root); } catch { /* A watcher never breaks the page's own call. */ }
                        }
                        return root;
                    },
                });
            }
            Object.defineProperty(proto, ROOTS, { value: listeners });
            return listeners;
        }

        // Calls onRoot once for each shadow root in the document, now and as more appear. Roots come from a
        // scan of the tree, repeated when the page has been parsed because roots written in the HTML itself
        // (<template shadowrootmode>) never call attachShadow, and from the attachShadow wrapper, which also
        // reports closed roots. Roots made later by setHTMLUnsafe are not seen. One set of these per document,
        // shared by every watcher.
        const followed = new WeakMap();
        function onRoots(doc, onRoot) {
            const seen = new WeakSet();
            const adopt = root => {
                if (!root || seen.has(root)) return;
                seen.add(root);
                try { onRoot(root); } catch { /* One watcher's trouble stays its own. */ }
                try { for (const inner of shadowRoots(root)) adopt(inner); } catch { /* Not a readable tree. */ }
            };
            let adopters = followed.get(doc);
            if (!adopters) {
                followed.set(doc, adopters = []);
                const found = root => {
                    for (const each of adopters) {
                        try { each(root); } catch { /* The other watchers still hear of it. */ }
                    }
                };
                const scan = () => { try { shadowRoots(doc).forEach(found); } catch { /* Not a readable tree. */ } };
                try {
                    const win = doc.defaultView;
                    const listeners = rootListeners(win);
                    const onAttach = root => {
                        // A frame keeps its window when it leaves its first, blank document, and the wrapper
                        // with it. The new document gets its own watchers.
                        if (doc.defaultView !== win) listeners.delete(onAttach);
                        else found(root);
                    };
                    listeners.add(onAttach);
                } catch { /* No window, or one that can't be reached. The scans still run. */ }
                // Roots written in the HTML that the parser hasn't reached yet. A frame in one that loads before
                // this scan is still visited by it, and one that loads after is heard by its root.
                try {
                    if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", scan, { once: true });
                } catch { /* The scan below still runs. */ }
            }
            adopters.push(adopt);
            try { shadowRoots(doc).forEach(adopt); } catch { /* Not a readable tree. */ }
        }

        // Calls onFrame for every iframe in the document: the ones there now, and each one that loads later.
        function watch(doc, onFrame) {
            const visit = frame => {
                if (frame?.localName !== "iframe") return;
                try { onFrame(frame); } catch { /* One frame's trouble doesn't stop the rest. */ }
            };
            const onLoad = event => visit(event.target);
            try {
                doc.addEventListener("load", onLoad, true);
                doc.querySelectorAll?.("iframe").forEach(visit);
                // A frame's load event never leaves its shadow root, so each root gets its own listener.
                onRoots(doc, root => {
                    root.addEventListener("load", onLoad, true);
                    root.querySelectorAll("iframe").forEach(visit);
                });
            } catch { /* A document that can't be read has no frames to follow. */ }
        }

        // The gate for an iframe that can't be put in a shadow root. Such a frame may not be made before the
        // document is idle (the DOM is ready, and the page has either finished loading or had 200 ms to) and
        // five animation frames have been drawn after that, the same wait the about:blank cloak once used.
        // The page waits once. After that whenIdle runs its callback on the spot, so a frame made later is
        // not held up at all.
        let opened = false;
        let settled;
        const waiting = [];
        function open() {
            if (opened) return;
            opened = true;
            for (const run of waiting.splice(0)) {
                try { run(); } catch (error) { setTimeout(() => { throw error; }); } // The rest still run.
            }
        }
        // Animation frames stop while a page isn't being drawn. A timer stands in for them, so the gate opens
        // whether or not anyone is looking. In a background tab one timer covers every frame still owed,
        // because timers there run about once a second and five in a row would take five. A second is also
        // the longest the frames may take in a tab that is showing, which covers a frame that is never drawn.
        function drawn(count, done) {
            let left = count, frame, timer, finished = false;
            const finish = () => {
                if (finished) return;
                finished = true;
                cancelAnimationFrame(frame);
                clearTimeout(timer);
                document.removeEventListener("visibilitychange", standIn);
                done();
            };
            const tick = () => {
                if (--left > 0) frame = requestAnimationFrame(tick);
                else finish();
            };
            let extended = false;
            const standIn = () => {
                clearTimeout(timer);
                timer = setTimeout(() => {
                    // A page that was busy for the whole second hasn't had the chance to draw. It gets one more.
                    if (!document.hidden && !extended) {
                        extended = true;
                        timer = setTimeout(finish, 250);
                    } else finish();
                }, document.hidden ? left * 16 : 1000);
            };
            frame = requestAnimationFrame(tick);
            document.addEventListener("visibilitychange", standIn);
            standIn();
        }
        {
            let started = false;
            const start = () => {
                if (started) return;
                started = true;
                drawn(5, open);
            };
            const ready = () => {
                addEventListener("load", start, { once: true });
                setTimeout(start, 200);
            };
            // A deferred script runs when the page reads "interactive" but before DOMContentLoaded, which later
            // deferred scripts and modules can hold back for a long time.
            const parsed = document.readyState !== "loading" &&
                (performance.getEntriesByType?.("navigation")[0]?.domContentLoadedEventStart ?? 1) > 0;
            if (document.readyState === "complete") start();
            else if (parsed) ready();
            else document.addEventListener("DOMContentLoaded", ready, { once: true });
        }
        const isIdle = () => opened;
        function whenIdle(run) {
            if (opened) run();
            else waiting.push(run);
        }
        const idle = () => opened ? Promise.resolve() : (settled = settled ?? new Promise(resolve => waiting.push(resolve)));

        // A frame written in a page's own HTML can't be made later by script, so the page keeps it in a
        // <template>, which the browser leaves alone, and hands the template over. It is put in place when
        // the gate opens. A script that asks the document for a held frame by id before then gets it on the
        // spot, so nothing that looks for the frame ever finds it missing.
        const held = new Set();
        let lookup, restore;
        function place(template) {
            if (!held.delete(template)) return;
            try { template.parentNode?.replaceChild(template.content, template); } catch { /* It left the page. */ }
            // The document's own lookup comes back once nothing is held, unless the page has since set another.
            if (!held.size && lookup && document.getElementById === lookup) restore();
        }
        function hold(template) {
            if (!template?.content || held.has(template)) return;
            held.add(template);
            if (opened) return place(template);
            if (document.getElementById !== lookup) {
                const original = document.getElementById;
                const own = Object.getOwnPropertyDescriptor(document, "getElementById");
                restore = () => {
                    if (own) Object.defineProperty(document, "getElementById", own);
                    else delete document.getElementById;
                };
                // A Proxy, like attachShadow above, so the page still sees the browser's own function.
                lookup = new Proxy(original, {
                    apply(target, self, args) {
                        if (self === document) {
                            for (const each of [...held]) {
                                let wanted = false;
                                try { wanted = Boolean(each.content.getElementById(args[0])); } catch { /* Not an id. */ }
                                if (wanted) place(each);
                            }
                        }
                        return Reflect.apply(target, self, args);
                    },
                });
                Object.defineProperty(document, "getElementById", { value: lookup, writable: true, configurable: true, enumerable: false });
            }
            whenIdle(() => place(template));
        }

        return { all, watch, active, isIdle, whenIdle, idle, hold, onRoots };
    })();
    // Other scripts may have put their own entries on WebGFA.frames already.
    WebGFA.frames = Object.assign(WebGFA.frames ?? {}, {
        all: frames.all, watch: frames.watch, active: frames.active,
        isIdle: frames.isIdle, whenIdle: frames.whenIdle, idle: frames.idle, hold: frames.hold,
    });

    // Games often run inside their own same-origin iframe, which keeps key events to itself.
    const watched = new WeakSet();
    function watch(doc) {
        if (!doc) return;
        // Before the check: document.open() keeps the document but drops its listeners. Adding it twice does nothing.
        doc.addEventListener("keydown", onKeyDown, true);
        if (watched.has(doc)) return;
        watched.add(doc);
        frames.watch(doc, frame => {
            try {
                if (frame.contentWindow?.WebGFA?.panic) return; // That page runs its own copy.
                watch(frame.contentDocument);
            } catch { /* Cross-origin frames can't be watched. */ }
        });
    }

    function describe(combo) {
        if (!combo) return "";
        const names = { Space: "Space", Escape: "Esc", Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[",
            BracketRight: "]", Backslash: "\\", Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/" };
        const key = names[combo.code] ?? (combo.code.replace(/^Key|^Digit|^Numpad/, (match) => match === "Numpad" ? "Num " : "")
            || combo.key);
        return [combo.ctrl && "Ctrl", combo.alt && "Alt", combo.shift && "Shift", combo.meta && "Meta", key].filter(Boolean).join(" + ");
    }

    WebGFA.panic = { capturing: false, read, describe, normalizeUrl, defaultUrl, modifierCodes };
    watch(document);
    // The toolbar fills the cloak tab or the launcher, and that tab's own document has the keyboard until someone
    // clicks in the page.
    if (location.pathname === "/toolbar.html") {
        for (let win = window; win !== win.parent;) {
            win = win.parent;
            try { win.document.addEventListener("keydown", onKeyDown, true); } catch { break; } // Cross-origin parent.
        }
    }
    // On game pages the ad shield watches the document for ad frames, but its observer can't see into a shadow
    // root. It is handed each one. The shield is looked up each time: the server puts it after this script on
    // a page with a <head>, and no root exists before it has run.
    frames.onRoots(document, root => window.__webgfaAdShield?.observe?.(root));
})();
