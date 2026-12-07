const STATS_WINDOW_MS = 3000;
const SEED_RETRY_MS = 2000;
const STOP_GRACE_MS = 3000;
const FEN_MS = 200;
export class SelfplayPool {
    opts;
    keyBlob;
    netEnc;
    slots = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    listeners = new Map();
    duty;
    paused = false;
    watched = 0;
    games = 0;
    positions = 0;
    samples = [];
    created = performance.now();
    exhausted = false;
    exhaustedNotified = false;
    seedRetry = null;
    statsTimer;
    disposed = false;
    lastFenAt = 0;
    pendingFen = null;
    fenTimer = null;
    constructor(o) {
        this.opts = o;
        this.keyBlob = o.keyBlob;
        this.netEnc = o.netEnc;
        this.duty = clampDuty(o.duty ?? 1);
        this.statsTimer = setInterval(() => this.emitStats(), 1000);
    }
    on(event, fn) {
        let set = this.listeners.get(event);
        if (!set)
            this.listeners.set(event, (set = new Set()));
        set.add(fn);
        return () => { set.delete(fn); };
    }
    off(event, fn) {
        this.listeners.get(event)?.delete(fn);
    }
    /** Number of workers, live. Extra workers abandon their current game (its seed is not reused). */
    setWorkers(n) {
        if (this.disposed)
            return;
        const max = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
        n = Math.max(0, Math.min(max, Math.floor(n)));
        while (this.slots.length < n)
            this.slots.push(this.spawn(this.slots.length));
        while (this.slots.length > n)
            this.retire(this.slots.pop());
        // Keep a board on screen when the watched worker was removed.
        if (n > 0 && this.watched >= n)
            this.watch(n - 1);
    }
    get workers() { return this.slots.length; }
    /** Fraction of time each worker computes, 0.05..1; it sleeps step_ms*(1-d)/d between plies. */
    setDuty(d) {
        this.duty = clampDuty(d);
        this.broadcast({ type: 'duty', duty: this.duty });
    }
    pause() { this.paused = true; this.broadcast({ type: 'pause' }); }
    resume() { this.paused = false; this.broadcast({ type: 'resume' }); }
    /** Which worker streams its board (~5 Hz) as 'fen' events. */
    watch(workerIndex) {
        const prev = this.slots[this.watched];
        this.watched = workerIndex;
        if (prev && prev !== this.slots[workerIndex])
            this.send(prev, { type: 'watch', on: false });
        const cur = this.slots[workerIndex];
        if (cur)
            this.send(cur, { type: 'watch', on: true });
    }
    /** Call after a new seed range is available (new session); idle workers ask nextSeed() again. */
    seedsAvailable() {
        this.exhausted = false;
        this.feedSeeds();
    }
    /** New session key (and optionally a new net.enc); workers whose net load failed are restarted. */
    setKey(keyBlob, netEnc) {
        this.keyBlob = keyBlob;
        if (netEnc)
            this.netEnc = netEnc;
        this.slots.forEach((s, i) => { if (s.failed)
            this.slots[i] = this.spawn(i); });
    }
    /** RKG1 weights (scrambled layout + Q + M) for the WebGPU runner, from a one-shot worker. */
    gpuExport() {
        return new Promise((resolve, reject) => {
            const w = new Worker(this.opts.workerUrl ?? '/engine/selfplay-worker.js', { type: 'module', name: 'gpu-export' });
            const timer = setTimeout(() => { w.terminate(); reject(new Error('GPU weight export timed out')); }, 30_000);
            const done = () => { clearTimeout(timer); w.terminate(); };
            w.onmessage = (ev) => {
                const m = ev.data;
                if (m.type === 'gpu-export') {
                    done();
                    resolve(m.bytes);
                }
                else if (m.type === 'error') {
                    done();
                    reject(Object.assign(new Error(m.message), { code: m.code }));
                }
            };
            w.onerror = (ev) => { ev.preventDefault(); done(); reject(new Error(ev.message || 'GPU export worker failed')); };
            w.postMessage({
                type: 'init', module: this.opts.module, netEnc: this.netEnc, keyBlob: this.keyBlob, nodes: this.opts.nodes,
                duty: 1, paused: true, watched: false, exportOnly: true,
            });
        });
    }
    dispose() {
        this.disposed = true;
        clearInterval(this.statsTimer);
        if (this.seedRetry)
            clearTimeout(this.seedRetry);
        if (this.fenTimer)
            clearTimeout(this.fenTimer);
        for (const s of this.slots)
            s.worker.terminate();
        this.slots = [];
        this.listeners.clear();
    }
    emit(event, ...args) {
        this.listeners.get(event)?.forEach((fn) => { try {
            fn(...args);
        }
        catch (e) {
            console.error(e);
        } });
    }
    send(s, m) { if (!s.failed)
        s.worker.postMessage(m); }
    broadcast(m) { for (const s of this.slots)
        this.send(s, m); }
    spawn(index) {
        const worker = new Worker(this.opts.workerUrl ?? '/engine/selfplay-worker.js', { type: 'module', name: `selfplay-${index}` });
        const slot = { worker, ready: false, waitingSeed: false, failed: false, retired: false };
        worker.onmessage = (ev) => this.handle(slot, ev.data);
        worker.onerror = (ev) => {
            ev.preventDefault();
            this.fail(slot, new Error(`self-play worker failed to start: ${ev.message || 'script error'}`));
        };
        worker.onmessageerror = () => this.emit('error', new Error('self-play worker message could not be deserialised'));
        worker.postMessage({
            type: 'init', module: this.opts.module, netEnc: this.netEnc, keyBlob: this.keyBlob, nodes: this.opts.nodes,
            duty: this.duty, paused: this.paused, watched: index === this.watched,
        });
        return slot;
    }
    retire(s) {
        s.retired = true;
        s.waitingSeed = false;
        if (s.failed)
            return;
        s.worker.postMessage({ type: 'stop' });
        setTimeout(() => s.worker.terminate(), STOP_GRACE_MS);
    }
    fail(s, e) {
        if (s.failed)
            return;
        s.failed = true;
        s.worker.terminate();
        if (!s.retired)
            this.emit('error', e);
    }
    handle(s, m) {
        const index = this.slots.indexOf(s);
        switch (m.type) {
            case 'ready':
                s.ready = true;
                this.emit('ready', index, m.initMs);
                break;
            case 'need-seed':
                if (!s.retired) {
                    s.waitingSeed = true;
                    this.feedSeeds();
                }
                break;
            case 'game':
                this.games++;
                this.positions += m.rec.positions;
                this.emit('game', m.rec);
                break;
            case 'skipped':
                this.emit('skipped', index);
                break;
            case 'fen':
                if (index >= 0 && index === this.watched)
                    this.queueFen(index, m.fen, m.lastMove);
                break;
            case 'stats':
                if (m.nodes || m.positions)
                    this.samples.push({ t: performance.now(), nodes: m.nodes, pos: m.positions });
                break;
            case 'error': {
                const e = Object.assign(new Error(m.message), { code: m.code });
                if (m.fatal)
                    this.fail(s, e);
                else
                    this.emit('error', e);
                break;
            }
            case 'stopped':
                s.worker.terminate();
                break;
        }
    }
    // At most one 'fen' event per FEN_MS; the newest board wins.
    queueFen(w, fen, lastMove) {
        this.pendingFen = { w, fen, lastMove };
        if (this.fenTimer)
            return;
        const wait = Math.max(0, this.lastFenAt + FEN_MS - performance.now());
        this.fenTimer = setTimeout(() => {
            this.fenTimer = null;
            const f = this.pendingFen;
            this.pendingFen = null;
            if (!f || this.disposed || f.w !== this.watched)
                return;
            this.lastFenAt = performance.now();
            this.emit('fen', f.w, f.fen, f.lastMove);
        }, wait);
    }
    feedSeeds() {
        if (this.disposed)
            return;
        for (const s of this.slots) {
            if (!s.waitingSeed || s.failed || s.retired)
                continue;
            if (this.exhausted)
                break;
            let seed;
            try {
                seed = this.opts.nextSeed();
            }
            catch (e) {
                this.emit('error', e);
                seed = null;
            }
            if (seed !== null && !(Number.isSafeInteger(seed) && seed >= 0)) {
                this.emit('error', new Error(`nextSeed() returned an invalid seed: ${seed}`));
                seed = null;
            }
            if (seed === null) {
                this.exhausted = true;
                if (!this.exhaustedNotified) {
                    this.exhaustedNotified = true;
                    this.emit('seeds-exhausted');
                }
                break;
            }
            this.exhaustedNotified = false;
            s.waitingSeed = false;
            s.worker.postMessage({ type: 'seed', seed });
        }
        // Retry periodically while any worker still waits.
        if (this.slots.some((s) => s.waitingSeed && !s.failed) && !this.seedRetry) {
            this.seedRetry = setTimeout(() => { this.seedRetry = null; this.exhausted = false; this.feedSeeds(); }, SEED_RETRY_MS);
        }
    }
    emitStats() {
        const now = performance.now();
        while (this.samples.length && now - this.samples[0].t > STATS_WINDOW_MS)
            this.samples.shift();
        const span = Math.max(1000, Math.min(STATS_WINDOW_MS, now - this.created)) / 1000;
        let nodes = 0, pos = 0;
        for (const x of this.samples) {
            nodes += x.nodes;
            pos += x.pos;
        }
        const active = this.paused ? 0 : this.slots.filter((s) => s.ready && !s.waitingSeed && !s.failed && !s.retired).length;
        this.emit('stats', {
            nodesPerSec: Math.round(nodes / span),
            posPerSec: Math.round((pos / span) * 10) / 10,
            active,
            games: this.games,
            positions: this.positions,
        });
    }
}
function clampDuty(d) {
    return Math.min(1, Math.max(0.05, Number.isFinite(d) ? d : 1));
}
