import zlib from "node:zlib";
import { db } from "../../database.js";
import type { Adapter, Dim, Reading } from "../types.js";
import type { SaveData } from "../../../static/assets/js/save-units.js";
import { num, ruffleSharedObjects } from "../save-formats.js";

// Bloons Tower Defense 2 to 5, one board each. They all run in Ruffle, which keeps Flash SharedObjects in
// localStorage under "<host>/<swf path>/<name>". What each one saves (from the decompiled SWFs and real saves):
//
//   BTD1  saves nothing at all, so it has no board.
//   BTD2  SO "bloonstd2": bronze / silver / gold = "yes" once round 50 is beaten on easy / medium / hard.
//         One track. No best round is kept.
//   BTD3  SO "btd3": bronze<N> / silver<N> / gold<N> = "yes" for beating round 50 on track N (1 to 4 here;
//         the rest are links to ninjakiwi.com).
//   BTD4  SO "btd4": bronze<N> / silver<N> / gold<N> = "yes" for beating track N on easy (50 rounds),
//         medium (60) or hard (75). Plus savedGame = [round, money, track, difficulty, lives, towers, mode,
//         doubleCash] from the Save Game button, the only round-so-far any of them keeps.
//   BTD5  SO "guest_BTD5": ud.data is base64 zlib of an AMF3 string holding the profile as JSON.
//         profile.trackMedals.data = [{ track, mode, coop, reverse }], one per track and mode beaten
//         (mode 0 easy = 50 rounds, 1 medium = 65, 2 hard = 85). Mid-game saves need a Ninja Kiwi login,
//         which can't happen here, so medals are all there is.
//
// So "Highest round" is the last round of a win wherever that's all the game kept, and the saved round of a
// BTD4 game in progress. The Flash copy (Bloons TD N) and the weblfg copy (Bloons Tower Defense N) load the
// same SWF, so they share one save and one version label: one board, no version filter.

type Difficulty = "Easy" | "Medium" | "Hard";
const MEDALS: [string, Difficulty][] = [["bronze", "Easy"], ["silver", "Medium"], ["gold", "Hard"]];
const DIFFICULTY: Dim[] = [{ id: "difficulty", label: "Difficulty", order: ["Easy", "Medium", "Hard"] }];
const BTD4_ROUNDS: Record<Difficulty, number> = { Easy: 50, Medium: 60, Hard: 75 };
const BTD5_MODES: [Difficulty, number][] = [["Easy", 50], ["Medium", 65], ["Hard", 85]];

// BTD4's own track ids (getTrackName in the SWF), by track number.
const BTD4_TRACKS: Record<number, string> = {
  1: "Tap", 2: "Road", 3: "Stream", 4: "Power Pool", 5: "Daisy", 6: "Ant Hill", 7: "Clifftop", 8: "Grasslands",
  9: "Space Age", 10: "Railway", 11: "Interdimensional", 12: "World", 13: "High Tech", 14: "DNA", 15: "Lollipop",
  16: "Fireworks",
};

// BTD5 track ids and the names the game shows (levels/levelDefs/*Def.as).
const BTD5_TRACKS: Record<string, string> = {
  "3TimesAround": "3 Times Around", AlpineLake: "Alpine Lake", Archipelago: "Archipelago", BattleKnot: "Battle Knot",
  BloonCircles: "Bloon Circles", Bloontonium: "Bloontonium Lab", BrickWall: "Brick Wall", Candyland: "Candyland",
  Canyon: "Death Valley", Castle: "Castle", CountryRoad: "Country Road", CryptKeeper: "Crypt Keeper",
  Dockside: "Dockside", Dollar: "Cash Money", DownTheDrain: "Down The Drain", DragStrip: "Drag Strip",
  DuneSea: "Dune Sea", ExpressShipping: "Express Shipping", Fireworks: "Fireworks", GreatSwitch: "Switch",
  HauntedSwamp: "Haunted Swamp", HillGiant: "Hill Giant", IceFlow: "Ice Flow", Jungle: "Jungle",
  LavaFields: "Lava Fields", LightningScar: "Lightning Scar", Lobby: "Lobby", MainStreet: "Main Street", Maze: "Maze",
  MOABDesert: "MOAB Desert", MonkeyLane: "Monkey Lane", MountMagma: "Mount Magma", OnTheClock: "Clock",
  Park: "Park Path", ProtectMonkeyVillage: "Protect Monkey Village", PumpkinPatch: "Pumpkin Patch",
  Pyramids: "Pyramids", Rink: "The Rink", RinkRevenge: "Rink Revenge", Riverbed: "Downstream",
  RiverRapids: "River Rapids", Runway: "Runway", SantasWorkshop: "North Pole", ScorchedEarth: "Scorched Earth",
  SixFeet: "Six Feet", SkullPeak: "Skull Peak", Slalom: "Slalom", SnakeRiver: "Snake River", Snowflake: "Snowflake",
  SnowyBackyard: "Snowy Backyard", SpaceTruckin: "Space Truckin'", Spider: "Spider Map", SpookyCastle: "Spooky Castle",
  SprintTrack: "Sprint Track", TarPits: "Tar Pits", TheEye: "The Eye", TheGreatDivide: "The Great Divide",
  TreeTops: "Tree Tops", Tunnels: "Tunnels", WaterHazard: "Water Hazard", ZFactor: "Z Factor",
};

