// Shared by the chronological trainer and the live feed. No player IDs or
// per-game statistics need to be shipped in the fitted model.
export const features = ["players", "sessions", "recent", "overlap", "lastOverlap", "title"] as const;

const tokens = new Map<string, string[]>();
function words(game: string) {
  let cached = tokens.get(game);
  if (!cached) {
    cached = game.toLowerCase().match(/[a-z]{3,}/g) ?? [];
    tokens.set(game, cached);
  }
  return cached;
}

export class DiscoveryHistory {
  private games = new Map<string, { fans: Set<string>; plays: number; recent: number; at: number }>();

  // Add sessions in input order. Decay recent play counts with a two-day time constant.
  add(player: string, game: string, at: number) {
    const stats = this.games.get(game) ?? { fans: new Set<string>(), plays: 0, recent: 0, at };
    stats.fans.add(player);
    stats.plays++;
    stats.recent = 1 + stats.recent * Math.exp((stats.at - at) / 172800000);
    stats.at = at;
    this.games.set(game, stats);
  }

  // Newest first. Resolve the last five distinct games once per feed.
  forPlayer(history: Iterable<string>, now: number) {
    const anchors = [...new Set(history)].slice(0, 5);
    const titles = new Set(anchors.flatMap(words));
    const fans = anchors.map(name => this.games.get(name)?.fans);
    return (name: string) => {
      const stats = this.games.get(name);
      const count = stats?.fans.size ?? 0;
      let overlap = 0, lastOverlap = 0;
      if (stats) {
        for (const [i, group] of fans.entries()) {
          if (!group) continue;
          const [small, large] = group.size < count ? [group, stats.fans] : [stats.fans, group];
          let shared = 0;
          for (const player of small) if (large.has(player)) shared++;
          const affinity = shared / Math.sqrt((count + 3) * (group.size + 3));
          overlap += affinity;
          if (i === 0) lastOverlap = affinity;
        }
      }
      return [
        Math.log1p(count), Math.log1p(stats?.plays ?? 0),
        Math.log1p(stats ? stats.recent * Math.exp((stats.at - now) / 172800000) : 0),
        overlap, lastOverlap, Number(words(name).some(word => titles.has(word))),
      ];
    };
  }
}

export function predict(weights: readonly number[], values: readonly number[]) {
  let score = 0;
  for (let i = 0; i < weights.length; i++) score += weights[i] * values[i];
  return score;
}
