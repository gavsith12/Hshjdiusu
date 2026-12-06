# MovieManiaLK Telegram Bot

`/s Movie Name` -> TMDB search -> checks the **real MovieManiaLK catalog** -> shows a branded card
with a WATCH button (exact site URL) or a REQUEST button (saved, admin notified).

## What it reuses from the website (nothing invented)

| Need | Existing endpoint / field |
|---|---|
| Is the movie on the site? | `GET /api/movies?type=movie` -> `movies[].id/title/year/type` |
| Confirm it is the same film | `GET /api/movie/:id` -> `item.tmdbId` (saved by the admin panel) |
| Exact page URL | `/movie/<id>-sinhala-subtitles` (canonical URL built in `api/seo.js`) |
| Website request list | `POST /api/requests` -> `{ movie, user, email, tmdbId, mediaType, posterPath }` |
| Logo | `icons/icon-512.png` (real red "M" mark) -> `assets/logo.png` |

Both read endpoints require the header `X-Frontend-Access: true`; the bot sends it. No Firebase keys are used.

**Availability rule:** exact title + same release year (and the site's `tmdbId` must match when it is stored),
or a near-identical title + same year **with** a matching `tmdbId`. Same title but a different year = not available.
If the site cannot be reached the bot says so instead of guessing.

## Setup

1. **BotFather**: create the bot, copy the token. For groups also run `/setprivacy` -> *Disable*
   (then remove and re-add the bot to existing groups). With privacy ON, Telegram only delivers
   `/s@YourBot ...` style commands reliably.
2. **TMDB**: get an API key (v3 key or v4 read-access token) at themoviedb.org/settings/api.
3. **Admin id**: message @userinfobot to get your numeric id, then open your bot and press **Start**
   (otherwise Telegram will not let the bot message you).
4. Push this folder to a private GitHub repo.

## Railway

1. New Project -> Deploy from GitHub repo.
2. **Variables**: `BOT_TOKEN`, `TMDB_API_KEY`, `ADMIN_ID` (optional: `SITE_URL`, `MIRROR_REQUESTS_TO_SITE`, ...see `.env.example`).
3. **Volume** (important): service -> Settings -> Volumes -> add one, mount path `/data`.
   The bot reads `RAILWAY_VOLUME_MOUNT_PATH` automatically. Without a volume, `requests.json` is wiped on each deploy.
   (With `MIRROR_REQUESTS_TO_SITE=true` every new request is also saved into the website's own request list.)
4. Run **one** instance only (two instances = Telegram 409 conflict).

Start command is `node src/index.js` (see `railway.json`); it restarts on failure and shuts down cleanly on SIGTERM.

## Commands

- `/s Movie Name` (also `/s@YourBot Movie Name`, `/search`); in private chat plain text also searches
- `/help`
- Admin only, private chat: `/requests` (pending list), `/done <tmdb id>`

## Develop

```
npm install
npm test        # unit + offline end-to-end tests (fake Telegram/TMDB/site servers)
```
