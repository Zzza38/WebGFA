// pnpm train:discoveries path/to/webgfa.db [output.json]
import Database from 'better-sqlite3';
import { writeFileSync } from 'node:fs';
import { gamesFor } from '../src/catalog.ts';
import { DiscoveryHistory, features, predict } from '../src/discovery-model.ts';

const [, , path, output = 'src/discovery-weights.json'] = process.argv;
if (!path) throw Error('Pass a WebGFA SQLite database path.');
if (!output.endsWith('.json')) throw Error('Choose a JSON file for the trained model.');
const db = new Database(path, { readonly: true, fileMustExist: true });
const games = Object.keys(gamesFor(false));
const now = Date.now();
const rows = db.prepare(`SELECT player, game, input_at AS at FROM taste_sessions
  WHERE input_at BETWEEN ? AND ? AND player NOT IN (
    SELECT 'account:' || username FROM users WHERE ',' || replace(permissions, ' ', '') || ',' LIKE '%,test,%')
  ORDER BY input_at DESC, rowid DESC LIMIT 100000`).all(now - 90 * 86400000, now).reverse();
db.close();
const catalog = new Set(games);
const sessions = rows.filter(row => catalog.has(row.game));
const history = new DiscoveryHistory();
const seen = new Map();
const pairs = [];
let seed = 841;
function random() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}

// Pairwise logistic regression. Each first play competes against a uniform
// sample of other unplayed games. Unobserved titles aren't explicit dislikes.
function fit() {
  const weights = features.map(() => 0);
  const squares = features.map(() => 1);
  for (let epoch = 0; epoch < 25; epoch++) {
    for (let i = pairs.length - 1; i >= 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [pairs[i], pairs[j]] = [pairs[j], pairs[i]];
      const diff = pairs[i];
      const error = 1 / (1 + Math.exp(predict(weights, diff)));
      for (let k = 0; k < weights.length; k++) {
        const gradient = error * diff[k] - 0.001 * weights[k];
        squares[k] += gradient ** 2;
        weights[k] += 0.12 * gradient / Math.sqrt(squares[k]);
      }
    }
  }
  return weights.map(w => Number(w.toFixed(7)));
}

if (sessions.length < 100) throw Error('Too few sessions to fit and validate a model.');
const split = Math.floor(sessions.length * 0.8);
let validationWeights;
let trials = 0, hits = 0, popularityHits = 0, examples = 0;
for (const [i, { player, game, at }] of sessions.entries()) {
  if (i === split) validationWeights = fit();
  const prior = seen.get(player) ?? new Set();
  if (!prior.has(game) && prior.size < games.length - 1) {
    const values = history.forPlayer([...prior].reverse(), at);
    const target = values(game);
    const alternatives = games.filter(name => name !== game && !prior.has(name));
    if (validationWeights) {
      // Rolling evaluation uses prior events only, with frozen fitted weights.
      const score = predict(validationWeights, target);
      let rank = 1, popularRank = 1;
      for (const name of alternatives) {
        const other = values(name);
        const otherScore = predict(validationWeights, other);
        if (otherScore > score || (otherScore === score && name < game)) rank++;
        if (other[0] > target[0] || (other[0] === target[0] && name < game)) popularRank++;
      }
      hits += Number(rank <= 8);
      popularityHits += Number(popularRank <= 8);
      trials++;
    }
    examples++;
    for (let j = 0; j < Math.min(48, alternatives.length); j++) {
      const index = j + Math.floor(random() * (alternatives.length - j));
      [alternatives[j], alternatives[index]] = [alternatives[index], alternatives[j]];
      const other = values(alternatives[j]);
      pairs.push(target.map((v, k) => v - other[k]));
    }
  }
  prior.delete(game);
  prior.add(game);
  seen.set(player, prior);
  history.add(player, game, at);
}
if (!trials || examples === trials) throw Error('Missing training or validation examples.');
const weights = fit();
if (!weights.every(Number.isFinite)) throw Error('Invalid model.');
const model = { features, weights, through: new Date(sessions.at(-1).at).toISOString(),
  sessions: sessions.length, examples, validation: { trials, hits, popularityHits } };
writeFileSync(output, JSON.stringify(model, null, 2) + '\n');
console.log(model);
