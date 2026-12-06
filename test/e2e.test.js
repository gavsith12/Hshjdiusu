// Offline end-to-end tests: the real bot talks to fake Telegram / TMDB / MovieManiaLK HTTP servers.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { RequestStore } from '../src/store.js';
import { TelegramClient } from '../src/telegram.js';
import { Tmdb } from '../src/tmdb.js';
import { Site } from '../src/site.js';
import { MovieSearch } from '../src/search.js';
import { Bot } from '../src/bot.js';

const TOKEN = '111111:TEST-TOKEN-ABCDEFGHIJ';
const ADMIN = 42;
const BOT_USERNAME = 'MovieManiaTestBot';

// ------------------------------------------------------------------ fake data
const TMDB_MOVIES = [
  { id: 1001, title: 'Dude', year: '2025', pop: 40 },
  { id: 1002, title: 'Dude', year: '2006', pop: 4 },
  { id: 2001, title: 'Inception', year: '2010', pop: 90 },
  { id: 3001, title: 'Ghost Movie', year: '2024', pop: 10 },
  { id: 4001, title: 'Dune', year: '2021', pop: 80 },
  { id: 4002, title: 'Dune', year: '1984', pop: 20 },
  { id: 5001, title: 'Avengers: Endgame', year: '2019', pop: 95 },
].map((m) => ({
  id: m.id,
  title: m.title,
  original_title: m.title,
  release_date: `${m.year}-06-01`,
  poster_path: `/p${m.id}.jpg`,
  popularity: m.pop,
  overview: `Overview of ${m.title}. `.repeat(8),
  vote_average: 7.4,
  vote_count: 1500,
  runtime: 118,
  genres: [{ name: 'Comedy' }, { name: 'Drama' }],
  original_language: 'en',
  spoken_languages: [{ iso_639_1: 'en', english_name: 'English' }],
  credits: { crew: [{ job: 'Director', name: 'Some Director' }], cast: [{ name: 'Actor One' }, { name: 'Actor Two' }] },
}));

const SITE_CATALOG = [
  { id: 'dude-2025-abc', title: 'Dude', year: 2025, type: 'movie' },
  { id: 'dude-show', title: 'Dude', year: 2025, type: 'tv' }, // TV must never match a movie
  { id: 'inception', title: 'Inception', year: '2010', type: 'movie' },
  { id: 'ghost-old', title: 'Ghost Movie', year: 2020, type: 'movie' }, // same title, different year => not the same movie
  { id: 'endgame', title: 'Avengers: Endgame', year: 2019, type: 'movie' },
];
const SITE_DETAIL_TMDB = { 'dude-2025-abc': 1001, endgame: 5001 };

// ------------------------------------------------------------------ fake servers
const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => resolve(b)); });
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim();

function createFakeTelegram() {
  const calls = [];
  const updates = [];
  const waiters = [];
  let updateId = 100;
  let messageId = 1000;

  const flush = () => {
    for (const w of [...waiters]) {
      const ready = updates.filter((u) => u.update_id >= w.offset);
      if (ready.length) {
        waiters.splice(waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        json(w.res, 200, { ok: true, result: ready });
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    const method = req.url.split('/').pop();
    if (!req.url.startsWith(`/bot${TOKEN}/`)) return json(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    if (method === 'getUpdates') {
      const w = { offset: body.offset || 0, res, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); json(res, 200, { ok: true, result: [] }); }, 400) };
      waiters.push(w);
      return flush();
    }
    calls.push({ method, body });
    switch (method) {
      case 'getMe': return json(res, 200, { ok: true, result: { id: 999, is_bot: true, username: BOT_USERNAME } });
      case 'sendMessage': return json(res, 200, { ok: true, result: { message_id: ++messageId, chat: { id: body.chat_id } } });
      case 'sendPhoto': return json(res, 200, { ok: true, result: { message_id: ++messageId, photo: [{ file_id: 'small' }, { file_id: `file-${messageId}` }] } });
      default: return json(res, 200, { ok: true, result: true });
    }
  });

  return {
    server, calls,
    push(update) { updates.push({ update_id: ++updateId, ...update }); flush(); },
    of: (method) => calls.filter((c) => c.method === method),
  };
}

function createFakeTmdb() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/3/search/movie') {
      const q = norm(url.searchParams.get('query') || '');
      const year = url.searchParams.get('year');
      const results = TMDB_MOVIES.filter((m) => q && q.split(' ').every((t) => norm(m.title).includes(t)) && (!year || m.release_date.startsWith(year)));
      return json(res, 200, { page: 1, results });
    }
    const m = url.pathname.match(/^\/3\/movie\/(\d+)$/);
    if (m) {
      const movie = TMDB_MOVIES.find((x) => x.id === Number(m[1]));
      return movie ? json(res, 200, movie) : json(res, 404, { status_code: 34 });
    }
    json(res, 404, {});
  });
}

