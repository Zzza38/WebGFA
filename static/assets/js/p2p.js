const SIGNAL_PATH = "/api/p2p/signal";
const INDEX = "webgfa-offline-index";
const TAB_CHANNEL = "webgfa-p2p-v1";
const HASH = /^[A-Za-z0-9_-]{43}$/;
const CHUNK = 64 * 1024 - 8;
const RANGE_CHUNKS = 16;
const MAX_FILE = 32 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = MAX_FILE * 2;
const MAX_HASHES = 1024;
const MAX_PC = 12;
const MAX_UPLOADS = 3;
const UPLOAD_RATE = 2 * 1024 * 1024;
const START_MS = 2400;
// Leave time to deliver the buffer before the service worker's three-second fallback.
const FINISH_MS = 2850;
const IDLE_MS = 1800;
const HIDDEN_MS = 60_000;
const MAX_SENDERS = 4;
// What one tab can send before FINISH_MS, with half a second taken off for the lookup and the connection.
const SENDER_BYTES = UPLOAD_RATE * (FINISH_MS - 550) / 1000;
// Some networks block connections between browsers. Give up on those before START_MS, and don't try again right away.
const SETUP_MS = 2000;
// The other side has more time to answer an offer.
const ANSWER_MS = 5000;
const QUARANTINE_MS = 300_000;
// The server closes a socket that keeps sending more than 24 messages a second (src/p2p.ts). Offers, ICE candidates and
// the list of saved files count too, so lookups get half of that.
const FIND_RATE = 12;
const FIND_BURST = 32;
const DISABLED_RECHECK_MS = 240_000;
const RTC = { iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }] };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function until(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function delay(ms, signal) {
  if (ms <= 0) return;
  let timeout;
  try {
    await until(new Promise(resolve => { timeout = setTimeout(resolve, ms); }), signal);
  } finally {
    clearTimeout(timeout);
  }
}

function validFile(sha256, size) {
  return typeof sha256 === "string" && HASH.test(sha256) && Number.isSafeInteger(size) && size > 0 && size <= MAX_FILE;
}

// Keeps a player's id on a list for five minutes.
function block(list, id) {
  if (list.size >= 64) list.delete(list.keys().next().value);
  list.set(id, performance.now() + QUARANTINE_MS);
}

function isBlocked(list, id) {
  return performance.now() < (list.get(id) ?? 0);
}

// Opening a missing index must leave its creation and schema to the service worker.
function readIndex(query) {
  return new Promise(resolve => {
    const open = indexedDB.open(INDEX);
    open.onblocked = open.onerror = () => resolve();
    open.onupgradeneeded = () => open.transaction.abort();
    open.onsuccess = () => {
      const db = open.result;
      try {
        const result = query(db.transaction("byHash").objectStore("byHash"));
        result.onsuccess = () => resolve(result.result);
        result.onerror = () => resolve();
      } catch {
        resolve();
      } finally {
        db.close();
      }
    };
  });
}

function parse(text) {
  if (typeof text !== "string" || text.length > 32 * 1024) return null;
  try { return JSON.parse(text); } catch { return null; }
}

class Peer {
  // `attempt` is the download that calls this player, or null when the player calls this page.
  constructor(swarm, id, attempt) {
    this.swarm = swarm;
    this.id = id;
    this.pc = new RTCPeerConnection(RTC);
    // Both sides use one ordered channel, including when they offer at the same time.
    this.channel = this.pc.createDataChannel("webgfa-files-v1", { negotiated: true, id: 0 });
    this.channel.binaryType = "arraybuffer";
    this.channel.bufferedAmountLowThreshold = CHUNK * 2;
    this.open = deferred();
    this.reads = new Map();
    this.writes = new Map();
    this.lastUsed = performance.now();
    this.signals = Promise.resolve();
    this.candidates = [];
    this.waitForSetup(attempt);
    this.channel.onopen = () => {
      clearTimeout(this.setupTimeout);
      this.swarm.unanswered.delete(id);
      this.swarm.reachable();
      this.open.resolve(true);
    };
    this.channel.onclose = () => this.close();
    this.channel.onerror = () => {
      this.swarm.debugError("Peer data channel failed");
      this.close();
    };
    this.channel.onmessage = ({ data }) => this.receive(data);
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === "failed" || this.pc.connectionState === "closed") this.close();
    };
    this.pc.onicecandidate = ({ candidate }) => {
      if (!candidate || this.closed) return;
      if (this.sentDescription) this.signal({ type: "ice", candidate: candidate.toJSON() });
      else this.candidates.push(candidate.toJSON());
    };
  }

  // Counts in short steps, because the player's answers can't arrive while a loading game freezes the page.
  waitForSetup(attempt) {
    const started = performance.now();
    let left = attempt ? SETUP_MS : ANSWER_MS;
    const wait = () => {
      // Hidden tabs run timers once a second.
      const step = Math.min(left, document.hidden ? 1000 : 250);
      const due = performance.now() + step;
      this.setupTimeout = setTimeout(() => {
        const frozen = performance.now() - due > (document.hidden ? 1250 : 250);
        // The answers that waited still have to run, and the connection has to open after them.
        left = Math.max(left - step, frozen ? 500 : 0);
        if (left) return wait();
        this.swarm.debugError("Peer setup timed out");
        this.close();
        // After a longer freeze the other side had already given up, which says nothing about the network.
        if (attempt && performance.now() - started < ANSWER_MS) this.swarm.unreachable(this.id, attempt);
      }, step);
    };
    wait();
  }

  signal(signal) {
    return this.swarm.send({ t: "signal", to: this.id, signal });
  }

  sendDescription() {
    if (!this.signal(this.pc.localDescription.toJSON())) return this.close();
    this.sentDescription = true;
    for (const candidate of this.candidates.splice(0)) this.signal({ type: "ice", candidate });
  }

  async offer() {
    this.makingOffer = true;
    try {
      await this.pc.setLocalDescription();
      if (!this.closed && this.pc.localDescription?.type === "offer") this.sendDescription();
    } catch {
      this.close();
    } finally {
      this.makingOffer = false;
    }
  }

  receiveSignal(message) {
    this.signals = this.signals.then(async () => {
      if (this.closed) return;
      if (message.type === "ice") {
        if (!this.ignoredOffer) await this.pc.addIceCandidate(message.candidate);
        return;
      }
      // A stable ordering selects which side accepts a simultaneous offer and rolls its own back.
      const collision = message.type === "offer" && (this.makingOffer || this.pc.signalingState !== "stable");
      this.ignoredOffer = collision && this.swarm.id < this.id;
      if (this.ignoredOffer) return;
      await this.pc.setRemoteDescription(message);
      if (message.type === "offer") {
        this.sentDescription = false;
        await this.pc.setLocalDescription();
        if (!this.closed) this.sendDescription();
      }
    }).catch(() => this.close());
  }

  send(message) {
    if (this.channel.readyState !== "open") return false;
    try {
      this.channel.send(message instanceof ArrayBuffer ? message : JSON.stringify(message));
      return true;
    } catch {
      this.close();
      return false;
    }
  }

  receive(data) {
    this.lastUsed = performance.now();
    if (data instanceof ArrayBuffer) {
      if (data.byteLength < 8 || data.byteLength > CHUNK + 8) return this.close();
      const header = new DataView(data, 0, 8);
      const job = this.reads.get(header.getUint32(0));
      if (!job) return; // A canceled range can still have bytes in flight.
      const index = header.getUint32(4);
      const length = Math.min(CHUNK, job.size - index * CHUNK);
      if (index !== job.next || data.byteLength !== length + 8) return this.close();
      job.consume(new Uint8Array(data, 8), index * CHUNK);
      if (++job.next === job.end) job.done.resolve(true);
      return;
    }
    if (typeof data !== "string" || data.length > 1024) return this.close();
    const message = parse(data);
    if (!message || !Number.isInteger(message.id) || message.id < 1 || message.id > 0xffffffff) return;
    if (message.t === "get") this.swarm.upload(this, message);
    else if (message.t === "cancel") this.writes.get(message.id)?.abort();
    else if (message.t === "unavailable") this.reads.get(message.id)?.done.resolve(false);
  }

  async read(hash, size, range, consume, signal) {
    const id = this.swarm.nextRequest();
    const job = { size, next: range.start, end: range.end, consume, done: deferred() };
    this.reads.set(id, job);
    this.lastUsed = performance.now();
    try {
      if (this.send({ t: "get", id, hash, size, start: range.start, end: range.end })) {
        await until(job.done.promise, AbortSignal.any([signal, AbortSignal.timeout(2100)]));
      }
    } catch {
      // The range scheduler can give any remaining chunks to another peer.
    } finally {
      this.reads.delete(id);
      if (job.next < job.end) this.send({ t: "cancel", id });
    }
    return job.next;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.setupTimeout);
    this.swarm.peers.delete(this.id);
    this.open.resolve(false);
    for (const job of this.reads.values()) job.done.resolve(false);
    for (const controller of this.writes.values()) controller.abort();
    this.channel.close();
    this.pc.close();
  }
}

