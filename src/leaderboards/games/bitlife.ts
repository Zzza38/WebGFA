import type { Adapter } from "../types.js";
import { idbfsFiles, num, parsePlayerPrefs } from "../save-formats.js";

// BitLife (Unity WebGL) keeps two things in IDBFS:
//   .../PlayerPrefs        LivesStarted and LivesCompleted (int), next to Unity's own keys
//   .../gamedatainfo1-0    the life in progress, MessagePack: { Hero: { Age, Alive, ... }, Finances: { BankBalance } }
// Only the current life is kept: no graveyard, no ribbons, no net worth (assets aren't totalled anywhere). So the
// board ranks lives finished, and the oldest age and biggest bank balance seen in any synced save (kept as bests,
// because a new life starts both over). IndexedDB only, so guests can't be recorded.

/** A small MessagePack reader: maps, arrays, strings, numbers, booleans, nil (binary and ext are skipped). */
export function unpackMsgpack(bytes: Uint8Array): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  let items = 0;
  const text = (length: number) => { const v = Buffer.from(bytes.subarray(at, at + length)).toString("utf8"); at += length; return v; };
  const list = (count: number) => { const out: unknown[] = []; for (let i = 0; i < count; i++) out.push(read()); return out; };
  const map = (count: number) => {
    const out: Record<string, unknown> = {};
    for (let i = 0; i < count; i++) { const key = String(read()); out[key] = read(); }
    return out;
  };
  const skip = (length: number) => { at += length; return undefined; };
  function read(): unknown {
    const type = bytes[at++];
    if (type === undefined) throw new Error("MessagePack ended early");
    if (++items > 1_000_000) throw new Error("MessagePack holds too much");
    if (type <= 0x7f) return type;
    if (type <= 0x8f) return map(type & 0x0f);
    if (type <= 0x9f) return list(type & 0x0f);
    if (type <= 0xbf) return text(type & 0x1f);
    if (type >= 0xe0) return type - 0x100;
    switch (type) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return skip(bytes[at++]);
      case 0xc5: { const n = view.getUint16(at); at += 2; return skip(n); }
      case 0xc6: { const n = view.getUint32(at); at += 4; return skip(n); }
      case 0xc7: { const n = bytes[at]; at += 2; return skip(n); }
      case 0xc8: { const n = view.getUint16(at); at += 3; return skip(n); }
      case 0xc9: { const n = view.getUint32(at); at += 5; return skip(n); }
      case 0xca: { const v = view.getFloat32(at); at += 4; return v; }
      case 0xcb: { const v = view.getFloat64(at); at += 8; return v; }
      case 0xcc: return bytes[at++];
      case 0xcd: { const v = view.getUint16(at); at += 2; return v; }
      case 0xce: { const v = view.getUint32(at); at += 4; return v; }
      case 0xcf: { const v = Number(view.getBigUint64(at)); at += 8; return v; }
      case 0xd0: { const v = view.getInt8(at); at += 1; return v; }
      case 0xd1: { const v = view.getInt16(at); at += 2; return v; }
      case 0xd2: { const v = view.getInt32(at); at += 4; return v; }
      case 0xd3: { const v = Number(view.getBigInt64(at)); at += 8; return v; }
      case 0xd4: return skip(2);
      case 0xd5: return skip(3);
      case 0xd6: return skip(5);
      case 0xd7: return skip(9);
      case 0xd8: return skip(17);
      case 0xd9: return text(bytes[at++]);
      case 0xda: { const n = view.getUint16(at); at += 2; return text(n); }
      case 0xdb: { const n = view.getUint32(at); at += 4; return text(n); }
      case 0xdc: { const n = view.getUint16(at); at += 2; return list(n); }
      case 0xdd: { const n = view.getUint32(at); at += 4; return list(n); }
      case 0xde: { const n = view.getUint16(at); at += 2; return map(n); }
      case 0xdf: { const n = view.getUint32(at); at += 4; return map(n); }
      default: throw new Error(`MessagePack type 0x${type.toString(16)}`);
    }
  }
  return read();
}

const adapter: Adapter = {
  id: "bitlife",
  title: "BitLife",
  games: [{ name: "Bitlife" }],
  summary: "Live a life, one year at a time. Ranked by lives finished, oldest age and the biggest bank balance.",
  source: "save",
  primary: "lives",
  charts: ["lives", "age", "money"],
  stats: [
    {
      id: "lives", label: "Lives lived", type: "count", sort: "desc", format: "int", keep: "max",
      description: "Lives played to the end.",
      period: { agg: "max" },
      bounds: { min: 0, max: 50_000, integer: true, maxJump: 40 },
    },
    {
      id: "age", label: "Oldest age", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Oldest a character has been, in years.",
      period: { agg: "max" },
      bounds: { min: 0, max: 140, integer: true },
    },
    {
      id: "money", label: "Bank balance", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Most money a character has had in the bank, in dollars.",
      period: { agg: "max" },
      bounds: { min: 1, max: 1e12, integer: true, maxJump: 5e9 },
    },
  ],
  fromSave(data) {
    const files = [...idbfsFiles(data)].sort((a, b) => a[1].timestamp - b[1].timestamp);
    const out: Record<string, number> = {};
    for (const [path, file] of files) {
      if (!/\/PlayerPrefs$/.test(path)) continue;
      const prefs = parsePlayerPrefs(file.bytes);
      if (!("LivesStarted" in prefs)) continue;
      const lives = num(prefs.LivesCompleted);
      if (lives !== null && lives >= 0) out.lives = Math.max(out.lives ?? 0, lives);
    }
    const life = files.filter(([path]) => /\/gamedatainfo\d+-\d+$/.test(path)).pop();
    if (life) {
      try {
        const save = unpackMsgpack(life[1].bytes) as { Hero?: { Age?: unknown }; Finances?: { BankBalance?: unknown } };
        const age = num(save?.Hero?.Age);
        if (age !== null && age >= 0) out.age = Math.floor(age);
        const money = num(save?.Finances?.BankBalance);
        if (money !== null && money >= 1) out.money = Math.floor(money);
      } catch { /* a save cut off mid-write: skip the life */ }
    }
    return Object.keys(out).length ? out : null;
  },
};

export default adapter;
