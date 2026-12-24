// Small readers for the save formats games use, so an adapter only has to say which value it wants.
//
//   ls(data, key) / lsNumber / lsJson     plain localStorage values
//   idbRecords(data, db?, store?)         decoded IndexedDB records (save sync stores them encoded)
//   idbfsFiles(data)                      Emscripten/Unity IDBFS files: path -> bytes
//   unityPlayerPrefs(data)                Unity WebGL PlayerPrefs (IDBFS ".../PlayerPrefs"): key -> number | string
//   ruffleSharedObjects(data, name?)      Flash SharedObjects that Ruffle keeps in localStorage, parsed from AMF
//   ruffleNumbers(data, name)             a SharedObject's numeric fields, highest across hosts
//   readSol(bytes)                        one .sol file (AMF0 or AMF3) -> { name, data }
//   bigLog10(value)                       log10 of a huge number given as number, string ("1.5e1000") or bigint
//   num(value)                            a finite number from a number or numeric string, else null
import type { SaveData } from "../../static/assets/js/save-units.js";

// ---------- Plain values ----------

export function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === "bigint") return Number(value);
  return null;
}

export function ls(data: SaveData, key: string): string | undefined {
  return Object.hasOwn(data.localStorage, key) ? data.localStorage[key] : undefined;
}

export function lsNumber(data: SaveData, key: string): number | null {
  return num(ls(data, key));
}

