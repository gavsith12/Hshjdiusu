// Builds the branded card image: real MovieManiaLK logo mark on a black header with a crimson rule,
// followed by the official TMDB poster. Uses `sharp` when it is installed; otherwise returns null
// and the bot falls back to sending the plain poster.

let sharpMod;
let tried = false;

async function loadSharp() {
  if (!tried) {
    tried = true;
    try {
      sharpMod = (await import('sharp')).default;
    } catch {
      sharpMod = null;
    }
  }
  return sharpMod;
}

export async function imageComposerAvailable() {
  return Boolean(await loadSharp());
}

const W = 500;
const HEADER = 76;
const RULE = 3;
const INK = '#0a0908';
const CRIMSON = '#e8262a';

export async function composeCard({ poster, logoPath }) {
  const sharp = await loadSharp();
  if (!sharp) return null;

  const logoSize = 48;
  const logo = await sharp(logoPath).resize(logoSize, logoSize).png().toBuffer();
  const rule = await sharp({ create: { width: W, height: RULE, channels: 3, background: CRIMSON } }).png().toBuffer();

  const overlays = [
    { input: logo, left: Math.round((W - logoSize) / 2), top: Math.round((HEADER - logoSize) / 2) },
    { input: rule, left: 0, top: HEADER },
  ];

  let bodyHeight;
  if (poster) {
    const body = await sharp(poster).resize({ width: W }).jpeg({ quality: 90 }).toBuffer();
    bodyHeight = (await sharp(body).metadata()).height;
    overlays.push({ input: body, left: 0, top: HEADER + RULE });
  } else {
    bodyHeight = 320;
    const body = await sharp({ create: { width: W, height: bodyHeight, channels: 3, background: '#141211' } }).png().toBuffer();
    const big = await sharp(logoPath).resize(140, 140).png().toBuffer();
    overlays.push({ input: body, left: 0, top: HEADER + RULE });
    overlays.push({ input: big, left: Math.round((W - 140) / 2), top: HEADER + RULE + Math.round((bodyHeight - 140) / 2) });
  }

  return sharp({ create: { width: W, height: HEADER + RULE + bodyHeight, channels: 3, background: INK } })
    .composite(overlays)
    .jpeg({ quality: 88 })
    .toBuffer();
}