class Swarm {
  constructor(origin, signal) {
    this.signal = signal;
    this.peers = new Map();
    this.hashes = new Set();
    this.advertised = new Set();
    this.lookups = new Map();
    // Players who sent damaged files. Nothing connects to them, in either direction.
    this.quarantined = new Map();
    // Players who didn't answer. This page doesn't call them, but they can still call it.
    this.unanswered = new Map();
    this.reachable();
    this.request = 0;
    this.downloads = 0;
    this.downloadBytes = 0;
    // For each file on the way, how many bytes each player is expected to send.
    this.expected = new Set();
    this.receivedBytes = 0;
    this.sentBytes = 0;
    this.errors = [];
    this.uploads = 0;
    this.nextUploadAt = 0;
    this.seedFiles = new Map();
    this.ready = deferred();
    this.connection = navigator.connection;
    this.hiddenSince = document.hidden ? performance.now() : null;
    document.addEventListener("visibilitychange", () => {
      this.hiddenSince = document.hidden ? performance.now() : null;
      this.eligibilityChanged();
    }, { signal });
    this.connection?.addEventListener("change", () => this.eligibilityChanged(), { signal });
    this.eligibilityChanged();
    readIndex(store => store.getAllKeys(undefined, MAX_HASHES)).then(keys => {
      const recent = this.hashes;
      this.hashes = new Set();
      for (const hash of keys ?? []) if (typeof hash === "string" && HASH.test(hash)) this.addHash(hash);
      for (const hash of recent) this.addHash(hash);
      this.advertise();
    }).catch(() => {});
    const sweep = setInterval(() => {
      const now = performance.now();
      for (const peer of this.peers.values()) {
        if (!peer.reads.size && !peer.writes.size && now - peer.lastUsed > 60_000) peer.close();
      }
      for (const list of [this.quarantined, this.unanswered]) {
        for (const [id, expires] of list) if (now >= expires) list.delete(id);
      }
    }, 30_000);
    signal.addEventListener("abort", () => {
      clearInterval(sweep);
      clearTimeout(this.hiddenTimer);
      clearTimeout(this.inventoryTimer);
      for (const entry of this.seedFiles.values()) clearTimeout(entry.timer);
      this.seedFiles.clear();
      // Closing promptly lets a waiting tab take over without keeping this tab's connections.
      this.socket?.close();
      for (const peer of this.peers.values()) peer.close();
    }, { once: true });
    this.connect(origin).catch(() => {
      if (!signal.aborted) this.debugError("Could not start signaling");
    });
  }