export function lsJson<T = unknown>(data: SaveData, key: string): T | null {
  const text = ls(data, key);
  if (text === undefined) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** localStorage entries whose key matches, e.g. per-level keys. */
export function lsMatching(data: SaveData, pattern: RegExp): [string, string][] {
  return Object.entries(data.localStorage).filter(([key]) => pattern.test(key));
}

/**
 * log10 of a number that may be too big for a double. Accepts 1.5e300, "1.5e1000", "15000", 10n ** 400n,
 * and the { mantissa, exponent } shape some clicker games use. Returns null for zero, negatives or junk.
 */
export function bigLog10(value: unknown): number | null {
  if (typeof value === "bigint") {
    if (value <= 0n) return null;
    const text = value.toString();
    return Math.log10(Number(text.slice(0, 16))) + text.length - Math.min(16, text.length);
  }
  if (typeof value === "number") return value > 0 && Number.isFinite(value) ? Math.log10(value) : null;
  if (value && typeof value === "object") {
    const { mantissa, exponent } = value as { mantissa?: unknown; exponent?: unknown };
    const m = num(mantissa);
    const e = num(exponent);
    return m !== null && e !== null && m > 0 ? Math.log10(m) + e : null;
  }
  if (typeof value !== "string") return null;
  const match = /^\s*\+?(\d+(?:\.\d*)?|\.\d+)(?:e\+?(-?\d+))?\s*$/i.exec(value);
  if (!match) return null;
  const digits = match[1];
  const exponent = Number(match[2] ?? 0);
  const [whole, fraction = ""] = digits.split(".");
  const trimmed = whole.replace(/^0+/, "");
  if (trimmed) {
    const lead = Number(`${trimmed.slice(0, 15)}.${trimmed.slice(15, 30)}${fraction.slice(0, 5)}`);
    return lead > 0 ? Math.log10(lead) + Math.max(0, trimmed.length - 15) + exponent : null;
  }
  const small = Number(`0.${fraction}`);
  return small > 0 ? Math.log10(small) + exponent : null;
}

// ---------- IndexedDB (as save sync stores it) ----------

const views: Record<string, new (buffer: ArrayBuffer, offset?: number, length?: number) => ArrayBufferView> = {
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
  Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView,
} as never;

/** Turns save sync's encoded IndexedDB value ({ root, nodes }) back into plain JS (typed arrays included). */
export function decodeIdbValue(input: unknown): unknown {
  const encoded = input as { root: unknown; nodes: unknown[] };
  if (!encoded || !Array.isArray(encoded.nodes)) return undefined;
  const done = new Map<number, unknown>();
  const decode = (entry: unknown): unknown => {
    if (entry === null || typeof entry === "string" || typeof entry === "boolean" || typeof entry === "number") return entry;
    if (!Array.isArray(entry)) return undefined;
    const [type, value] = entry;
    if (type === "undefined") return undefined;
    if (type === "bigint") return String(value).length <= 10_000 ? BigInt(value) : undefined; // millions of digits take seconds
    if (type === "number") return Number(value);
    if (type !== "ref" || !Number.isInteger(value)) return undefined;
    if (done.has(value)) return done.get(value);
    const node = encoded.nodes[value] as unknown[];
    if (!Array.isArray(node)) return undefined;
    const [kind, first, second, third, fourth] = node as [string, unknown, unknown, unknown, unknown];
    let result: unknown;
    switch (kind) {
      case "object":
      case "array": {
        // A list's length comes from the save, and a made-up one would reserve memory for it. The items alone set it here.
        const target: Record<string, unknown> = kind === "array" ? [] as never : {};
        done.set(value, target);
        for (const [key, item] of (kind === "array" ? second : first) as [string, unknown][]) {
          if (kind !== "array" || key !== "length") target[key] = decode(item);
        }
        return target;
      }
      case "map": {
        const target = new Map();
        done.set(value, target);
        for (const [key, item] of first as [unknown, unknown][]) target.set(decode(key), decode(item));
        return target;
      }
      case "set": {
        const target = new Set();
        done.set(value, target);
        for (const item of first as unknown[]) target.add(decode(item));
        return target;
      }
      case "date": {
        const time = decode(first);
        result = new Date(typeof time === "number" ? time : NaN);
        break;
      }
      case "regexp": result = new RegExp(String(first), String(second)); break;
      case "buffer": result = toArrayBuffer(Buffer.from(String(first), "base64")); break;
      case "view": {
        const View = views[String(first)];
        const buffer = decode(second);
        result = View && buffer instanceof ArrayBuffer ? new View(buffer, third as number, fourth as number) : undefined;
        break;
      }
      case "blob":
      case "file": result = new Uint8Array(Buffer.from(String(first), "base64")); break;
      default: result = undefined;
    }
    done.set(value, result);
    return result;
  };
  return decode(encoded.root);
}

function toArrayBuffer(bytes: Buffer): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export interface IdbRecord { db: string; store: string; key: unknown; value: unknown }

/** Decoded IndexedDB records, optionally only from one database and store (names or patterns). */
export function idbRecords(data: SaveData, database?: string | RegExp, store?: string | RegExp): IdbRecord[] {
  const matches = (name: string, want?: string | RegExp) => want === undefined || (typeof want === "string" ? name === want : want.test(name));
  const out: IdbRecord[] = [];
  for (const db of data.databases) {
    if (!matches(db.name, database)) continue;
    for (const s of db.stores) {
      if (!matches(s.name, store)) continue;
      for (const record of s.records) out.push({ db: db.name, store: s.name, key: decodeIdbValue(record.key), value: decodeIdbValue(record.value) });
    }
  }
  return out;
}

function bytesOf(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

/** Emscripten IDBFS files (Unity, Godot, ...): full path -> { bytes, timestamp }. Folders are left out. */
export function idbfsFiles(data: SaveData): Map<string, { bytes: Uint8Array; timestamp: number }> {
  const files = new Map<string, { bytes: Uint8Array; timestamp: number }>();
  for (const record of idbRecords(data, undefined, "FILE_DATA")) {
    const value = record.value as { contents?: unknown; timestamp?: unknown } | null;
    const bytes = bytesOf(value?.contents);
    if (typeof record.key !== "string" || !bytes) continue;
    const timestamp = value?.timestamp instanceof Date ? value.timestamp.getTime() : num(value?.timestamp) ?? 0;
    files.set(record.key, { bytes, timestamp });
  }
  return files;
}

/** Parses one Unity WebGL PlayerPrefs file. Strings are URL-decoded the way Unity writes them. */
export function parsePlayerPrefs(bytes: Uint8Array): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (start: number, length: number) => Buffer.from(bytes.subarray(start, start + length)).toString("utf8");
  if (bytes.length < 16 || text(0, 8) !== "UnityPrf") return out;
  let at = 16;
  const length = () => {
    let size = bytes[at++];
    if (size === 0x80) { size = view.getUint32(at, true); at += 4; }
    return size;
  };
  try {
    while (at < bytes.length) {
      const keyLength = length();
      const key = text(at, keyLength);
      at += keyLength;
      const type = bytes[at];
      let value: number | string;
      if (type === 0xfe) { value = view.getInt32(at + 1, true); at += 5; }
      else if (type === 0xfd) { value = view.getFloat32(at + 1, true); at += 5; }
      else {
        const size = length();
        value = text(at, size);
        at += size;
      }
      let name = key;
      try { name = decodeURIComponent(key); } catch { /* keep as written */ }
      if (typeof value === "string") {
        try { value = decodeURIComponent(value); } catch { /* keep as written */ }
      }
      out[name] = value;
    }
  } catch {
    // A truncated file: keep what was read.
  }
  return out;
}

/** Unity PlayerPrefs from every IDBFS PlayerPrefs file in the save (newest file wins on clashes). */
export function unityPlayerPrefs(data: SaveData): Record<string, number | string> {
  const files = [...idbfsFiles(data)].filter(([path]) => /\/PlayerPrefs$/.test(path)).sort((a, b) => a[1].timestamp - b[1].timestamp);
  return Object.assign({}, ...files.map(([, file]) => parsePlayerPrefs(file.bytes)));
}

// ---------- Flash SharedObjects (Ruffle) ----------

class Reader {
  at = 0;
  view: DataView;
  strings: string[] = [];
  objects: unknown[] = [];
  traits: { name: string; dynamic: boolean; externalizable: boolean; props: string[] }[] = [];
  amf0Refs: unknown[] = [];
  bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  // Throws at the end like the DataView reads do. Otherwise a short file could claim millions of empty properties.
  u8() {
    if (this.at >= this.bytes.length) throw new RangeError("The file ended early");
    return this.bytes[this.at++];
  }
  u16() { const v = this.view.getUint16(this.at); this.at += 2; return v; }
  u32() { const v = this.view.getUint32(this.at); this.at += 4; return v; }
  f64() { const v = this.view.getFloat64(this.at); this.at += 8; return v; }
  utf8(length: number) { const v = Buffer.from(this.bytes.subarray(this.at, this.at + length)).toString("utf8"); this.at += length; return v; }
  u29() {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const byte = this.u8();
      if (i === 3) return (value << 8) | byte;
      value = (value << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) return value;
    }
    return value;
  }

  amf0(): unknown {
    const type = this.u8();
    switch (type) {
      case 0: return this.f64();
      case 1: return this.u8() !== 0;
      case 2: return this.utf8(this.u16());
      case 3: case 8: case 16: {
        if (type === 16) this.utf8(this.u16());
        if (type === 8) this.u32();
        const object: Record<string, unknown> = {};
        this.amf0Refs.push(object);
        for (;;) {
          const key = this.utf8(this.u16());
          if (!key && this.bytes[this.at] === 9) { this.at++; return object; }
          object[key] = this.amf0();
        }
      }
      case 5: return null;
      case 6: return undefined;
      case 7: return this.amf0Refs[this.u16()];
      case 10: {
        const count = this.u32();
        const list: unknown[] = [];
        this.amf0Refs.push(list);
        for (let i = 0; i < count; i++) list.push(this.amf0());
        return list;
      }
      case 11: { const time = this.f64(); this.u16(); return new Date(time); }
      case 12: case 15: return this.utf8(this.u32());
      case 17: return this.amf3();
      default: throw new Error(`AMF0 type ${type}`);
    }
  }

  string3(): string {
    const header = this.u29();
    if (!(header & 1)) return this.strings[header >> 1] ?? "";
    const value = this.utf8(header >> 1);
    if (value) this.strings.push(value);
    return value;
  }

  amf3(): unknown {
    const type = this.u8();
    switch (type) {
      case 0: return undefined;
      case 1: return null;
      case 2: return false;
      case 3: return true;
      case 4: { const v = this.u29(); return v & 0x10000000 ? v - 0x20000000 : v; }
      case 5: return this.f64();
      case 6: return this.string3();
      case 7: case 11: {
        const header = this.u29();
        if (!(header & 1)) return this.objects[header >> 1];
        const value = this.utf8(header >> 1);
        this.objects.push(value);
        return value;
      }
      case 8: {
        const header = this.u29();
        if (!(header & 1)) return this.objects[header >> 1];
        const value = new Date(this.f64());
        this.objects.push(value);
        return value;
      }
      case 9: {
        const header = this.u29();
        if (!(header & 1)) return this.objects[header >> 1];
        const dense = header >> 1;
        const result: Record<string, unknown> = {};
        this.objects.push(result);
        for (let key = this.string3(); key; key = this.string3()) result[key] = this.amf3();
        const list: unknown[] = [];
        for (let i = 0; i < dense; i++) list.push(this.amf3());
        delete result.length; // copying a made-up one over would reserve that much memory
        return Object.keys(result).length ? Object.assign(list, result) : list;
      }
      case 10: {
        const header = this.u29();
        if (!(header & 1)) return this.objects[header >> 1];
        let traits;
        if (!(header & 2)) traits = this.traits[header >> 2];
        else {
          traits = { name: "", externalizable: Boolean(header & 4), dynamic: Boolean(header & 8), props: [] as string[] };
          traits.name = this.string3();
          for (let i = 0; i < header >> 4; i++) traits.props.push(this.string3());
          this.traits.push(traits);
        }
        const object: Record<string, unknown> = {};
        this.objects.push(object);
        if (traits?.externalizable) throw new Error(`Externalizable class ${traits.name}`);
        for (const prop of traits?.props ?? []) object[prop] = this.amf3();
        if (traits?.dynamic) for (let key = this.string3(); key; key = this.string3()) object[key] = this.amf3();
        return object;
      }
      case 12: {
        const header = this.u29();
        if (!(header & 1)) return this.objects[header >> 1];
        const value = this.bytes.slice(this.at, this.at + (header >> 1));
        this.at += header >> 1;
        this.objects.push(value);
        return value;
      }
      case 13: case 14: case 15: case 16: {
        const header = this.u29();
        if (!(header & 1)) return this.objects[header >> 1];
        const count = header >> 1;
        this.u8(); // fixed-length flag
        if (type === 16) this.string3();
        const list: unknown[] = [];
        this.objects.push(list);
        for (let i = 0; i < count; i++) {
          if (type === 13) { list.push(this.view.getInt32(this.at)); this.at += 4; }
          else if (type === 14) list.push(this.u32());
          else if (type === 15) list.push(this.f64());
          else list.push(this.amf3());
        }
        return list;
      }
      case 17: {
        const header = this.u29();
        if (!(header & 1)) return this.objects[header >> 1];
        this.u8(); // weak keys
        const map = new Map<unknown, unknown>();
        this.objects.push(map);
        for (let i = 0; i < header >> 1; i++) map.set(this.amf3(), this.amf3());
        return map;
      }
      default: throw new Error(`AMF3 type ${type}`);
    }
  }
}

