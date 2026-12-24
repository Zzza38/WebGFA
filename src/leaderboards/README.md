# Leaderboards

A game gets a board once it has an **adapter**: one small file in `games/` that says which catalog
entries feed the board, which stats it ranks, and how to read them from a player's save. Games without one
have no board.

```
src/leaderboards/
  types.ts          Adapter, StatDef, Dim, Reading: the shapes an adapter fills in
  save-formats.ts   helpers for reading saves (localStorage, IndexedDB, Unity, Ruffle/Flash, huge numbers)
  index.ts          the adapter registry, save-sync hook, guest merge, periodic job
  store.ts          SQLite tables (lb_*), sanity checks, snapshots, moderation
  boards.ts         rankings, category pickers, charts data, profile cards (public, cached)
  routes.ts         /api/leaderboards/* and the /leaderboards/<board>/ page
  games/2048.ts     example: plain localStorage, two catalog entries (version filter)
  games/krillion.ts example: results recorded server-side by the Krillion proxy
```

## Adding a game

1. Find where the game keeps its progress. Load a real save from the database copy (see "Testing" below) and
   look at it; don't guess. `save-formats.ts` reads the common formats:

   | Format | Helper |
   |---|---|
   | plain localStorage | `ls(data, key)`, `lsNumber`, `lsJson`, `lsMatching(data, /regex/)` |
   | IndexedDB records | `idbRecords(data, dbName?, storeName?)` (values decoded to plain JS) |
   | Emscripten / Unity IDBFS files | `idbfsFiles(data)` -> `Map<path, { bytes, timestamp }>` |
   | Unity WebGL PlayerPrefs | `unityPlayerPrefs(data)` -> `{ key: number \| string }` |
   | Flash SharedObjects (Ruffle) | `ruffleSharedObjects(data, "soName")` -> `[{ name, data }]` (AMF0/AMF3 parsed) |
   | one `.sol` file | `readSol(bytes)` |
   | huge numbers (clickers) | `bigLog10("1.5e1000")` -> `1000.18`, store with `format: "big"` |
   | any numeric value | `num(value)` (number or numeric string, else `null`) |

   Ruffle's localStorage key starts with the host (`webgfa.ziona.dev/...` or the S3 launcher's host), so
   match SharedObjects by their name, not the whole key.

2. Create `games/<id>.ts`:

   ```ts
   import type { Adapter } from "../types.js";
   import { unityPlayerPrefs, num } from "../save-formats.js";

   const adapter: Adapter = {
     id: "slope",                         // URL: /leaderboards/slope/ (never change it once live)
     title: "Slope",
     games: [                             // catalog names exactly as in games.json / local-*.json
       { name: "Slope", version: "Slope" },
       { name: "Slope v1.2", version: "v1.2" },
     ],
     versions: { comparable: true },      // false drops "All versions" when scores can't be compared
     summary: "Roll down the slope. Ranked by best distance.",
     source: "save",
     primary: "best",
     charts: ["best"],
     stats: [{
       id: "best", label: "Best distance", type: "score", sort: "desc", format: "int", keep: "max",
       period: { agg: "max" },
       bounds: { min: 0, max: 100_000, integer: true, maxJump: 20_000 },
     }],
     fromSave(data, { game, version }) {
       const best = num(unityPlayerPrefs(data).HighScoreSlope);
       return best === null ? null : { best };
     },
   };
   export default adapter;
   ```

3. Register it in `index.ts`: import it and add it to `registered`. That's all; the board, the index card,
   the toolbar trophy and the guest prompt pick it up.

## Stats

| Field | Meaning |
|---|---|
| `type` | `score`, `count`, `rating`, `ratio`, `time`, `level` |
| `sort` | `"desc"` (higher is better) or `"asc"` (lower is better: speedrun times) |
| `format` | `int`, `decimal`, `percent` (store 0..1), `duration` (store ms; asc times print `1:02.345`), `big` (store log10) |
| `keep` | how a new save reading combines with the stored one: `max`/`min` keep a personal best even if the save resets; `latest` (default) takes the save's value |
| `merge` | how a guest's value combines with the account's at signup/login (defaults to `keep`; use `sum` for counts kept per device) |
| `across` | how several categories/versions combine under "All" (default: counts sum, others take the best) |
| `period` | week/month boards. `{ agg: "max" }` best reading this week; `"delta"` gained this week; `"count"`/`"avg"`/`"sum"` over snapshots; `of` reads another stat, or a list of them together |
| `ratio` | `["kills", "deaths"]` computes kills / deaths per category (K/D). Define the two inputs as `hidden: true` stats |
| `qualify` | `{ stat: "games", min: 3 }` keeps players off this ranking until they have enough of another stat |
| `dims` | category pickers, see below |
| `bounds` | sanity limits (below) |
| `hidden` | helper stat, never a tab |

### Several catalog entries, several stats, categories

* **Versions.** Two or more `games` entries add a version filter to every stat ("All versions" plus each one).
  `fromSave` is called per catalog entry and gets `{ game, version }`. Two catalog copies of one game that
  load the same file (so they share a save) get the **same** `version` label: then there's no filter, just one
  board that reads both (see `games/btd.ts`).
