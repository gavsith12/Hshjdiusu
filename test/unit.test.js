import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseQuery, normalizeTitle, similarity, rankResults, decide } from '../src/search.js';
import { buildCaption } from '../src/format.js';
import { RequestStore } from '../src/store.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';

test('parseQuery splits title and year safely', () => {
  assert.deepEqual(parseQuery('Dude 2025'), { title: 'Dude', year: 2025 });
  assert.deepEqual(parseQuery('Dune (2021)'), { title: 'Dune', year: 2021 });
  assert.deepEqual(parseQuery('Blade Runner 2049'), { title: 'Blade Runner 2049', year: null });
  assert.deepEqual(parseQuery('2012'), { title: '2012', year: null });
  assert.deepEqual(parseQuery('  the   batman  '), { title: 'the batman', year: null });
});

test('similarity tolerates typos and partial names', () => {
  assert.equal(similarity(normalizeTitle('Dude'), normalizeTitle('DUDE!')), 1);
  assert.ok(similarity('avngers endgame', 'avengers endgame') > 0.9);
  assert.ok(similarity('aveng', 'avengers') > 0.8);
  assert.ok(similarity('dude', 'dude where is my car') > 0.7);
  assert.ok(similarity('batman', 'cars') < 0.35);
});

test('ranking prefers the requested year and decide() picks automatically only when clear', () => {
  const results = [
    { id: 1, title: 'Dude', original_title: 'Dude', release_date: '2025-01-01', poster_path: '/a.jpg', popularity: 30 },
    { id: 2, title: 'Dude', original_title: 'Dude', release_date: '2006-05-05', poster_path: '/b.jpg', popularity: 5 },
  ];
  const withYear = rankResults(results, 'dude', 2025);
  assert.equal(withYear[0].id, 1);
  assert.equal(decide(withYear).mode, 'single');

  const noYear = rankResults(results, 'dude', null);
  assert.equal(decide(noYear).mode, 'choose'); // two identical titles -> let the user choose
  assert.equal(decide(rankResults([], 'x', null)).mode, 'none');
});

test('caption stays under Telegram limit and escapes HTML', () => {
  const movie = {
    id: 1, title: 'Tom & Jerry <3', originalTitle: '', year: '2025', rating: 7.25, votes: 12345,
    runtime: 112, genres: ['Comedy', 'Drama'], language: 'English', director: 'A B', cast: ['A', 'B', 'C', 'D'],
    overview: 'Long overview. '.repeat(200),
  };
  for (const status of ['available', 'missing', 'unknown']) {
    const caption = buildCaption(movie, status);
    const visible = caption.replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt);/g, 'x');
    assert.ok(visible.length <= 1024, `${status}: ${visible.length}`);
    assert.ok(caption.includes('Tom &amp; Jerry &lt;3'));
  }
  assert.ok(buildCaption(movie, 'available').includes('Available on MovieManiaLK'));
  assert.ok(buildCaption(movie, 'missing').includes('Not available on MovieManiaLK yet.'));
});

test('request store: duplicates blocked per user, persisted, offset tied to bot id', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mlk-store-'));
  const s1 = new RequestStore({ dir });
  await s1.init();
  const base = { tmdbId: 10, title: 'Dude', year: '2025', posterPath: '/p.jpg', chat: { id: 1, type: 'private' } };

  assert.equal((await s1.addRequest({ ...base, user: { id: 7, name: 'A' } })).status, 'created');
  assert.equal((await s1.addRequest({ ...base, user: { id: 7, name: 'A' } })).status, 'duplicate');
  const second = await s1.addRequest({ ...base, user: { id: 8, name: 'B' } });
  assert.equal(second.status, 'added');
  assert.equal(second.count, 2);

  s1.setOffset(99, 1234);
  await s1.close();

  const s2 = new RequestStore({ dir });
  await s2.init();
  assert.equal(s2.listPending().length, 1);
  assert.equal(s2.listPending()[0].users.length, 2);
  assert.equal((await s2.addRequest({ ...base, user: { id: 8, name: 'B' } })).status, 'duplicate');
  assert.equal(s2.getOffset(99), 1234);
  assert.equal(s2.getOffset(100), 0);
  assert.ok(await s2.markFulfilled(10));
  assert.equal(s2.listPending().length, 0);
  await s2.close();
});

test('request store recovers from a corrupt file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mlk-corrupt-'));
  await writeFile(path.join(dir, 'requests.json'), '{ not json');
  const s = new RequestStore({ dir, logger: createLogger({ level: 'error' }) });
  await s.init();
  assert.equal(s.listPending().length, 0);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'requests.json'), 'utf8')).requests.length, 0);
});

test('config validates required variables', () => {
  assert.throws(() => loadConfig({}), /BOT_TOKEN/);
  assert.throws(() => loadConfig({ BOT_TOKEN: 'x' }), /TMDB_API_KEY/);
  assert.throws(() => loadConfig({ BOT_TOKEN: 'x', TMDB_API_KEY: 'y' }), /ADMIN_ID/);
  assert.throws(() => loadConfig({ BOT_TOKEN: 'x', TMDB_API_KEY: 'y', ADMIN_ID: 'abc' }), /ADMIN_ID/);
  const cfg = loadConfig({ BOT_TOKEN: 'x', TMDB_API_KEY: 'y', ADMIN_ID: '1, 2' });
  assert.deepEqual(cfg.adminIds, [1, 2]);
});

test('logger redacts secrets', () => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(l);
  try {
    createLogger({ secrets: ['SUPER-SECRET-TOKEN'] }).info('token is SUPER-SECRET-TOKEN ok');
  } finally {
    console.log = orig;
  }
  assert.ok(!lines[0].includes('SUPER-SECRET-TOKEN'));
  assert.ok(lines[0].includes('[redacted]'));
});