/** Reads a Flash .sol file. Returns what it could read if the file ends early or has a type it doesn't know. */
export function readSol(bytes: Uint8Array): { name: string; data: Record<string, unknown> } {
  const reader = new Reader(bytes);
  const data: Record<string, unknown> = {};
  let name = "";
  try {
    reader.u16(); // 0x00BF
    reader.u32(); // length
    if (reader.utf8(4) !== "TCSO") return { name, data };
    reader.at += 6;
    name = reader.utf8(reader.u16());
    const version = reader.u32();
    while (reader.at < bytes.length) {
      const key = version === 3 ? reader.string3() : reader.utf8(reader.u16());
      data[key] = version === 3 ? reader.amf3() : reader.amf0();
      reader.u8(); // trailing 0
    }
  } catch {
    // Keep whatever was read before the problem.
  }
  return { name, data };
}

export interface SharedObject { key: string; host: string; path: string; name: string; data: Record<string, unknown> }

/**
 * Flash SharedObjects that Ruffle saved. Ruffle uses the localStorage key "<host>/<swf path>/<name>" and stores
 * the .sol file in base64. The host differs between webgfa itself and the S3 launcher, so match on `name`
 * (the SharedObject's own name, e.g. "guest_BTD5") or a pattern over the whole key.
 */