* **Several stats.** Each stat is its own tab with its own ranking and graph (Space Waves: `level` and `infinite`).
* **Categories (speedrun style).** Give a stat `dims` and return readings with a `cat` for each dim. The pickers
  list whatever players actually have, cascading left to right (pick a game, then a map, then a difficulty).

  ```ts
  stats: [{
    id: "round", label: "Highest round", type: "level", sort: "desc", format: "int", keep: "max",
    dims: [{ id: "map", label: "Map" }, { id: "difficulty", label: "Difficulty", order: ["Easy", "Medium", "Hard"] }],
    bounds: { min: 1, max: 500, integer: true },
  }],
  fromSave(data) {
    const readings = [];
    for (const [map, byDifficulty] of Object.entries(parsed.maps)) {
      for (const [difficulty, round] of Object.entries(byDifficulty)) {
        readings.push({ stat: "round", value: round, cat: { map, difficulty } });
      }
    }
    return readings;
  }
  ```

  Add `all: true` to a dim to offer "All maps" (combined with `across`). Leave it off when values from
  different categories mean nothing together (round 40 on Easy isn't round 40 on Hard). Poly Track's best time
  per track is `dims: [{ id: "track", label: "Track" }]` with `sort: "asc"`, `format: "duration"`, `keep: "min"`.
* **Huge numbers.** `format: "big"` stores log10 of the value, so 1e300 and past (Cookie Clicker, Clicker Heroes)
  sort and store safely and print as "1.2 quadrillion" or "4.50e1234". Convert with `bigLog10(...)`.
  `bounds` on a big stat are in log10 too.

## Anti-cheat

Saves come from the browser and can be edited. Every reading goes through the stat's `bounds`:

* `min` / `max`: believable range. `integer`: must be whole. `check(value)`: anything else (2048 tiles must be powers of two).
* `maxJump`: the biggest believable change between two snapshots of one player in one category.

A value that breaks a bound is still stored but **flagged**, which keeps that player's stat off the public board until
an admin approves it (`/admin/` → Leaderboards). An approval covers values up to the approved one, so a later,
bigger jump is flagged again. Admins can also remove a whole entry, restore it, or reset a stat (a reset save-based
stat ignores the save until it changes from the value it had). Resetting a Krillion or Unkrillion player clears
their games but keeps a removal, and their old Krillion save isn't imported again.
On Krillion and Unkrillion an admin can also drop one game from Best ("Drop best game"): that player's run is marked
`excluded` in the runs table and every other stat still counts it.

Anyone can send a save, so `fromSave` must stay quick for a made-up one:

* A length or count from the save can be negative or huge. Check it against what's left of the file before using it.
* Limit what compressed data may unpack to, and how many items a few bytes can claim. When a save can hold several
  copies, they share the limit, and a copy that fails to unpack uses some of it too.
* Don't turn a parsed value into text (`String(value)`) without checking its type. Nested lists that point at each
  other can take forever.
* One player can have at most 1,000 values on a board. Only accept category names the game can write.

Where the server can see real results (Krillion through its proxy), prefer that over saves: see `games/krillion.ts`
(`source: "server"`, with `mergeGuest`, `reset` and its own tables).

## Guests

Guests are never shown on a board. A guest's save-based stats come from the game page itself
(`static/assets/js/leaderboard-nudge.js` sends only the keys in `saveKeys`, rate limited) and are stored under the
guest's player key. When that browser signs up or logs in, `mergeGuestProgress` moves them to the account using
each stat's `merge` rule. Moving (not copying) makes it idempotent. **List the localStorage keys `fromSave` reads in
`saveKeys`** (exact names or `"/regex/"` strings), or guests of that game won't be recorded. IndexedDB-only games
(Unity, IDBFS) can't be read from a guest's page this way yet; their stats start once the player has an account.

## Testing an adapter against real saves

Never test against `data/webgfa.db`. Use a copy:

```bash
# 1. Copy the database (read-only on the real one) into your own scratch dir, mode 600
node -e 'const D=require("better-sqlite3");new D("data/webgfa.db",{readonly:true}).backup("/tmp/my-lb/copy.db").then(()=>require("fs").chmodSync("/tmp/my-lb/copy.db",0o600))'

# 2. Look at real saves for your game
node -e 'const D=require("better-sqlite3");const db=new D("/tmp/my-lb/copy.db",{readonly:true});
  for (const r of db.prepare("SELECT username, data FROM game_saves WHERE game = ? LIMIT 3").all("Slope"))
    console.log(r.username, Object.keys(JSON.parse(r.data).localStorage))'

# 3. Try your parser on them (Node runs the .ts directly)
cat > /tmp/my-lb/try.mjs <<'EOF'
import adapter from "/home/zion/webgfa/src/leaderboards/games/slope.ts";
import D from "/home/zion/webgfa/node_modules/better-sqlite3/lib/index.js";
const db = new D("/tmp/my-lb/copy.db", { readonly: true });
for (const entry of adapter.games)
  for (const row of db.prepare("SELECT username, data FROM game_saves WHERE game = ?").all(entry.name))
    console.log(entry.name, row.username, JSON.stringify(adapter.fromSave(JSON.parse(row.data), { game: entry.name, version: entry.version ?? entry.name })));
EOF
node /tmp/my-lb/try.mjs

# 4. Run a scratch server on the copy (symlink static, node_modules, config.json, default-config.json,
#    games.json, package.json, .env into /tmp/my-lb, plus data/unavailable-games.json)
pnpm exec tsc --outDir /tmp/my-lb/dist
cd /tmp/my-lb/dist && WEBGFA_DB=/tmp/my-lb/copy.db PORT=<free port> node server.js
```

On start the server reads every existing save of every adapter game, so `/leaderboards/<id>/` fills in straight
away. Saves uploaded later are read as they arrive (`saveStored` in `index.ts`, called from `src/saves.ts`).
`pnpm exec tsc --noEmit` must pass.
