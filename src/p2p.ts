import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP, SocketAddress } from "node:net";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { WebSocket, WebSocketServer } from "ws";
import { LAUNCHER_ORIGIN } from "./launcher.js";
import { p2pDisabled } from "./p2p-switch.js";

export const SIGNAL_PATH = "/api/p2p/signal";
const MAX_PEERS = 256;
const MAX_PEERS_PER_IP = 64;
const MAX_HASHES = 1024;
const MAX_DIFF = 128;
const MAX_MESSAGE = 32 * 1024;
const MAX_INTRODUCTIONS = 64;
const INTRODUCTION_MS = 20_000;
const HASH = /^[A-Za-z0-9_-]{43}$/;

interface Bucket {
  tokens: number;
  time: number;
}

interface Introduction {
  expires: number;
  offered: boolean;
}

interface Peer {
  id: string;
  ip: string;
  subnet: string | undefined;
  socket: WebSocket;
  hashes: Set<string>;
  introductions: Map<string, Introduction>;
  requests: Bucket;
  signals: Bucket;
  lastSuggested: number;
  pong: boolean;
}

function canonicalIp(value: string | undefined): string | undefined {
  if (!value) return;
  if (isIP(value) === 4) return value;
  if (isIP(value) !== 6) return;
  const address = new SocketAddress({ address: value, family: "ipv6" }).address;
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

export function clientIp(req: IncomingMessage): string {
  const remote = canonicalIp(req.socket.remoteAddress) ?? "unknown";
  if (remote !== "::1" && !remote.startsWith("127.")) return remote;
  const cf = req.headers["cf-connecting-ip"];
  const forwarded = req.headers["x-forwarded-for"];
  // The closest trusted proxy appends its client to the right of any preexisting X-Forwarded-For.
  return canonicalIp(typeof cf === "string" ? cf.trim() : undefined)
    ?? canonicalIp(typeof forwarded === "string" ? forwarded.split(",").at(-1)?.trim() : undefined)
    ?? remote;
}

export function allowedOrigin(req: IncomingMessage): boolean {
  if (req.headers.origin === LAUNCHER_ORIGIN) return true;
  if (!req.headers.origin || !req.headers.host) return false;
  try {
    const origin = new URL(req.headers.origin);
    return (origin.protocol === "https:" || origin.protocol === "http:") && origin.host === req.headers.host;
  } catch {
    return false;
  }
}

function refuse(socket: Duplex, status: string) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function take(bucket: Bucket, rate: number, burst: number): boolean {
  const now = Date.now();
  bucket.tokens = Math.min(burst, bucket.tokens + Math.max(0, now - bucket.time) * rate / 1000);
  bucket.time = now;
  if (bucket.tokens < 1) return false;
  bucket.tokens--;
  return true;
}

function send(peer: Peer, message: object) {
  if (peer.socket.readyState !== WebSocket.OPEN) return;
  if (peer.socket.bufferedAmount > MAX_MESSAGE * 4) {
    peer.socket.terminate();
    return;
  }
  peer.socket.send(JSON.stringify(message));
}

function hashList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_DIFF
    && value.every(hash => typeof hash === "string" && HASH.test(hash));
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Rebuild the signal with only the fields WebRTC needs. The socket never relays cookies or arbitrary message fields.
function signal(value: unknown) {
  if (!object(value)) return;
  if (value.type === "offer" || value.type === "answer") {
    if (typeof value.sdp === "string" && value.sdp.length <= 24 * 1024) {
      return { type: value.type, sdp: value.sdp };
    }
    return;
  }
  if (value.type !== "ice" || !object(value.candidate)) return;
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value.candidate;
  if (typeof candidate !== "string" || candidate.length > 2048) return;
  if (sdpMid != null && (typeof sdpMid !== "string" || sdpMid.length > 64)) return;
  if (sdpMLineIndex != null && (typeof sdpMLineIndex !== "number" || !Number.isInteger(sdpMLineIndex)
    || sdpMLineIndex < 0 || sdpMLineIndex > 255)) return;
  if (sdpMid == null && sdpMLineIndex == null) return;
  if (usernameFragment != null && (typeof usernameFragment !== "string" || usernameFragment.length > 256)) return;
  return { type: "ice", candidate: { candidate, sdpMid, sdpMLineIndex, usernameFragment } };
}

export function registerP2P(app: FastifyInstance, moduleUrl: () => string) {
  // Wisp also uses ws on a path-specific upgrade listener on Fastify's HTTP server.
  const server = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: MAX_MESSAGE });
  const peers = new Map<string, Peer>();
  const inventory = new Map<string, Set<Peer>>();
  let suggestion = 0;

  // The launcher worker can fetch this route, but the socket must reach the site directly.
  app.get("/api/p2p/config", async (req, reply) => {
    const site = req.headers.origin === LAUNCHER_ORIGIN && req.headers.host ? `https://${req.headers.host}` : null;
    // Pages read "enabled" before opening the socket, and look again every few minutes while it is off.
    return reply.header("Cache-Control", "private, no-store").header("Vary", "Origin").send({ site, enabled: !p2pDisabled() });
  });
  // Chrome doesn't always give an about:blank document a service worker client.
  // The popup keeps this same-origin frame alive while the visible game frame navigates.
  app.get("/api/p2p/client", async (_, reply) => reply
    .header("Cache-Control", "private, no-store")
    .type("text/html; charset=utf-8")
    .send(`<!doctype html><script type="module" src="${moduleUrl()}"></script>`));

  function forget(peer: Peer, hash: string) {
    if (!peer.hashes.delete(hash)) return;
    const seeders = inventory.get(hash);
    seeders?.delete(peer);
    if (!seeders?.size) inventory.delete(hash);
  }

  function update(peer: Peer, add: string[], remove: string[]) {
    for (const hash of remove) forget(peer, hash);
    for (const hash of add) {
      if (peer.hashes.size >= MAX_HASHES) break;
      if (peer.hashes.has(hash)) continue;
      peer.hashes.add(hash);
      let seeders = inventory.get(hash);
      if (!seeders) inventory.set(hash, seeders = new Set());
      seeders.add(peer);
    }
  }

  function find(peer: Peer, hash: string, request: number) {
    const rank = (other: Peer) => other.ip === peer.ip ? 0 : peer.subnet && other.subnet === peer.subnet ? 1 : 2;
    const available = [...(inventory.get(hash) ?? [])]
      .filter(other => other !== peer && other.socket.readyState === WebSocket.OPEN)
      .sort((a, b) => rank(a) - rank(b) || a.lastSuggested - b.lastSuggested);
    const candidates = available.slice(0, 4);
    // A school network can isolate classmates. Leave one slot for an outside peer if there is one.
    const outside = available.find(other => rank(other) === 2);
    if (outside && rank(candidates[3] ?? outside) < 2) candidates[3] = outside;
    const now = Date.now();
    for (const other of candidates) {
      other.lastSuggested = ++suggestion;
      const previous = peer.introductions.get(other.id);
      peer.introductions.delete(other.id);
      if (peer.introductions.size >= MAX_INTRODUCTIONS) {
        const oldest = peer.introductions.keys().next().value;
        if (oldest !== undefined) peer.introductions.delete(oldest);
      }
      peer.introductions.set(other.id, {
        expires: now + INTRODUCTION_MS,
        offered: Boolean(previous?.offered && previous.expires > now),
      });
    }
    send(peer, { t: "found", request, peers: candidates.map(other => other.id) });
  }

  function relay(peer: Peer, target: string, value: unknown) {
    const other = peers.get(target);
    if (!other || other === peer) return;
    const message = signal(value);
    if (!message) return;
    const now = Date.now();
    const outgoing = peer.introductions.get(target);
    const incoming = other.introductions.get(peer.id);
    const canOffer = outgoing && outgoing.expires > now;
    const wasOffered = incoming?.offered && incoming.expires > now;
    if (message.type === "offer" && !canOffer) return;
    if (message.type === "answer" && !wasOffered) return;
    if (message.type === "ice" && !wasOffered && !(canOffer && outgoing.offered)) return;
    if (!take(other.signals, 32, 64)) return;
    if (message.type === "offer" && outgoing) outgoing.offered = true;
    send(other, { t: "signal", from: peer.id, signal: message });
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (req.url?.split("?")[0] !== SIGNAL_PATH) return;
    if (!allowedOrigin(req)) return refuse(socket, "403 Forbidden");
    if (p2pDisabled()) return refuse(socket, "503 Service Unavailable");
    const ip = clientIp(req);
    let count = 0;
    for (const peer of peers.values()) if (peer.ip === ip) count++;
    if (count >= MAX_PEERS_PER_IP || peers.size >= MAX_PEERS) return refuse(socket, "429 Too Many Requests");

    server.handleUpgrade(req, socket, head, ws => {
      const now = Date.now();
      const peer: Peer = {
        id: randomUUID(), ip, subnet: isIP(ip) === 4 ? ip.slice(0, ip.lastIndexOf(".")) : undefined, socket: ws,
        hashes: new Set(), introductions: new Map(), requests: { tokens: 64, time: now },
        signals: { tokens: 64, time: now }, lastSuggested: 0, pong: true,
      };
      peers.set(peer.id, peer);
      ws.once("close", () => {
        peers.delete(peer.id);
        for (const hash of peer.hashes) forget(peer, hash);
      });
      ws.on("error", () => ws.terminate());
      ws.on("pong", () => { peer.pong = true; });
      ws.on("message", (data, binary) => {
        if (!take(peer.requests, 24, 64)) return ws.close(1008, "Rate limit");
        if (binary) return ws.close(1003, "Expected text");
        let message: unknown;
        try { message = JSON.parse(data.toString()); } catch { return ws.close(1007, "Invalid JSON"); }
        if (!object(message)) return;
        if (message.t === "have" && hashList(message.add) && hashList(message.remove)) {
          update(peer, message.add, message.remove);
        } else if (message.t === "find" && typeof message.hash === "string" && HASH.test(message.hash)
          && typeof message.request === "number" && Number.isSafeInteger(message.request)) {
          find(peer, message.hash, message.request);
        } else if (message.t === "signal" && typeof message.to === "string" && message.to.length === 36) {
          relay(peer, message.to, message.signal);
        }
      });
      send(peer, { t: "hello", id: peer.id });
    });
  }

  app.server.on("upgrade", upgrade);
  // Native pings also work in background tabs, where JS timers can run once a minute.
  const heartbeat = setInterval(() => {
    // Turned off while browsers were connected: drop them. Each one closes its peer connections with its socket.
    const off = p2pDisabled();
    for (const peer of peers.values()) {
      if (off || !peer.pong) {
        peer.socket.terminate();
        continue;
      }
      peer.pong = false;
      peer.socket.ping();
      const now = Date.now();
      for (const [id, entry] of peer.introductions) if (entry.expires <= now) peer.introductions.delete(id);
    }
  }, 30_000).unref();
  // onClose waits for every open socket, so with a browser connected it would only run once the shutdown gave up.
  app.addHook("preClose", async () => {
    clearInterval(heartbeat);
    app.server.off("upgrade", upgrade);
    for (const peer of peers.values()) peer.socket.terminate();
    server.close();
  });
}
