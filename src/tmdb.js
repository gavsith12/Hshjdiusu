import { TtlCache } from './util.js';

export class TmdbError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'TmdbError';
    this.status = status;
  }
}

const HOUR = 60 * 60 * 1000;

export class Tmdb {
  constructor({ key, apiBase = 'https://api.themoviedb.org/3', imageBase = 'https://image.tmdb.org/t/p', fetchFn = fetch, logger }) {
    this.key = key;
    // v4 "API Read Access Token" is a long JWT; v3 key is 32 hex chars.
    this.bearer = key.startsWith('eyJ') || key.length > 60;
    this.apiBase = apiBase;
    this.imageBase = imageBase;
    this.fetchFn = fetchFn;
    this.logger = logger;
    this.searchCache = new TtlCache({ ttlMs: 10 * 60 * 1000, max: 300 });
    this.detailCache = new TtlCache({ ttlMs: 6 * HOUR, max: 300 });
  }

  imageUrl(path, size = 'w500') {
    return path ? `${this.imageBase}/${size}${path}` : null;
  }

  async #get(path, params = {}) {
    const url = new URL(`${this.apiBase}${path}`);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers = { Accept: 'application/json' };
    if (this.bearer) headers.Authorization = `Bearer ${this.key}`;
    else url.searchParams.set('api_key', this.key);

    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) });
        if (res.status === 404) throw new TmdbError('TMDB not found', 404);
        if (res.status === 401) throw new TmdbError('TMDB rejected the API key (401)', 401);
        if (res.status === 429 || res.status >= 500) {
          lastErr = new TmdbError(`TMDB temporary error ${res.status}`, res.status);
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        if (!res.ok) throw new TmdbError(`TMDB error ${res.status}`, res.status);
        return await res.json();
      } catch (err) {
        if (err instanceof TmdbError && (err.status === 404 || err.status === 401)) throw err;
        lastErr = err;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
      }
    }
    throw lastErr instanceof TmdbError ? lastErr : new TmdbError(`TMDB request failed: ${lastErr?.message}`);
  }

  async searchMovies(query, { year } = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    const key = `${q.toLowerCase()}|${year || ''}`;
    const hit = this.searchCache.get(key);
    if (hit) return hit;
    const data = await this.#get('/search/movie', {
      query: q,
      year: year || undefined,
      include_adult: 'false',
      language: 'en-US',
      page: 1,
    });
    return this.searchCache.set(key, Array.isArray(data.results) ? data.results : []);
  }

  /** Full movie details used for the card. Returns null when TMDB has no such id. */
  async details(id) {
    const key = String(id);
    const hit = this.detailCache.get(key);
    if (hit) return hit;
    let d;
    try {
      d = await this.#get(`/movie/${encodeURIComponent(id)}`, { language: 'en-US', append_to_response: 'credits' });
    } catch (err) {
      if (err instanceof TmdbError && err.status === 404) return null;
      throw err;
    }
    const crew = d.credits?.crew || [];
    const cast = d.credits?.cast || [];
    const originalLang = (d.spoken_languages || []).find((l) => l.iso_639_1 === d.original_language);
    const movie = {
      id: d.id,
      title: d.title || d.original_title || 'Untitled',
      originalTitle: d.original_title || '',
      year: String(d.release_date || '').slice(0, 4),
      overview: String(d.overview || '').trim(),
      rating: Number(d.vote_average) || 0,
      votes: Number(d.vote_count) || 0,
      runtime: Number(d.runtime) || 0,
      genres: (d.genres || []).map((g) => g.name),
      language: originalLang?.english_name || (d.original_language ? d.original_language.toUpperCase() : ''),
      posterPath: d.poster_path || null,
      director: crew.filter((c) => c.job === 'Director').map((c) => c.name).slice(0, 2).join(', '),
      cast: cast.slice(0, 4).map((c) => c.name),
    };
    return this.detailCache.set(key, movie);
  }

  async fetchImage(path, size = 'w500') {
    const url = this.imageUrl(path, size);
    if (!url) return null;
    try {
      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return null;
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      this.logger?.warn(`poster download failed: ${err.message}`);
      return null;
    }
  }
}
