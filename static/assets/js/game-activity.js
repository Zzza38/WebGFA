import { getTasteVisit, newVisitId } from "./taste-visit.js";

const tracker = document.querySelector('script[data-game][data-view]');

function trackGame() {
    if (!tracker) return;

    // Games count when opened directly, inside the about:blank cloak, or inside toolbar.html
    // (which the S3 launcher frames from another origin, so it is never the top window).
    let shell;
    if (window !== window.top) {
        try {
            const parent = window.parent;
            const aboutBlankShell = parent === window.top && parent.location.href === "about:blank";
            const toolbarShell = parent.location.pathname === "/toolbar.html";
            if (window.frameElement?.id !== "webgfa-page" || !(aboutBlankShell || toolbarShell)) return;
            shell = parent;
        } catch {
            return;
        }
    }

    const game = decodeURIComponent(tracker.dataset.game);
    const visit = getTasteVisit();
    const view = tracker.dataset.view;
    let tasteView;
    const endpoint = new URL("/api/game-activity", location.href);
    const heartbeatMs = 5_000;
    const recentInputMs = 2_000;
    let seq = 0;
    let active = false;
    let interacted = false;
    let inputDelivered = false;
    let watching = true;
    let opened = false;
    let lastInput = -Infinity;
    let lastHeartbeat = 0;

    function send(signal) {
        const body = JSON.stringify({ game, view, visit, tasteView, seq: ++seq, signal });
        if (signal === "stop" && navigator.sendBeacon?.(endpoint, new Blob([body], { type: "application/json" }))) {
            return Promise.resolve(true);
        }
        return fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
            keepalive: true,
        }).then(response => response.ok, () => false);
    }

    function sendInput() {
        const sentView = tasteView;
        send("input").then(ok => {
            if (ok && tasteView === sentView) inputDelivered = true;
        });
    }

    function stop() {
        if (!active) return;
        active = false;
        send("stop");
    }

    function hasGameFocus() {
        if (document.hasFocus()) return true;
        // During frame-to-frame focus changes the shell can already point to
        // the game before the game document reports focus.
        return shell?.document.hasFocus() && shell.document.activeElement === window.frameElement;
    }

    function sync(now = performance.now()) {
        const visible = watching && document.visibilityState === "visible";
        if (visible && !opened) {
            opened = true;
            send("open");
        }
        if (!visible || (!hasGameFocus() && now - lastInput >= recentInputMs)) {
            stop();
        } else if (!active) {
            active = true;
            lastHeartbeat = now;
            send("start");
        } else if (now - lastHeartbeat >= heartbeatMs) {
            lastHeartbeat = now;
            if (interacted && !inputDelivered) sendInput();
            send("tick");
        }
    }

    function onInput(event) {
        if (!watching || document.visibilityState !== "visible") return;
        if (event) {
            if (!event.isTrusted || event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.type === "keydown" && /^(?:Tab|Shift|Control|Alt|Meta|CapsLock|F\d+)$/.test(event.key)) return;
            if (event.type === "pointerdown" && event.button !== 0) return;
            if (event.target?.closest?.("a[href]")) return;
        }
        lastInput = performance.now();
        sync(lastInput);
        if (interacted) return;
        interacted = true;
        sendInput();
    }

    // Games often mount a second same-origin document for their actual canvas.
    // Input events stop at that document's boundary.
    const observed = new WeakSet();
    function watchDocument(doc) {
        if (!doc || observed.has(doc)) return;
        observed.add(doc);
        doc.addEventListener("keydown", onInput, { capture: true, passive: true });
        doc.addEventListener("pointerdown", onInput, { capture: true, passive: true });
        function watchFrame(frame) {
            if (frame?.localName !== "iframe") return;
            try {
                watchDocument(frame.contentDocument);
            } catch { /* Cross-origin frames have no observable gameplay input. */ }
        }
        doc.addEventListener("load", event => watchFrame(event.target), true);
        doc.querySelectorAll("iframe").forEach(watchFrame);
    }
    watchDocument(document);
    // Gamepad-only games may never receive a keyboard or pointer event.
    let gamepadTimer;
    function watchGamepad() {
        if (gamepadTimer || !navigator.getGamepads) return;
        gamepadTimer = setInterval(() => {
            if (interacted || !watching) {
                clearInterval(gamepadTimer);
                gamepadTimer = undefined;
                return;
            }
            if (document.visibilityState !== "visible" || !hasGameFocus()) return;
            try {
                if (Array.from(navigator.getGamepads()).some(pad => pad?.buttons.some(button => button.pressed)
                    || pad?.axes.some(axis => Math.abs(axis) > 0.35))) onInput();
            } catch {
                clearInterval(gamepadTimer);
                gamepadTimer = undefined;
            }
        }, 180);
    }
    window.addEventListener("gamepadconnected", watchGamepad);
    function checkConnectedGamepads() {
        try {
            if (Array.from(navigator.getGamepads?.() ?? []).some(Boolean)) watchGamepad();
        } catch { /* Gamepads can be disabled by the browser. */ }
    }
    checkConnectedGamepads();

    // A blur may just move focus between frames. Recheck after the browser
    // settles, and sample periodically in case a frame never emits focus.
    let focusCheck;
    function onFocusChange() {
        clearTimeout(focusCheck);
        focusCheck = setTimeout(() => sync(), 100);
    }
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") lastInput = -Infinity;
        sync();
    });
    window.addEventListener("focus", onFocusChange);
    window.addEventListener("blur", onFocusChange);
    shell?.addEventListener("focus", onFocusChange);
    shell?.addEventListener("blur", onFocusChange);
    window.addEventListener("pagehide", () => {
        watching = false;
        lastInput = -Infinity;
        stop();
        shell?.removeEventListener("focus", onFocusChange);
        shell?.removeEventListener("blur", onFocusChange);
    });
    window.addEventListener("pageshow", event => {
        if (event.persisted) {
            tasteView = newVisitId();
            opened = false;
            interacted = false;
            inputDelivered = false;
        }
        watching = true;
        checkConnectedGamepads();
        shell?.addEventListener("focus", onFocusChange);
        shell?.addEventListener("blur", onFocusChange);
        sync();
    });
    setInterval(() => sync(), 1_000);
    sync();
}

trackGame();
