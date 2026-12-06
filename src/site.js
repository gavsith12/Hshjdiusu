// Adapter for the EXISTING MovieManiaLK backend (Vercel edge functions in /api).
//
//   GET  /api/movies?type=movie      -> { movies: [{ id, title, year, type, ... }], total }   (needs X-Frontend-Access: true)
//   GET  /api/movie/:id              -> { item: { id, title, year, tmdbId, ... }, ... }       (needs X-Frontend-Access: true)
//   POST /api/requests               -> { success, id }  body: { movie, user, email, tmdbId, mediaType, posterPath }
//   Page URL (see api/seo.js)        -> /movie/<id>-sinhala-subtitles
//
// Nothing here talks to Firebase directly, so no database credentials are needed.

import { normalizeTitle, similarity } from './search.js';

export class SiteUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SiteUnavailableError';
  }
}

const SEO_SUFFIX = '-sinhala-subtitles';
const TV_TYPES = new Set(['tv', 'series', 'tv-series', 'tvseries', 'tvshows', 'tv_shows', 'tv-shows', 'tv show', 'tvshow', 'show', 'tv shows']);
const yearOf = (v) => (String(v ?? '').match(/(?:19|20)\d{2}/) || [''])[0];

export class Site {
  constructor({ siteUrl, catalogTtlMs = 120_000, fetchFn = fetch, logger }) {
    this.siteUrl = siteUrl;
    this.catalogTtlMs = catalogTtlMs;
    this.fetchFn = fetchFn;
    this.logger = logger;
    this.catalog = null; // { at, items }
    this.catalogInflight = null;
    this.details = new Map(); // id -> { at, item }
  }

  movieUrl(id) {
    return `${this.siteUrl}/movie/${encodeURIComponent(String(id))}${SEO_SUFFIX}`;
  }

  async #request(path, { method = 'GET', body, timeoutMs = 15_000 } = {}) {
    const res = await this.fetchFn(`${this.siteUrl}${path}`, {
      method,
      headers: {
        'X-Frontend-Access': 'true',
        Accept: 'application/json',
        'User-Agent': 'MovieManiaLK-TelegramBot/1.0',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`MovieManiaLK responded ${res.status} for ${method} ${path.split('?')[0]}`);
    return res.json();
  }

  /** All published movies (TV excluded). Falls back to the last good copy if the site is down. */
  async getCatalog() {
    if (this.catalog && Date.now() - this.catalog.at < this.catalogTtlMs) return this.catalog.items;
    if (!this.catalogInflight) {
      this.catalogInflight = (async () => {
        const data = await this.#request('/api/movies?type=movie', { timeoutMs: 25_000 });
        if (!data || !Array.isArray(data.movies)) throw new Error('Unexpected /api/movies response');
        const items = data.movies
          .filter((m) => m && m.id != null && m.title && !TV_TYPES.has(String(m.type || '').trim().toLowerCase()))
          .map((m) => ({
            id: String(m.id),
            title: String(m.title),
            year: yearOf(m.year),
            norm: normalizeTitle(m.title),
          }));
        this.catalog = { at: Date.now(), items };
        return items;
      })().finally(() => {
        this.catalogInflight = null;
      });
    }
    try {
      return await this.catalogInflight;
    } catch (err) {
      if (this.catalog) {
        this.logger?.warn(`catalog refresh failed, using cached copy: ${err.message}`);
        return this.catalog.items;
      }
      throw new SiteUnavailableError(err.message);
    }
  }

  /** Site titles that look like the query (used to rescue typos / partial names). */
  async suggest(queryNorm, year) {
    const items = await this.getCatalog();
    return items
      .map((it) => {
        let s = similarity(queryNorm, it.norm);
        if (year && it.year && it.year !== String(year)) s -= 0.1;
        return { title: it.title, s };
      })
      .filter((x) => x.s >= 0.75)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.title)
      .filter((t, i, arr) => arr.indexOf(t) === i)
      .slice(0, 3);
  }

  async #detail(id) {
    const hit = this.details.get(id);
    if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.item;
    try {
      const data = await this.#request(`/api/movie/${encodeURIComponent(id)}`);
      const item = data?.item || null;
      this.details.set(id, { at: Date.now(), item });
      if (this.details.size > 500) this.details.delete(this.details.keys().next().value);
      return item;
    } catch (err) {
      this.logger?.debug(`detail lookup failed for ${id}: ${err.message}`);
      return null;
    }
  }

  /**
   * Is this TMDB movie really on MovieManiaLK?
   *  - exact title + same release year (and, when the site record stores a tmdbId, it must match), or
   *  - near-exact title + same year AND a matching tmdbId stored on the site record.
   * Anything weaker counts as "not available" - we never guess that a movie exists.
   * Throws SiteUnavailableError when the catalog cannot be read at all.
   */
  async findMovie(movie) {
    const items = await this.getCatalog();
    const titles = [...new Set([movie.title, movie.originalTitle].map(normalizeTitle).filter(Boolean))];
    const year = String(movie.year || '');

    const candidates = [];
    for (const it of items) {
      const exact = titles.includes(it.norm);
      const fuzzy = !exact && titles.some((t) => similarity(t, it.norm) >= 0.88);
      if (!exact && !fuzzy) continue;
      if (year && it.year && it.year !== year) continue;
      candidates.push({ it, exact, yearOk: Boolean(year && it.year === year) });
    }
    candidates.sort((a, b) => Number(b.exact && b.yearOk) - Number(a.exact && a.yearOk));

    for (const c of candidates.slice(0, 3)) {
      const detail = await this.#detail(c.it.id);
      const siteTmdb = detail && detail.tmdbId != null ? String(detail.tmdbId).trim() : '';
      if (siteTmdb) {
        if (siteTmdb === String(movie.id)) return { status: 'available', url: this.movieUrl(c.it.id), item: c.it, via: 'tmdbId' };
        continue; // same-looking title but a different TMDB movie
      }
      if (c.exact && c.yearOk) return { status: 'available', url: this.movieUrl(c.it.id), item: c.it, via: 'title+year' };
    }
    return { status: 'missing' };
  }

  /** Best-effort copy of a request into the website's own request list (shown in the admin panel). */
  async submitRequest({ title, year, tmdbId, posterPath, userName, userId }) {
    try {
      await this.#request('/api/requests', {
        method: 'POST',
        body: {
          movie: year ? `${title} (${year})` : title,
          tmdbId: String(tmdbId),
          mediaType: 'movie',
          posterPath: posterPath || '',
          user: `${userName || 'Telegram user'} (Telegram)`.slice(0, 80),
          email: `tg-${userId}@telegram.invalid`,
        },
      });
      return true;
    } catch (err) {
      this.logger?.warn(`could not mirror request to website: ${err.message}`);
      return false;
    }
  }
}
