import type { Adapter } from "../types.js";
import { lsJson } from "../save-formats.js";

// Space Waves (/games/downloaded/117/) is a Unity WebGL build that saves through the CrazyGames SDK's local data
// module: localStorage "SDK_DATA_local" = {"data":{"USER_DATA":"<base64>"}}, where the base64 is a .NET
// BinaryFormatter (NRBF) dump of the game's `UserData+Data` class. The fields this board reads:
//   HighscoreEndless  Int32, best endless run in metres (what the game over screen calls "highscore")
//   Worlds            WorldData[3] (World 1, 2, 3), each with LevelProgress: float[] (0..1 per level, 1 = finished)
//   SpecialWorlds     WorldData[] for the gem-unlocked "Special" worlds, same shape
// Every classic level can be started from the menu (none are locked), so the furthest level anybody opened says
// nothing. The board ranks levels finished (progress 100%) instead. Lost runs keep their best percentage, which
// isn't counted. The save is in localStorage, so guests are recorded too.

// ---- A small reader for .NET BinaryFormatter (MS-NRBF) streams ----

type Value = unknown;
interface Ref { ref: number }
interface ClassInfo { name: string; members: string[]; types: number[]; extra: unknown[] }
export interface NrbfObject { $class: string; [member: string]: Value }

const MAX_ITEMS = 200_000;

class Nrbf {
  at = 0;
  view: DataView;
  objects = new Map<number, Value>();
  classes = new Map<number, ClassInfo>();
  root = 0;
  steps = 0;
  items = 0;
  bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8() { return this.view.getUint8(this.at++); }
  i32() { const v = this.view.getInt32(this.at, true); this.at += 4; return v; }
  /** Adds to the number of items read so far. The limit is for the whole save: a few bytes can claim many items. */
  spend(n: number) {
    this.items += n;
    if (n < 0 || this.items > MAX_ITEMS) throw new Error("too many items");
    return n;
  }
  count() { return this.spend(this.i32()); }
  string() {
    let length = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.u8();
      length |= (byte & 0x7f) << shift;
      if (!(byte & 0x80)) break;
    }
    if (length < 0 || this.at + length > this.bytes.length) throw new Error("bad string");
    const text = Buffer.from(this.bytes.subarray(this.at, this.at + length)).toString("utf8");
    this.at += length;
    return text;
  }

  primitive(type: number): Value {
    const v = this.view;
    const take = (size: number) => { const at = this.at; this.at += size; if (this.at > this.bytes.length) throw new Error("eof"); return at; };
    switch (type) {
      case 1: return v.getUint8(take(1)) !== 0;
      case 2: return v.getUint8(take(1));
      case 3: { const first = this.bytes[this.at]; const size = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4; return Buffer.from(this.bytes.subarray(take(size), this.at)).toString("utf8"); }
      case 5: case 18: return this.string();
      case 6: return v.getFloat64(take(8), true);
      case 7: return v.getInt16(take(2), true);
      case 8: return v.getInt32(take(4), true);
      case 9: case 12: case 13: return Number(v.getBigInt64(take(8), true));
      case 10: return v.getInt8(take(1));
      case 11: return v.getFloat32(take(4), true);
      case 14: return v.getUint16(take(2), true);
      case 15: return v.getUint32(take(4), true);
      case 16: return Number(v.getBigUint64(take(8), true));
      case 17: return null;
      default: throw new Error(`primitive type ${type}`);
    }
  }

  /** Reads one record. Returns the value, a { ref } for references, or a { nulls } marker for null runs. */
  record(): Value {
    if (++this.steps > MAX_ITEMS) throw new Error("too many records");
    const type = this.u8();
    switch (type) {
      case 0: this.root = this.i32(); this.at += 12; return this.record();
      case 12: this.i32(); this.string(); return this.record(); // BinaryLibrary, then the real record
      case 1: { // ClassWithId
        const id = this.i32();
        const info = this.classes.get(this.i32());
        if (!info) throw new Error("unknown class");
        return this.classValues(id, info);
      }
      case 2: case 3: case 4: case 5: { // (System)ClassWithMembers(AndTypes)
        const id = this.i32();
        const name = this.string();
        const members = Array.from({ length: this.count() }, () => this.string());
        const withTypes = type === 4 || type === 5;
        const types = withTypes ? members.map(() => this.u8()) : members.map(() => 2);
        const extra = withTypes ? types.map(t => this.typeExtra(t)) : members.map(() => null);
        if (type === 3 || type === 5) this.i32(); // library id
        const info = { name, members, types, extra };
        this.classes.set(id, info);
        return this.classValues(id, info);
      }
      case 6: { const id = this.i32(); const text = this.string(); this.objects.set(id, text); return text; }
      case 7: { // BinaryArray
        const id = this.i32();
        const arrayType = this.u8();
        const rank = this.i32();
        if (rank < 1 || rank > 8) throw new Error("bad rank");
        let length = 1;
        for (let i = 0; i < rank; i++) length *= this.count();
        if (arrayType >= 3) for (let i = 0; i < rank; i++) this.i32();
        this.spend(length);
        const itemType = this.u8();
        const extra = this.typeExtra(itemType);
        const items = itemType === 0 ? Array.from({ length }, () => this.primitive(extra as number)) : this.records(length);
        this.objects.set(id, items);
        return items;
      }
      case 8: return this.primitive(this.u8());
      case 9: return { ref: this.i32() } satisfies Ref;
      case 10: return null;
      case 13: return { nulls: this.u8() };
      case 14: return { nulls: this.count() };
      case 15: { const id = this.i32(); const length = this.count(); const prim = this.u8(); const items = Array.from({ length }, () => this.primitive(prim)); this.objects.set(id, items); return items; }
      case 16: case 17: { const id = this.i32(); const items = this.records(this.count()); this.objects.set(id, items); return items; }
      default: throw new Error(`record type ${type}`);
    }
  }

  typeExtra(type: number): unknown {
    if (type === 0 || type === 7) return this.u8();
    if (type === 3) return this.string();
    if (type === 4) { const name = this.string(); this.i32(); return name; }
    return null;
  }

  records(length: number): Value[] {
    const items: Value[] = [];
    while (items.length < length) {
      const item = this.record() as { nulls?: number } | null;
      if (item && typeof item === "object" && "nulls" in item && typeof item.nulls === "number") {
        for (let i = 0; i < item.nulls && items.length < length; i++) items.push(null);
      } else items.push(item);
    }
    return items;
  }

  classValues(id: number, info: ClassInfo): NrbfObject {
    const object: NrbfObject = { $class: info.name };
    this.objects.set(id, object);
    this.spend(info.members.length);
    info.members.forEach((member, i) => {
      object[member] = info.types[i] === 0 ? this.primitive(info.extra[i] as number) : this.record();
    });
    return object;
  }

  parse(): Value {
    while (this.at < this.bytes.length) {
      if (this.bytes[this.at] === 11) break; // MessageEnd
      this.record();
    }
    return this.objects.get(this.root);
  }

  /** Follows a { ref } to the object it names. */
  deref(value: Value): Value {
    if (value && typeof value === "object" && "ref" in value && typeof (value as Ref).ref === "number") return this.objects.get((value as Ref).ref);
    return value;
  }
}

