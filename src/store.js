// Persistent request storage: one JSON file, written atomically.
// On Railway, attach a Volume and point DATA_DIR (or RAILWAY_VOLUME_MOUNT_PATH) at it,
// otherwise the file is lost on every redeploy.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export class RequestStore {
  constructor({ dir, logger }) {
    this.dir = path.resolve(dir);
    this.file = path.join(this.dir, 'requests.json');
    this.logger = logger;
    this.data = { version: 1, meta: {}, requests: [] };
    this.queue = Promise.resolve();
    this.offsetTimer = null;
  }

  async init() {
    await mkdir(this.dir, { recursive: true });
    try {
      const raw = await readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.requests)) throw new Error('unexpected file shape');
      this.data = { version: 1, meta: parsed.meta || {}, requests: parsed.requests };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        const backup = `${this.file}.corrupt-${Date.now()}`;
        this.logger?.error(`requests.json unreadable (${err.message}); moved to ${backup}`);
        await rename(this.file, backup).catch(() => {});
      }
      await this.#flush(); // also proves the directory is writable
    }
    this.logger?.info(`request store ready: ${this.data.requests.length} request(s) at ${this.file}`);
  }

  #flush() {
    this.queue = this.queue.then(async () => {
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      await rename(tmp, this.file);
    });
    return this.queue;
  }

  /**
   * Adds a request. One user can request a given movie only once.
   * Returns { status: 'created' | 'added' | 'duplicate', record, count }
   */
  async addRequest({ tmdbId, title, year, posterPath, user, chat }) {
    const id = String(tmdbId);
    let record = this.data.requests.find((r) => r.tmdbId === id);
    const entry = {
      userId: user.id,
      username: user.username || '',
      name: user.name || '',
      chatId: chat?.id ?? null,
      chatType: chat?.type || '',
      chatTitle: chat?.title || '',
      at: new Date().toISOString(),
    };

    if (record && record.users.some((u) => u.userId === user.id)) {
      return { status: 'duplicate', record, count: record.users.length };
    }

    let status;
    if (!record) {
      record = {
        tmdbId: id,
        title,
        year: year || '',
        posterPath: posterPath || '',
        status: 'pending',
        createdAt: entry.at,
        users: [],
      };
      this.data.requests.push(record);
      status = 'created';
    } else {
      status = 'added';
      if (record.status === 'fulfilled') record.status = 'pending'; // asked again after being marked done
    }
    record.users.push(entry);
    record.updatedAt = entry.at;
    await this.#flush();
    return { status, record, count: record.users.length };
  }

  listPending() {
    return this.data.requests
      .filter((r) => r.status === 'pending')
      .sort((a, b) => b.users.length - a.users.length || String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  async markFulfilled(tmdbId) {
    const record = this.data.requests.find((r) => r.tmdbId === String(tmdbId));
    if (!record) return null;
    record.status = 'fulfilled';
    record.updatedAt = new Date().toISOString();
    await this.#flush();
    return record;
  }

  /** Long-poll offset is remembered per bot so a restart does not replay old updates. */
  getOffset(botId) {
    const m = this.data.meta;
    return m.botId === botId && Number.isSafeInteger(m.offset) ? m.offset : 0;
  }

  setOffset(botId, offset) {
    this.data.meta.botId = botId;
    this.data.meta.offset = offset;
    if (this.offsetTimer) return;
    this.offsetTimer = setTimeout(() => {
      this.offsetTimer = null;
      this.#flush().catch((e) => this.logger?.warn(`offset save failed: ${e.message}`));
    }, 2000);
    this.offsetTimer.unref?.();
  }

  async close() {
    if (this.offsetTimer) {
      clearTimeout(this.offsetTimer);
      this.offsetTimer = null;
    }
    await this.#flush().catch((e) => this.logger?.warn(`final save failed: ${e.message}`));
  }
}
