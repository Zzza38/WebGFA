// The player catalog hides games it shouldn't list, and the newest changelog entry is well formed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { adminOnlyGames, gamesPayload } from '../src/catalog.ts';
import unavailable from '../data/unavailable-games.json' with { type: 'json' };
import releases from '../static/changeLog/releases.json' with { type: 'json' };

test('the player catalog hides unavailable and admin-only games', () => {
  const { base } = JSON.parse(gamesPayload(false).json);
  assert.ok(Object.keys(base).length > 0);
  assert.ok(!Object.values(base).includes('/404.html'));
  for (const name of [...Object.keys(unavailable), ...adminOnlyGames.keys()]) {
    assert.ok(!Object.hasOwn(base, name), name);
  }
});

test('the latest release has a version, date and player-facing notes', () => {
  const [latest] = releases;
  assert.match(latest.version, /^\d+\.\d+\.\d+$/);
  assert.match(latest.date, /^\d{4}-\d{2}-\d{2}$/);
  const notes = latest.notes ?? [latest.note];
  assert.ok(Array.isArray(notes) && notes.length > 0);
  for (const note of notes) assert.ok(typeof note === 'string' && note.trim());
});
