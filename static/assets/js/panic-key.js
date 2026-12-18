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
    function printable(value) {
        try {
            if (value instanceof Error || (value && typeof value.message === "string" && typeof value.name === "string")) {
                return `${value.name}: ${value.message}`;
            }
            if (typeof value === "string") return value;
            if (value === undefined || value === null || typeof value !== "object") return String(value);
            if (value instanceof Event) return `${value.type} event` + (value.target?.localName ? ` on <${value.target.localName}>` : "");
            return JSON.stringify(value)?.slice(0, 300) ?? String(value);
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
        return Boolean(target?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true']"));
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

    // Games often run inside their own same-origin iframe, which keeps key events to itself.
    const watched = new WeakSet();
    function watch(doc) {
        if (!doc || watched.has(doc)) return;
        watched.add(doc);
        doc.addEventListener("keydown", onKeyDown, true);
        const watchFrame = frame => {
            if (frame?.localName !== "iframe") return;
            try {
                if (frame.contentWindow?.WebGFA?.panic) return; // That page runs its own copy.
                watch(frame.contentDocument);
            } catch { /* Cross-origin frames can't be watched. */ }
        };
        doc.addEventListener("load", event => watchFrame(event.target), true);
        doc.querySelectorAll?.("iframe").forEach(watchFrame);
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
})();