function createFakeSite({ down = false } = {}) {
  const posted = [];
  const server = http.createServer(async (req, res) => {
    if (req.headers['x-frontend-access'] !== 'true') return json(res, 404, { error: 'Not found' });
    if (down) return json(res, 500, { error: 'boom' });
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/movies') return json(res, 200, { movies: SITE_CATALOG, total: SITE_CATALOG.length });
    const m = url.pathname.match(/^\/api\/movie\/([^/]+)$/);
    if (m) {
      const rec = SITE_CATALOG.find((x) => x.id === decodeURIComponent(m[1]));
      return rec ? json(res, 200, { item: { ...rec, tmdbId: SITE_DETAIL_TMDB[rec.id] ?? '' } }) : json(res, 404, { error: 'nope' });
    }
    if (url.pathname === '/api/requests' && req.method === 'POST') {
      posted.push(JSON.parse(await readBody(req)));
      return json(res, 201, { success: true, id: 'r1' });
    }
    json(res, 404, {});
  });
  return { server, posted };
}

// ------------------------------------------------------------------ harness
async function createHarness({ siteDown = false } = {}) {
  const tgFake = createFakeTelegram();
  const tmdbServer = createFakeTmdb();
  const siteFake = createFakeSite({ down: siteDown });
  const [tgUrl, tmdbUrl, siteUrl] = await Promise.all([listen(tgFake.server), listen(tmdbServer), listen(siteFake.server)]);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mlk-e2e-'));

  const config = loadConfig({
    BOT_TOKEN: TOKEN, TMDB_API_KEY: 'a'.repeat(32), ADMIN_ID: String(ADMIN),
    TELEGRAM_API_BASE: tgUrl, TMDB_API_BASE: `${tmdbUrl}/3`, TMDB_IMAGE_BASE: `${tmdbUrl}/img`,
    SITE_URL: siteUrl, DATA_DIR: dir, SEARCH_COOLDOWN_SECONDS: '0', LOG_LEVEL: 'error',
  });
  const logger = createLogger({ level: 'error', secrets: [TOKEN] });
  const store = new RequestStore({ dir, logger });
  await store.init();
  const tg = new TelegramClient({ token: TOKEN, apiBase: tgUrl, logger });
  const tmdb = new Tmdb({ key: config.tmdbKey, apiBase: config.tmdbApiBase, imageBase: config.tmdbImageBase, logger });
  const site = new Site({ siteUrl, catalogTtlMs: 60_000, logger });
  const bot = new Bot({ config, tg, tmdb, site, search: new MovieSearch({ tmdb, site, logger }), store, logger });
  const running = bot.run();

  const wait = async (fn, ms = 4000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error('timed out waiting for condition');
  };
  const quiet = (ms = 300) => new Promise((r) => setTimeout(r, ms));

  let msgSeq = 5000;
  const say = (text, { from = { id: 7, first_name: 'Nimal' }, chat = { id: -1001, type: 'supergroup', title: 'Movie Fans' }, date } = {}) => {
    const message_id = ++msgSeq;
    tgFake.push({ message: { message_id, date: date ?? Math.floor(Date.now() / 1000), chat, from, text, entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(/\s/)[0].length }] : [] } });
    return message_id;
  };
  const press = (data, message, from = { id: 7, first_name: 'Nimal' }, chat = { id: -1001, type: 'supergroup', title: 'Movie Fans' }) => {
    tgFake.push({ callback_query: { id: `cb${++msgSeq}`, from, data, message: { message_id: message.message_id ?? 777, chat, reply_to_message: { message_id: 1 } } } });
  };

  await wait(() => tgFake.of('getUpdates').length >= 0 && tgFake.of('setMyCommands').length >= 2);

  return {
    tg: tgFake, site: siteFake, store, bot, wait, quiet, say, press, siteUrl,
    async close() {
      await bot.stop();
      await running;
      await store.close();
      for (const s of [tgFake.server, tmdbServer, siteFake.server]) { s.closeAllConnections?.(); s.close(); }
    },
  };
}

const lastOf = (h, method) => h.tg.of(method).at(-1);
const isPrivate = (id) => ({ id, type: 'private' });

// ------------------------------------------------------------------ tests
let h;
before(async () => { h = await createHarness(); });
after(async () => { await h.close(); });

test('startup: getMe, webhook cleared, commands registered for private and group scopes', () => {
  assert.equal(h.tg.of('deleteWebhook').length, 1);
  const scopes = h.tg.of('setMyCommands').map((c) => c.body.scope?.type || 'default');
  assert.deepEqual(scopes.sort(), ['all_group_chats', 'default']);
});

