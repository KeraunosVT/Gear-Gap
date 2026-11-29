// frontend/src/components/warmap/shapes.jsx — the drawings on a war map.
//
// Every shape is stored in the map image's own pixel space, so it stays put
// on the terrain however far you zoom or pan, and an export at the image's
// natural size needs no conversion. Sizes are scaled by `unit` (a thousandth
// of the image's longer side) so "Medium" looks the same on a 900px
// screenshot and a 4000px map.

export const COLORS = [
  { id: 'red', hex: '#ef4444' },
  { id: 'orange', hex: '#f97316' },
  { id: 'yellow', hex: '#facc15' },
  { id: 'green', hex: '#22c55e' },
  { id: 'blue', hex: '#3b82f6' },
  { id: 'purple', hex: '#a855f7' },
  { id: 'white', hex: '#ffffff' },
  { id: 'black', hex: '#111111' },
];

// Markers and text read on a light swatch need dark ink.
const LIGHT = new Set(['#facc15', '#ffffff']);
export const inkOn = (hex) => (LIGHT.has(hex) ? '#111111' : '#ffffff');

export const SIZES = ['s', 'm', 'l'];
const STROKE = { s: 3, m: 6, l: 10 };
const FONT = { s: 18, m: 28, l: 42 };
const MARKER = { s: 12, m: 17, l: 24 };

export const unitFor = (w, h) => Math.max(w, h) / 1000;
export const strokeFor = (size, unit) => STROKE[size] * unit;
export const fontFor = (size, unit) => FONT[size] * unit;
export const markerFor = (size, unit) => MARKER[size] * unit;

// Text is drawn in a system face so an exported PNG (rendered from a detached
// SVG, which can't load the page's web fonts) matches what was on screen.
export const TEXT_FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';

export function translate(s, dx, dy) {
  switch (s.type) {
    case 'pen': return { ...s, points: s.points.map(([x, y]) => [x + dx, y + dy]) };
    case 'arrow':
    case 'rect':
    case 'ellipse': return { ...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy };
    default: return { ...s, x: s.x + dx, y: s.y + dy };
  }
}

// Too small to be anything but a stray click.
export function isMeaningful(s, unit) {
  if (s.type === 'pen') return s.points.length > 1;
  if (s.type === 'arrow') return Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 8 * unit;
  if (s.type === 'rect' || s.type === 'ellipse') return Math.abs(s.x2 - s.x1) > 4 * unit && Math.abs(s.y2 - s.y1) > 4 * unit;
  return true;
}

// Approximate for text (no measuring pass); close enough for an outline.
export function bbox(s) {
  switch (s.type) {
    case 'pen': {
      const xs = s.points.map((p) => p[0]);
      const ys = s.points.map((p) => p[1]);
      const pad = s.width / 2;
      return { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, w: Math.max(...xs) - Math.min(...xs) + 2 * pad, h: Math.max(...ys) - Math.min(...ys) + 2 * pad };
    }
    case 'arrow':
    case 'rect':
    case 'ellipse': {
      const pad = s.type === 'arrow' ? headLen(s.width) * 0.6 : s.width / 2;
      const x = Math.min(s.x1, s.x2) - pad;
      const y = Math.min(s.y1, s.y2) - pad;
      return { x, y, w: Math.abs(s.x2 - s.x1) + 2 * pad, h: Math.abs(s.y2 - s.y1) + 2 * pad };
    }
    case 'text': return { x: s.x, y: s.y, w: Math.max(1, s.text.length) * s.size * 0.58, h: s.size * 1.15 };
    case 'marker': return { x: s.x - s.r, y: s.y - s.r, w: 2 * s.r, h: 2 * s.r };
    default: return { x: 0, y: 0, w: 0, h: 0 };
  }
}

const headLen = (width) => Math.max(width * 3.5, width + 10);

