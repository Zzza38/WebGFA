// Video through the Wisp relay (src/spotify-web.ts): the Netflix, Disney+ and Prime Video tools play their video
// through this server, so every byte comes down the owner's home connection and goes back up to the viewer. An HD
// stream is a few Mbps. This file measures that and, only if the owner turns them on, limits it.
//
// It only ever looks at streams to the video CDNs listed in spotify-web.ts (VIDEO_DOMAINS). Pages, logins, Spotify's
// audio and TikTok's videos are never counted, slowed or refused.
//
//   WEBGFA_VIDEO_MBPS_PER_USER=4   each user's video downloads are slowed to about 4 Mbps in total. The players then
//                                  pick a lower quality on their own. Off when unset.
//   WEBGFA_VIDEO_MAX_USERS=3       at most 3 users may stream video at once (a user counts while their video moved
//                                  in the last minute). A 4th user's video requests are refused, so their player shows
//                                  its own error. Off when unset.
//
// While the relay is busy, the server log gets one line a minute: everything the relay sent to browsers, how much of
// it was video, and each user's video share.
import net from "node:net";
import type { Duplex } from "node:stream";

const MBPS_PER_USER = Number(process.env.WEBGFA_VIDEO_MBPS_PER_USER) || 0;
const MAX_USERS = Math.floor(Number(process.env.WEBGFA_VIDEO_MAX_USERS)) || 0;
const ACTIVE_MS = 60_000;
const REPORT_MS = 60_000;
const CLOSE_MS = 10_000;
// How much may wait for a browser that is slower than the sites. Past this the relay stops reading from the sites, so
// a big download can't fill the memory here, and a small request doesn't wait behind all of it.
const MAX_WAITING_BYTES = 256 * 1024;

// Whole domains, or patterns for exact host shapes.
let videoDomains: (string | RegExp)[] = [];
function isVideoHost(host: string): boolean {
  host = host.toLowerCase().replace(/\.$/, "");
  return videoDomains.some(domain => typeof domain === "string"
    ? host === domain || host.endsWith("." + domain)
    : domain.test(host));
}