test('group: /s@BotUsername finds an existing movie and links the exact site URL', async () => {
  const cmdId = h.say(`/s@${BOT_USERNAME} Dude 2025`);
  const sent = await h.wait(() => lastOf(h, 'sendPhoto'));
  const b = sent.body;
  assert.match(b.caption, /<b>Dude<\/b> <i>\(2025\)<\/i>/);
  assert.match(b.caption, /Available on MovieManiaLK/);
  assert.match(b.caption, /7\.4\/10/);
  assert.equal(b.reply_markup.inline_keyboard[0][0].text, 'WATCH ON MOVIEMANIALK');
  assert.equal(b.reply_markup.inline_keyboard[0][0].url, `${h.siteUrl}/movie/dude-2025-abc-sinhala-subtitles`);
  assert.equal(b.reply_parameters.message_id, cmdId); // threaded reply in groups
  assert.equal(b.chat_id, -1001);
});

test('group: commands addressed to another bot are ignored, no spam', async () => {
  const before = h.tg.calls.filter((c) => /^send(Message|Photo)$/.test(c.method)).length;
  h.say('/s@SomeOtherBot Dude 2025');
  h.say('/start'); // unaddressed /start in a group stays silent
  await h.quiet();
  assert.equal(h.tg.calls.filter((c) => /^send(Message|Photo)$/.test(c.method)).length, before);
});

test('missing movie: unavailable message, poster, and REQUEST button (same-title different-year site record is NOT a match)', async () => {
  h.say('/s Ghost Movie 2024', { chat: isPrivate(7) });
  const sent = await h.wait(() => h.tg.of('sendPhoto').find((c) => /Ghost Movie/.test(c.body.caption)));
  assert.match(sent.body.caption, /Not available on MovieManiaLK yet\./);
  assert.equal(sent.body.reply_markup.inline_keyboard[0][0].text, 'REQUEST THIS MOVIE');
  assert.equal(sent.body.reply_markup.inline_keyboard[0][0].callback_data, 'req:3001');
  assert.ok(String(sent.body.photo).endsWith('/img/w500/p3001.jpg') || sent.body.photo === undefined);
});

test('request flow: saved, admin notified, mirrored to site, duplicate blocked, second user counted', async () => {
  const msg = { message_id: 9001 };
  h.press('req:3001', msg, { id: 7, first_name: 'Nimal', username: 'nimal7' }, isPrivate(7));

  await h.wait(() => h.tg.of('answerCallbackQuery').find((c) => /Request received/.test(c.body.text || '')));
  const note = await h.wait(() => h.tg.of('sendMessage').find((c) => c.body.chat_id === ADMIN));
  assert.match(note.body.text, /New movie request/);
  assert.match(note.body.text, /Ghost Movie<\/b> \(2024\)/);
  assert.match(note.body.text, /Requests for this title: 1/);
  assert.equal(h.store.listPending().length, 1);
  await h.wait(() => h.site.posted.length === 1);
  assert.equal(h.site.posted[0].tmdbId, '3001');
  assert.equal(h.site.posted[0].movie, 'Ghost Movie (2024)');
  assert.ok(h.tg.of('editMessageReplyMarkup').length >= 1); // button turns into "REQUEST SUBMITTED" in private chat

  // same user again
  const adminMsgs = h.tg.of('sendMessage').filter((c) => c.body.chat_id === ADMIN).length;
  await h.quiet(1700); // pass the per-user request throttle
  h.press('req:3001', msg, { id: 7, first_name: 'Nimal' }, isPrivate(7));
  await h.wait(() => h.tg.of('answerCallbackQuery').find((c) => /already requested/.test(c.body.text || '')));
  await h.quiet();
  assert.equal(h.tg.of('sendMessage').filter((c) => c.body.chat_id === ADMIN).length, adminMsgs);
  assert.equal(h.store.listPending()[0].users.length, 1);

  // different user, from a group
  h.press('req:3001', msg, { id: 8, first_name: 'Kamal' });
  await h.wait(() => h.tg.of('sendMessage').filter((c) => c.body.chat_id === ADMIN).length === adminMsgs + 1);
  assert.match(lastOfAdmin(h).body.text, /Requests for this title: 2/);
  assert.equal(h.site.posted.length, 1); // mirrored once per movie, not per user
});
const lastOfAdmin = (hh) => hh.tg.of('sendMessage').filter((c) => c.body.chat_id === ADMIN).at(-1);