/** Parses a BinaryFormatter stream. Returns the root object and a deref helper, or null if it doesn't parse. */
export function readNrbf(bytes: Uint8Array): { root: Value; deref: (value: Value) => Value } | null {
  try {
    const reader = new Nrbf(bytes);
    const root = reader.parse();
    return { root, deref: value => reader.deref(value) };
  } catch {
    return null;
  }
}

// ---- The adapter ----

const MAX_LEVELS = 200;

function readSave(storage: Record<string, unknown> | null) {
  const packed = (storage?.data as { USER_DATA?: unknown } | undefined)?.USER_DATA;
  if (typeof packed !== "string" || packed.length > 2_000_000) return null;
  const parsed = readNrbf(Buffer.from(packed, "base64"));
  const root = parsed?.root as NrbfObject | undefined;
  if (!parsed || !root || root.$class !== "UserData+Data") return null;
  const best = typeof root.HighscoreEndless === "number" && Number.isInteger(root.HighscoreEndless) ? root.HighscoreEndless : null;
  let finished = 0;
  let seen = false;
  // Worlds can point at the same list, so each list is only counted through once.
  const counts = new Map<unknown[], number>();
  for (const worlds of [root.Worlds, root.SpecialWorlds]) {
    const list = parsed.deref(worlds);
    if (!Array.isArray(list)) continue;
    for (const world of list) {
      const progress = parsed.deref((parsed.deref(world) as NrbfObject | null)?.LevelProgress);
      if (!Array.isArray(progress)) continue;
      seen = true;
      if (!counts.has(progress)) counts.set(progress, progress.filter(value => typeof value === "number" && value >= 0.999).length);
      finished += counts.get(progress)!;
    }
  }
  return { best, finished: seen ? finished : null };
}

const adapter: Adapter = {
  id: "space-waves",
  title: "Space Waves",
  games: [{ name: "Space Waves", version: "Space Waves" }],
  summary: "Fly the wave through spikes and saws. Ranked by classic levels finished and by the best endless run.",
  source: "save",
  primary: "levels",
  charts: ["levels", "endless"],
  saveKeys: ["SDK_DATA_local"],
  stats: [
    {
      id: "levels", label: "Levels finished", type: "level", sort: "desc", format: "int", keep: "max",
      description: "Classic levels finished at 100%, across every world (Special worlds included).",
      period: { agg: "delta" },
      bounds: { min: 0, max: MAX_LEVELS, integer: true, maxJump: 90 },
    },
    {
      id: "endless", label: "Best endless run", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Farthest distance in one endless run, in metres.",
      period: { agg: "max" },
      bounds: { min: 0, max: 100_000, integer: true, maxJump: 20_000 },
    },
  ],
  fromSave(data) {
    const save = readSave(lsJson<Record<string, unknown>>(data, "SDK_DATA_local"));
    if (!save) return null;
    const out: Record<string, number> = {};
    if (save.finished !== null && save.finished > 0) out.levels = save.finished;
    if (save.best !== null && save.best > 0) out.endless = save.best;
    return Object.keys(out).length ? out : null;
  },
};

export default adapter;
