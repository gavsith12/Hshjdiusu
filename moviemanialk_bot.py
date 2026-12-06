"""
MovieManiaLK Telegram Bot  (/s movie search)
Usage in Telegram:   /s Dude 2025

Install:
    pip install python-telegram-bot==21.6 requests

Run:
    python moviemanialk_bot.py
"""

import html
import logging
import os
import re
from urllib.parse import quote

import requests
from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.constants import ParseMode
from telegram.ext import Application, CommandHandler, ContextTypes

# ================== CONFIG ==================
BOT_TOKEN = os.environ.get("BOT_TOKEN", "")      # Railway Variables walata danna (GitHub ekata nowe!)
SITE = "https://www.moviemanialk.com"
REQUEST_URL = f"{SITE}/request"                  # site eke request page eka
TELEGRAM_CHANNEL = "https://t.me/m_mania_lk"     # optional: channel button
MAX_OTHER_RESULTS = 4                            # welawata pennana wenath results
# ============================================

# /api/movies eka "X-Frontend-Access: true" header ekak illanawa
HEADERS = {
    "X-Frontend-Access": "true",
    "User-Agent": "Mozilla/5.0 (compatible; MovieManiaTelegramBot/1.0)",
    "Accept": "application/json",
}
SEO_SUFFIX = "-sinhala-subtitles"
TV_TYPES = {"tv", "series", "tv-series", "tvseries", "tvshows", "tv_shows",
            "tv-shows", "tv show", "tvshow", "show", "tv shows"}

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("moviebot")


def parse_query(text: str):
    """'Dude 2025' -> ('dude', 2025) | 'Dude' -> ('dude', None)"""
    text = " ".join(text.split())
    m = re.search(r"\b(19\d{2}|20\d{2})\b\s*$", text)
    year = int(m.group(1)) if m else None
    title = text[: m.start()].strip() if m else text
    return title or text, year


def is_tv(item: dict) -> bool:
    return str(item.get("type", "")).strip().lower() in TV_TYPES


def movie_url(item: dict) -> str:
    kind = "tv" if is_tv(item) else "movie"
    return f"{SITE}/{kind}/{quote(str(item['id']))}{SEO_SUFFIX}"


def search_site(title: str, limit: int = 30):
    try:
        r = requests.get(
            f"{SITE}/api/movies",
            params={"q": title, "limit": limit},
            headers=HEADERS,
            timeout=15,
        )
        r.raise_for_status()
        return r.json().get("movies", [])
    except Exception as e:
        log.error("Search failed: %s", e)
        return None  # None = site error, [] = no results


def rank(items, title: str, year):
    """Year match + exact title match issara."""
    t = title.lower().strip()

    def score(m):
        s = 0
        if str(m.get("title", "")).lower().strip() == t:
            s += 10
        if year and str(m.get("year", "")).strip() == str(year):
            s += 20
        return -s  # sort ascending => best first

    items = sorted(items, key=score)
    if year:
        same_year = [m for m in items if str(m.get("year", "")).strip() == str(year)]
        if same_year:
            return same_year + [m for m in items if m not in same_year]
    return items


def build_caption(m: dict) -> str:
    lines = [f"🎬 <b>{html.escape(str(m.get('title', '')))}</b>"
             + (f" ({html.escape(str(m['year']))})" if m.get("year") else "")]
    meta = []
    if m.get("rating"):
        meta.append(f"⭐ {html.escape(str(m['rating']))}")
    if m.get("quality"):
        meta.append(f"📀 {html.escape(str(m['quality']))}")
    if m.get("language"):
        meta.append(f"🗣 {html.escape(str(m['language']))}")
    if meta:
        lines.append("  |  ".join(meta))
    genre = m.get("genre")
    if isinstance(genre, list):
        genre = ", ".join(map(str, genre))
    if genre:
        lines.append(f"🎭 {html.escape(str(genre))}")
    if is_tv(m):
        lines.append("📺 TV Series")
    desc = str(m.get("description") or "").strip()
    if desc:
        lines.append("")
        lines.append("📝 " + html.escape(desc[:450] + ("..." if len(desc) > 450 else "")))
    lines.append("")
    lines.append("👇 Download / Watch karanna link eka click karanna")
    return "\n".join(lines)[:1024]


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "🎬 MovieMania LK Bot\n\nMovie / TV show ekak hoyanna:\n/s Dude 2025"
    )


async def search_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE):
    raw = " ".join(context.args).strip()
    if not raw:
        await update.message.reply_text("Movie eke nama danna 😅\nUdaharanaya: /s Dude 2025")
        return

    wait = await update.message.reply_text("🔎 Hoyanawa...")
    title, year = parse_query(raw)
    items = search_site(title)

    if items is None:
        await wait.edit_text("⚠️ Site ekata connect wenna beri una. Poddak inna ayeth try karanna.")
        return

    items = rank(items, title, year)
    # Year ekak dunna nam, e year eke movie nathnam "naha" kiyanawa
    if year:
        items = [m for m in items if str(m.get("year", "")).strip() == str(year)]

    if not items:
        kb = InlineKeyboardMarkup([
            [InlineKeyboardButton("📩 Movie Request Karanna", url=REQUEST_URL)],
            [InlineKeyboardButton("📢 Telegram Channel", url=TELEGRAM_CHANNEL)],
        ])
        await wait.edit_text(
            f"😔 <b>{html.escape(raw)}</b> apage site eke naha.\n"
            f"Pahala button eken request ekak danna 👇",
            parse_mode=ParseMode.HTML,
            reply_markup=kb,
        )
        return

    best, others = items[0], items[1 : 1 + MAX_OTHER_RESULTS]
    rows = [[InlineKeyboardButton("🔗 Movie Page", url=movie_url(best))]]
    for o in others:
        label = f"{o.get('title', '')} ({o.get('year', '')})".strip()
        rows.append([InlineKeyboardButton(f"🎞 {label}"[:60], url=movie_url(o))])
    kb = InlineKeyboardMarkup(rows)
    caption = build_caption(best)

    await wait.delete()
    poster = best.get("poster")
    try:
        if poster:
            await update.message.reply_photo(
                photo=poster, caption=caption, parse_mode=ParseMode.HTML, reply_markup=kb
            )
            return
    except Exception as e:
        log.warning("Poster send failed (%s): %s", poster, e)
    await update.message.reply_text(caption, parse_mode=ParseMode.HTML, reply_markup=kb)


def main():
    if not BOT_TOKEN:
        raise SystemExit("BOT_TOKEN environment variable eka set karala naha")
    app = Application.builder().token(BOT_TOKEN).build()
    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("s", search_cmd))
    log.info("Bot started ✅")
    app.run_polling()


if __name__ == "__main__":
    main()
