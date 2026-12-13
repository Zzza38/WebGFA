// Background Rookery chess self-play, run by the Rookery SDK (served by the Rookery server at /sdk/rookery.mjs).
// Up to two CPU workers while someone has WebGFA open (see CORES); the SDK uploads finished games at least once
// a minute and keeps unsent games in IndexedDB until the next visit. A Web Lock keeps it to one runner per origin
// across every tab, so it never uses more than those cores. No GPU.
//
// The WebGFA server proxies the SDK's paths to the Rookery server (src/selfplay.ts):
//   /sdk/rookery.mjs, /engine/{selfplay-worker.js,engine.mjs,engine.wasm}, /api/{session,model,upload}
// so the browser only ever talks to this origin, which the S3 launcher can reach too.

// "webgfa-" keeps the SDK's token and pending games out of WebGFA's game-save backups.
const STORAGE_KEY = "webgfa-rookery";

if (typeof Worker === "function" && navigator.locks?.request) {
  // ifAvailable: if another tab already holds it, this returns at once and no second runner starts.
  navigator.locks.request("rookery-selfplay", { ifAvailable: true }, async lock => {
    if (!lock) return;
    // The token the old hand-written driver kept; the SDK has its own.
    try { localStorage.removeItem("rookery.sp.token"); } catch { /* storage blocked */ }
    await supervise();
  }).catch(() => {});
}

// Half the machine's cores, but never more than 2 or fewer than 1: 4+ cores run 2 workers, 2 or 3 cores run 1.
const CORES = Math.max(1, Math.min(2, Math.floor((navigator.hardwareConcurrency || 2) / 2)));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The SDK retries on its own once running, but a failed start (the server allows only a few new sessions
// per hour per visitor, so a 429 is normal) leaves that player stopped. Start a fresh one after a wait.
// A rejected upload alone leaves the SDK computing games and retrying uploads.
async function allowed() {
  try {
    const response = await fetch("/api/selfplay-status", { cache: "no-store", signal: AbortSignal.timeout(10000) });
    return response.ok && (await response.json()).allowed === true;
  } catch {
    return false;
  }
}

async function supervise() {
  const { create } = await import("/sdk/rookery.mjs");
  let backoff = 60_000;
  while (await allowed()) {
    const player = create({
      server: location.origin,
      cores: CORES,
      effort: 1,
      pauseWhenHidden: false,
      storageKey: STORAGE_KEY,
    });
    player.on("error", e => console.debug("[selfplay]", e?.message || e));
    try {
      await player.start();
      // Running. Hold the lock for the page's lifetime unless the server stops this player.
      let timer;
      const ended = await new Promise(resolve => {
        player.on("status", s => {
          if (s.phase === "error" || s.phase === "stopped") resolve(s);
        });
        timer = setInterval(async () => {
          if (!await allowed()) resolve(null);
        }, 30_000);
      });
      clearInterval(timer);
      if (!ended) {
        await player.stop().catch(() => {});
        return;
      }
      // Flagged by a failed spot check: stay off for this page.
      if (/flagged/i.test(ended.error ?? "")) return;
    } catch (e) {
      await player.stop().catch(() => {});
      await sleep(e?.retryAfter ? Math.min(e.retryAfter * 1000, 3_600_000) : backoff);
      backoff = Math.min(backoff * 2, 1_800_000);
      continue;
    }
    await player.stop().catch(() => {});
    await sleep(backoff);
  }
}
