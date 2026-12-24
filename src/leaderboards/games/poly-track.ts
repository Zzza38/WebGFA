import type { Adapter, Reading } from "../types.js";
import { lsMatching } from "../save-formats.js";

// Poly Track (/games/downloaded/123/) is an HTML5 racing game. Every personal best is its own localStorage entry:
//   polytrack_v4_prod_record_<profile slot>_default_<track id> = {"uploadId":null,"tokenHash":"...","frames":"25162","recording":"..."}
// "frames" is the finish time: the game's clock ticks once per millisecond (time.seconds = frames / 1000), so it is
// stored as is. The track id is the SHA-256 of the track's binary data (TrackData.getId in main.bundle.js); the map
// below was computed from the 47 tracks the game ships (15 official, 32 community) and matches every real record.
// Records for custom tracks someone built in the editor have ids nobody else shares, so they're left out, and so are
// "_undeterministic_" records (runs the game itself couldn't verify). localStorage, so guests are recorded too.

/** Bundled tracks by id, official first, in the game's own order. */
export const TRACKS: Record<string, string> = {
  "ef949bfd7492a8b329c30fac19713d9ea96256fb8bf1cdb65cb3727c0205b862": "Summer 1",
  "cf1ceacd0e3239a44afe8e4c291bd655a80ffffe559964e9a5bc5c3e21c4cafc": "Summer 2",
  "456a0ac6f849ecf5d4020ade78f4e2e44f3eee3cd21b9452ff8a93e0624dbd2f": "Summer 3",
  "668c209f6055c04b9f28e37127884039cb1f8710360bfe5b578955295151979f": "Summer 4",
  "b31551b1fc3cfdf3f76043b82d0c88d92451ae5246ce3db65bc3979e4912d01f": "Summer 5",
  "b6657496f1f25ab8b1599c4cc7d93b2cecebef9bd018032993f9c2f92a9f2851": "Summer 6",
  "f3d90e905743a30d4a01ff302be3ae0be38ee055cc1a3b99257752e505765c04": "Summer 7",
  "94de41605004b67581f7a2a4f68c84d352b5b723a604ccb38e511f5eac9d22a9": "Winter 1",
  "f84e5f767fc5d53ae0d3ddf95dfb4a9197f361283cdb049673077b0208d12fe8": "Winter 2",
  "7a0e04bfe09e1bead36ddd2f7e61d32fd6c1e55e907d60edc6ccd3e17532e1f7": "Winter 3",
  "39b2d610aeed5d193f3346291fc4000ef23030e5817f471522f167b9e74ed1f5": "Winter 4",
  "56a5e13736d871f92863cb60ad690e78547f459520e61285fde05bd02bd2d349": "Desert 1",
  "7425633d9f77c41bbf7486fdd2b3a2ce04aa26bacc870a032929b4c7e33a8cf3": "Desert 2",
  "b84107a25d159c6544092903da12b61573971da5a6b3c917e55be30486ccaddd": "Desert 3",
  "29b6343e99552c610e24a5bfefc8a240800ed151600c0dc8f5c0f3dce334d322": "Desert 4",
  "f95345240cc5eaae1623be62a4f28116e8d87a37e22e9052b15b2dcf2a53a314": "Zealot",
  "fb1e0d0e182c546be3d026ce3cf629b0eba1de00577872ef334957953de358d4": "Shrouded Oasis",
  "0b1a69362fa1d4f9efcd5f7624455b6130a0191c17f337d2264e712d19df8df8": "Cogware",
  "d8d37c36fe97d08066c88ceb158ad0fdf9194e6509654ad8d0f8dc4d85f80d3f": "Land of the Rising Sun",
  "f958fadbb2cbecd38cbdf962abcf9e32384db258657041942a9dd0215f5c85cf": "Midas Metropolis",
  "0b338897b42122439bf95e7e412b7ed4cda6b28d03641971d805840edee93462": "Frozen In Time",
  "fbd8918a06e28381702bcbb588a740f8e0f1033636978c540a95fffc5e927c52": "Winterfell",
  "b8ca71d987425c3566cfea3780d8139cdb61690eb0de043e057dce91efd07576": "Launch Control",
  "69feab90ea0ce9e227444de3af0d64c4b770ddbdc2077fd3a9cf50893f5da27b": "Fractured Shore",
  "9eef9cc0e65b4c1c14bb865912be432aec09d1c2ff47aab40be5b7aba0ffcba3": "Starry Tropics",
  "b453c3afb4b5872213aee43249d6db38578e8e2ded4a96f840617c9c6e63a6b6": "Anubis",
  "b7b253d6b0cc2ce8e6d5fe51cd3365bde09ad5de4e12256128e9b6493969085c": "Asguardia",
  "da1ef837b8412d32269e305d4031c47b59da08fca2b856d94890eaf58ec29b71": "Flying Dreams",
  "7537816191920c597d6a1f0ab03b50c4ae3d74b6e0f6eeb8ddb85653762c7a5d": "Ghost City",
  "23a46c3d4978a72be5f4a7fea236797aa31b52e577044ef4c6faa822ecc5cdc0": "Joenail Jones",
  "fa1a61bb25e8a5a68f2b30fffe9ca3bdd448f4a5c249f8b2403b4f5323b6de45": "MOS ESPA",
  "a054a6277181a7f0a46588f5cccd1b794f537e5efd09a173a9ca7e11d511f304": "Natsujō",
  "4d0f964b159d51d6906478bbb87e1edad21b0f1eb2972af947be34f2d8c49ae9": "90*RESET",
  "1aadcef252749318227d5cd4ce61a4a71526087857104fd57697b6fc63102e8a": "Arabica",
  "773eb0b02b97a72f3e482738cda7a5292294800497e16d9366e4f4c88a6f4e2d": "Clay temples",
  "0544f97453f7b0e2a310dfb0dcd331b4060ae2e9cb14ac27dc5367183dab0513": "concrete jungle",
  "932da81567f2b223fa1a52d88d6db52016600c5b9df02218f06c9eb832ecddeb": "DESERT STALLION",
  "b41ac84904b60d00efa5ab8bb60f42c929c16d8ebbfe2f77126891fcddab9c1c": "Hyperion's Sanctuary",
  "97da746d9b3ddd5a861fa8da7fcb6f6402ffa21f8f5cf61029d7a947bad76290": "Las Calles",
  "19335bb082dfde2af4f7e73e812cd54cee0039a9eadf3793efee3ae3884ce423": "Last Remnant",
  "2ccd83e9419b6071ad9272b73e549e427b1a0f62d5305015839ae1e08fb86ce6": "Lu Muvimento",
  "bc7d29657a0eb2d0abb3b3639edcf4ade61705132c7ca1b56719a7a110096afd": "Malformations",
  "89f1a70d0e6be8297ec340a378b890f3fed7d0e20e3ef15b5d32ef4ef7ff1701": "Opal Palace - Repolished",
  "f112ab979138b9916221cbf46329fa7377a745bdd18cd3d00b4ffd6a8a68f113": "Re : Akina",
  "faed71cf26ba4d183795ecc93e3d1b39e191e51d664272b512692b0f4f323ff5": "Sandline Ultimatum",
  "2978b99f058cb3a2ce6f97c435c803b8d638400532d7c79028b2ec3d5e093882": "Snow Park",
  "2046c377ac7ec5326b263c46587f30b66ba856257ddc317a866e3e7f66a73929": "Winter Hollow",
};
const ORDER = Object.values(TRACKS);

