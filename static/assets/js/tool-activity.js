// Only the WebGFA document reports focus. Never inspect a tool's contents or its child frames.
(() => {
    const view = document.currentScript.dataset.toolView;
    if (!view || (window !== window.top && window.frameElement?.id !== "webgfa-page")) return;
    let active = false;
    let sequence = 0;
    let watching = true;
    let last = 0;
    function sync() {
        const focused = watching && document.visibilityState === "visible" && document.hasFocus();
        const now = performance.now();
        if (active === focused && (!active || now - last < 5000)) return;
        const signal = focused ? (active ? "tick" : "start") : "stop";
        active = focused;
        last = now;
        fetch("/api/tool-activity", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ view, signal, seq: ++sequence }),
            referrerPolicy: "no-referrer", keepalive: true,
        }).catch(() => {});
    }
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    window.addEventListener("pagehide", () => { watching = false; sync(); });
    window.addEventListener("pageshow", () => { watching = true; sync(); });
    setInterval(sync, 1000);
    sync();
})();
