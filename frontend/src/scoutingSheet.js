// frontend/src/scoutingSheet.js — draws the scouting report as one picture.
//
// The server decides what's in it (backend/scouting.js buildScoutingSheet);
// this only lays it out: Interests and Feuds as two tables side by side, with
// the guild notes and then the meta items under Interests; priority players
// are bold at the top of their group. The picture is
// what gets posted to Discord, so it's drawn at twice its size to stay sharp
// when someone taps to enlarge it.
//
// Every block is drawn by a function that returns its height. The whole
// layout runs once on a scratch canvas to learn the height, then again on the
// real one, so measuring and drawing can never disagree.

const W = 1100;
const PAD = 20;
const GAP = 14;
const COL_W = (W - PAD * 2 - GAP) / 2;
const SCALE = 2;

const FONT = '"Segoe UI", system-ui, -apple-system, Roboto, "Noto Sans", sans-serif';
const C = {
  bg: '#17181b', table: '#1e1f23', line: '#2a2c31', rowLine: '#24262b', groupLine: '#34363c',
  ink: '#dbdee1', head: '#f2f3f5', mute: '#949ba4', bandInk: '#17181b',
  gold: '#c9973a', red: '#c0454a', blue: '#5b8ac2',
};

const font = (size, weight = 400) => `${weight} ${size}px ${FONT}`;