test('ambiguous title: picker, owner-only selection, card after choosing', async () => {
  h.say('/s Dune', { from: { id: 20, first_name: 'Owner' } });
  const picker = await h.wait(() => h.tg.of('sendMessage').find((c) => /Select a movie/.test(c.body.text || '')));
  const buttons = picker.body.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.slice(0, 2).map((b) => b.callback_data).sort(), ['pick:4001:20', 'pick:4002:20']);

  const deletes = h.tg.of('deleteMessage').length;
  h.press('pick:4001:20', { message_id: 321 }, { id: 21, first_name: 'Stranger' });
  const toast = await h.wait(() => h.tg.of('answerCallbackQuery').find((c) => /belongs to someone else/.test(c.body.text || '')));
  assert.ok(toast);
  await h.quiet();
  assert.equal(h.tg.of('deleteMessage').length, deletes);

  h.press('pick:4001:20', { message_id: 321 }, { id: 20, first_name: 'Owner' });
  await h.wait(() => h.tg.of('sendPhoto').find((c) => /<b>Dune<\/b> <i>\(2021\)<\/i>/.test(c.body.caption)));
  assert.equal(h.tg.of('deleteMessage').length, deletes + 1);
  const card = h.tg.of('sendPhoto').find((c) => /\(2021\)/.test(c.body.caption));
  assert.match(card.body.caption, /Not available on MovieManiaLK yet\./); // Dune is not in the site catalog
});

test('typo is rescued through titles that exist on MovieManiaLK', async () => {
  h.say('/s Inceptoin', { chat: isPrivate(30), from: { id: 30, first_name: 'Typo' } });
  const sent = await h.wait(() => h.tg.of('sendPhoto').find((c) => /Inception/.test(c.body.caption || '')));
  assert.match(sent.body.caption, /Available on MovieManiaLK/);
  assert.equal(sent.body.reply_markup.inline_keyboard[0][0].url, `${h.siteUrl}/movie/inception-sinhala-subtitles`);
});

test('private chat: plain text works as a search, partial names too', async () => {
  h.say('avengers end', { chat: isPrivate(31), from: { id: 31, first_name: 'Partial' } });
  const sent = await h.wait(() => h.tg.of('sendPhoto').find((c) => /Endgame/.test(c.body.caption || '') && c.body.chat_id === 31));
  assert.match(sent.body.caption, /Available on MovieManiaLK/);
});

test('unknown movie gets a clear "no results" answer', async () => {
  h.say('/s zzzzqqqq', { chat: isPrivate(32), from: { id: 32, first_name: 'Nobody' } });
  const sent = await h.wait(() => h.tg.of('sendMessage').find((c) => /No movies found/.test(c.body.text || '')));
  assert.match(sent.body.text, /zzzzqqqq/);
});

test('empty query in a group shows a short hint that is cleaned up later', async () => {
  h.say('/s');
  const hint = await h.wait(() => h.tg.of('sendMessage').find((c) => /Send the movie name/.test(c.body.text || '')));
  assert.equal(hint.body.chat_id, -1001);
});

test('stale messages (after a restart) are ignored', async () => {
  const n = h.tg.calls.length;
  h.say('/s Dude 2025', { date: Math.floor(Date.now() / 1000) - 3600 });
  await h.quiet();
  assert.equal(h.tg.calls.slice(n).filter((c) => /^send(Message|Photo)$/.test(c.method)).length, 0);
});

test('admin commands: /requests only for the admin, /done closes a request', async () => {
  h.say('/requests', { chat: isPrivate(99), from: { id: 99, first_name: 'Rando' } });
  await h.quiet();
  assert.equal(h.tg.of('sendMessage').filter((c) => c.body.chat_id === 99).length, 0);

  h.say('/requests', { chat: isPrivate(ADMIN), from: { id: ADMIN, first_name: 'Admin' } });
  const list = await h.wait(() => h.tg.of('sendMessage').find((c) => c.body.chat_id === ADMIN && /Pending requests/.test(c.body.text || '')));
  assert.match(list.body.text, /Ghost Movie<\/b> \(2024\) · 2 requests/);

  h.say('/done 3001', { chat: isPrivate(ADMIN), from: { id: ADMIN, first_name: 'Admin' } });
  await h.wait(() => h.tg.of('sendMessage').find((c) => /Marked as added/.test(c.body.text || '')));
  assert.equal(h.store.listPending().length, 0);
});

test('polling offset is remembered per bot', () => {
  assert.ok(h.store.getOffset(999) > 100);
});

test('MovieManiaLK down: never claims availability, offers a retry instead of a request', async () => {
  const down = await createHarness({ siteDown: true });
  try {
    down.say('/s Dude 2025', { chat: isPrivate(50), from: { id: 50, first_name: 'X' } });
    const sent = await down.wait(() => down.tg.of('sendPhoto')[0]);
    assert.match(sent.body.caption, /Availability could not be checked/);
    assert.ok(!/Available on MovieManiaLK/.test(sent.body.caption));
    assert.equal(sent.body.reply_markup.inline_keyboard[0][0].text, 'CHECK AGAIN');
    assert.equal(down.store.listPending().length, 0);
  } finally {
    await down.close();
  }
});
