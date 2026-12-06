// Message text and keyboards. Telegram HTML parse mode, black/deep-red brand voice: short, clean, no emoji clutter.

import { esc, truncate } from './util.js';

export const BRAND = 'MOVIE MANIA LK';

const visibleLength = (html) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt);/g, 'x').length;

function runtimeText(min) {
  if (!min) return '';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

function votesText(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}K`;
  return String(n);
}

/**
 * @param status 'available' | 'missing' | 'unknown'
 */
export function buildCaption(movie, status, { limit = 1024 } = {}) {
  const lines = [];
  lines.push(`<b>${esc(movie.title)}</b>${movie.year ? ` <i>(${esc(movie.year)})</i>` : ''}`);
  if (movie.originalTitle && movie.originalTitle !== movie.title && movie.originalTitle.length <= 60) {
    lines.push(`<i>${esc(movie.originalTitle)}</i>`);
  }
  lines.push('');

  const rows = [];
  rows.push(['Rating', movie.votes > 0 ? `${movie.rating.toFixed(1)}/10  ·  ${votesText(movie.votes)} votes` : 'Not rated yet']);
  if (movie.runtime) rows.push(['Runtime', runtimeText(movie.runtime)]);
  if (movie.genres.length) rows.push(['Genre', movie.genres.slice(0, 3).join(', ')]);
  if (movie.language) rows.push(['Language', movie.language]);
  if (movie.director) rows.push(['Director', movie.director]);
  if (movie.cast.length) rows.push(['Cast', movie.cast.join(', ')]);
  for (const [k, v] of rows) lines.push(`<b>${k}</b>  ${esc(v)}`);

  const footer = [''];
  if (status === 'available') {
    footer.push('<b>Available on MovieManiaLK</b>');
  } else if (status === 'missing') {
    footer.push('<b>Not available on MovieManiaLK yet.</b>');
    footer.push('Tap the button below to request this movie.');
  } else {
    footer.push('<b>Availability could not be checked.</b>');
    footer.push('MovieManiaLK did not respond. Please try again in a moment.');
  }

  // Fit the overview into whatever room is left under Telegram's 1024-character caption limit.
  const compose = (overviewMax) => {
    const parts = [...lines];
    if (movie.overview && overviewMax > 0) {
      parts.push('', `<blockquote>${esc(truncate(movie.overview, overviewMax))}</blockquote>`);
    }
    return [...parts, ...footer].join('\n');
  };

  let max = 420;
  let text = compose(max);
  while (visibleLength(text) > limit - 10 && max > 0) {
    max -= 40;
    text = compose(max);
  }
  return text;
}

export function cardKeyboard(movie, availability, userId) {
  if (availability.status === 'available') {
    return [[{ text: 'WATCH ON MOVIEMANIALK', url: availability.url }]];
  }
  if (availability.status === 'missing') {
    return [[{ text: 'REQUEST THIS MOVIE', callback_data: `req:${movie.id}` }]];
  }
  return [[{ text: 'CHECK AGAIN', callback_data: `pick:${movie.id}:${userId}` }]];
}

export function pickerText(query) {
  return `<b>Select a movie</b>\nResults for “${esc(truncate(query, 60))}”`;
}

export function pickerKeyboard(options, userId) {
  const rows = options.map((r) => {
    const label = `${r.title}${r._year ? ` (${r._year})` : ''}`;
    return [{ text: truncate(label, 56), callback_data: `pick:${r.id}:${userId}` }];
  });
  rows.push([{ text: 'Cancel', callback_data: `x:${userId}` }]);
  return rows;
}

export const helpText = (username) =>
  [
    `<b>${BRAND}</b>`,
    'Search any movie and see instantly whether it is on MovieManiaLK.',
    '',
    '<b>Usage</b>',
    '/s Movie Name',
    '/s Dude 2025',
    '',
    username ? `In groups you can also use /s@${esc(username)} Movie Name` : '',
    'Add the release year to be more precise.',
  ]
    .filter((l, i, a) => !(l === '' && a[i - 1] === ''))
    .join('\n');
