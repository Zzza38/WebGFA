// Background Rookery chess self-play. Runs one CPU worker (one game at a time) while someone has
// WebGFA open, and uploads finished games to the Rookery server once a minute. A Web Lock keeps it to
// a single instance per origin across every tab, so it never uses more than one core. No GPU.
//
// The engine files and the session/model/upload API are proxied by the WebGFA server (src/selfplay.ts):
//   /selfplay/selfplay-worker.js, /selfplay/engine.mjs, /selfplay/engine.wasm  -> Rookery /engine/*
//   /api/selfplay/{session,model,upload}                                       -> Rookery /api/*
import { SelfplayPool } from "./pool.js";

const SESSION = "/api/selfplay/session";
const MODEL = "/api/selfplay/model";
const UPLOAD = "/api/selfplay/upload";
const WORKER_URL = "/selfplay/selfplay-worker.js";
const WASM_URL = "/selfplay/engine.wasm";
const TOKEN_KEY = "rookery.sp.token";

// Needs module workers, streaming gzip and the lock API; skip quietly where any is missing.
if (typeof Worker === "function" && typeof CompressionStream === "function" && navigator.locks?.request) {
  // ifAvailable: if another tab already holds it, this returns immediately and we don't start a second runner.
  navigator.locks.request("rookery-selfplay", { ifAvailable: true }, async lock => {
    if (!lock) return;
    await supervise();
    // Hold the lock for the page's lifetime so no other tab starts a second worker.
    await new Promise(() => {});
  }).catch(() => {});
}

// Keep trying to run, backing off on failure and honouring a 429 Retry-After. The server only allows a few
// new sessions per hour per IP, so a whole school behind one address will often wait here, which is fine.
async function supervise() {
  let backoff = 30_000;
  for (;;) {
    try {
      await run();
      backoff = 30_000;
    } catch (e) {
      const wait = e?.retryAfter ? Math.min(e.retryAfter * 1000, 3_600_000) : backoff;
      console.debug("[selfplay] retrying in", Math.round(wait / 1000), "s:", e?.message || e);
      await sleep(wait);
      backoff = Math.min(backoff * 2, 1_800_000);
    }
  }
}

const b64ToBytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

async function gzipJson(value) {
  const stream = new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function newSession() {
  const token = localStorage.getItem(TOKEN_KEY) || undefined;
  const res = await fetch(SESSION, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }),
  });
  if (!res.ok) {
    const err = new Error(`session ${res.status}`);
    if (res.status === 429) err.retryAfter = Number(res.headers.get("Retry-After")) || 600;
    throw err;
  }
  const s = await res.json();
  try { localStorage.setItem(TOKEN_KEY, s.token); } catch { /* private mode */ }
  return s;
}

async function fetchModel(token) {
  const res = await fetch(MODEL, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
  if (!res.ok) throw new Error(`model ${res.status}`);
  return res.arrayBuffer();
}

async function run() {
  let session = await newSession();
  let netId = session.netId;
  let netEnc = await fetchModel(session.token);
  const module = await WebAssembly.compileStreaming(fetch(WASM_URL)).catch(async () =>
    WebAssembly.compile(await (await fetch(WASM_URL)).arrayBuffer()));

  // Seeds are handed out once each from the current session's range.
  let seedNext = session.seedBase;
  let seedEnd = session.seedBase + session.seedCount;
  const nextSeed = () => (seedNext < seedEnd ? seedNext++ : null);

  const pending = [];
  const pool = new SelfplayPool({
    module, netEnc, keyBlob: b64ToBytes(session.keyBlob), nodes: session.nodes,
    nextSeed, workerUrl: WORKER_URL, duty: 1,
  });
  pool.on("game", rec => pending.push(rec));
  pool.on("error", e => console.debug("[selfplay] worker:", e?.message || e));

  // When the range runs out, ask for a new one on the same token and let the worker continue.
  let refreshing = null;
  pool.on("seeds-exhausted", () => {
    refreshing ??= refreshSession().finally(() => { refreshing = null; });
  });

  async function refreshSession() {
    try {
      session = await newSession();
      seedNext = session.seedBase;
      seedEnd = session.seedBase + session.seedCount;
      if (session.netId !== netId) { netId = session.netId; netEnc = await fetchModel(session.token); }
      pool.setKey(b64ToBytes(session.keyBlob), session.netId !== netId ? netEnc : undefined);
      pool.seedsAvailable();
    } catch (e) {
      console.debug("[selfplay] refresh failed:", e?.message || e);
    }
  }

  pool.setWorkers(1);

  const batchSeconds = Number(session.batchSeconds) || 60;
  const maxGames = Number(session.uploadMaxGames) || 200;
  // Upload loop: once a minute, send whatever has finished. Keep the key fresh the same way.
  for (;;) {
    await sleep(batchSeconds * 1000);
    if (session.expiresAt && Date.now() > session.expiresAt - 90_000) await refreshSession();
    while (pending.length) {
      const games = pending.splice(0, maxGames);
      try {
        const body = await gzipJson({ session: session.token, games });
        const res = await fetch(UPLOAD, {
          method: "POST",
          headers: { Authorization: `Bearer ${session.token}`, "Content-Type": "application/x-rookery-batch+gzip" },
          body,
        });
        if (res.status === 401) { await refreshSession(); pending.unshift(...games); break; }
        if (!res.ok) { pending.unshift(...games); break; } // try again next minute
      } catch {
        pending.unshift(...games);
        break;
      }
    }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