// The fastest real runs on the shortest official tracks are well over ten seconds; an hour is a lost car.
const MIN_MS = 5_000;
const MAX_MS = 60 * 60_000;

const adapter: Adapter = {
  id: "poly-track",
  title: "Poly Track",
  games: [{ name: "Poly Track", version: "Poly Track" }],
  summary: "Race low-poly tracks against the clock. Pick a track to see the fastest times, speedrun style.",
  source: "save",
  primary: "time",
  charts: ["time"],
  saveKeys: ["/^polytrack_v4_prod_record_\\d+_default_[0-9a-f]{64}$/"],
  stats: [
    {
      id: "time", label: "Best time", type: "time", sort: "asc", format: "duration", keep: "min",
      description: "Fastest finish on the track, from the personal best the game saved.",
      period: { agg: "min" },
      dims: [{ id: "track", label: "Track", order: ORDER }],
      // No maxJump: a slow first finish followed by a good one is a big jump, and an honest one.
      bounds: { min: MIN_MS, max: MAX_MS, integer: true },
    },
  ],
  fromSave(data) {
    const best = new Map<string, number>();
    for (const [key, value] of lsMatching(data, /^polytrack_v4_prod_record_\d+_default_[0-9a-f]{64}$/)) {
      const track = TRACKS[key.slice(-64)];
      if (!track) continue;
      let frames: number;
      try {
        frames = Number.parseInt(String((JSON.parse(value) as { frames?: unknown }).frames), 10);
      } catch {
        continue;
      }
      if (!Number.isSafeInteger(frames) || frames <= 0) continue;
      if (!best.has(track) || frames < best.get(track)!) best.set(track, frames);
    }
    const readings: Reading[] = [...best].map(([track, ms]) => ({ stat: "time", value: ms, cat: { track } }));
    return readings.length ? readings : null;
  },
};

export default adapter;
