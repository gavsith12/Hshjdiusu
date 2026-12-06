// Query parsing, fuzzy matching and ranking. Pure functions + one orchestrator class.

export function normalizeTitle(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, ' ')
    .replace(/\bsinhala\s+subs?(?:titles?)?\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const ratio = (a, b) => 1 - levenshtein(a, b) / Math.max(a.length, b.length);

/** Similarity of two NORMALIZED titles, 0..1. Handles typos and partial names. */
export function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const lev = ratio(a, b);

  const at = a.split(' ');
  const bt = b.split(' ');
  let sum = 0;
  for (const x of at) {
    let best = 0;
    for (const y of bt) {
      let s;
      if (x === y) s = 1;
      else if (x.length >= 3 && y.startsWith(x)) s = 0.9;
      else s = ratio(x, y);
      if (s > best) best = s;
    }
    sum += best;
  }
  const coverage = Math.pow(at.length / Math.max(at.length, bt.length), 0.35);
  const tokenScore = (sum / at.length) * 0.95 * coverage;

  let contain = 0;
  if (b.startsWith(a + ' ')) contain = 0.7 + 0.25 * (a.length / b.length);
  else if ((' ' + b + ' ').includes(' ' + a + ' ')) contain = 0.6 + 0.2 * (a.length / b.length);

  return Math.max(lev, tokenScore, contain);
}

const MAX_YEAR = new Date().getFullYear() + 1;

/** "Dude 2025" -> { title: "Dude", year: 2025 }. Years are only taken from the end or from (parentheses). */
export function parseQuery(text) {
  let t = String(text ?? '').replace(/\s+/g, ' ').trim();
  let year = null;

  const paren = t.match(/\(\s*((?:19|20)\d{2})\s*\)/);
  if (paren && Number(paren[1]) <= MAX_YEAR) {
    year = Number(paren[1]);
    t = t.replace(paren[0], ' ').replace(/\s+/g, ' ').trim();
  } else {
    const tail = t.match(/^(.*\S)\s+((?:19|20)\d{2})$/);
    if (tail && Number(tail[2]) <= MAX_YEAR) {
      year = Number(tail[2]);
      t = tail[1].trim();
    }
  }
  return { title: t || String(text ?? '').trim(), year };
}

export function rankResults(results, qNorm, year) {
  return results
    .map((r) => {
      const ry = String(r.release_date || '').slice(0, 4);
      const sim = Math.max(similarity(qNorm, normalizeTitle(r.title)), similarity(qNorm, normalizeTitle(r.original_title)));
      let score = sim;
      if (year) {
        if (ry === String(year)) score += 0.25;
        else if (ry && Math.abs(Number(ry) - year) === 1) score += 0.08;
        else if (ry) score -= 0.05;
      }
      score += Math.min(0.08, Math.log10(1 + (r.popularity || 0)) / 50);
      if (!r.poster_path) score -= 0.03;
      if (!ry) score -= 0.05;
      return { ...r, _year: ry, _sim: sim, _score: score };
    })
    .sort((a, b) => b._score - a._score);
}

/** Decide between showing one movie right away or letting the user choose. */
export function decide(ranked) {
  const good = ranked.filter((r) => r._sim >= 0.35);
  if (!good.length) return { mode: 'none' };
  const [a, b] = good;
  if (good.length === 1) {
    return a._sim >= 0.55 ? { mode: 'single', pick: a } : { mode: 'choose', options: good };
  }
  if (a._sim >= 0.9 && a._score - b._score >= 0.12) return { mode: 'single', pick: a };
  return { mode: 'choose', options: good.slice(0, 6) };
}

export class MovieSearch {
  constructor({ tmdb, site, logger }) {
    this.tmdb = tmdb;
    this.site = site;
    this.logger = logger;
  }

  async run(query) {
    const parsed = parseQuery(query);
    const qn = normalizeTitle(parsed.title);
    const year = parsed.year;
    const pool = new Map();
    const add = (list) => {
      for (const r of list || []) if (r && r.id != null && !pool.has(r.id)) pool.set(r.id, r);
    };
    const ranked = () => rankResults([...pool.values()], qn, year);
    const strong = () => {
      const r = ranked();
      return r.length > 0 && r[0]._sim >= 0.9 && (!year || r[0]._year === String(year));
    };
    const safe = async (label, fn) => {
      try {
        add(await fn());
      } catch (err) {
        this.logger?.debug(`search step "${label}" failed: ${err.message}`);
      }
    };

    // Step 1 must succeed, otherwise the caller reports a temporary error.
    add(await this.tmdb.searchMovies(parsed.title, year ? { year } : {}));
    if (year && !strong()) await safe('no-year', () => this.tmdb.searchMovies(parsed.title));

    // Step 2: typo / partial-name rescue using titles that actually exist on MovieManiaLK.
    if (!strong() && this.site) {
      const suggestions = await this.site.suggest(qn, year).catch(() => []);
      for (const s of suggestions.slice(0, 2)) {
        await safe('site-suggest', () => this.tmdb.searchMovies(s, year ? { year } : {}));
        if (strong()) break;
      }
    }

    // Step 3: progressively shorter queries.
    if (!strong()) {
      const words = qn.split(' ').filter(Boolean);
      for (let n = words.length - 1; n >= 1 && n >= words.length - 2; n--) {
        await safe('shorter', () => this.tmdb.searchMovies(words.slice(0, n).join(' ')));
        if (strong()) break;
      }
    }

    // Step 4: single-word typos - trim trailing characters.
    if (pool.size === 0 && qn.length >= 5 && !qn.includes(' ')) {
      for (const cut of [1, 2]) {
        await safe('trim', () => this.tmdb.searchMovies(qn.slice(0, qn.length - cut)));
        if (pool.size) break;
      }
    }

    const r = ranked();
    return { parsed, ranked: r, decision: decide(r) };
  }
}