function ArrowShape({ s }) {
  const ang = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
  const len = Math.min(headLen(s.width), Math.hypot(s.x2 - s.x1, s.y2 - s.y1));
  const bx = s.x2 - len * Math.cos(ang);
  const by = s.y2 - len * Math.sin(ang);
  const half = len * 0.6;
  const px = -Math.sin(ang) * half;
  const py = Math.cos(ang) * half;
  return (
    <>
      <line x1={s.x1} y1={s.y1} x2={bx} y2={by} stroke={s.color} strokeWidth={s.width} strokeLinecap="round" />
      <polygon points={`${s.x2},${s.y2} ${bx + px},${by + py} ${bx - px},${by - py}`} fill={s.color} stroke={s.color} strokeWidth={s.width * 0.4} strokeLinejoin="round" />
    </>
  );
}

// The visible mark plus, for thin strokes, a wide invisible one, so a line is
// easy to grab with the select and eraser tools.
function ShapeBody({ s, hit }) {
  switch (s.type) {
    case 'pen': {
      const d = s.points.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
      return (
        <>
          <path d={d} fill="none" stroke="transparent" strokeWidth={s.width + hit} strokeLinecap="round" strokeLinejoin="round" />
          <path d={d} fill="none" stroke={s.color} strokeWidth={s.width} strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
    }
    case 'arrow':
      return (
        <>
          <line x1={s.x1} y1={s.y1} x2={s.x2} y2={s.y2} stroke="transparent" strokeWidth={s.width + hit} strokeLinecap="round" />
          <ArrowShape s={s} />
        </>
      );
    case 'rect':
      return (
        <rect
          x={Math.min(s.x1, s.x2)} y={Math.min(s.y1, s.y2)} width={Math.abs(s.x2 - s.x1)} height={Math.abs(s.y2 - s.y1)}
          fill={s.color} fillOpacity={0.16} stroke={s.color} strokeWidth={s.width} strokeLinejoin="round"
          strokeDasharray={`${s.width * 3} ${s.width * 1.6}`}
        />
      );
    case 'ellipse':
      return (
        <ellipse
          cx={(s.x1 + s.x2) / 2} cy={(s.y1 + s.y2) / 2} rx={Math.abs(s.x2 - s.x1) / 2} ry={Math.abs(s.y2 - s.y1) / 2}
          fill={s.color} fillOpacity={0.16} stroke={s.color} strokeWidth={s.width}
        />
      );
    case 'text':
      // A dark halo (paint-order stroke) keeps a note readable on busy terrain.
      return (
        <text
          x={s.x} y={s.y} dominantBaseline="hanging" fontFamily={TEXT_FONT} fontWeight="700" fontSize={s.size}
          fill={s.color} stroke={s.color === '#111111' ? '#ffffff' : '#000000'} strokeWidth={s.size * 0.16}
          strokeLinejoin="round" paintOrder="stroke" style={{ whiteSpace: 'pre' }}
        >
          {s.text}
        </text>
      );
    case 'marker':
      return (
        <>
          <circle cx={s.x} cy={s.y} r={s.r} fill={s.color} stroke={s.color === '#ffffff' ? '#111111' : '#ffffff'} strokeWidth={s.r * 0.18} />
          <text
            x={s.x} y={s.y} textAnchor="middle" dominantBaseline="central" fontFamily={TEXT_FONT}
            fontWeight="800" fontSize={s.r * (String(s.n).length > 1 ? 1.0 : 1.25)} fill={inkOn(s.color)}
          >
            {s.n}
          </text>
        </>
      );
    default:
      return null;
  }
}

export function Shape({ s, hit }) {
  return (
    <g data-shape-id={s.id}>
      <ShapeBody s={s} hit={hit} />
    </g>
  );
}

// Dashed outline round the selected shape. `data-ui` marks it as screen-only
// so the export strips it out.
export function SelectionBox({ s }) {
  const b = bbox(s);
  const pad = 4;
  return (
    <rect
      data-ui="1" x={b.x - pad} y={b.y - pad} width={b.w + 2 * pad} height={b.h + 2 * pad}
      fill="none" stroke="#ffffff" strokeWidth={1.5} strokeDasharray="6 4"
      vectorEffect="non-scaling-stroke" pointerEvents="none"
      style={{ filter: 'drop-shadow(0 0 1px #000)' }}
    />
  );
}
