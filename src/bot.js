import { fileURLToPath } from 'node:url';
import { TelegramError } from './telegram.js';
import { SiteUnavailableError } from './site.js';
import { composeCard, imageComposerAvailable } from './image.js';
import { buildCaption, cardKeyboard, helpText, pickerKeyboard, pickerText } from './format.js';
import { esc, sleep } from './util.js';

const LOGO_PATH = fileURLToPath(new URL('../assets/logo.png', import.meta.url));
const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member'];
const EPHEMERAL_TTL_MS = 20_000;

const displayName = (u) => [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.username || String(u.id);
const userOf = (u) => ({ id: u.id, username: u.username || '', name: displayName(u) });

export class Bot {
  constructor({ config, tg, tmdb, site, search, store, logger }) {
    this.cfg = config;
    this.tg = tg;
    this.tmdb = tmdb;
    this.site = site;
    this.search = search;
    this.store = store;
    this.log = logger;
    this.me = null;
    this.abort = new AbortController();
    this.pending = new Set();
    this.timers = new Set();
    this.lastSearch = new Map();
    this.lastRequest = new Map();
    this.fileIds = new Map();
  }

  // ---------------------------------------------------------------- lifecycle

  async run() {
    this.me = await this.tg.call('getMe');
    this.log.info(`logged in as @${this.me.username} (id ${this.me.id})`);

    await this.tg.call('deleteWebhook', { drop_pending_updates: false });
    await this.#registerCommands();
    await this.#checkAdmins();

    const offset = this.store.getOffset(this.me.id);
    this.log.info(`polling for updates (offset ${offset})`);
    await this.tg.poll({
      offset,
      allowedUpdates: ALLOWED_UPDATES,
      signal: this.abort.signal,
      onUpdate: (u) => this.#dispatch(u),
      onOffset: (o) => this.store.setOffset(this.me.id, o),
    });
  }

  async stop() {
    this.abort.abort();
    await Promise.race([Promise.allSettled([...this.pending]), sleep(10_000)]);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  async #registerCommands() {
    const base = [
      { command: 's', description: 'Search a movie, e.g. /s Dude 2025' },
      { command: 'help', description: 'How to use the bot' },
    ];
    try {
      await this.tg.call('setMyCommands', { commands: base });
      await this.tg.call('setMyCommands', { commands: base.slice(0, 1), scope: { type: 'all_group_chats' } });
    } catch (err) {
      this.log.warn(`could not register command menu: ${err.message}`);
    }
  }

  async #checkAdmins() {
    for (const id of this.cfg.adminIds) {
      try {
        await this.tg.call('getChat', { chat_id: id });
      } catch {
        this.log.warn(`Admin ${id} has not started this bot yet - open @${this.me.username} and press Start, otherwise request alerts cannot be delivered.`);
      }
    }
  }

  #dispatch(update) {
    const p = this.#handleUpdate(update)
      .catch((err) => this.log.error(`update ${update.update_id} failed:`, err))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  async #handleUpdate(u) {
    if (u.message) return this.#onMessage(u.message);
    if (u.callback_query) return this.#onCallback(u.callback_query);
    if (u.my_chat_member) {
      const m = u.my_chat_member;
      this.log.info(`membership change in "${m.chat.title || m.chat.id}" (${m.chat.type}): ${m.old_chat_member.status} -> ${m.new_chat_member.status}`);
    }
  }

  // ---------------------------------------------------------------- helpers

  #params(ctx) {
    const p = { chat_id: ctx.chatId };
    if (ctx.threadId) p.message_thread_id = ctx.threadId;
    if (ctx.replyTo && ctx.chatType !== 'private') {
      p.reply_parameters = { message_id: ctx.replyTo, allow_sending_without_reply: true };
    }
    return p;
  }

  #sendText(ctx, text, extra = {}) {
    return this.tg.call('sendMessage', {
      ...this.#params(ctx),
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...extra,
    });
  }

  /** Short notices disappear by themselves in groups so the chat stays clean. */
  async #notice(ctx, text) {
    const sent = await this.#sendText(ctx, text);
    if (ctx.chatType !== 'private') {
      const t = setTimeout(() => {
        this.timers.delete(t);
        this.tg.call('deleteMessage', { chat_id: ctx.chatId, message_id: sent.message_id }).catch(() => {});
      }, EPHEMERAL_TTL_MS);
      t.unref?.();
      this.timers.add(t);
    }
    return sent;
  }

  #isAdmin(userId) {
    return this.cfg.adminIds.includes(userId);
  }

  #cooldownOk(map, userId, ms) {
    const now = Date.now();
    const last = map.get(userId) || 0;
    if (now - last < ms) return false;
    map.set(userId, now);
    if (map.size > 5000) for (const [k, t] of map) if (now - t > 60_000) map.delete(k);
    return true;
  }

  // ---------------------------------------------------------------- messages

  async #onMessage(msg) {
    if (!msg.from || msg.from.is_bot || typeof msg.text !== 'string') return;
    if (Date.now() / 1000 - msg.date > this.cfg.maxUpdateAgeSec) return; // stale backlog after a restart

    const ctx = {
      chatId: msg.chat.id,
      chatType: msg.chat.type,
      chatTitle: msg.chat.title || '',
      threadId: msg.is_topic_message ? msg.message_thread_id : undefined,
      replyTo: msg.message_id,
      user: userOf(msg.from),
    };

    const m = msg.text.match(/^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
    if (m) {
      const name = m[1].toLowerCase();
      const target = (m[2] || '').toLowerCase();
      const args = (m[3] || '').trim();
      if (target && target !== this.me.username.toLowerCase()) return; // addressed to another bot
      const addressed = ctx.chatType === 'private' || Boolean(target);

      switch (name) {
        case 's':
        case 'search':
          return this.#search(ctx, args);
        case 'start':
        case 'help':
          if (addressed) await this.#sendText(ctx, helpText(this.me.username));
          return;
        case 'requests':
          return this.#adminRequests(ctx);
        case 'done':
          return this.#adminDone(ctx, args);
        default:
          return;
      }
    }

    // In private chats a plain message is treated as a search.
    if (ctx.chatType === 'private' && msg.text.trim()) return this.#search(ctx, msg.text.trim());
  }

  async #search(ctx, rawQuery) {
    const query = rawQuery.slice(0, 100).trim();
    if (!query) {
      await this.#notice(ctx, 'Send the movie name after the command, for example:\n/s Dude 2025');
      return;
    }
    if (!this.#cooldownOk(this.lastSearch, ctx.user.id, this.cfg.cooldownMs)) {
      if (ctx.chatType === 'private') await this.#notice(ctx, 'Please wait a few seconds before searching again.');
      return;
    }

    this.tg.call('sendChatAction', { chat_id: ctx.chatId, action: 'typing', ...(ctx.threadId ? { message_thread_id: ctx.threadId } : {}) }).catch(() => {});

    let result;
    try {
      result = await this.search.run(query);
    } catch (err) {
      this.log.error(`search failed for "${query}":`, err);
      await this.#notice(ctx, 'Search is temporarily unavailable. Please try again in a moment.');
      return;
    }

    const { mode, pick, options } = result.decision;
    this.log.info(`search "${query}" by ${ctx.user.id} in ${ctx.chatType}: ${mode}`);

    if (mode === 'none') {
      await this.#sendText(ctx, `No movies found for “${esc(query)}”.\nCheck the spelling or add the release year, for example <code>/s Dune 2021</code>.`);
    } else if (mode === 'single') {
      await this.#sendCard(ctx, pick.id);
    } else {
      await this.#sendText(ctx, pickerText(query), { reply_markup: { inline_keyboard: pickerKeyboard(options, ctx.user.id) } });
    }
  }

  // ---------------------------------------------------------------- movie card

  async #sendCard(ctx, tmdbId) {
    let movie;
    try {
      movie = await this.tmdb.details(tmdbId);
    } catch (err) {
      this.log.error(`TMDB details failed for ${tmdbId}:`, err);
      await this.#notice(ctx, 'Could not load that movie right now. Please try again in a moment.');
      return;
    }
    if (!movie) {
      await this.#notice(ctx, 'That movie could not be found.');
      return;
    }

    let availability;
    try {
      availability = await this.site.findMovie(movie);
    } catch (err) {
      if (!(err instanceof SiteUnavailableError)) throw err;
      this.log.warn(`availability unknown for ${movie.id}: ${err.message}`);
      availability = { status: 'unknown' };
    }

    const caption = buildCaption(movie, availability.status);
    const reply_markup = { inline_keyboard: cardKeyboard(movie, availability, ctx.user.id) };
    const base = { ...this.#params(ctx), caption, parse_mode: 'HTML', reply_markup };

    const remember = (sent) => {
      const id = sent?.photo?.at(-1)?.file_id;
      if (!id) return;
      if (this.fileIds.size > 500) this.fileIds.delete(this.fileIds.keys().next().value);
      this.fileIds.set(movie.id, id);
    };

    try {
      const cached = this.fileIds.get(movie.id);
      if (cached) {
        try {
          remember(await this.tg.call('sendPhoto', { ...base, photo: cached }));
          return;
        } catch (err) {
          this.log.debug(`cached photo rejected (${err.message}); rebuilding`);
          this.fileIds.delete(movie.id);
        }
      }

      if (await imageComposerAvailable()) {
        const poster = movie.posterPath ? await this.tmdb.fetchImage(movie.posterPath, 'w500') : null;
        const card = await composeCard({ poster, logoPath: LOGO_PATH });
        if (card) {
          remember(await this.tg.call('sendPhoto', base, { files: { photo: { data: card, filename: `movie-${movie.id}.jpg`, contentType: 'image/jpeg' } } }));
          return;
        }
      }

      if (movie.posterPath) {
        remember(await this.tg.call('sendPhoto', { ...base, photo: this.tmdb.imageUrl(movie.posterPath, 'w500') }));
        return;
      }
    } catch (err) {
      this.log.warn(`photo card failed for ${movie.id}, sending text instead: ${err.message}`);
    }

    await this.#sendText(ctx, caption, { reply_markup });
  }

  // ---------------------------------------------------------------- callbacks

  async #onCallback(cq) {
    const answer = (text, alert = false) =>
      this.tg.call('answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text, show_alert: alert } : {}) }).catch(() => {});
    const msg = cq.message;
    if (!msg) return answer();

    const ctx = {
      chatId: msg.chat.id,
      chatType: msg.chat.type,
      chatTitle: msg.chat.title || '',
      threadId: msg.is_topic_message ? msg.message_thread_id : undefined,
      replyTo: msg.reply_to_message?.message_id,
      user: userOf(cq.from),
    };
    const [kind, a, b] = String(cq.data || '').split(':');
    const owns = () => Number(b ?? a) === cq.from.id;
    const del = () => this.tg.call('deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id }).catch(() => {});

    switch (kind) {
      case 'pick': {
        if (!owns()) return answer('This menu belongs to someone else. Send /s Movie Name to search.');
        await answer();
        await del();
        return this.#sendCard(ctx, Number(a));
      }
      case 'x': {
        if (!owns()) return answer('This menu belongs to someone else.');
        await answer();
        return del();
      }
      case 'req':
        return this.#request(cq, ctx, Number(a), answer);
      default:
        return answer();
    }
  }

  async #request(cq, ctx, tmdbId, answer) {
    if (!Number.isSafeInteger(tmdbId)) return answer();
    if (!this.#cooldownOk(this.lastRequest, cq.from.id, 1500)) return answer('One moment, please.');

    let movie;
    try {
      movie = await this.tmdb.details(tmdbId);
    } catch (err) {
      this.log.error(`request: TMDB failed for ${tmdbId}:`, err);
      return answer('Could not load that movie. Please try again.', true);
    }
    if (!movie) return answer('That movie could not be found.', true);

    // The movie may have been added since the card was posted - never file a pointless request.
    let availability;
    try {
      availability = await this.site.findMovie(movie);
    } catch {
      return answer('MovieManiaLK could not be reached to verify this request. Please try again shortly.', true);
    }
    if (availability.status === 'available') {
      await answer(`Good news: "${movie.title}" is already on MovieManiaLK.`, true);
      await this.tg
        .call('editMessageReplyMarkup', {
          chat_id: ctx.chatId,
          message_id: cq.message.message_id,
          reply_markup: { inline_keyboard: [[{ text: 'WATCH ON MOVIEMANIALK', url: availability.url }]] },
        })
        .catch(() => {});
      return;
    }

    let saved;
    try {
      saved = await this.store.addRequest({
        tmdbId: movie.id,
        title: movie.title,
        year: movie.year,
        posterPath: movie.posterPath,
        user: ctx.user,
        chat: { id: ctx.chatId, type: ctx.chatType, title: ctx.chatTitle },
      });
    } catch (err) {
      this.log.error('could not save request:', err);
      return answer('Your request could not be saved right now. Please try again later.', true);
    }

    const label = `${movie.title}${movie.year ? ` (${movie.year})` : ''}`;
    if (saved.status === 'duplicate') {
      return answer(`You have already requested ${label}. It will be added as soon as possible.`, true);
    }

    await answer(`Request received for ${label}. Thank you!`, true);
    if (ctx.chatType === 'private') {
      this.tg
        .call('editMessageReplyMarkup', {
          chat_id: ctx.chatId,
          message_id: cq.message.message_id,
          reply_markup: { inline_keyboard: [[{ text: 'REQUEST SUBMITTED', callback_data: 'noop' }]] },
        })
        .catch(() => {});
    }

    this.#notifyAdmins(movie, ctx, saved.count);
    if (saved.status === 'created' && this.cfg.mirrorRequests) {
      this.site
        .submitRequest({ title: movie.title, year: movie.year, tmdbId: movie.id, posterPath: movie.posterPath, userName: ctx.user.name, userId: ctx.user.id })
        .catch(() => {});
    }
  }

  #notifyAdmins(movie, ctx, count) {
    const where = ctx.chatType === 'private' ? 'Private chat' : `${esc(ctx.chatTitle || 'Group')} (${esc(ctx.chatType)})`;
    const who = `<a href="tg://user?id=${ctx.user.id}">${esc(ctx.user.name)}</a>${ctx.user.username ? ` @${esc(ctx.user.username)}` : ''}`;
    const text = [
      '<b>New movie request</b>',
      `<b>${esc(movie.title)}</b>${movie.year ? ` (${esc(movie.year)})` : ''}`,
      `TMDB: <a href="https://www.themoviedb.org/movie/${movie.id}">${movie.id}</a>`,
      `By: ${who}`,
      `From: ${where}`,
      `Requests for this title: ${count}`,
    ].join('\n');

    for (const adminId of this.cfg.adminIds) {
      this.tg
        .call('sendMessage', { chat_id: adminId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } })
        .catch((err) => {
          const hint = err instanceof TelegramError && (err.code === 403 || err.code === 400) ? ' (the admin must open the bot and press Start)' : '';
          this.log.warn(`could not notify admin ${adminId}: ${err.message}${hint}`);
        });
    }
  }

  // ---------------------------------------------------------------- admin

  async #adminRequests(ctx) {
    if (ctx.chatType !== 'private' || !this.#isAdmin(ctx.user.id)) return;
    const pending = this.store.listPending();
    if (!pending.length) return void (await this.#sendText(ctx, 'No pending requests.'));
    const lines = pending.slice(0, 25).map((r, i) => `${i + 1}. <b>${esc(r.title)}</b>${r.year ? ` (${esc(r.year)})` : ''} · ${r.users.length} request${r.users.length > 1 ? 's' : ''} · <code>${r.tmdbId}</code>`);
    const more = pending.length > 25 ? `\n…and ${pending.length - 25} more` : '';
    await this.#sendText(ctx, `<b>Pending requests (${pending.length})</b>\n${lines.join('\n')}${more}\n\nMark one as added: /done &lt;tmdb id&gt;`);
  }

  async #adminDone(ctx, args) {
    if (ctx.chatType !== 'private' || !this.#isAdmin(ctx.user.id)) return;
    const id = args.split(/\s+/)[0];
    if (!/^\d+$/.test(id)) return void (await this.#sendText(ctx, 'Usage: /done &lt;tmdb id&gt;'));
    const rec = await this.store.markFulfilled(id);
    await this.#sendText(ctx, rec ? `Marked as added: <b>${esc(rec.title)}</b>` : 'No request with that TMDB id.');
  }
}
