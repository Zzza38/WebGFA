import type { Adapter, Reading } from "../types.js";
import { idbfsFiles } from "../save-formats.js";

// Brotato (/games/downloaded/723/) is a Godot 3 web build. Godot keeps user:// in IndexedDB "/userfs" (IDBFS), and the
// game writes one JSON progress file per profile slot: /userfs/user/save_v3_<slot>.json (plus numbered .bak copies,
// which are skipped). The records it keeps are per character and zone, under difficulties_unlocked:
//   [{ character_id: "character_ranger", zones_difficulty_info: [{ zone_id: 0, max_selectable_difficulty,
//      max_difficulty_beaten: { difficulty_value, wave_number, is_coop, ... },
//      max_endless_wave_beaten: { difficulty_value, wave_number, is_coop, ... } }] }]
// Both start at difficulty_value -1 / wave_number -1. Lost runs change nothing (checked: losing on wave 1 and on
// wave 3 left both at -1), so the save only knows wins, at wave 20, and endless runs, at the last wave cleared.
// That is what the board ranks: the highest wave cleared per character and danger level (0 to 5).
// IndexedDB only, so guests aren't recorded until they have an account.

const NAMES: Record<string, string> = {
  well_rounded: "Well-Rounded", one_arm: "One Armed", arms_dealer: "Arms Dealer",
};

function characterName(id: string) {
  const key = id.replace(/^character_/, "");
  return NAMES[key] ?? key.split("_").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

interface Record_ { difficulty_value?: unknown; wave_number?: unknown; is_coop?: unknown }
interface Zone { max_difficulty_beaten?: Record_; max_endless_wave_beaten?: Record_ }
interface Save { difficulties_unlocked?: { character_id?: unknown; zones_difficulty_info?: Zone[] }[] }

const DANGERS = ["0", "1", "2", "3", "4", "5"];

const adapter: Adapter = {
  id: "brotato",
  title: "Brotato",
  games: [{ name: "Brotato", version: "Brotato" }],
  summary: "Survive 20 waves as a potato with six weapons. Ranked by the highest wave cleared per character and danger level.",
  source: "save",
  primary: "wave",
  charts: ["wave"],
  stats: [
    {
      id: "wave", label: "Highest wave", type: "level", sort: "desc", format: "int", keep: "max",
      description: "Last wave cleared: 20 for a won run, more in endless mode. Lost runs aren't saved by the game.",
      period: { agg: "max" },
      dims: [
        { id: "character", label: "Character", all: true },
        { id: "danger", label: "Danger", order: DANGERS },
      ],
      across: "max",
      bounds: { min: 1, max: 500, integer: true, maxJump: 200 },
    },
  ],
  fromSave(data) {
    const best = new Map<string, Reading>();
    for (const [path, file] of idbfsFiles(data)) {
      if (!/\/save_v3_\d+\.json$/.test(path) || file.bytes.length > 4_000_000) continue;
      let save: Save;
      try {
        save = JSON.parse(Buffer.from(file.bytes).toString("utf8"));
      } catch {
        continue;
      }
      for (const entry of Array.isArray(save.difficulties_unlocked) ? save.difficulties_unlocked : []) {
        // The name is shown on the board, so only ids the game could have written count.
        if (typeof entry?.character_id !== "string" || !/^character_[a-z0-9_]{1,40}$/.test(entry.character_id) || !Array.isArray(entry.zones_difficulty_info)) continue;
        const character = characterName(entry.character_id);
        for (const zone of entry.zones_difficulty_info) {
          for (const record of [zone?.max_difficulty_beaten, zone?.max_endless_wave_beaten]) {
            const danger = record?.difficulty_value, wave = record?.wave_number;
            // Co-op needs a second player on the same keyboard or pad; keep the board to solo runs.
            if (typeof danger !== "number" || typeof wave !== "number" || record?.is_coop === true) continue;
            if (!Number.isInteger(danger) || danger < 0 || danger > 5 || !Number.isInteger(wave) || wave < 1) continue;
            const key = `${character}\n${danger}`;
            if ((best.get(key)?.value ?? 0) < wave) best.set(key, { stat: "wave", value: wave, cat: { character, danger: String(danger) } });
          }
        }
      }
    }
    return best.size ? [...best.values()] : null;
  },
};

export default adapter;
