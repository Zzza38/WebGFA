// Background Rookery chess self-play, run by the Rookery SDK (served by the Rookery server at /sdk/rookery.mjs).
// CPU workers while someone has WebGFA open (see coresFor); the SDK uploads finished games at least once a minute
// and keeps unsent games in IndexedDB until the next visit. A Web Lock keeps it to one runner per origin across
// every tab, so it never uses more than those cores. No GPU.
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

// An admin can set an account's core count (1 to 16). It never goes past the machine's cores. Without one (auto),
// half the machine's cores, but never more than 2 or fewer than 1: 4+ cores run 2 workers, 2 or 3 cores run 1.
function coresFor(setting) {
  const machine = navigator.hardwareConcurrency || 0;
  if (Number.isInteger(setting) && setting >= 1) return machine ? Math.min(setting, machine) : setting;
  return Math.max(1, Math.min(2, Math.floor((machine || 2) / 2)));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The SDK retries on its own once running, but a failed start (the server allows only a few new sessions
// per hour per visitor, so a 429 is normal) leaves that player stopped. Start a fresh one after a wait.
// A rejected upload alone leaves the SDK computing games and retrying uploads.
// { allowed, cores } from the server, or null when it can't say (treated as not allowed).
async function status() {
  try {
    const response = await fetch("/api/selfplay-status", { cache: "no-store", signal: AbortSignal.timeout(10000) });
    if (!response.ok) return null;
    const data = await response.json();
    return data.allowed === true ? { allowed: true, cores: data.cores ?? null } : null;
  } catch {
    return null;
  }
}

async function supervise() {
  const { create } = await import("/sdk/rookery.mjs");
  let backoff = 60_000;
  let current;
  while ((current = await status())) {
    let cores = coresFor(current.cores);
    const player = create({
      server: location.origin,
      cores,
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
          const next = await status();
          if (!next) return resolve(null);
          // A new core count from the admin resizes the running pool; no restart, no new session.
          const want = coresFor(next.cores);
          if (want !== cores) {
            cores = want;
            player.setCores(want);
          }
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