  debugError(message) {
    this.errors.push({ time: Date.now(), message });
    if (this.errors.length > 8) this.errors.shift();
  }

  debugStatus() {
    const signaling = this.disabled ? "turned off by WebGFA"
      : ["connecting", "open", "closing", "closed"][this.socket?.readyState] ?? "starting";
    return {
      connected: !this.disabled && signaling === "open" && Boolean(this.id),
      disabled: Boolean(this.disabled),
      signaling,
      peers: this.peers.size,
      receivedBytes: this.receivedBytes,
      sentBytes: this.sentBytes,
      errors: this.errors.slice(),
    };
  }

  nextRequest() {
    this.request = this.request === 0xffffffff ? 1 : this.request + 1;
    return this.request;
  }

  async connect(origin) {
    let site = origin;
    let retry = 2000;
    let waiting = true; // this.ready hasn't been settled yet
    while (!this.signal.aborted) {
      let enabled = true;
      try {
        const response = await fetch(new URL("/api/p2p/config", origin), {
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(2000)]),
        });
        if (response.ok) {
          const config = await response.json();
          site = config.site || origin;
          enabled = config.enabled !== false;
        }
      } catch { /* Same-origin signaling still works if the config route is temporarily unavailable. */ }
      if (this.signal.aborted) return;
      this.disabled = !enabled;
      if (!enabled) {
        // Turned off on the admin page: hold no socket or peers, answer lookups at once, and look again later.
        this.ready.resolve(false);
        waiting = false;
        for (const peer of this.peers.values()) peer.close();
        await delay(DISABLED_RECHECK_MS * (1 + Math.random() * 0.25), this.signal);
        continue;
      }
      if (!waiting) this.ready = deferred();
      waiting = false;
      const url = new URL(SIGNAL_PATH, site);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = this.socket = new WebSocket(url);
      this.finds = { tokens: FIND_BURST, time: performance.now() };
      socket.onerror = () => this.debugError("Signaling socket failed");
      const opening = setTimeout(() => {
        if (!this.id) {
          this.debugError("Signaling handshake timed out");
          socket.close();
        }
      }, 4000);
      socket.onmessage = ({ data }) => this.receive(parse(data));
      await new Promise(resolve => socket.addEventListener("close", resolve, { once: true }));
      clearTimeout(opening);
      if (this.id) retry = 2000;
      this.id = null;
      this.ready.resolve(false);
      this.advertised.clear();
      for (const done of this.lookups.values()) done.resolve([]);
      for (const peer of this.peers.values()) peer.close();
      await delay(retry * (1 + Math.random() * 0.25), this.signal);
      retry = Math.min(retry * 2, 60_000);
    }
  }

  send(message) {
    if (this.socket?.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > 64 * 1024) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  receive(message) {
    if (!message) return;
    if (message.t === "hello") {
      this.id = message.id;
      this.reachable();
      this.advertise();
      this.ready.resolve(true);
    } else if (message.t === "found" && Array.isArray(message.peers)) {
      this.lookups.get(message.request)?.resolve(message.peers);
    } else if (message.t === "signal" && message.signal) {
      const peer = this.peers.get(message.from)
        ?? (message.signal.type === "offer" ? this.getPeer(message.from, null) : null);
      peer?.receiveSignal(message.signal);
    }
  }

  // Two downloads in a row that reach nobody, with no one else connected, point to this network. Files then go straight
  // to the CDN for a while. One download calls several players at once, so it counts once.
  unreachable(id, attempt) {
    block(this.unanswered, id);
    if (attempt.failed || [...this.peers.values()].some(peer => peer.channel.readyState === "open")) return;
    attempt.failed = true;
    if (++this.setupFailures >= 2) this.pausedUntil = performance.now() + QUARANTINE_MS;
  }

  reachable() {
    this.setupFailures = 0;
    this.pausedUntil = 0;
  }

  getPeer(id, attempt) {
    if (isBlocked(this.quarantined, id)) return null;
    const active = this.peers.get(id);
    if (active) return active;
    if (attempt && isBlocked(this.unanswered, id)) return null;
    if (this.peers.size >= MAX_PC) {
      const idle = [...this.peers.values()]
        .filter(peer => peer.channel.readyState === "open" && !peer.reads.size && !peer.writes.size)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!idle) return null;
      idle.close();
    }
    const peer = new Peer(this, id, attempt);
    this.peers.set(id, peer);
    if (attempt) void peer.offer();
    return peer;
  }

  takeFind() {
    const now = performance.now();
    this.finds.tokens = Math.min(FIND_BURST, this.finds.tokens + (now - this.finds.time) * FIND_RATE / 1000);
    this.finds.time = now;
    if (this.finds.tokens < 1) return false;
    this.finds.tokens--;
    return true;
  }

  async find(hash, signal) {
    if (!this.ready || !await until(this.ready.promise, signal)) return [];
    // Opening a game with many files asks for more than that. The rest come from the CDN at once.
    if (!this.takeFind()) return [];
    const request = this.nextRequest();
    const result = deferred();
    this.lookups.set(request, result);
    try {
      if (!this.send({ t: "find", request, hash })) return [];
      return await until(result.promise, signal);
    } finally {
      this.lookups.delete(request);
    }
  }

  /** What a player can still send in time, next to the files already on the way. */
  room(id) {
    let bytes = SENDER_BYTES;
    for (const shares of this.expected) bytes -= shares.get(id) ?? 0;
    return Math.max(0, bytes);
  }

  async download(hash, size, onStart) {
    if (this.disabled) return { ok: false, reason: "disabled" };
    if (performance.now() < this.pausedUntil) return { ok: false, reason: "no-peers" };
    if (size > MAX_SENDERS * SENDER_BYTES) return { ok: false, reason: "too-slow" };
    if (this.signal.aborted || this.downloads >= 4 || this.downloadBytes + size > MAX_DOWNLOAD_BYTES) {
      return { ok: false, reason: "busy" };
    }
    this.downloads++;
    this.downloadBytes += size;
    const controller = new AbortController();
    const signal = AbortSignal.any([this.signal, controller.signal]);
    let timer = setTimeout(() => controller.abort(), START_MS);
    const deadline = performance.now() + FINISH_MS;
    const complete = deferred();
    const contributors = new Set();
    let pending = deferred();
    let buffer;
    let received = 0;
    const attempt = { failed: false };
    const shares = new Map();
    const wake = () => {
      pending.resolve();
      pending = deferred();
    };
    try {
      const candidates = (await this.find(hash, signal))
        .filter(id => !isBlocked(this.quarantined, id) && !isBlocked(this.unanswered, id)).slice(0, MAX_SENDERS);
      if (!candidates.length) return { ok: false, reason: "no-peers" };
      // A file that can't arrive in time would only delay the CDN.
      const rooms = candidates.map(id => this.room(id));
      const total = rooms.reduce((sum, room) => sum + room, 0);
      if (size > total) return { ok: false, reason: "too-slow" };
      candidates.forEach((id, index) => shares.set(id, size * rooms[index] / total));
      this.expected.add(shares);
      const ranges = [];
      const chunks = Math.ceil(size / CHUNK);
      for (let start = 0; start < chunks; start += RANGE_CHUNKS) {
        ranges.push({ start, end: Math.min(start + RANGE_CHUNKS, chunks) });
      }
      const pull = async (id, priority) => {
        // Give the closest peer a head start. Longer files can use multiple open channels.
        await delay(priority * 185, signal);
        if (chunks <= RANGE_CHUNKS && received && !ranges.length) return;
        const peer = this.getPeer(id, attempt);
        if (!peer || !await until(peer.open.promise, signal)) return;
        while (!signal.aborted && received < size) {
          const range = ranges.shift();
          if (!range) {
            await until(pending.promise, signal);
            continue;
          }
          const next = await peer.read(hash, size, range, (bytes, offset) => {
            if (!buffer) {
              buffer = new Uint8Array(size);
              onStart();
            }
            buffer.set(bytes, offset);
            contributors.add(peer);
            received += bytes.length;
            this.receivedBytes += bytes.length;
            clearTimeout(timer);
            timer = setTimeout(() => controller.abort(), Math.min(IDLE_MS, Math.max(0, deadline - performance.now())));
            if (received === size) complete.resolve();
          }, signal);
          if (next < range.end) {
            ranges.unshift({ start: next, end: range.end });
            wake();
            return;
          }
        }
      };
      await until(Promise.race([
        complete.promise,
        Promise.allSettled(candidates.map(pull)),
      ]), signal);
      if (received !== size) return { ok: false, reason: "unavailable" };
      const digest = new Uint8Array(await until(crypto.subtle.digest("SHA-256", buffer), signal));
      const actual = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      if (actual !== hash) {
        this.debugError("Received file failed its integrity check");
        // A whole-file digest cannot identify the bad range. Drop every connection that supplied bytes.
        for (const peer of contributors) {
          block(this.quarantined, peer.id);
          peer.close();
        }
        return { ok: false, reason: "hash-mismatch" };
      }
      return { ok: true, body: buffer.buffer };
    } catch {
      if (!this.signal.aborted) this.debugError("Peer download timed out or failed");
      return { ok: false, reason: "timeout" };
    } finally {
      controller.abort();
      clearTimeout(timer);
      this.downloads--;
      this.downloadBytes -= size;
      this.expected.delete(shares);
    }
  }

  uploadsAllowed() {
    const net = this.connection;
    return !this.signal.aborted && !this.disabled && !net?.saveData && !net?.metered && net?.type !== "cellular"
      && (this.hiddenSince === null || performance.now() - this.hiddenSince < HIDDEN_MS);
  }

  eligibilityChanged() {
    clearTimeout(this.hiddenTimer);
    if (!this.uploadsAllowed()) {
      for (const peer of this.peers.values()) for (const controller of peer.writes.values()) controller.abort();
    } else if (this.hiddenSince !== null) {
      this.hiddenTimer = setTimeout(() => this.eligibilityChanged(), HIDDEN_MS - (performance.now() - this.hiddenSince));
    }
    this.advertise();
  }

  addHash(hash) {
    // Keep recent entries when the offline cache has more hashes than a peer may advertise.
    this.hashes.delete(hash);
    this.hashes.add(hash);
    if (this.hashes.size > MAX_HASHES) this.hashes.delete(this.hashes.keys().next().value);
  }

  have(hash) {
    this.addHash(hash);
    if (!this.inventoryTimer) {
      this.inventoryTimer = setTimeout(() => {
        this.inventoryTimer = null;
        this.advertise();
      }, 250);
    }
  }

  advertise() {
    if (!this.id) return;
    const eligible = this.uploadsAllowed();
    const remove = [...this.advertised].filter(hash => !eligible || !this.hashes.has(hash));
    const add = eligible ? [...this.hashes].filter(hash => !this.advertised.has(hash)) : [];
    // Send removals first so the server has room for all the additions.
    for (let i = 0; i < Math.max(remove.length, add.length); i += 128) {
      const drops = remove.slice(i, i + 128);
      const adds = add.slice(i, i + 128);
      if (!this.send({ t: "have", add: adds, remove: drops })) return;
      for (const hash of drops) this.advertised.delete(hash);
      for (const hash of adds) this.advertised.add(hash);
    }
  }

  seedFile(hash, size) {
    // Keep the cached Blob briefly so requests for consecutive ranges don't reread the full file.
    const key = hash + ":" + size;
    let file = this.seedFiles.get(key);
    if (file) {
      clearTimeout(file.timer);
      this.seedFiles.delete(key);
    } else {
      if (this.seedFiles.size >= MAX_UPLOADS) {
        const oldest = this.seedFiles.keys().next().value;
        clearTimeout(this.seedFiles.get(oldest).timer);
        this.seedFiles.delete(oldest);
      }
      file = { blob: this.readSeed(hash, size) };
    }
    file.timer = setTimeout(() => this.seedFiles.delete(key), FINISH_MS);
    this.seedFiles.set(key, file);
    return file.blob;
  }

  async readSeed(hash, size) {
    const entry = await readIndex(store => store.get(hash));
    if (entry && entry.size !== size) return null;
    const response = entry && typeof entry.url === "string" ? await caches.match(entry.url) : null;
    const blob = response?.ok && response.status !== 206 ? await response.blob() : null;
    if (blob?.size === size) return blob;
    this.hashes.delete(hash);
    this.advertise();
    return null;
  }

  async upload(peer, { id, hash, size, start, end }) {
    const unavailable = () => peer.send({ t: "unavailable", id });
    if (peer.writes.has(id)) return;
    if (!validFile(hash, size) || !this.advertised.has(hash) || !Number.isInteger(start)
      || !Number.isInteger(end) || start < 0 || end <= start || end - start > RANGE_CHUNKS
      || end > Math.ceil(size / CHUNK) || this.uploads >= MAX_UPLOADS || !this.uploadsAllowed()) {
      unavailable();
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    peer.writes.set(id, controller);
    this.uploads++;
    try {
      const blob = await until(this.seedFile(hash, size), signal);
      if (!blob) {
        unavailable();
        return;
      }
      for (let index = start; index < end; index++) {
        if (!this.uploadsAllowed() || signal.aborted) throw new Error("Upload paused");
        if (peer.channel.bufferedAmount > CHUNK * 4) {
          const drained = new Promise(resolve => {
            peer.channel.addEventListener("bufferedamountlow", resolve, { once: true, signal });
          });
          await until(drained, AbortSignal.any([signal, AbortSignal.timeout(IDLE_MS)]));
        }
        const chunk = new Uint8Array(await until(blob.slice(index * CHUNK, (index + 1) * CHUNK).arrayBuffer(), signal));
        const frame = new Uint8Array(8 + chunk.length);
        const header = new DataView(frame.buffer);
        header.setUint32(0, id);
        header.setUint32(4, index);
        frame.set(chunk, 8);
        const now = performance.now();
        // A hidden tab's timers only run once a second. Let it catch up on the second it missed, at the same average rate.
        const sendAt = Math.max(document.hidden ? now - 1000 : now, this.nextUploadAt);
        this.nextUploadAt = sendAt + frame.length * 1000 / UPLOAD_RATE;
        await delay(sendAt - now, signal);
        if (signal.aborted || !this.uploadsAllowed() || !peer.send(frame.buffer)) throw new Error("Upload stopped");
        this.sentBytes += chunk.length;
      }
    } catch {
      unavailable();
    } finally {
      controller.abort();
      peer.writes.delete(id);
      this.uploads--;
    }
  }
}