// Text cut with an ellipsis to fit `max` pixels.
function fit(ctx, text, max) {
  const s = String(text ?? '');
  if (ctx.measureText(s).width <= max) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${s.slice(0, mid)}…`).width <= max) lo = mid; else hi = mid - 1;
  }
  return `${s.slice(0, lo).trimEnd()}…`;
}

// Lines of at most `max` pixels, breaking at spaces and keeping the text's own
// line breaks. A word too long for a line is cut to fit.
function wrap(ctx, text, max) {
  const out = [];
  String(text ?? '').split('\n').forEach((para) => {
    let line = '';
    para.split(/\s+/).filter(Boolean).forEach((word) => {
      const next = line ? `${line} ${word}` : word;
      if (ctx.measureText(next).width <= max) { line = next; return; }
      if (line) out.push(line);
      line = ctx.measureText(word).width <= max ? word : fit(ctx, word, max);
    });
    out.push(line);
  });
  while (out.length > 1 && out[out.length - 1] === '') out.pop();
  return out;
}

function box(ctx, x, y, w, h) {
  ctx.fillStyle = C.table;
  ctx.strokeStyle = C.line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 6); else ctx.rect(x + 0.5, y + 0.5, w - 1, h - 1);
  ctx.fill();
  ctx.stroke();
}

function band(ctx, x, y, w, label, color) {
  const h = 28;
  ctx.save();
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, [6, 6, 0, 0]); else ctx.rect(x, y, w, h);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
  ctx.fillStyle = C.bandInk;
  ctx.font = font(14, 700);
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + 12, y + h / 2 + 1);
  return h;
}

function headerRow(ctx, x, y, cols) {
  const h = 24;
  ctx.font = font(11.5, 600);
  ctx.fillStyle = C.mute;
  ctx.textBaseline = 'middle';
  cols.forEach((c) => ctx.fillText(c.label, x + c.x, y + h / 2));
  ctx.fillStyle = C.line;
  ctx.fillRect(x + 1, y + h - 1, cols.w - 2, 1);
  return h;
}

// A note or empty message inside a table: wrapped, muted.
function message(ctx, x, y, w, text, color = C.mute) {
  ctx.font = font(13);
  const lines = wrap(ctx, text, w - 24);
  ctx.fillStyle = color;
  ctx.textBaseline = 'alphabetic';
  lines.forEach((l, i) => ctx.fillText(l, x + 12, y + 22 + i * 19));
  return 14 + lines.length * 19;
}

// Interests or Feuds: Role | Player | Class | Party, a row per player, the
// group's label on its first row. A player's note is a small line under the
// name.
function rolesTable(ctx, x, y, title, color, groups, empty) {
  const w = COL_W;
  const cols = [
    { label: 'Role', x: 12, w: 118 },
    { label: 'Player', x: 136, w: 150 },
    { label: 'Class', x: 292, w: 128 },
    { label: 'Party', x: 426, w: w - 426 - 10 },
  ];
  cols.w = w;
  const rowH = (r) => (r.note ? 42 : 28);

  ctx.font = font(13);
  const bodyH = groups.length
    ? 24 + groups.reduce((n, g) => n + g.rows.reduce((m, r) => m + rowH(r), 0), 0)
    : 14 + wrap(ctx, empty, w - 24).length * 19;
  const h = 28 + bodyH + 4;

  box(ctx, x, y, w, h);
  band(ctx, x, y, w, title, color);
  let cy = y + 28;
  if (!groups.length) {
    message(ctx, x, cy, w, empty);
    return h;
  }
  cy += headerRow(ctx, x, cy, cols);
  groups.forEach((g, gi) => g.rows.forEach((r, ri) => {
    if (gi || ri) {
      ctx.fillStyle = ri === 0 ? C.groupLine : C.rowLine;
      ctx.fillRect(x + 1, cy, w - 2, 1);
    }
    ctx.textBaseline = 'alphabetic';
    if (ri === 0) {
      ctx.font = font(12.5, 600);
      ctx.fillStyle = C.mute;
      ctx.fillText(fit(ctx, g.label, cols[0].w), x + cols[0].x, cy + 19);
    }
    // Priority players are listed first in their group, in bold.
    ctx.font = r.priority ? font(13.5, 700) : font(13.5);
    ctx.fillStyle = r.priority ? C.head : C.ink;
    ctx.fillText(fit(ctx, r.name, cols[1].w), x + cols[1].x, cy + 19);
    if (r.note) {
      ctx.font = font(11.5);
      ctx.fillStyle = C.mute;
      ctx.fillText(fit(ctx, r.note, w - cols[1].x - 10), x + cols[1].x, cy + 35);
    }
    ctx.font = font(13);
    ctx.fillStyle = C.ink;
    ctx.fillText(fit(ctx, r.class, cols[2].w), x + cols[2].x, cy + 19);
    ctx.fillText(fit(ctx, r.party, cols[3].w), x + cols[3].x, cy + 19);
    cy += rowH(r);
  }));
  return h;
}

function notesTable(ctx, x, y, notes) {
  const w = COL_W;
  ctx.font = font(13);
  const lines = notes ? wrap(ctx, notes, w - 24) : ['No guild notes yet.'];
  const h = 28 + 16 + lines.length * 19 + 4;
  box(ctx, x, y, w, h);
  band(ctx, x, y, w, 'Guild notes', C.blue);
  ctx.font = font(13);
  ctx.fillStyle = notes ? C.ink : C.mute;
  ctx.textBaseline = 'alphabetic';
  lines.forEach((l, i) => ctx.fillText(l, x + 12, y + 28 + 24 + i * 19));
  return h;
}

function metaTable(ctx, x, y, meta) {
  const w = COL_W;
  const itemW = 140;
  const listX = 12 + itemW + 8;
  const listW = w - listX - 12;
  ctx.font = font(13);
  const rows = meta.map((m) => ({ item: m.item, lines: wrap(ctx, m.players.join(', '), listW) }));
  let h = 28;
  if (!rows.length) {
    h += 34 + 4;
  } else {
    h += 24 + rows.reduce((n, r) => n + 10 + r.lines.length * 18, 0) + 4;
  }
  box(ctx, x, y, w, h);
  band(ctx, x, y, w, 'Meta items', C.blue);
  let cy = y + 28;
  if (!rows.length) {
    message(ctx, x, cy, w, 'Nobody ticked carries a meta item.');
    return h;
  }
  const cols = [{ label: 'Item', x: 12 }, { label: 'Carried by', x: listX }];
  cols.w = w;
  cy += headerRow(ctx, x, cy, cols);
  rows.forEach((r, i) => {
    if (i) { ctx.fillStyle = C.rowLine; ctx.fillRect(x + 1, cy, w - 2, 1); }
    ctx.textBaseline = 'alphabetic';
    ctx.font = font(13, 700);
    ctx.fillStyle = C.head;
    ctx.fillText(fit(ctx, r.item, itemW), x + 12, cy + 19);
    ctx.font = font(13);
    ctx.fillStyle = C.ink;
    r.lines.forEach((l, li) => ctx.fillText(l, x + listX, cy + 19 + li * 18));
    cy += 10 + r.lines.length * 18;
  });
  return h;
}

// The whole picture; returns its height.
function layout(ctx, sheet) {
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, 100000);

  ctx.textBaseline = 'alphabetic';
  ctx.font = font(22, 700);
  ctx.fillStyle = C.head;
  ctx.fillText(fit(ctx, sheet.title, W - PAD * 2), PAD, PAD + 22);
  ctx.font = font(13);
  ctx.fillStyle = C.mute;
  ctx.fillText(fit(ctx, sheet.subtitle, W - PAD * 2), PAD, PAD + 42);
  const top = PAD + 58;

  const empty = sheet.notice || 'None of their priority players here.';
  let left = top;
  left += rolesTable(ctx, PAD, left, 'Interests', C.gold, sheet.interests, empty) + GAP;
  left += notesTable(ctx, PAD, left, sheet.notes) + GAP;
  left += metaTable(ctx, PAD, left, sheet.meta);

  const rightX = PAD + COL_W + GAP;
  const right = top + rolesTable(ctx, rightX, top, 'Feuds', C.red, sheet.feuds,
    sheet.notice ? '—' : 'None of their priority players here.');

  return Math.max(left, right) + PAD;
}

/** Draws `sheet` (from GET /api/admin/scouting/sheet) and returns the canvas. */
export function renderScoutingSheet(sheet) {
  const scratch = document.createElement('canvas').getContext('2d');
  const h = Math.ceil(layout(scratch, sheet));

  const canvas = document.createElement('canvas');
  canvas.width = W * SCALE;
  canvas.height = h * SCALE;
  const ctx = canvas.getContext('2d');
  ctx.scale(SCALE, SCALE);
  layout(ctx, sheet);
  return canvas;
}