const won = (value: unknown) => value === "yes" || value === true;
const reading = (round: number, difficulty: Difficulty, map?: string): Reading =>
  ({ stat: "round", value: round, cat: map ? { map, difficulty } : { difficulty } });

/** Medal keys like bronze3 / silver3 / gold3 (or bronze / silver / gold for BTD2's single track). */
function medalReadings(so: Record<string, unknown>, tracks: (number | "")[], trackName: (track: number | "") => string | undefined,
  rounds: (difficulty: Difficulty) => number): Reading[] {
  const out: Reading[] = [];
  for (const track of tracks) {
    for (const [medal, difficulty] of MEDALS) {
      if (won(so[medal + track])) out.push(reading(rounds(difficulty), difficulty, trackName(track)));
    }
  }
  return out;
}

function btd4SavedGame(so: Record<string, unknown>): Reading | null {
  const saved = so.savedGame;
  if (!Array.isArray(saved)) return null;
  const round = num(saved[0]);
  const track = num(saved[2]);
  // Nothing but text here: made-up nested lists can repeat each other, and turning those into text takes forever.
  const difficulty = typeof saved[3] === "string" ? ({ easy: "Easy", medium: "Medium", hard: "Hard" } as Record<string, Difficulty>)[saved[3]] : undefined;
  // Sandbox and Apopalypse games can be saved too, but their rounds aren't the normal waves.
  if (saved[6] !== "normalmode" || round === null || track === null || !difficulty || !BTD4_TRACKS[track]) return null;
  if (!Number.isInteger(round) || round < 1 || round > BTD4_ROUNDS[difficulty]) return null;
  return reading(round, difficulty, BTD4_TRACKS[track]);
}

/** What a save may unpack to, across every copy in it. A small made-up one can claim far more than a real profile. */
interface Budget { bytes: number }
const MAX_UNPACKED = 8 << 20;

/** BTD5's profile: ud.data = base64(zlib(AMF3 string of JSON)). */
function btd5Profile(so: Record<string, unknown>, budget: Budget): { trackMedals?: { data?: unknown[] } } | null {
  const packed = (so.ud as { data?: unknown } | undefined)?.data;
  if (typeof packed !== "string" || packed.length > 2_000_000 || budget.bytes < 1) return null;
  let bytes: Buffer;
  try {
    bytes = zlib.inflateSync(Buffer.from(packed, "base64"), { maxOutputLength: budget.bytes });
    budget.bytes -= bytes.length;
  } catch {
    // It may have unpacked everything it was allowed before failing. Half of what's left goes, so many bad copies
    // can't cost more than twice the limit together, and one bad copy leaves room for a good one.
    budget.bytes = Math.floor(budget.bytes / 2);
    return null;
  }
  try {
    let at = 0;
    if (bytes[0] === 0x06) {
      // AMF3 string marker, then a U29 length (up to 4 bytes). Its bytes can look like "{", so skip it properly.
      at = 1;
      for (let i = 0; i < 4; i++) {
        const byte = bytes[at++];
        if (i === 3 || !(byte & 0x80)) break;
      }
    }
    return JSON.parse(bytes.subarray(at).toString("utf8"));
  } catch {
    return null;
  }
}

function btd5Readings(so: Record<string, unknown>, budget: Budget): Reading[] {
  const out: Reading[] = [];
  const medals = btd5Profile(so, budget)?.trackMedals?.data;
  for (const medal of Array.isArray(medals) ? medals : []) {
    const { track, mode, coop } = (medal ?? {}) as { track?: unknown; mode?: unknown; coop?: unknown };
    // Co-op needs Ninja Kiwi's servers, so it can't be played here.
    // Track names are shown on the board, so only the game's own tracks count.
    if (typeof track !== "string" || !Object.hasOwn(BTD5_TRACKS, track) || coop === true || typeof mode !== "number" || !BTD5_MODES[mode]) continue;
    const [difficulty, rounds] = BTD5_MODES[mode];
    out.push(reading(rounds, difficulty, BTD5_TRACKS[track]));
  }
  return out;
}

