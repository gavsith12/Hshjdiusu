import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { RequestStore } from './store.js';
import { TelegramClient } from './telegram.js';
import { Tmdb } from './tmdb.js';
import { Site } from './site.js';
import { MovieSearch } from './search.js';
import { Bot } from './bot.js';

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`Configuration error: ${err.message}`);
    process.exit(1);
  }

  const logger = createLogger({ level: config.logLevel, secrets: [config.botToken, config.tmdbKey] });

  if (config.onRailway && !config.hasVolume && !process.env.DATA_DIR) {
    logger.warn('No Railway Volume detected: requests.json will be lost on every redeploy. Attach a Volume (see README).');
  }

  const store = new RequestStore({ dir: config.dataDir, logger });
  await store.init();

  const tg = new TelegramClient({ token: config.botToken, apiBase: config.telegramApiBase, logger });
  const tmdb = new Tmdb({ key: config.tmdbKey, apiBase: config.tmdbApiBase, imageBase: config.tmdbImageBase, logger });
  const site = new Site({ siteUrl: config.siteUrl, catalogTtlMs: config.catalogTtlMs, logger });
  const search = new MovieSearch({ tmdb, site, logger });
  const bot = new Bot({ config, tg, tmdb, site, search, store, logger });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received - shutting down gracefully`);
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    await bot.stop();
    await store.close();
    logger.info('bye');
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => logger.error('unhandledRejection:', reason));
  process.on('uncaughtException', (err) => {
    logger.error('uncaughtException:', err);
    process.exit(1);
  });

  try {
    await bot.run();
  } catch (err) {
    logger.error('fatal error:', err);
    await store.close();
    process.exit(1); // Railway restart policy brings the bot back
  }
}

main();
