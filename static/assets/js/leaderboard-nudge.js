// Guests on a game that has its own leaderboard. The server only adds this script for guests.
//  - Save-based games: sends the few localStorage keys the board reads (data-lb-keys), so the guest's
//    stats are kept under their guest id and move to their account when they sign up or log in.
//  - Server-recorded games (Krillion): watches the guest's own stats for a newly finished game.
// When a score lands, a small corner card offers to make an account. It shows at most once per session,
// never takes focus, and goes away on its own.
(() => {
    const tag = document.currentScript;
    if (!tag) return;
    const game = decodeURIComponent(tag.dataset.lbGame || "");
    const board = tag.dataset.lbBoard || "";
    const title = decodeURIComponent(tag.dataset.lbTitle || "");
    const mode = tag.dataset.lbMode;
    let keys = [];
    try { keys = JSON.parse(decodeURIComponent(tag.dataset.lbKeys || "[]")); } catch { keys = []; }
    if (!game || !board) return;

    const SHOWN_KEY = "webgfa-lb-nudge";
    const startedAt = Date.now();
    const seen = () => { try { return sessionStorage.getItem(SHOWN_KEY) === "1"; } catch { return false; } };
    const markSeen = () => { try { sessionStorage.setItem(SHOWN_KEY, "1"); } catch { /* once per page then */ } };
    let shown = false;

    function show(headline) {
        if (shown || seen()) return;
        shown = true;
        markSeen();
        const host = document.createElement("div");
        host.setAttribute("data-webgfa-lb-nudge", "");
        const root = host.attachShadow({ mode: "open" });
        // Same look as the site's message toasts (messages.css), in a shadow root so the game's CSS can't reach it.
        root.innerHTML = `<style>
            :host { all: initial; }
            .card { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; box-sizing: border-box; width: min(360px, calc(100vw - 32px));
                display: flex; align-items: flex-start; gap: 12px; padding: 12px 8px 12px 14px;
                border: 1px solid color-mix(in oklab, #000, #f1f4f8 24%); border-radius: 10px; background: color-mix(in oklab, #000, #f1f4f8 5%); color: #f1f4f8;
                box-shadow: 0 18px 40px -18px rgb(0 0 0 / .85); font: 400 14px/1.45 "Bricolage Grotesque", "Trebuchet MS", system-ui, sans-serif;
                transform: translateX(24px); opacity: 0; transition: transform .26s cubic-bezier(.2, .7, .2, 1), opacity .26s ease; }
            .card.in { transform: none; opacity: 1; }
            .icon { flex: none; width: 36px; height: 36px; display: grid; place-items: center; border-radius: 50%; background: #2a2410; color: #f5c84b; }
            .body { display: grid; flex: 1; gap: 9px; min-width: 0; }
            h2 { margin: 0; padding-top: 2px; font-size: 14px; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }
            p { margin: 2px 0 0; color: color-mix(in oklab, #f1f4f8, #000 30%); font-size: 13px; }
            .actions { display: flex; flex-wrap: wrap; gap: 6px; }
            a, button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; min-height: 34px; padding: 6px 12px;
                border: 1px solid transparent; border-radius: 6px; background: transparent; color: #f1f4f8;
                font: 650 13px/1.1 "Bricolage Grotesque", "Trebuchet MS", system-ui, sans-serif; white-space: nowrap; cursor: pointer; text-decoration: none;
                transition: background-color .15s, border-color .15s, color .15s; }
            a { background: #007bff; color: #fff; }
            a:hover { background: color-mix(in oklab, #007bff, white 12%); }
            .later { border-color: color-mix(in oklab, #000, #f1f4f8 24%); }
            .later:hover { border-color: color-mix(in oklab, #f1f4f8, #000 52%); background: color-mix(in oklab, #000, #f1f4f8 9%); }
            .x { flex: none; width: 30px; min-height: 0; height: 30px; padding: 0; color: color-mix(in oklab, #f1f4f8, #000 30%); }
            .x:hover { background: color-mix(in oklab, #000, #f1f4f8 14%); color: #f1f4f8; }
            .x svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.85; stroke-linecap: round; }
            a:focus-visible, button:focus-visible { outline: 2px solid #007bff; outline-offset: 2px; }
            @media (prefers-reduced-motion: reduce) { .card { transition: none; } }
        </style>
        <div class="card" role="status" aria-live="polite">
            <span class="icon" aria-hidden="true"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 4h8v5a4 4 0 0 1-8 0zm0 2H5v1a3 3 0 0 0 3 3m8-4h3v1a3 3 0 0 1-3 3m-4 3v4m-4 3h8"/></svg></span>
            <div class="body"><div><h2></h2><p>You're playing as a guest, so you're not ranked. Your stats are kept in this browser and move to your account when you make one.</p></div>
            <div class="actions"><a href="/leaderboards/${board}/?signup=1">Make an account</a><button class="later" type="button">Not now</button></div></div>
            <button class="x" type="button" aria-label="Dismiss" title="Dismiss"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
        </div>`;
        root.querySelector("h2").textContent = headline;
        const card = root.querySelector(".card");
        const close = () => {
            card.classList.remove("in");
            setTimeout(() => host.remove(), 300);
        };
        root.querySelector(".x").addEventListener("click", close);
        root.querySelector(".later").addEventListener("click", close);
        (document.body || document.documentElement).append(host);
        requestAnimationFrame(() => requestAnimationFrame(() => card.classList.add("in")));
        setTimeout(close, 25_000);
    }

    // ---------- Save-based games: report the guest's score keys ----------

    function matcher() {
        const tests = keys.map(entry => {
            const pattern = /^\/(.+)\/([a-z]*)$/.exec(entry);
            return pattern ? key => new RegExp(pattern[1], pattern[2]).test(key) : key => key === entry;
        });
        return key => tests.some(test => test(key));
    }

    function readKeys() {
        const wanted = matcher();
        const out = {};
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key !== null && wanted(key)) out[key] = localStorage.getItem(key);
            }
        } catch { /* storage blocked */ }
        return out;
    }

    let lastSent = "";
    let reports = 0;
    async function report() {
        if (document.hidden) return;
        const storage = readKeys();
        const text = JSON.stringify(storage);
        if (text === "{}" || text === lastSent) return;
        lastSent = text;
        // The next check sends it again, unless something newer went out since.
        const retry = () => { if (lastSent === text) lastSent = ""; };
        try {
            const response = await fetch("/api/leaderboards/guest-report", {
                method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ game, storage }),
            });
            if (!response.ok) {
                // Too soon after the last one, or a server problem. Any other refusal would only repeat.
                if (response.status === 429 || response.status >= 500) retry();
                return;
            }
            const result = await response.json();
            // The first report only records what was already there; a change after that is a new score.
            if (reports++ > 0 && result.changed) show(`New ${title} score saved. Want it on the leaderboard?`);
        } catch { retry(); }
    }

    // ---------- Server-recorded games: watch for a finished game ----------

    let baseline = null;
    async function poll() {
        if (document.hidden || Date.now() - startedAt > 3 * 3600_000) return;
        try {
            const response = await fetch(`/api/leaderboards/me?board=${encodeURIComponent(board)}`, { credentials: "same-origin", cache: "no-store" });
            if (!response.ok) return;
            const me = await response.json();
            if (!me.guest) return;
            const games = me.stats?.find(stat => stat.id === "games")?.value ?? 0;
            if (baseline === null) baseline = games;
            else if (games > baseline) {
                show(`Nice ${title} game! Want your score on the leaderboard?`);
            }
        } catch { /* try again next time */ }
    }

    if (seen()) {
        // Still keep save-based guest stats current, just without the card.
        if (mode === "save" && tag.dataset.lbReport) setInterval(report, 20_000);
        return;
    }
    if (mode === "save" && tag.dataset.lbReport) {
        setTimeout(report, 4_000);
        setInterval(() => { if (!shown || mode === "save") report(); }, 20_000);
        addEventListener("pagehide", () => {
            const text = JSON.stringify(readKeys());
            if (text !== "{}" && text !== lastSent && navigator.sendBeacon) {
                navigator.sendBeacon("/api/leaderboards/guest-report", new Blob([JSON.stringify({ game, storage: JSON.parse(text) })], { type: "application/json" }));
            }
        });
    } else if (mode === "server") {
        setTimeout(poll, 3_000);
        const timer = setInterval(() => { if (shown) clearInterval(timer); else poll(); }, 30_000);
    }
})();
