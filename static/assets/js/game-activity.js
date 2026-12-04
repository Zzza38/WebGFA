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
    let visit = getTasteVisit();
    let view = tracker.dataset.view;
    let seq = 0;
    let active = false;
    let interacted = false;
    let inputDelivered = false;
    let watching = true;
    let opened = false;

    function send(signal) {
        return fetch("/api/game-activity", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ game, view, visit, seq: ++seq, signal }),
            keepalive: true,
        }).then(response => response.ok, () => false);
    }

    function sendInput() {
        const sentView = view;
        send("input").then(ok => {
            if (ok && view === sentView) inputDelivered = true;
        });
    }

    function stop() {
        if (!active) return;
        active = false;
        send("stop");
    }

    function sync() {
        const visible = watching && document.visibilityState === "visible";
        if (visible && !opened) {
            opened = true;
            send("open");
        }
        const focused = visible && document.hasFocus();
        if (focused && !active) {
            active = true;
            send("start");
        } else if (!focused) {
            stop();
        }
    }

    function firstInput(event) {
        if (interacted || !watching || document.visibilityState !== "visible") return;
        if (event) {
            if (!event.isTrusted || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.type === "keydown" && /^(?:Tab|Shift|Control|Alt|Meta|CapsLock|F\d+)$/.test(event.key)) return;
            if (event.type === "pointerdown" && event.button !== 0) return;
            if (event.target?.closest?.("a[href]")) return;
        }
        sync();
        if (!active) return;
        interacted = true;
        sendInput();
    }

    // Games often mount a second same-origin document for their actual canvas.
    // Input events stop at that document's boundary.
    const observed = new WeakSet();
    function watchDocument(doc) {
        if (!doc || observed.has(doc)) return;
        observed.add(doc);
        doc.addEventListener("keydown", firstInput, { capture: true, passive: true });
        doc.addEventListener("pointerdown", firstInput, { capture: true, passive: true });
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
            if (!document.hasFocus()) return;
            try {
                if (Array.from(navigator.getGamepads()).some(pad => pad?.buttons.some(button => button.pressed)
                    || pad?.axes.some(axis => Math.abs(axis) > 0.35))) firstInput();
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

    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    shell?.addEventListener("focus", sync);
    shell?.addEventListener("blur", stop);
    window.addEventListener("pagehide", () => {
        watching = false;
        stop();
        shell?.removeEventListener("focus", sync);
        shell?.removeEventListener("blur", stop);
    });
    window.addEventListener("pageshow", event => {
        if (event.persisted) {
            view = newVisitId();
            seq = 0;
            opened = false;
            interacted = false;
            inputDelivered = false;
            visit = getTasteVisit();
        }
        watching = true;
        checkConnectedGamepads();
        shell?.addEventListener("focus", sync);
        shell?.addEventListener("blur", stop);
        sync();
    });
    setInterval(() => {
        const wasActive = active;
        sync();
        if (!wasActive || !active) return;
        if (interacted && !inputDelivered) sendInput();
        send("tick");
    }, 15_000);
    sync();
}

trackGame();