/** One reading per category: a BTD4 win and a saved game on the same track keep the higher round. */
function best(readings: Reading[]): Reading[] | null {
  const byCat = new Map<string, Reading>();
  for (const entry of readings) {
    const key = `${entry.cat?.map ?? ""}\n${entry.cat?.difficulty}`;
    if (!byCat.has(key) || byCat.get(key)!.value < entry.value) byCat.set(key, entry);
  }
  return byCat.size ? [...byCat.values()] : null;
}

function btdBoard(n: 2 | 3 | 4 | 5, options: {
  summary: string; description: string; maxRound: number; dims: Dim[]; so: RegExp;
  read: (so: Record<string, unknown>, budget: Budget) => Reading[]; flashOnly?: boolean;
}): Adapter {
  const read = (data: SaveData) => {
    // The site and the launcher each keep their own copy, so medals from every copy count.
    const budget = { bytes: MAX_UNPACKED };
    return best(ruffleSharedObjects(data, options.so).flatMap(so => options.read(so.data, budget)));
  };
  return {
    id: `btd${n}`,
    title: `Bloons Tower Defense ${n}`,
    games: [
      { name: `Bloons TD ${n}`, version: `BTD${n}` },
      ...(options.flashOnly ? [] : [{ name: `Bloons Tower Defense ${n}`, version: `BTD${n}` }]),
    ],
    summary: options.summary,
    source: "save",
    primary: "round",
    charts: ["round"],
    saveKeys: [`/${options.so.source}/`],
    stats: [{
      id: "round", label: "Highest round", type: "level", sort: "desc", format: "int", keep: "max",
      description: options.description,
      dims: options.dims,
      period: { agg: "max" },
      // No maxJump: a win is a jump from nothing straight to the last round.
      bounds: { min: 1, max: options.maxRound, integer: true },
    }],
    fromSave: read,
  };
}

export const btd2 = btdBoard(2, {
  summary: "BTD2 only saves a medal for beating all 50 rounds. Pick a difficulty and see who has.",
  description: "Beat round 50 to get on the board.",
  maxRound: 50, dims: DIFFICULTY, so: /bloons-td-2\.swf\/bloonstd2$/,
  read: so => medalReadings(so, [""], () => undefined, () => 50),
});

export const btd3 = btdBoard(3, {
  summary: "Pick a track and a difficulty. BTD3 only saves a medal for beating all 50 rounds.",
  description: "Beat round 50 on a track to get on the board.",
  maxRound: 50, dims: [{ id: "map", label: "Track" }, ...DIFFICULTY], so: /bloons-td-3\.swf\/btd3$/,
  read: so => medalReadings(so, [1, 2, 3, 4, 5, 6, 7, 8], track => `Track ${track}`, () => 50),
});

export const btd4 = btdBoard(4, {
  summary: "Pick a track and a difficulty. Ranked by the highest round, from a win or a saved game.",
  description: "Highest round beaten: a win counts as the last round (50, 60 or 75), a saved game as its round.",
  maxRound: 75, dims: [{ id: "map", label: "Track" }, ...DIFFICULTY], so: /bloons-td-4\.swf\/btd4$/,
  read: so => {
    const readings = medalReadings(so, Object.keys(BTD4_TRACKS).map(Number), track => BTD4_TRACKS[track as number], d => BTD4_ROUNDS[d]);
    const saved = btd4SavedGame(so);
    return saved ? [...readings, saved] : readings;
  },
});

export const btd5 = btdBoard(5, {
  summary: "Pick a track and a difficulty. BTD5 saves a medal for each track you beat.",
  description: "Beat a track to get on the board: 50 rounds on easy, 65 on medium, 85 on hard.",
  maxRound: 85, dims: [{ id: "map", label: "Track" }, ...DIFFICULTY], so: /\/guest_BTD5$/, flashOnly: true,
  read: btd5Readings,
});

// These boards replaced one "btd" board that was briefly live. Its save-seen marks are per game, so if that
// board read any BTD save, forget the marks once so the new boards read those saves again (keep: max, so
// reading twice changes nothing), and drop the old board's rows.
btd2.init = () => {
  const old = db.prepare("SELECT 1 FROM lb_current WHERE board = 'btd' LIMIT 1").get();
  if (!old) return;
  const games = [btd2, btd3, btd4, btd5].flatMap(adapter => adapter.games.map(entry => entry.name));
  db.transaction(() => {
    db.prepare(`DELETE FROM lb_save_seen WHERE game IN (${games.map(() => "?").join(",")})`).run(...games);
    for (const table of ["lb_current", "lb_snapshots", "lb_flags", "lb_resets"]) db.prepare(`DELETE FROM ${table} WHERE board = 'btd'`).run();
  })();
};
