import { parseIdList } from './util.js';

function required(env, name) {
  const v = String(env[name] ?? '').trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export function loadConfig(env = process.env) {
  const botToken = required(env, 'BOT_TOKEN');

  const tmdbKey = String(env.TMDB_API_KEY || env.TMDB_TOKEN || '').trim();
  if (!tmdbKey) throw new Error('Missing required environment variable: TMDB_API_KEY');

  const adminIds = parseIdList(required(env, 'ADMIN_ID'));
  if (!adminIds.length) throw new Error('ADMIN_ID must be a numeric Telegram user id (or a comma separated list)');

  return {
    botToken,
    tmdbKey,
    adminIds,
    siteUrl: String(env.SITE_URL || 'https://www.moviemanialk.com').trim().replace(/\/+$/, ''),
    dataDir: String(env.DATA_DIR || env.RAILWAY_VOLUME_MOUNT_PATH || './data').trim(),
    onRailway: Boolean(env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID),
    hasVolume: Boolean(env.RAILWAY_VOLUME_MOUNT_PATH),
    mirrorRequests: String(env.MIRROR_REQUESTS_TO_SITE ?? 'true').toLowerCase() !== 'false',
    catalogTtlMs: num(env.CATALOG_TTL_SECONDS, 120) * 1000,
    cooldownMs: num(env.SEARCH_COOLDOWN_SECONDS, 4) * 1000,
    maxUpdateAgeSec: num(env.MAX_UPDATE_AGE_SECONDS, 600),
    logLevel: String(env.LOG_LEVEL || 'info').toLowerCase(),
    // Overridable base URLs (used by the offline test-suite; leave unset in production).
    telegramApiBase: String(env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, ''),
    tmdbApiBase: String(env.TMDB_API_BASE || 'https://api.themoviedb.org/3').replace(/\/+$/, ''),
    tmdbImageBase: String(env.TMDB_IMAGE_BASE || 'https://image.tmdb.org/t/p').replace(/\/+$/, ''),
  };
}
