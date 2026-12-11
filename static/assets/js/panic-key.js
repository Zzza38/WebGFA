// Panic key: pressing the key or combo chosen in Settings sends the whole tab to the chosen site.
// The server injects this on every page (games included), and the about:blank toolbar loads it too.
// Settings live in localStorage: panicKey = {code, key, ctrl, alt, shift, meta}, panicUrl = "https://...".
(() => {
    const WebGFA = (window.WebGFA = window.WebGFA ?? {});
    if (WebGFA.panic) return;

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
    // Ctrl + Alt + Shift + D copies a layout debug report and shows it (see frame-debug.js). It lives here
    // because this is the one script on every page, so it works with or without the toolbar.
    const debugModule = new URL("/assets/js/frame-debug.js", document.currentScript?.src || location.href).href;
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

    function onKeyDown(event) {
        if (event.code === "KeyD" && event.ctrlKey && event.altKey && event.shiftKey && !event.metaKey && !event.__webgfaDebug) {
            event.__webgfaDebug = true;
            event.preventDefault();
            event.stopImmediatePropagation();
            import(debugModule).then(debug => debug.showDebug()).catch(error => alert(`Couldn't load debug info: ${error.message}`));
            return;
        }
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
