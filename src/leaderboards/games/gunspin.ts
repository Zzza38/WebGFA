import type { Adapter } from "../types.js";
import { idbfsFiles } from "../save-formats.js";

// Gunspin (Unity WebGL) saves one IDBFS file, ".../gunspingwebgl.dat": a .NET BinaryFormatter dump of its GameData
// class. Its plain fields come first, in this order: _currentLevel (int), _musicOn, _soundOn (bool), _coins (int),
// _best (float, metres), _mundo, _nArma (int), _vibrate (bool), then four arrays of gun upgrades and prices.
// _best is the best distance, the number the game shows next to the trophy ("8m"). IndexedDB only, so guests
// can't be recorded.

/**
 * The primitive fields of the first class record in a BinaryFormatter stream, up to the first non-primitive
 * field (GameData puts all of them first). Returns null if the bytes aren't a BinaryFormatter class record.
 */
export function binaryFormatterFields(bytes: Uint8Array): Record<string, number | boolean> | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const int = () => { const v = view.getInt32(at, true); at += 4; return v; };
  const lps = () => {
    let length = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = bytes[at++];
      length |= (byte & 0x7f) << shift;
      if (!(byte & 0x80)) break;
    }
    // A made-up length can be negative, which would step backwards and read the same record forever.
    if (length < 0 || at + length > bytes.length) throw new Error("bad string");
    const value = Buffer.from(bytes.subarray(at, at + length)).toString("utf8");
    at += length;
    return value;
  };
  try {
    if (bytes[at++] !== 0x00) return null; // SerializationHeader
    at += 16;
    while (bytes[at] === 0x0c) { at++; int(); lps(); } // BinaryLibrary
    if (bytes[at++] !== 0x05) return null; // ClassWithMembersAndTypes
    int();
    lps();
    const count = int();
    if (count < 1 || count > 200) return null;
    const names = Array.from({ length: count }, lps);
    const kinds = Array.from({ length: count }, () => bytes[at++]);
    const primitive: (number | null)[] = kinds.map(kind => {
      if (kind === 0 || kind === 7) return bytes[at++]; // Primitive / PrimitiveArray: the primitive type
      if (kind === 3) { lps(); return null; } // SystemClass: class name
      if (kind === 4) { lps(); int(); return null; } // Class: class name + library id
      return null;
    });
    int(); // library id
    const out: Record<string, number | boolean> = {};
    for (let i = 0; i < count; i++) {
      if (kinds[i] !== 0) break;
      switch (primitive[i]) {
        case 1: out[names[i]] = bytes[at++] !== 0; break; // Boolean
        case 2: case 10: out[names[i]] = bytes[at++]; break; // Byte, SByte
        case 6: out[names[i]] = view.getFloat64(at, true); at += 8; break; // Double
        case 7: out[names[i]] = view.getInt16(at, true); at += 2; break; // Int16
        case 8: out[names[i]] = int(); break; // Int32
        case 9: out[names[i]] = Number(view.getBigInt64(at, true)); at += 8; break; // Int64
        case 11: out[names[i]] = view.getFloat32(at, true); at += 4; break; // Single
        case 14: out[names[i]] = view.getUint16(at, true); at += 2; break; // UInt16
        case 15: out[names[i]] = view.getUint32(at, true); at += 4; break; // UInt32
        default: return out; // a type this reader doesn't size: stop here
      }
    }
    return out;
  } catch {
    return null;
  }
}

const adapter: Adapter = {
  id: "gunspin",
  title: "Gunspin",
  games: [{ name: "Gunspin" }],
  summary: "Fire the gun, ride the recoil. Ranked by the best distance.",
  source: "save",
  primary: "best",
  charts: ["best"],
  stats: [
    {
      id: "best", label: "Best distance", type: "score", sort: "desc", format: "int", keep: "max",
      description: "Furthest distance in one run, in metres.",
      period: { agg: "max" },
      bounds: { min: 1, max: 200_000, integer: true, maxJump: 50_000 },
    },
  ],
  fromSave(data) {
    let best: number | null = null;
    for (const [path, file] of idbfsFiles(data)) {
      if (!/\/gunspingwebgl\.dat$/.test(path)) continue;
      const value = binaryFormatterFields(file.bytes)?._best;
      if (typeof value === "number" && Number.isFinite(value) && value >= 1) best = Math.max(best ?? 0, Math.floor(value));
    }
    return best === null ? null : { best };
  },
};

export default adapter;
