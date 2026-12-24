import type { SaveData } from "../../static/assets/js/save-units.js";

export type StatType = "score" | "count" | "rating" | "ratio" | "time" | "level";
/**
 * How the page prints a value:
 *   int, decimal   plain numbers ("12,480", "403.2")
 *   percent        stored 0..1, shown "87%"
 *   duration       stored in milliseconds, shown "1:02.345" for short times and "3h 12m" for long ones
 *   big            stored as log10 of the real value, so numbers past 1e308 still sort and store safely.
 *                  Shown as "1.2 quadrillion", or "4.5e1234" when there's no name for it. Bounds on a big stat
 *                  are in log10 too (max: 400 means 1e400). Use bigLog10() from save-formats.ts to convert.
 */
export type StatFormat = "int" | "decimal" | "percent" | "duration" | "big";
/** How a week or month board is worked out from the snapshots inside that window. */
export type PeriodAgg = "max" | "min" | "avg" | "sum" | "count" | "delta";

export interface StatBounds {
  /** Lowest and highest believable values. Anything outside is flagged and kept off the public board. */
  min?: number;
  max?: number;
  /** Largest believable change between two snapshots of one player (in the same category). */
  maxJump?: number;
  integer?: boolean;
  /** Extra check, e.g. "must be a power of two". Return a reason to flag the value. */
  check?: (value: number) => string | null;
}

/**
 * A category dimension, like a map, a difficulty or a track. Its values come from the save, so the board
 * lists whatever players actually have (speedrun.com style: pick a game, then a map, then a difficulty).
 */
export interface Dim {
  id: string;
  label: string;
  /** Offer an "All" choice that combines every value of this dimension (best across maps, say). */
  all?: boolean;
  /** Preferred order for known values; others follow alphabetically. */
  order?: string[];
}

export interface StatDef {
  id: string;
  label: string;
  type: StatType;
  sort: "desc" | "asc";
  format: StatFormat;
  /** One line under the tab, for players. */
  description?: string;
  /** Helper stats that ratios and periods read. Never shown as a tab. */
  hidden?: boolean;
  /** How a new reading combines with the stored one. "max" keeps a personal best even if the save resets. */
  keep?: "max" | "min" | "latest";
  /** How a guest's value combines with the account's when they sign up or log in. Defaults to `keep`. */
  merge?: "max" | "min" | "sum" | "latest";
  /** How values from several categories (or versions) combine under "All". Default: count/time sum, else best. */
  across?: "max" | "min" | "sum";
  /** Week and month boards. Leave out for all-time only. `of` reads another stat's snapshots, or several stats' together. */
  period?: { agg: PeriodAgg; of?: string | string[]; min?: number };
  /** value = first / second. Periods use the change in both. */
  ratio?: [string, string];
  /** Players need this much of another stat to be ranked (e.g. 3 games before an average counts). */
  qualify?: { stat: string; min: number };
  /** Category dimensions for this stat (after the board's version filter, if it has one). */
  dims?: Dim[];
  bounds?: StatBounds;
}

/** One value read from a save. `cat` names this reading's category for each of the stat's dims. */
export interface Reading { stat: string; value: number; cat?: Record<string, string> }
/** Plain `{ stat: value }` is fine for stats without dims. */
export type Readings = Record<string, number> | Reading[];

export interface GameEntry {
  /** Catalog name, exactly as in games.json (or the local-*.json catalogs). */
  name: string;
  /** Label in the board's version filter. Defaults to the catalog name. */
  version?: string;
}

export interface Adapter {
  /** Board id and URL (/leaderboards/<id>/): lowercase letters, digits and dashes. Never change it once live. */
  id: string;
  /** Board title. */
  title: string;
  /** Catalog entries whose saves feed this board. Two or more entries add a version filter to every stat. */
  games: GameEntry[];
  /** The version filter. comparable: false drops "All versions" when one version's numbers mean nothing in another. */
  versions?: { label?: string; comparable?: boolean };
  /** One sentence for the board header. */
  summary: string;
  /** "save": read from synced saves. "server": the server records results itself (see games/krillion.ts). */
  source: "save" | "server";
  stats: StatDef[];
  /** The tab a board opens on. */
  primary: string;
  /** Stats the profile card draws as line charts (the first is the big one). */
  charts?: string[];
  /** localStorage keys fromSave reads. Guests send only these, from the game's own page. Exact keys or /regex/ strings. */
  saveKeys?: string[];
  /** Reads one player's save for one catalog entry. Return only the stats it found, or null. */
  fromSave?(data: SaveData, entry: { game: string; version: string }): Readings | null;
  /** Server adapters: move a guest's records to an account, then rebuild the account's stats. */
  mergeGuest?(guest: string, account: string): void;
  /** Server adapters: an admin reset. Clears this player's records so the stats start over. */
  reset?(player: string): void;
  /** Server adapters: an admin drops the player's best game from Best (and its week/month boards) but every other
   * stat keeps counting it. Returns the dropped game's score, or null when there's nothing left to drop. */
  excludeBest?(player: string): number | null;
  /** Extra profile data (e.g. Krillion's daily results), drawn by the page by `kind`. */
  profileExtras?(player: string): ProfileExtra[];
  /** Runs once at startup, after the tables exist. */
  init?(): void;
}

export type ProfileExtra =
  | { kind: "bars"; title: string; note?: string; max?: number; points: { label: string; value: number; at: number }[] }
  | { kind: "split"; title: string; note?: string; parts: { label: string; value: number; color?: string }[] };
