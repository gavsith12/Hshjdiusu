// Thin Telegram Bot API client (plain fetch, long polling). No third-party library.

import { sleep } from './util.js';

export class TelegramError extends Error {
  constructor(method, code, description, parameters) {
    super(`Telegram ${method} failed: ${code} ${description}`);
    this.name = 'TelegramError';
    this.method = method;
    this.code = code;
    this.description = description;
    this.parameters = parameters;
  }
}

// Methods that are safe to repeat after a network failure (no duplicate messages).
const SAFE_TO_RETRY = new Set(['getMe', 'answerCallbackQuery', 'deleteMessage', 'setMyCommands', 'deleteWebhook', 'sendChatAction', 'editMessageReplyMarkup']);

export class TelegramClient {
  constructor({ token, apiBase = 'https://api.telegram.org', fetchFn = fetch, logger }) {
    this.base = `${apiBase}/bot${token}`;
    this.fetchFn = fetchFn;
    this.logger = logger;
  }

  /**
   * @param files optional { fieldName: { data: Buffer, filename, contentType } } -> multipart upload
   */
  async call(method, params = {}, { files, signal, timeoutMs = 30_000 } = {}) {
    const maxRetries = 2;
    for (let attempt = 0; ; attempt++) {
      const signals = [AbortSignal.timeout(timeoutMs)];
      if (signal) signals.push(signal);
      const sig = AbortSignal.any(signals);

      let res;
      let data;
      try {
        let init;
        if (files && Object.keys(files).length) {
          const fd = new FormData();
          for (const [k, v] of Object.entries(params)) {
            if (v === undefined || v === null) continue;
            fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
          }
          for (const [k, f] of Object.entries(files)) {
            fd.append(k, new Blob([f.data], { type: f.contentType || 'application/octet-stream' }), f.filename || k);
          }
          init = { method: 'POST', body: fd, signal: sig };
        } else {
          init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: sig };
        }
        res = await this.fetchFn(`${this.base}/${method}`, init);
        data = await res.json().catch(() => null);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (attempt < maxRetries && SAFE_TO_RETRY.has(method)) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw err;
      }

      if (data?.ok) return data.result;

      const code = data?.error_code ?? res.status;
      if (code === 429 && attempt < maxRetries) {
        const wait = Math.min(Number(data?.parameters?.retry_after) || 1, 30);
        this.logger?.warn(`Telegram rate limit on ${method}; waiting ${wait}s`);
        await sleep(wait * 1000, signal);
        continue;
      }
      throw new TelegramError(method, code, data?.description || res.statusText, data?.parameters);
    }
  }

  /** Long-polling loop. `onUpdate` must not throw and must not block. */
  async poll({ offset = 0, allowedUpdates, onUpdate, onOffset, signal }) {
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const updates = await this.call(
          'getUpdates',
          { offset, timeout: 30, allowed_updates: allowedUpdates },
          { signal, timeoutMs: 45_000 }
        );
        backoff = 1000;
        for (const u of updates) {
          offset = u.update_id + 1;
          onUpdate(u);
        }
        if (updates.length) onOffset?.(offset);
      } catch (err) {
        if (signal.aborted) break;
        if (err instanceof TelegramError && err.code === 401) throw err; // bad token: fail fast
        if (err instanceof TelegramError && err.code === 409) {
          this.logger?.error('Telegram 409 conflict: another instance of this bot (or a webhook) is running. Retrying in 5s.');
          await sleep(5000, signal);
          continue;
        }
        this.logger?.warn(`getUpdates failed: ${err.message}. Retrying in ${backoff / 1000}s`);
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }
}