function start(worker) {
  const origin = new URL(import.meta.url).origin;
  const tab = navigator.locks && typeof BroadcastChannel === "function" && typeof RTCPeerConnection === "function"
    && crypto.subtle && typeof AbortSignal.any === "function" ? new BroadcastChannel(TAB_CHANNEL) : null;
  let swarm;
  (window.WebGFA ??= {}).p2pDebugStatus = () => swarm?.debugStatus() ?? {
    connected: false, signaling: tab ? "another tab can hold the connection" : "unavailable",
    peers: 0, receivedBytes: 0, sentBytes: 0, errors: [],
  };
  let page;
  const ready = () => worker.controller?.postMessage({ type: "webgfa-p2p-ready" });

  function elect() {
    if (!tab || page) return;
    page = new AbortController();
    const { signal } = page;
    // A waiting tab takes the lock as soon as the current tab closes or enters the back-forward cache.
    navigator.locks.request(TAB_CHANNEL, { signal }, async () => {
      if (signal.aborted) return;
      swarm = new Swarm(origin, signal);
      try {
        await until(new Promise(() => {}), signal);
      } catch {
        // Page is leaving.
      } finally {
        swarm = null;
      }
    }).catch(() => {});
  }

  if (tab) tab.onmessage = async ({ data }) => {
    if (!swarm || !data || !validFile(data.sha256, data.size)) return;
    if (data.type === "have") {
      swarm.have(data.sha256);
    } else if (data.type === "get" && typeof data.reply === "string" && /^[\w-]{36}$/.test(data.reply)) {
      const reply = new BroadcastChannel(TAB_CHANNEL + ":" + data.reply);
      try {
        const answer = await swarm.download(data.sha256, data.size, () => reply.postMessage({ started: true }));
        reply.postMessage(answer);
      } finally {
        reply.close();
      }
    }
  };

  function askLeader(sha256, size) {
    if (!tab) return { ok: false, reason: "unsupported" };
    if (swarm) return swarm.download(sha256, size, () => {});
    const id = crypto.randomUUID();
    const reply = new BroadcastChannel(TAB_CHANNEL + ":" + id);
    return new Promise(resolve => {
      const startedAt = performance.now();
      const finish = answer => {
        clearTimeout(timer);
        reply.close();
        resolve(answer);
      };
      const timeout = () => finish({ ok: false, reason: "timeout" });
      let timer = setTimeout(timeout, START_MS + 50);
      reply.onmessage = ({ data }) => {
        if (data.started) {
          clearTimeout(timer);
          timer = setTimeout(timeout, Math.max(0, FINISH_MS - (performance.now() - startedAt)));
        } else finish(data);
      };
      tab.postMessage({ type: "get", sha256, size, reply: id });
    });
  }

  worker.addEventListener("message", async event => {
    const message = event.data;
    if (!message) return;
    const { type, id, sha256, size } = message;
    if (type === "webgfa-p2p-have" && validFile(sha256, size)) {
      if (swarm) swarm.have(sha256);
      else tab?.postMessage({ type: "have", sha256, size });
    } else if (type === "webgfa-p2p-get" && event.ports[0]) {
      const port = event.ports[0];
      try {
        const answer = validFile(sha256, size)
          ? await askLeader(sha256, size) : { ok: false, reason: "unsupported-size" };
        port.postMessage({ id, ...answer }, answer.ok ? [answer.body] : []);
      } catch {
        port.postMessage({ id, ok: false, reason: "unavailable" });
      } finally {
        port.close();
      }
    }
  });
  worker.addEventListener("controllerchange", ready);
  addEventListener("pagehide", () => {
    page?.abort();
    page = null;
  });
  addEventListener("pageshow", event => {
    if (event.persisted) {
      elect();
      ready();
    }
  });
  elect();
  ready();
}

if (navigator.serviceWorker) start(navigator.serviceWorker);