export function ruffleSharedObjects(data: SaveData, name?: string | RegExp): SharedObject[] {
  const out: SharedObject[] = [];
  for (const [key, value] of Object.entries(data.localStorage)) {
    const slash = key.indexOf("/");
    if (slash < 1 || !/^[A-Za-z0-9+/=]{12,}$/.test(value.slice(0, 64))) continue;
    const soName = key.slice(key.lastIndexOf("/") + 1);
    if (name !== undefined && (typeof name === "string" ? soName !== name : !name.test(key))) continue;
    let bytes: Uint8Array;
    try { bytes = new Uint8Array(Buffer.from(value, "base64")); } catch { continue; }
    if (bytes.length < 16 || Buffer.from(bytes.subarray(6, 10)).toString("latin1") !== "TCSO") continue;
    const sol = readSol(bytes);
    out.push({ key, host: key.slice(0, slash), path: key.slice(slash, key.lastIndexOf("/")), name: soName, data: sol.data });
  }
  return out;
}

/**
 * The numeric fields of a Flash SharedObject, or null if the save has none. A player can have the same
 * SharedObject under two hosts (webgfa itself and the S3 launcher): each field then takes the higher value.
 */
export function ruffleNumbers(data: SaveData, name: string | RegExp): Record<string, number> | null {
  const found = ruffleSharedObjects(data, name);
  if (!found.length) return null;
  const merged: Record<string, number> = {};
  for (const so of found) {
    for (const [field, raw] of Object.entries(so.data)) {
      const value = num(raw);
      if (value !== null) merged[field] = Math.max(merged[field] ?? -Infinity, value);
    }
  }
  return merged;
}
