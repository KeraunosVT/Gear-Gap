// backend/warMaps.js — the rules for a saved War Map: what a drawing may
// contain, and the limits on a map's name and size.
//
// Pure functions, so they're tested without a database. The routes are in
// ./admin/warMaps.js.
//
// The page sends its drawing list as-is. Everything here is about storing
// only what the page can draw: known shape types, finite numbers, real
// colours. Anything else in a shape is dropped rather than stored, and a shape
// that can't be drawn at all is left out, so a bad entry can never stop a map
// from opening again.

const MAX_SHAPES = 3000;
const MAX_POINTS = 4000;   // per freehand stroke
const MAX_TEXT = 300;
const MAX_NAME = 80;
const MAX_SIDE = 20000;    // px, either side of the map image
const MAX_COORD = 1e6;

// Matches the bucket's allowed types (migrations/25_war_maps.sql).
const EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

const COLOR_RE = /^#[0-9a-f]{6}$/i;
const ID_RE = /^[\w-]{1,64}$/;

// One decimal place is far below a screen pixel at any zoom the page allows,
// and keeps a long freehand stroke a fraction of its raw size.
const round = (v) => Math.round(v * 10) / 10;

function num(v, { min = -MAX_COORD, max = MAX_COORD } = {}) {
  const n = typeof v === 'number' ? v : Number.NaN;
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return round(n);
}

// A stroke width, font size or marker radius: positive and sane.
const positive = (v) => num(v, { min: 0.1, max: 5000 });

function cleanShape(s) {
  if (!s || typeof s !== 'object') return null;
  const id = typeof s.id === 'string' && ID_RE.test(s.id) ? s.id : null;
  const color = typeof s.color === 'string' && COLOR_RE.test(s.color) ? s.color.toLowerCase() : null;
  if (!id || !color) return null;

  switch (s.type) {
    case 'pen': {
      const width = positive(s.width);
      if (width === null || !Array.isArray(s.points)) return null;
      const points = [];
      for (const p of s.points.slice(0, MAX_POINTS)) {
        const x = Array.isArray(p) ? num(p[0]) : null;
        const y = Array.isArray(p) ? num(p[1]) : null;
        if (x !== null && y !== null) points.push([x, y]);
      }
      return points.length > 1 ? { id, type: 'pen', color, width, points } : null;
    }
    case 'arrow':
    case 'rect':
    case 'ellipse': {
      const width = positive(s.width);
      const [x1, y1, x2, y2] = [num(s.x1), num(s.y1), num(s.x2), num(s.y2)];
      if ([width, x1, y1, x2, y2].includes(null)) return null;
      return { id, type: s.type, color, width, x1, y1, x2, y2 };
    }
    case 'text': {
      const size = positive(s.size);
      const [x, y] = [num(s.x), num(s.y)];
      const text = typeof s.text === 'string' ? s.text.replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_TEXT) : '';
      if (size === null || x === null || y === null || !text) return null;
      return { id, type: 'text', color, size, x, y, text };
    }
    case 'marker': {
      const r = positive(s.r);
      const [x, y] = [num(s.x), num(s.y)];
      const n = Number.isInteger(s.n) && s.n >= 1 && s.n <= 999 ? s.n : null;
      if ([r, x, y, n].includes(null)) return null;
      return { id, type: 'marker', color, r, x, y, n };
    }
    default:
      return null;
  }
}

// The stored drawing list, or null if `input` isn't a list at all — that is a
// broken request, not a map with no drawings, and must not wipe one.
// Repeated ids keep the first, so selecting or erasing one never hits two.
function cleanShapes(input) {
  if (!Array.isArray(input)) return null;
  const seen = new Set();
  const out = [];
  for (const raw of input) {
    if (out.length >= MAX_SHAPES) break;
    const s = cleanShape(raw);
    if (s && !seen.has(s.id)) { seen.add(s.id); out.push(s); }
  }
  return out;
}

// Trimmed and single-spaced, or null when nothing is left.
function cleanName(v) {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  return s || null;
}

// A side of the map image, in px. Multipart fields arrive as strings.
function cleanSide(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_SIDE ? n : null;
}

// Postgres's "no such table", or PostgREST's word for the same thing.
const isMissingTable = (err) => Boolean(err) && (err.code === '42P01' || err.code === 'PGRST205');

module.exports = {
  MAX_SHAPES, MAX_POINTS, MAX_TEXT, MAX_NAME, MAX_SIDE, EXT_BY_MIME,
  cleanShape, cleanShapes, cleanName, cleanSide, isMissingTable,
};
