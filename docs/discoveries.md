# Discoveries

The home page ranks unplayed games for every profile using the weights in `src/discovery-weights.json`. A new player gets suggestions based on recent plays and audience size. Once someone has played games, the model also considers which other games those players try and whether the titles share words.

The shelf shows up to eight picks. Refresh favors different games and only repeats a pick if there are too few alternatives. Feedback and ignored cards lower a game's score. Favorites and search keep their own ranking rules. The grid leaves out games already on the shelf.

## Retraining

Run from the repo root on the machine with the database. The trainer opens SQLite read-only. Only the aggregate weights, feature names, data cutoff and validation totals go into `src/discovery-weights.json`.

```sh
relay run --name "Train WebGFA Discoveries" --icon train --cpu 1 --ram 2G --wait -- pnpm train:discoveries /path/to/webgfa.db
```

Append a separate JSON output path to try a fit without replacing the bundled model. Rebuild the server to use new weights.

Training uses up to 100,000 sessions with gameplay input in the last 90 days, excluding test accounts and games outside the public catalog. Each first play in that window competes against up to 48 other unplayed games. Pairwise logistic regression learns weights for audience size, plays, recent activity, shared players and title overlap. Live scoring updates the underlying counts from recent play history.

The trainer freezes weights after the first 80% of sessions and checks whether the next new game lands in the top eight over the remaining sessions. Each prediction uses only earlier plays. The baseline orders titles by distinct players. Neither score measures clicks on the live shelf. The trainer then fits the shipped weights on all eligible sessions.