interface UserVideo { bytes: number; lastActive: number; tokens: number; refilled: number }
const usage = new Map<string, UserVideo>();
function userVideo(user: string): UserVideo {
  let entry = usage.get(user);
  if (!entry) {
    entry = { bytes: 0, lastActive: 0, tokens: 0, refilled: Date.now() };
    usage.set(user, entry);
  }
  return entry;
}
function activeUsers(now = Date.now()): string[] {
  return [...usage].filter(([, entry]) => now - entry.lastActive < ACTIVE_MS).map(([user]) => user);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// How long to hold back `bytes` that just arrived for this user. A token bucket holding two seconds of the rate, so
// short bursts pass and a long download settles at the rate. Shared by all of the user's video streams.
function delayFor(entry: UserVideo, bytes: number): number {
  if (!MBPS_PER_USER) return 0;
  const rate = MBPS_PER_USER * 125_000; // bytes per second
  const now = Date.now();
  entry.tokens = Math.min(rate * 2, entry.tokens + (now - entry.refilled) / 1000 * rate);
  entry.refilled = now;
  entry.tokens -= bytes;
  return entry.tokens < 0 ? Math.min(5000, -entry.tokens / rate * 1000) : 0;
}

// wisp-js makes one of these per stream (new TCPSocket(hostname, port)) and reads what the site sends with recv().
// The class is wisp-js's own NodeTCPSocket, which it doesn't export, so it's loaded from its file. If that ever
// fails, the relay runs exactly as before, just without these numbers.
type SocketClass = new (hostname: string, port: number) => {
  hostname: string; socket: net.Socket | null; paused: boolean;
  connect(ip?: string | null): Promise<void>; recv(): Promise<Buffer | null | undefined>;
  send(data: Uint8Array): Promise<void>; pause(): void; close(): Promise<void>;
  data_queue: { size: number; put_callbacks: unknown[]; close(): void };
};
let NodeTCPSocket: SocketClass | null = null;
try {
  const entry = import.meta.resolve("@mercuryworkshop/wisp-js/server");
  const netModule = await import(new URL("../server/net.mjs", entry).href);
  if (typeof netModule.NodeTCPSocket === "function") NodeTCPSocket = netModule.NodeTCPSocket;
} catch (error) {
  console.warn("[spotify-web] video usage counting is off:", error instanceof Error ? error.message : error);
}

function socketClassFor(user: string, browser: Duplex): SocketClass | null {
  const Base = NodeTCPSocket;
  if (!Base) return null;
  // Resolves when the browser has taken everything sent so far, or is gone. Shared by all of the connection's streams.
  let draining: Promise<void> | null = null;
  const drained = () => draining ??= new Promise<void>(resolve => {
    const done = () => {
      browser.off("drain", done).off("close", done);
      draining = null;
      resolve();
    };
    browser.on("drain", done).on("close", done);
  });
  return class extends Base {
    private video = isVideoHost(this.hostname);
    private cancelled = false;
    private ended = false;
    constructor(hostname: string, port: number) {
      super(hostname, port);
      // wisp-js empties the queue as soon as the site closes the connection. While the browser is slower than the
      // site, the end of the response is still in there, so recv() closes the queue once it's all read.
      const queue = this.data_queue;
      const close = queue.close.bind(queue);
      queue.close = () => {
        if (!this.cancelled && (queue.size || queue.put_callbacks.length)) this.ended = true;
        else close();
      };
    }
    async connect(ip?: string | null) {
      if (this.video && MAX_USERS) {
        const active = activeUsers();
        if (!active.includes(user) && active.length >= MAX_USERS) {
          throw new Error(`video refused: ${active.length} users already streaming`);
        }
        // Count the user as streaming from their first request, so several new viewers can't all slip in at once.
        userVideo(user).lastActive = Date.now();
      }
      return super.connect(ip);
    }
    async recv() {
      const data = await super.recv();
      if (this.ended) this.data_queue.close();
      if (!data) return data;
      let wait = 0;
      if (this.video) {
        const entry = userVideo(user);
        entry.bytes += data.length;
        entry.lastActive = Date.now();
        wait = delayFor(entry, data.length);
      }
      const behind = () => browser.writableLength > MAX_WAITING_BYTES && !browser.destroyed;
      if (wait > 0 || behind()) {
        // Stop reading from the site meanwhile, so the hold-up reaches the site as TCP backpressure instead of
        // piling up in memory here.
        this.socket?.pause();
        if (wait > 0) await sleep(wait);
        while (behind()) await drained();
        if (!this.paused) this.socket?.resume();
      }
      return this.cancelled ? undefined : data;
    }
    // The site can be gone while the end of its response is still on the way to the browser. wisp-js would fail on
    // the missing socket and drop the stream.
    async send(data: Uint8Array) {
      if (this.socket) await super.send(data);
    }
    // The browser can close a stream while the relay is still passing on what the site sent. wisp-js's close() lets
    // go of the socket, its pause() then fails on null, and a socket that was already paused stayed open for good.
    pause() {
      if (this.socket) super.pause();
    }
    async close() {
      const socket = this.socket;
      // What the site already sent has nowhere to go now.
      this.cancelled = true;
      this.data_queue.close();
      await super.close();
      if (!socket) return;
      // Whatever the browser already sent still goes out first, unless the site stops taking it.
      if (socket.writableFinished) return void socket.destroy();
      const timer = setTimeout(() => socket.destroy(), CLOSE_MS).unref();
      socket.once("finish", () => socket.destroy());
      socket.once("close", () => clearTimeout(timer));
    }
  };
}

// Options for wisp's routeRequest() for one user's relay connection. `browser` is the connection's own socket.
export function videoRelayOptions(user: string, browser: Duplex): Record<string, unknown> {
  const TCPSocket = socketClassFor(user, browser);
  return TCPSocket ? { TCPSocket } : {};
}

// Every relay connection's browser-side socket, to total what the relay sends out (pages, audio, video, all of it).
interface Tracked { socket: Duplex & { bytesWritten?: number }; counted: number }
const tracked = new Set<Tracked>();
let closedBytes = 0;
export function trackRelaySocket(socket: Duplex) {
  const entry: Tracked = { socket, counted: 0 };
  tracked.add(entry);
  socket.once("close", () => {
    closedBytes += (entry.socket.bytesWritten ?? 0) - entry.counted;
    tracked.delete(entry);
  });
}

const mbps = (bytes: number) => (bytes * 8 / REPORT_MS / 1000).toFixed(1);

function report() {
  const now = Date.now();
  let all = closedBytes;
  closedBytes = 0;
  for (const entry of tracked) {
    const written = entry.socket.bytesWritten ?? 0;
    all += written - entry.counted;
    entry.counted = written;
  }
  const lines: string[] = [];
  let total = 0;
  for (const [user, entry] of usage) {
    if (entry.bytes > 0) {
      total += entry.bytes;
      lines.push(`${user} ${mbps(entry.bytes)}`);
    }
    entry.bytes = 0;
    if (now - entry.lastActive > ACTIVE_MS * 10) usage.delete(user);
  }
  if (all < 1_000_000 && !total) return;
  console.log(`[spotify-web] relay, last minute: ${mbps(all)} Mbps average to browsers, ${mbps(total)} Mbps of it video`
    + (lines.length ? ` (video Mbps per user: ${lines.join(", ")})` : ""));
}

export function startVideoRelay(domains: (string | RegExp)[]) {
  videoDomains = domains;
  setInterval(report, REPORT_MS).unref();
  if (MBPS_PER_USER) console.log(`[spotify-web] video limited to about ${MBPS_PER_USER} Mbps per user`);
  if (MAX_USERS) console.log(`[spotify-web] video limited to ${MAX_USERS} users at once`);
}
