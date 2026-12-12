import { useState, useEffect, useMemo, useRef, forwardRef } from 'react';
import axios from 'axios';
import {
  DndContext, DragOverlay, PointerSensor, useSensor, useSensors, useDroppable, closestCorners, pointerWithin,
} from '@dnd-kit/core';
import {
  SortableContext, useSortable, arrayMove, verticalListSortingStrategy, rectSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useAuth } from '../auth';
import RestrictedGate from '../components/ui/RestrictedGate';
import Button from '../components/ui/Button';
import { PageShell } from '../components/ui/PageShell';
import { todayInGuildTz, fmtTimeEst, eventsForGuildDay, isAfterMidnight } from '../timeUtils';
import {
  Save, Trash2, Send, Plus, Copy, RefreshCw, CalendarOff, CalendarDays, CalendarCheck, ClipboardList, X,
  AlertTriangle, Clock, Pencil, ChevronDown, LayoutTemplate, Info, Eraser,
} from 'lucide-react';
import { BUILD_CHIP_ON, KIND_BUILD } from '../buildColors';
import ErrorBanner from '../components/ui/ErrorBanner';
import {
  ROLES, PARTY_SIZE, partyMakeup, poolView, boardSignature, rosterForOccasion, rosterOccasionKey, loadsAsCopy, occasionPick,
  boardFromLayout, layoutSummary, fromDefaultName,
} from '../partyBoard';

const DAY_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Tank blue, healer green, DPS orange. Red is kept for problems only (LOA,
// conflicts), so a party full of DPS no longer looks like an error.
const ROLE_STYLE = {
  Tank:   { dot: 'bg-sky-400',     ring: 'border-l-sky-400',     text: 'text-sky-600 dark:text-sky-400' },
  Healer: { dot: 'bg-emerald-400', ring: 'border-l-emerald-400', text: 'text-emerald-700 dark:text-emerald-400' },
  DPS:    { dot: 'bg-orange-400',  ring: 'border-l-orange-400',  text: 'text-orange-600 dark:text-orange-400' },
};
const WARN_TEXT = 'text-amber-700 dark:text-amber-400';
const GOOD_TEXT = 'text-emerald-700 dark:text-emerald-400';
// Twelve numbered parties, then the standby group. The standby group is the
// last slot rather than a numbered party, so it's named for what it's used for
// and sits on the bench beside Absent. It is still saved and posted like any
// other party, and still renameable.
//
// Party 12 is 'p13', not 'p12': 'p12' was the standby group's id while the
// board had eleven parties, and saved rosters hold their Fill members under
// it. Giving it back to Party 12 would move those members out of Fill. Names
// come from position, so 'p13' is still called Party 12.
const FILL_PARTY_ID = 'p12';
const PARTY_IDS = [...Array.from({ length: 11 }, (_, i) => `p${i + 1}`), 'p13', FILL_PARTY_ID];
const BOARD_PARTY_IDS = PARTY_IDS.filter((id) => id !== FILL_PARTY_ID);

// Everyone not placed in a party or Absent sits in one pool. It's shown as a
// box per role, but the boxes are views onto that one list, so changing a role
// or the PvP/PvE mode moves nobody, and dropping on any box returns someone to
// the pool (where they show under their own role).
// Every class a member picked, PvP and PvE alike, without repeats. The board's
// current mode's come first, so its main class stays the default.
const memberClasses = (member, mode) => {
  const [first, second] = mode === 'pve'
    ? [member.pve_classes, member.pvp_classes]
    : [member.pvp_classes, member.pve_classes];
  return [...new Set([...(first || []), ...(second || [])].filter(Boolean))];
};

const initItems = () => ({
  pool: [],
  absent: [],
  ...Object.fromEntries(PARTY_IDS.map((id) => [id, []])),
});
const initNames = () => Object.fromEntries(
  PARTY_IDS.map((id, i) => [id, id === FILL_PARTY_ID ? 'Fill' : `Party ${i + 1}`]),
);
const POOL_BOX_PREFIX = 'pool:';
const POOL_BOXES = [
  { key: 'Tank', label: 'Tank', plural: 'tanks' },
  { key: 'DPS', label: 'DPS', plural: 'DPS' },
  { key: 'Healer', label: 'Healer', plural: 'healers' },
];
// Which pool boxes are folded, per viewer. A convenience only, so a blocked or
// empty store just means everything starts open.
const POOL_COLLAPSED_KEY = 'parties.poolCollapsed';
const readPoolCollapsed = () => {
  try {
    const v = JSON.parse(localStorage.getItem(POOL_COLLAPSED_KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
};
// Where a drag is over: whatever is under the pointer (the smallest thing
// first, so a member card beats the box it's in), and only when the pointer
// is in a gap, the nearest by corners. closestCorners alone ignores what the
// pointer is inside, so the wide, short Fill and Absent boxes lost to a party
// card or member nearby even with the pointer right over them.
const collisionDetection = (args) => {
  const under = pointerWithin(args);
  return under.length ? under : closestCorners(args);
};
const findContainer = (id, src) => {
  if (id in src) return id;
  if (String(id).startsWith(POOL_BOX_PREFIX)) return 'pool';
  return Object.keys(src).find((k) => src[k].includes(id));
};

const ROLE_COLOR = { Tank: '#38bdf8', DPS: '#fb923c', Healer: '#4ade80' };
const ROLE_SYMBOL = { Tank: '🛡️', DPS: '⚔️', Healer: '💚' };
// Seeding falls back to whoever's left in this order when the role a seat
// wants has run out, so a party missing a tank takes a DPS before a healer.
const SEED_FALLBACK = ['Tank', 'DPS', 'Healer'];

// Whether an absence is definite enough to act on. A `partial` entry from
// /loa/unavailable is time-scoped and couldn't be checked against an event time
// (because no single event was picked), so it's a prompt to look at the window
// rather than grounds for benching — someone out after 8pm is fine for the 6pm.
// Those stay on the board flagged; only definite absences are moved.
const isFullyOut = (loa, id) => {
  const entry = loa.get(id);
  return Boolean(entry) && !entry.partial;
};

const LOA_TYPE_LABEL = { event: 'Out this event', range: 'Away (date range)', recurring: 'Out weekly' };

// What the Defaults tab reads LOA and signups as. A default isn't for any one
// night, so nobody is out and nobody has signed up.
const NO_ONE = new Map();
const DEFAULT_MODES = ['pvp', 'pve'];
const shortDay = (iso) => (iso
  ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  : '');

// Compact time for the inline card label, where a full "7:00 PM ET – 8:00 PM ET"
// is far too wide. The tooltip carries the fully qualified version.
const shortTime = (t) => fmtTimeEst(t).replace(' ET', '').replace(':00', '');

// Human summary of an absence for a card tooltip: the window if there is one,
// otherwise what kind of absence it is, plus the reason.
function loaSummary(loa) {
  if (!loa) return null;
  const when = loa.start_time
    ? (loa.end_time
      ? `Out ${fmtTimeEst(loa.start_time)} – ${fmtTimeEst(loa.end_time)}`
      : `Out from ${fmtTimeEst(loa.start_time)} on`)
    : LOA_TYPE_LABEL[loa.type] || 'On leave of absence';
  return loa.reason ? `${when} — ${loa.reason}` : when;
}

// Greedy wrap of a comma-separated name list to a pixel width.
function wrapNames(names, ctx, maxW) {
  const lines = [];
  let line = '';
  names.forEach((name, i) => {
    const piece = name + (i < names.length - 1 ? ',' : '');
    const candidate = line ? `${line} ${piece}` : piece;
    if (line && ctx.measureText(candidate).width > maxW) { lines.push(line); line = piece; }
    else line = candidate;
  });
  if (line) lines.push(line);
  return lines;
}

function renderRosterImage(partyIds, items, partyNames, roles, byId, classMode, classAssignments, absentWhy) {
  const parties = partyIds.filter((pid) => items[pid].length > 0);
  if (parties.length === 0) return null;

  const cols = Math.min(parties.length, 4);
  const rows = Math.ceil(parties.length / cols);
  const colW = 260;
  const rowH = 32;
  const headerH = 36;
  const padX = 20;
  const padY = 20;
  const gapX = 16;
  const gapY = 16;
  const titleH = 48;

  const maxMembers = Math.max(...parties.map((pid) => items[pid].length));
  const cardH = headerH + maxMembers * rowH + 12;
  const w = padX * 2 + cols * colW + (cols - 1) * gapX;

  // Members an LOA is holding out, posted so they can see they were accounted
  // for and so anyone who forgot to file notices they were expected. Members an
  // officer benched are deliberately left off: that's a roster decision, not an
  // availability fact, and publishing it reads as a callout.
  const onLeave = (items.absent || [])
    .filter((id) => (absentWhy || {})[id] === 'loa')
    .map((id) => byId[id]?.name || 'Unknown');
  // Wrapping needs text metrics before the real canvas can be sized, so measure
  // on a throwaway context using the same font the footer renders with.
  const leaveLineH = 16;
  let leaveLines = [];
  if (onLeave.length) {
    const measure = document.createElement('canvas').getContext('2d');
    measure.font = '12px sans-serif';
    leaveLines = wrapNames(onLeave, measure, w - padX * 2 - 24);
  }
  const leaveH = leaveLines.length ? 34 + leaveLines.length * leaveLineH : 0;

  const h = padY + titleH + rows * cardH + (rows - 1) * gapY
    + (leaveH ? gapY + leaveH : 0) + padY;

  const canvas = document.createElement('canvas');
  canvas.width = w * 2;
  canvas.height = h * 2;
  const ctx = canvas.getContext('2d');
  ctx.scale(2, 2);

  // Background
  ctx.fillStyle = '#121214';
  ctx.fillRect(0, 0, w, h);

  // Title
  ctx.fillStyle = '#d64545';
  ctx.font = 'bold 11px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('ROSTER', w / 2, padY + 14);
  ctx.fillStyle = '#ececeb';
  ctx.font = 'bold 20px sans-serif';
  ctx.fillText(partyNames[parties[0]]?.replace(/Party \d+/, '').trim() ? '' : 'Parties', w / 2, padY + 36);

  parties.forEach((pid, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = padX + col * (colW + gapX);
    const y = padY + titleH + row * (cardH + gapY);

    // Card background
    ctx.fillStyle = '#1b1b1e';
    ctx.strokeStyle = '#2c2c30';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x, y, colW, cardH, 4);
    ctx.fill();
    ctx.stroke();

    // Party name header
    ctx.fillStyle = '#d64545';
    ctx.font = 'bold 13px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(partyNames[pid] || `Party ${idx + 1}`, x + 10, y + 22);

    // Count
    ctx.fillStyle = '#8a8a8d';
    ctx.font = '11px monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`${items[pid].length}/${PARTY_SIZE}`, x + colW - 10, y + 22);

    // Members
    items[pid].forEach((memberId, mi) => {
      const member = byId[memberId] || { name: 'Unknown' };
      const role = roles[memberId] || '';
      const my = y + headerH + mi * rowH;

      const cls = classAssignments?.[classMode]?.[memberId] || memberClasses(member, classMode)[0] || '';

      // Role color bar
      if (ROLE_COLOR[role]) {
        ctx.fillStyle = ROLE_COLOR[role];
        ctx.fillRect(x + 8, my + 2, 3, rowH - 6);
      }

      // Role symbol
      ctx.font = '12px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#8a8a8d';
      if (ROLE_SYMBOL[role]) {
        ctx.fillText(ROLE_SYMBOL[role], x + 16, my + 20);
      }

      // Class (right-aligned)
      const classW = 78;
      if (cls) {
        ctx.fillStyle = '#d64545';
        ctx.font = '10px sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(cls, x + colW - 10, my + 20, classW);
      }

      // Name
      ctx.fillStyle = '#ececeb';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'left';
      const nameX = x + (role ? 36 : 16);
      const maxW = colW - nameX + x - 10 - (cls ? classW + 6 : 0);
      ctx.fillText(member.name || 'Unknown', nameX, my + 20, maxW);
    });
  });

  if (leaveLines.length) {
    const fy = padY + titleH + rows * cardH + (rows - 1) * gapY + gapY;
    ctx.fillStyle = '#1b1b1e';
    ctx.strokeStyle = '#2c2c30';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(padX, fy, w - padX * 2, leaveH, 4);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#d64545';
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`ON LEAVE (${onLeave.length})`, padX + 12, fy + 20);

    ctx.fillStyle = '#8a8a8d';
    ctx.font = '12px sans-serif';
    leaveLines.forEach((line, i) => ctx.fillText(line, padX + 12, fy + 40 + i * leaveLineH));
  }

  return canvas;
}

export default function Parties() {
  const { can } = useAuth();

  const [members, setMembers] = useState([]);
  const [extra, setExtra] = useState({});
  const [items, setItems] = useState(initItems);
  const [partyNames, setPartyNames] = useState(initNames);
  // Role (Tank/DPS/Healer) is tracked separately per PvP/PvE mode, same as
  // classAssignments — someone can be a Tank for one and a Healer for the other.
  const [rolesByMode, setRolesByMode] = useState({ pvp: {}, pve: {} });
  const [saved, setSaved] = useState([]);
  const [savedReady, setSavedReady] = useState(false);
  // The roster the saved-rosters dropdown shows: whichever is open, or the one
  // a copy was just made from. Set when a load succeeds, never by the select
  // itself, so a cancelled load leaves it showing what's on the board.
  const [pickId, setPickId] = useState('');
  const [rosterId, setRosterId] = useState(null);
  const [rosterName, setRosterName] = useState('');
  const [filter, setFilter] = useState('');
  const [poolCollapsed, setPoolCollapsed] = useState(readPoolCollapsed);
  const togglePoolBox = (key) => setPoolCollapsed((prev) => {
    const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
    try { localStorage.setItem(POOL_COLLAPSED_KEY, JSON.stringify(next)); } catch { /* per-viewer nicety only */ }
    return next;
  });
  const [signedOnly, setSignedOnly] = useState(false);
  const [activeId, setActiveId] = useState(null);
  // Click-to-place: the member picked up by a click, waiting for a click on
  // where they go. The drag-free way to build a board.
  const [selected, setSelected] = useState(null);
  const [loadingMembers, setLoadingMembers] = useState(true);
  const [membersError, setMembersError] = useState('');
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loaDate, setLoaDate] = useState(todayInGuildTz);
  const [loaEvent, setLoaEvent] = useState('');
  // discord_id → the absence that applies to the current occasion (type, time
  // window, reason, and whether it's `partial`). A Map rather than a set of ids
  // so cards can explain *how* someone is out, not just that they are.
  const [loaById, setLoaById] = useState(new Map());
  // What changed in the LOA picture between when a roster was saved and now.
  // Set by load(), cleared once the officer acts on it or moves the occasion.
  const [loaDiff, setLoaDiff] = useState(null);
  // discord_id → why they're in the Absent box: 'loa' if an absence put them
  // there, 'benched' if an officer did. Kept live (not derived at save time) so
  // a bench can be reconsidered when the occasion moves — a member parked for
  // Tuesday's LOA shouldn't stay parked once you switch to Saturday.
  const [absentWhy, setAbsentWhy] = useState({});
  const [schedule, setSchedule] = useState([]);
  // One-off events opened for the picked night (signups with no schedule
  // entry). They sit in the event picker beside the weekly ones, as
  // `signup:<id>` so the two kinds of id can't collide.
  const [oneOffs, setOneOffs] = useState([]);
  const [classMode, setClassMode] = useState('pvp');
  const [classAssignments, setClassAssignments] = useState({ pvp: {}, pve: {} });

  // 'event': building a roster for a night. 'defaults': editing the PvP or
  // PvE default, a template with no night, loaded into an event as a start.
  // Both use the one board; the Defaults tab just reads nobody as out or
  // signed up, and saves to its own route.
  const [view, setView] = useState('event');
  const editingDefault = view === 'defaults';
  const viewRef = useRef(view);
  viewRef.current = view;
  const [defaultMode, setDefaultMode] = useState('pvp');
  // mode -> { layout, updated_at }, or null when that default was never saved.
  const [defaults, setDefaults] = useState({ pvp: null, pve: null });
  // The default the board was just started from, for the status strip. Gone
  // once the board is saved, reset or replaced.
  const [fromDefault, setFromDefault] = useState(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const loaRef = useRef(loaById);
  useEffect(() => { loaRef.current = loaById; }, [loaById]);

  // discord_id → 'going' | 'waitlist' for the current occasion, or null when
  // nobody has opened a signup for it. Mirrored into a ref for the same reason
  // loaById is: loadMembers() reads it while bucketing, before React commits.
  const [signupById, setSignupById] = useState(() => new Map());
  const signupRef = useRef(signupById);
  useEffect(() => { signupRef.current = signupById; }, [signupById]);

  // What the board reads LOA and signups as: none on the Defaults tab.
  // Declared here, after both maps — reading signupById above its declaration
  // is a temporal-dead-zone crash on first render.
  const boardLoa = editingDefault ? NO_ONE : loaById;
  const boardSignups = editingDefault ? NO_ONE : signupById;

  useEffect(() => { setPickId(rosterId || ''); }, [rosterId]);

  const rolesByModeRef = useRef(rolesByMode);
  useEffect(() => { rolesByModeRef.current = rolesByMode; }, [rolesByMode]);

  // The role map for whichever mode is currently active — most of the
  // component just reads/writes this and doesn't need to know about modes.
  const roles = rolesByMode[classMode];

  const byId = useMemo(() => {
    const m = {};
    members.forEach((x) => { m[x.id] = x; });
    Object.values(extra).forEach((x) => { if (!m[x.id]) m[x.id] = x; });
    return m;
  }, [members, extra]);

  const pool = useMemo(() => poolView(items.pool, {
    nameOf: (id) => byId[id]?.name,
    roleOf: (id) => roles[id],
    signupOf: (id) => boardSignups.get(id),
    query: filter,
    signedOnly: signedOnly && !editingDefault,
  }), [items.pool, byId, roles, boardSignups, filter, signedOnly, editingDefault]);
  const poolFiltered = Boolean(filter.trim()) || (signedOnly && !editingDefault);

  // ── Saved / Unsaved changes ────────────────────────────────────────────
  // The board is compared with a signature of what was last saved or loaded,
  // so undoing a move by hand reads as Saved again. markClean() asks for the
  // next committed board to become the new baseline; the tick makes that
  // happen even when the board itself didn't change.
  // A default has no name or occasion to edit, so it's told apart by mode.
  const sigFor = (name) => boardSignature({
    items, partyIds: PARTY_IDS, partyNames, classAssignments,
    ...(editingDefault
      ? { rosterName: `default:${defaultMode}`, date: '', event: '' }
      : { rosterName: name, date: loaDate, event: loaEvent }),
  });
  const boardSig = sigFor(rosterName);
  const [cleanSig, setCleanSig] = useState(null);
  const [cleanTick, setCleanTick] = useState(0);
  const cleanPending = useRef(true);
  const markClean = () => { cleanPending.current = true; setCleanTick((t) => t + 1); };
  useEffect(() => {
    if (!cleanPending.current) return;
    cleanPending.current = false;
    setCleanSig(boardSig);
  }, [boardSig, cleanTick]);
  const dirty = cleanSig !== null && boardSig !== cleanSig;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  // Closing the tab or reloading with unsaved work asks first.
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // Escape puts down whoever was picked up for click-to-place.
  useEffect(() => {
    if (!selected) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setSelected(null); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selected]);

  const loadMembers = () => {
    setLoadingMembers(true); setMembersError('');
    axios.get('/api/admin/members')
      .then((res) => {
        const ms = res.data.members || [];
        setMembers(ms);
        const seededPvp = {}; const seededPve = {};
        ms.forEach((m) => {
          if (m.pvp_role) seededPvp[m.id] = m.pvp_role;
          if (m.pve_role) seededPve[m.id] = m.pve_role;
        });
        setRolesByMode({
          pvp: { ...seededPvp, ...rolesByModeRef.current.pvp },
          pve: { ...seededPve, ...rolesByModeRef.current.pve },
        });
        // Put any members not already placed into the pool, or the Absent box
        // if they're on LOA.
        setItems((prev) => {
          const placed = new Set([...PARTY_IDS, 'absent'].flatMap((k) => prev[k]));
          const unplaced = ms.map((m) => m.id).filter((id) => !placed.has(id));
          const loa = viewRef.current === 'defaults' ? NO_ONE : loaRef.current;
          return {
            ...prev,
            pool: unplaced.filter((id) => !isFullyOut(loa, id)),
            absent: [...prev.absent, ...unplaced.filter((id) => isFullyOut(loa, id))],
          };
        });
        // Benching people on LOA is automatic, not an edit. If the board was
        // clean, it stays clean.
        if (!dirtyRef.current) markClean();
      })
      .catch((err) => setMembersError(err.response?.data?.error || 'Could not load members.'))
      .finally(() => setLoadingMembers(false));
  };
  const loadSaved = () => {
    axios.get('/api/admin/rosters').then((res) => setSaved(res.data.rosters || []))
      .catch(() => {})
      .finally(() => setSavedReady(true));
  };
  const loadDefaults = () => {
    axios.get('/api/admin/rosters/defaults')
      .then((res) => setDefaults({ pvp: null, pve: null, ...(res.data.defaults || {}) }))
      .catch(() => {});
  };

  const loadSchedule = () => {
    axios.get('/api/event-schedule')
      .then((res) => setSchedule(res.data.schedule || []))
      .catch(() => {});
  };

  // Resolves to who's out for a date/event instead of setting state itself —
  // load() needs the roster's own LOA picture in hand to diff it against what
  // was saved, before any of it reaches the board.
  // The query for an occasion. A one-off is asked about by its signup id: the
  // server reads its time from that, and (date, no schedule id) couldn't tell
  // two one-offs on the same night apart anyway.
  const occasionParams = (date, event) => (String(event).startsWith('signup:')
    ? `signup=${event.slice('signup:'.length)}`
    : `date=${date}${event ? `&event=${event}` : ''}`);

  const fetchLoa = (date, event) => {
    const params = occasionParams(date, event);
    return axios.get(`/api/admin/loa/unavailable?${params}`)
      .then((res) => new Map((res.data.unavailable || []).map((u) => [u.discord_id, u])))
      .catch(() => new Map());
  };

  // Same shape and the same contract as fetchLoa: resolves, never sets state.
  // An empty map is the normal answer — most occasions have no signup open, and
  // this route is deliberately readable with the 'parties' capability alone.
  const fetchSignups = (date, event) => {
    const params = occasionParams(date, event);
    return axios.get(`/api/admin/signups/by-occasion?${params}`)
      .then((res) => new Map([
        ...(res.data.going || []).map((e) => [e.discord_id, 'going']),
        ...(res.data.waitlist || []).map((e) => [e.discord_id, 'waitlist']),
      ]))
      .catch(() => new Map());
  };

  const eventsForDate = useMemo(() => {
    if (!loaDate) return [];
    return eventsForGuildDay(schedule, new Date(loaDate + 'T12:00:00').getDay(), loaDate);
  }, [loaDate, schedule]);

  useEffect(() => {
    if (!loaDate) { setOneOffs([]); return undefined; }
    let live = true;
    axios.get(`/api/admin/signups/by-occasion/one-offs?date=${loaDate}`)
      .then((res) => { if (live) setOneOffs(res.data.events || []); })
      .catch(() => { if (live) setOneOffs([]); });
    return () => { live = false; };
  }, [loaDate]);

  // Which date+event the LOA set in state was fetched for. Keeps load() — which
  // fetches its roster's occasion itself — from triggering a duplicate round
  // trip when it then sets loaDate/loaEvent.
  const loaFetchedFor = useRef(null);

  // LOA is fetched before members on purpose: loadMembers() routes anyone
  // already known to be out straight into the Absent box as it buckets the
  // pool, which is the only place absence is applied automatically.
  useEffect(() => {
    loadSaved(); loadSchedule(); loadDefaults();
    loaFetchedFor.current = `${loaDate}|${loaEvent}`;
    Promise.all([fetchLoa(loaDate, loaEvent), fetchSignups(loaDate, loaEvent)])
      .then(([out, up]) => {
        setLoaById(out); loaRef.current = out;
        setSignupById(up); signupRef.current = up;
        loadMembers();
      });
  }, []);

  useEffect(() => {
    const key = `${loaDate}|${loaEvent}`;
    if (loaFetchedFor.current === key) return;
    loaFetchedFor.current = key;
    fetchLoa(loaDate, loaEvent).then(setLoaById);
    fetchSignups(loaDate, loaEvent).then(setSignupById);
  }, [loaDate, loaEvent]);

  // Picking a night or event that has a roster linked to it opens that roster
  // (asking first if the board has unsaved changes). load() moves the picker
  // itself once the roster is in, so it isn't moved here.
  //
  // Picking a specific event that has no roster yet starts a blank board for
  // it (openBlank), so the board always shows that event's roster or nothing.
  //
  // Moving only the NIGHT, or back to "All events", changes who's flagged but
  // never moves anyone: silently yanking people out of parties an officer just
  // built loses real work. Conflicts surface in the status strip instead — see
  // loaConflicts. That's also how a roster is reused on another night:
  // duplicate it, then move the date.
  //
  // Answering Cancel to "Discard unsaved changes?" leaves everything where it
  // was, picker included: moving the picker under an unsaved board would make
  // its next Save link that roster to the wrong night or event.
  //
  // Every pick bumps loadSeq, so a roster still loading for an earlier pick
  // can't land on top of this one.
  const loadSeq = useRef(0);
  const pickOccasion = (date, event) => {
    const pick = occasionPick(saved, { date, event }, rosterId);
    if (pick.move) {
      loadSeq.current += 1;
      // Both setters land in the same React batch, so the fetch effect fires
      // once with the new pair.
      setLoaDate(date); setLoaEvent(event); setLoaDiff(null);
      return;
    }
    if (!okToDiscard()) return;
    if (pick.open) load(pick.open, { confirmed: true, asItself: true });
    else openBlank(date, event);
  };
  // A fresh board for this night and event. LOA and signups are fetched here
  // rather than by the occasion effect, so anyone definitely out goes straight
  // to Absent for the event being opened, not the one being left.
  const openBlank = (date, event) => {
    const seq = ++loadSeq.current;
    const key = `${date}|${event}`;
    loaFetchedFor.current = key;
    setLoaDate(date); setLoaEvent(event); setLoaDiff(null);
    Promise.all([fetchLoa(date, event), fetchSignups(date, event)]).then(([out, up]) => {
      if (seq !== loadSeq.current) return; // the picker moved on meanwhile
      setLoaById(out); setSignupById(up);
      resetBoard(out);
    });
  };
  // Events are tied to one weekday, so a previously picked one may not exist on
  // the new date: a new night starts on All events.
  const changeLoaDate = (date) => pickOccasion(date, '');
  const changeLoaEvent = (event) => pickOccasion(loaDate, event);

  // Opening the page opens the roster linked to the night it starts on, once
  // both the members and the saved list are in. autoOpenRef is filled in after
  // load() is defined, below the permission check.
  const autoOpened = useRef(false);
  const autoOpenRef = useRef(null);
  useEffect(() => {
    if (autoOpened.current || loadingMembers || !savedReady || members.length === 0) return;
    autoOpened.current = true;
    autoOpenRef.current?.();
  }, [loadingMembers, savedReady, members]);

  // Anyone on LOA for the current occasion who's still sitting on the board,
  // split by how definite the absence is (see isFullyOut). Only `full` is ever
  // bulk-moved; `partial` is surfaced so an officer can check the window and
  // decide, since it may not collide with this event at all.
  const loaConflicts = useMemo(() => {
    const onBoard = [...PARTY_IDS, 'pool'].flatMap((k) => items[k].filter((id) => boardLoa.has(id)));
    const inParties = PARTY_IDS.flatMap((pid) => items[pid].filter((id) => boardLoa.has(id)));
    return {
      full: onBoard.filter((id) => isFullyOut(boardLoa, id)),
      partial: onBoard.filter((id) => !isFullyOut(boardLoa, id)),
      // Definite absences sitting in a party — the case that breaks a roster,
      // as opposed to one just cluttering the pool.
      fullInParties: inParties.filter((id) => isFullyOut(boardLoa, id)),
    };
  }, [items, boardLoa]);

  // Headline numbers for the signups chip, plus how many of them are still
  // sitting in the pool — which is what "Seed parties" would actually move, so
  // the button can say nothing rather than promise a no-op.
  const signupCounts = useMemo(() => {
    let going = 0; let waitlist = 0;
    // Composition of who's coming, read off the same rolesByMode the seed uses
    // — so the chip is a preview of what "Seed parties" would actually build.
    const byRole = { Tank: 0, DPS: 0, Healer: 0, unroled: 0 };
    boardSignups.forEach((s, id) => {
      if (s !== 'going') { waitlist += 1; return; }
      going += 1;
      if (ROLES.includes(roles[id])) byRole[roles[id]] += 1; else byRole.unroled += 1;
    });
    const inPool = items.pool.filter((id) => boardSignups.has(id)).length;
    return { going, waitlist, inPool, byRole };
  }, [boardSignups, items.pool, roles]);

  // Keep absentWhy in step with the Absent box. Anyone arriving without an
  // already-recorded reason is classified once, on arrival: a definite absence
  // covering them means the absence put them there, otherwise an officer
  // dragged them in. The reason then sticks — it records why they were benched,
  // which doesn't change retroactively when the occasion moves. Reading LOA off
  // the ref keeps this firing on Absent-box changes only.
  useEffect(() => {
    setAbsentWhy((prev) => {
      const next = {};
      let changed = items.absent.length !== Object.keys(prev).length;
      const loa = viewRef.current === 'defaults' ? NO_ONE : loaRef.current;
      items.absent.forEach((id) => {
        next[id] = prev[id] || (isFullyOut(loa, id) ? 'loa' : 'benched');
        if (prev[id] !== next[id]) changed = true;
      });
      return changed ? next : prev;
    });
  }, [items.absent]);

  // Benched by an absence that no longer applies to the current occasion —
  // the mirror of loaConflicts, and what stops the Absent box accumulating
  // people as an officer moves between dates. Deliberate benches never appear
  // here; the officer meant those.
  const staleBenches = useMemo(
    () => items.absent.filter((id) => absentWhy[id] === 'loa' && !isFullyOut(boardLoa, id)),
    [items.absent, absentWhy, boardLoa],
  );

  // A click that ends a drag must not also pick the card up for click-to-place.
  const justDragged = useRef(false);

  if (!can('parties')) {
    return <RestrictedGate />;
  }

  const flash = (text, ok = true) => { setMsg({ text, ok }); setTimeout(() => setMsg(null), 4000); };

  // Unsaved work is only thrown away on purpose.
  const okToDiscard = () => !dirty || window.confirm('This board has unsaved changes. Discard them?');

  // Names for a list of ids, truncated — the strip names who's affected
  // without growing unbounded when a whole night's worth of people are out.
  const namesFor = (ids, max = 3) => {
    const names = ids.slice(0, max).map((id) => byId[id]?.name || 'Unknown');
    return ids.length > max ? `${names.join(', ')} +${ids.length - max} more` : names.join(', ');
  };

  const isFullParty = (key, list) => PARTY_IDS.includes(key) && list.length >= PARTY_SIZE;

  const onDragStart = ({ active }) => { setActiveId(active.id); setSelected(null); };

  const onDragOver = ({ active, over }) => {
    if (!over) return;
    const activeId = active.id;
    const overId = over.id;
    setItems((prev) => {
      const ac = findContainer(activeId, prev);
      const oc = findContainer(overId, prev);
      if (!ac || !oc || ac === oc) return prev;
      if (isFullParty(oc, prev[oc])) return prev;
      const activeItems = prev[ac];
      const overItems = prev[oc];
      const overIndex = overItems.indexOf(overId);
      let newIndex;
      // The pool is shown sorted, so where in it someone lands means nothing.
      if (overId in prev || oc === 'pool') {
        newIndex = overItems.length;
      } else {
        const below = active.rect.current.translated && over.rect &&
          active.rect.current.translated.top > over.rect.top + over.rect.height / 2;
        newIndex = overIndex >= 0 ? overIndex + (below ? 1 : 0) : overItems.length;
      }
      return {
        ...prev,
        [ac]: activeItems.filter((id) => id !== activeId),
        [oc]: [...overItems.slice(0, newIndex), activeId, ...overItems.slice(newIndex)],
      };
    });
  };

  const endDrag = () => {
    setActiveId(null);
    justDragged.current = true;
    setTimeout(() => { justDragged.current = false; }, 0);
  };

  const onDragEnd = ({ active, over }) => {
    endDrag();
    if (!over) return;
    const activeId = active.id;
    const overId = over.id;
    setItems((prev) => {
      const ac = findContainer(activeId, prev);
      const oc = findContainer(overId, prev);
      if (!ac || !oc || ac !== oc || ac === 'pool') return prev;
      const list = prev[ac];
      const oldIndex = list.indexOf(activeId);
      const newIndex = overId in prev ? list.length - 1 : list.indexOf(overId);
      if (newIndex < 0 || oldIndex === newIndex) return prev;
      return { ...prev, [ac]: arrayMove(list, oldIndex, newIndex) };
    });
  };

  // Move one member to the end of another container: click-to-place, and
  // double-click back to the pool.
  const moveMember = (id, dest) => {
    const from = findContainer(id, items);
    if (!from || from === dest) return;
    if (isFullParty(dest, items[dest])) { flash(`${partyNames[dest] || 'That party'} is full.`, false); return; }
    setItems((prev) => {
      const src = findContainer(id, prev);
      if (!src || src === dest) return prev;
      return { ...prev, [src]: prev[src].filter((x) => x !== id), [dest]: [...prev[dest], id] };
    });
  };

  const selectMember = (id) => {
    if (justDragged.current) return;
    setSelected((cur) => (cur === id ? null : id));
  };
  // Where a click lands while someone is picked up.
  const placeAt = (dest) => () => {
    if (!selected) return;
    const id = selected;
    setSelected(null);
    moveMember(id, dest);
  };

  // Double-click a member in a party, Fill or Absent to send them back.
  const returnToPool = (id) => { setSelected(null); moveMember(id, 'pool'); };

  // Roles are saved per member the moment they change, so they carry into
  // every roster and into the signup counts.
  const setRole = (id, role) => {
    const next = roles[id] === role ? '' : role;
    setRolesByMode((prev) => ({ ...prev, [classMode]: { ...prev[classMode], [id]: next } }));
    axios.put('/api/admin/member-roles', { id, mode: classMode, role: next })
      .catch(() => flash(`Couldn't save ${byId[id]?.name || 'that member'}'s role.`, false));
  };

  const renameParty = (id, name) => setPartyNames((n) => ({ ...n, [id]: name }));

  const setMemberClass = (mode, id, cls) =>
    setClassAssignments((prev) => ({ ...prev, [mode]: { ...prev[mode], [id]: cls } }));

  const buildPayloadParties = () =>
    PARTY_IDS.map((pid) => ({
      id: pid,
      name: partyNames[pid],
      members: items[pid].map((id) => ({ id, name: byId[id]?.name || 'Unknown' })),
    }));

  // `why` separates an LOA-driven bench from a deliberate one, so loading this
  // roster later can tell "their LOA was cancelled, want them back?" from "the
  // officer sat them out on purpose" and only ask about the former.
  const buildPayloadAbsent = () =>
    items.absent.map((id) => ({
      id, name: byId[id]?.name || 'Unknown', why: absentWhy[id] || 'benched',
    }));

  // `loa`: absences to bench by; the current occasion's unless a caller has
  // just fetched another's (openBlank).
  const resetBoard = (loa = loaById) => {
    const next = initItems();
    members.forEach((m) => {
      if (isFullyOut(loa, m.id)) next.absent.push(m.id);
      else next.pool.push(m.id);
    });
    setItems(next);
    setPartyNames(initNames()); setRosterId(null); setPickId(''); setRosterName(''); setExtra({});
    setClassAssignments({ pvp: {}, pve: {} }); setLoaDiff(null); setAbsentWhy({}); setSelected(null);
    setFromDefault(null);
    markClean();
  };
  const newBoard = () => { if (okToDiscard()) resetBoard(); };

  // A saved layout (a roster's or a default's) onto the board. `loa` only
  // decides where unplaced members start; see boardFromLayout.
  const applyLayout = (layout, loa = NO_ONE) => {
    const ids = members.map((m) => m.id);
    const b = boardFromLayout(layout, { partyIds: PARTY_IDS, memberIds: ids, isOut: (id) => isFullyOut(loa, id) });
    setItems(b.items); setPartyNames({ ...initNames(), ...b.names }); setAbsentWhy(b.absentWhy);
    setRolesByMode({
      pvp: { ...rolesByMode.pvp, ...b.rolesByMode.pvp },
      pve: { ...rolesByMode.pve, ...b.rolesByMode.pve },
    });
    setExtra(b.extra); setClassAssignments(b.classAssignments); setSelected(null);
  };

  // ── Defaults ─────────────────────────────────────────────────────────────
  // The Defaults tab edits one default at a time, PvP or PvE, and pins the
  // board's class/role mode to it.
  const openDefault = (mode) => {
    applyLayout(defaults[mode]?.layout || {});
    setDefaultMode(mode); setClassMode(mode); setLoaDiff(null); setFromDefault(null);
    markClean();
  };
  const showDefaults = () => {
    if (editingDefault || !okToDiscard()) return;
    setView('defaults');
    openDefault(defaultMode);
  };
  // Back to building for the night: its linked roster if it has one, else a
  // blank board, the same as opening the page.
  const showEventRosters = () => {
    if (!editingDefault || !okToDiscard()) return;
    setView('event');
    const linked = rosterForOccasion(saved, loaDate, loaEvent);
    if (linked) load(linked.id, { confirmed: true });
    else resetBoard();
  };
  const switchDefaultMode = (mode) => {
    if (mode === defaultMode || !okToDiscard()) return;
    openDefault(mode);
  };
  const saveDefault = async () => {
    setBusy(true);
    // Everyone in a default's Absent box was put there by hand: there's no
    // night for an LOA to be about, even if a copied roster said so.
    const absent = buildPayloadAbsent().map((m) => ({ ...m, why: 'benched' }));
    const layout = { parties: buildPayloadParties(), absent, classAssignments, rolesByMode };
    const sig = boardSig;
    const mode = defaultMode;
    try {
      const res = await axios.put(`/api/admin/rosters/defaults/${mode}`, { layout });
      setDefaults((prev) => ({ ...prev, [mode]: { layout, updated_at: res.data.updated_at } }));
      setCleanSig(sig);
      flash(`Saved the ${KIND_BUILD[mode]} default.`);
    } catch (err) { flash(err.response?.data?.error || 'Save failed.', false); }
    finally { setBusy(false); }
  };
  // Empties the board, not the saved default: Save default makes it stick.
  const clearDefault = () => {
    const placed = [...PARTY_IDS, 'absent'].some((k) => items[k].length > 0);
    if (placed && !window.confirm('Put everyone back in the pool? The saved default only changes when you press Save default.')) return;
    applyLayout({});
  };
  // A saved roster's parties as the start of a default. Its night doesn't
  // come with it; a default has none.
  const copyIntoDefault = async (id) => {
    if (!id || !okToDiscard()) return;
    try {
      const res = await axios.get(`/api/admin/rosters/${id}`);
      applyLayout(res.data.roster?.layout || {});
      flash(`Copied "${res.data.roster?.name || 'roster'}". Save default to keep it.`);
    } catch (err) { flash(err.response?.data?.error || 'Copy failed.', false); }
  };

  // The event the picker is on, by name, for naming a board started from a
  // default. Weekly and one-off ids can't collide (see oneOffs).
  const pickedEventName = () => [
    ...eventsForDate.map((s) => ({ id: String(s.id), name: s.name })),
    ...oneOffs.map((o) => ({ id: `signup:${o.id}`, name: o.title })),
  ].find((e) => e.id === String(loaEvent))?.name || '';

  // A default onto the board as a new, unsaved roster for the picked night.
  // Nobody it seats is moved for LOA: anyone out shows in the LOA chip with
  // its Move to Absent button, the same as any roster. The default itself is
  // untouched; Save writes a roster for this night.
  const startFromDefault = (mode) => {
    if (!defaults[mode] || !okToDiscard()) return;
    applyLayout(defaults[mode].layout, loaById);
    setClassMode(mode);
    setRosterId(null); setPickId('');
    setRosterName(fromDefaultName({ eventName: pickedEventName(), modeLabel: KIND_BUILD[mode], date: loaDate }));
    setLoaDiff(null); setFromDefault(mode);
    flash(`Started from the ${KIND_BUILD[mode]} default. Save to keep it.`);
  };

  // Move everyone definitely out off the board in one go — the explicit version
  // of what used to happen silently on every date change. Partial absences are
  // deliberately left alone; the officer resolves those per-person.
  const benchLoaConflicts = () => {
    const moving = loaConflicts.full;
    if (moving.length === 0) return;
    const movingSet = new Set(moving);
    setItems((prev) => {
      const next = { ...prev, absent: [...prev.absent, ...moving] };
      ['pool', ...PARTY_IDS].forEach((key) => { next[key] = prev[key].filter((id) => !movingSet.has(id)); });
      return next;
    });
    setLoaDiff(null);
    flash(`Moved ${moving.length} member${moving.length === 1 ? '' : 's'} to Absent.`);
  };

  // Seed the board from who said they're coming. Explicit, like every other
  // bulk move here — the occasion changing must never rearrange a board an
  // officer is in the middle of building.
  //
  // Only people currently sitting in the pool are touched: anyone already in a
  // party or parked in Absent was put there deliberately. And nobody is ever
  // moved to Absent, because not signing up means undecided, not out — that
  // distinction is the whole reason signups are opt-in only.
  const seedFromSignups = () => {
    const going = items.pool.filter((id) => signupById.get(id) === 'going');
    const waiting = items.pool.filter((id) => signupById.get(id) === 'waitlist');
    if (going.length === 0 && waiting.length === 0) {
      return flash('Nobody in the pool has signed up for this occasion.', false);
    }

    // Roles come straight from rolesByMode, which loadMembers() already seeded
    // from member_roles — nobody picks a role at signup time.
    const queue = { Tank: [], Healer: [], DPS: [] };
    const unroled = [];
    going.forEach((id) => (queue[roles[id]] ? queue[roles[id]].push(id) : unroled.push(id)));

    const pull = (role) => {
      if (queue[role].length) return queue[role].shift();
      // Fall back to whoever's left rather than leaving a party short just
      // because nobody who signed up is a healer.
      const other = SEED_FALLBACK.find((r) => queue[r].length);
      return other ? queue[other].shift() : null;
    };

    // One tank, one healer, four DPS — the standard six. Parties that already
    // have people in them are topped up from the seat they left off at.
    const SEATS = ['Tank', 'Healer', 'DPS', 'DPS', 'DPS', 'DPS'];
    const placed = {};
    for (const pid of BOARD_PARTY_IDS) {
      if (items[pid].length >= PARTY_SIZE) continue;
      const taking = [];
      for (let seat = items[pid].length; seat < PARTY_SIZE; seat += 1) {
        const id = pull(SEATS[seat]);
        if (!id) break;
        taking.push(id);
      }
      if (taking.length) placed[pid] = taking;
      if (!ROLES.some((r) => queue[r].length)) break;
    }

    // Waitlist plus anyone the parties couldn't hold goes to Fill, which is
    // already the board's standby group. Fill respects the party size like any
    // other column; the remainder simply stays in the pool.
    const standby = [...waiting, ...SEED_FALLBACK.flatMap((r) => queue[r])];
    const fill = standby.slice(0, Math.max(0, PARTY_SIZE - items[FILL_PARTY_ID].length));
    const stayed = standby.length - fill.length;

    const seated = Object.values(placed).flat();
    const moving = new Set([...seated, ...fill]);
    setItems((prev) => {
      const next = { ...prev, pool: prev.pool.filter((id) => !moving.has(id)) };
      Object.entries(placed).forEach(([pid, ids]) => { next[pid] = [...prev[pid], ...ids]; });
      next[FILL_PARTY_ID] = [...prev[FILL_PARTY_ID], ...fill];
      return next;
    });

    const tail = [
      fill.length ? `${fill.length} to ${partyNames[FILL_PARTY_ID] || 'Fill'}` : '',
      stayed ? `${stayed} left in the pool, no room` : '',
      unroled.length ? `${unroled.length} left in the pool with no role set` : '',
    ].filter(Boolean);
    flash(`Seeded ${seated.length} from signups${tail.length ? `. ${tail.join(', ')}.` : '.'}`);
  };

  // Put members whose LOA no longer applies back into the pool, out of the
  // Absent box they were parked in when the roster was saved.
  const returnFromAbsent = (ids) => {
    const returning = new Set(ids.filter((id) => items.absent.includes(id)));
    if (returning.size === 0) return;
    setItems((prev) => ({
      ...prev,
      absent: prev.absent.filter((id) => !returning.has(id)),
      pool: [...prev.pool, ...returning],
    }));
  };

  // The board as a savable roster. Shared by save and duplicate, so a copy is
  // always of what's on screen — including edits not yet written back.
  const buildBody = (name) => ({
    name,
    layout: { parties: buildPayloadParties(), absent: buildPayloadAbsent(), classAssignments, rolesByMode },
    // The occasion the board is currently set to is the occasion the roster is
    // for — that's what makes re-checking LOA on load possible.
    event_date: loaDate || null,
    // The event it's linked to: weekly by schedule id, one-off by signup id.
    event_schedule_id: loaEvent && !loaEvent.startsWith('signup:') ? loaEvent : null,
    signup_event_id: loaEvent.startsWith('signup:') ? loaEvent.slice('signup:'.length) : null,
  });

  const save = async () => {
    if (!rosterName.trim()) return flash('Name the roster first.', false);
    setBusy(true);
    const body = buildBody(rosterName);
    const sig = boardSig;
    try {
      if (rosterId) await axios.put(`/api/admin/rosters/${rosterId}`, body);
      else { const res = await axios.post('/api/admin/rosters', body); setRosterId(res.data.id); }
      setCleanSig(sig); setFromDefault(null);
      loadSaved(); flash('Roster saved.');
    } catch (err) { flash(err.response?.data?.error || 'Save failed.', false); }
    finally { setBusy(false); }
  };

  // "Siege" → "Siege (copy)" → "Siege (copy 2)" … an existing suffix is stripped
  // first so repeated duplication doesn't pile them up, and taken names are
  // skipped so the menu never shows two entries reading the same.
  const copyName = (name) => {
    const base = name.replace(/ \(copy(?: \d+)?\)$/, '').trim() || 'Roster';
    const taken = new Set(saved.map((r) => r.name));
    let candidate = `${base} (copy)`;
    for (let n = 2; taken.has(candidate); n += 1) candidate = `${base} (copy ${n})`;
    return candidate.slice(0, 120);
  };

  // Save the board as a new roster, leaving the loaded one untouched, and switch
  // to editing the copy. This is how a roster gets reused for another night:
  // duplicate it, move the date, and the strip re-checks LOA for the new
  // occasion against the copy — where load-change-date-Save overwrites last week's.
  const duplicate = async () => {
    if (!rosterId) return;
    setBusy(true);
    const name = copyName(rosterName);
    const sig = sigFor(name);
    try {
      const res = await axios.post('/api/admin/rosters', buildBody(name));
      setRosterId(res.data.id); setRosterName(name); setCleanSig(sig);
      // The LOA-changed note is about the roster that was loaded; the copy is
      // freshly saved, so there's nothing to have changed since.
      setLoaDiff(null); setFromDefault(null);
      loadSaved(); flash(`Duplicated as "${name}".`);
    } catch (err) { flash(err.response?.data?.error || 'Duplicate failed.', false); }
    finally { setBusy(false); }
  };

  // `confirmed`: the caller already asked about unsaved changes.
  //
  // With a specific event picked, a roster saved for something else is copied
  // in as a new roster for that event (see loadsAsCopy) — the picker stays
  // where the officer put it, and Save creates a roster rather than overwriting
  // the one it came from.
  //
  // `asItself`: open it as its own roster whatever the picker shows. The picker
  // opens a night's or event's linked roster this way, because at that moment
  // the picker still shows the occasion being left.
  const load = async (id, { confirmed = false, asItself = false } = {}) => {
    if (!id || (!confirmed && !okToDiscard())) return;
    const seq = ++loadSeq.current;
    try {
      const res = await axios.get(`/api/admin/rosters/${id}`);
      if (seq !== loadSeq.current) return; // something newer was picked meanwhile
      const r = res.data.roster;
      const asCopy = !asItself && loadsAsCopy(r, loaDate, loaEvent);
      // Re-check LOA against the occasion this roster was built for, not
      // whatever the picker happens to be showing. Rosters saved before the
      // occasion was recorded have none — leave the picker alone and skip the
      // diff, since there's no date to say "since you saved this" about.
      // A copy is for the picked event, so it's checked against that instead.
      const date = asCopy ? loaDate : r.event_date || null;
      const event = asCopy ? loaEvent : rosterOccasionKey(r);
      const loa = date ? await fetchLoa(date, event) : loaById;
      if (seq !== loadSeq.current) return;

      // Assigned members who have filed since this was saved. Only this half of
      // the comparison lives here, because it names which party each one is in
      // — something nothing else can say. The reverse case (benched for an
      // absence that no longer applies) is covered live by staleBenches, which
      // reads the restored `why` markers below and stays correct as the
      // occasion moves, so repeating it here would say the same thing twice.
      // Names come from byId where possible — the layout's copy is whatever it
      // was when saved, which goes stale when someone changes their name.
      const nameNow = (m) => byId[m.id]?.name || m.name || 'Unknown';
      const nowOut = (r.layout?.parties || []).flatMap((lp) =>
        (lp.members || []).filter((m) => isFullyOut(loa, m.id))
          .map((m) => ({ id: m.id, name: nameNow(m), party: lp.name || lp.id })));

      // Absent membership is whatever was saved with the roster, not the
      // current LOA status; only members the roster didn't place are sorted
      // by it. The saved `why` markers come back with it, for staleBenches.
      applyLayout(r.layout, loa);
      setFromDefault(null);
      if (asCopy) {
        // A new roster for the picked event: no id until it's saved, and left
        // unsaved on purpose so the strip says so. Anyone on LOA for this event
        // who came over in a party shows in the LOA chip, with its bench button;
        // "since this was saved" would be about a different night.
        // The dropdown keeps showing the roster it came from, so it can still be
        // deleted from here (Delete names it before it goes). Picking it is the
        // only way to reach a roster for another night with an event picked.
        setRosterId(null); setPickId(r.id); setRosterName(copyName(r.name));
        loaFetchedFor.current = `${date}|${event}`;
        setLoaById(loa); setLoaDiff(null);
        const target = [...eventsForDate, ...oneOffs.map((o) => ({ id: `signup:${o.id}`, name: o.title }))]
          .find((e) => String(e.id) === String(loaEvent));
        flash(`Copied "${r.name}" into ${target?.name || 'this event'} as a new roster. Save to keep it.`);
        return;
      }
      // pickId set too, not left to the rosterId effect: reloading the roster
      // that's already open doesn't change rosterId.
      setRosterId(r.id); setPickId(r.id); setRosterName(r.name);
      if (date) {
        loaFetchedFor.current = `${date}|${event}`;
        setLoaDate(date); setLoaEvent(event); setLoaById(loa);
      }
      setLoaDiff(date && nowOut.length ? { nowOut } : null);
      markClean();
      flash(`Loaded "${r.name}".`);
    } catch (err) { flash(err.response?.data?.error || 'Load failed.', false); }
  };

  // See autoOpened above. Only a fresh, untouched board is replaced.
  autoOpenRef.current = () => {
    if (rosterId || dirty) return;
    const linked = rosterForOccasion(saved, loaDate, loaEvent);
    if (linked) load(linked.id, { confirmed: true });
  };

  // Deletes the roster the saved-rosters dropdown shows: the open one, or the
  // one a copy was just made from. It has to be the dropdown's: with an event
  // picked, picking a roster copies it in rather than opening it (loadsAsCopy),
  // so a roster for another night may never be the open one. Only deleting the
  // open roster clears the board; deleting another leaves the board as it is.
  const deleteId = pickId || rosterId;
  const deleteName = saved.find((r) => String(r.id) === String(deleteId))?.name
    || (deleteId === rosterId ? rosterName : '') || 'this roster';
  const del = async () => {
    if (!deleteId) return;
    if (!window.confirm(`Delete roster "${deleteName}"?`)) return;
    const wasOpen = String(deleteId) === String(rosterId);
    try {
      await axios.delete(`/api/admin/rosters/${deleteId}`);
      loadSaved();
      if (wasOpen) resetBoard(); else setPickId('');
      flash(`Deleted "${deleteName}".`);
    } catch (err) { flash(err.response?.data?.error || 'Delete failed.', false); }
  };

  const post = async () => {
    // Last check before it's public: posting a roster that has people in it who
    // are known to be out is the failure this whole flow exists to prevent.
    if (loaConflicts.fullInParties.length > 0
      && !window.confirm(`${namesFor(loaConflicts.fullInParties)} ${loaConflicts.fullInParties.length === 1 ? 'is' : 'are'} on LOA but still in a party. Post anyway?`)) return;
    setBusy(true);
    try {
      const canvas = renderRosterImage(PARTY_IDS, items, partyNames, roles, byId, classMode, classAssignments, absentWhy);
      if (!canvas) { flash('No parties to post.', false); setBusy(false); return; }
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const form = new FormData();
      form.append('image', blob, 'roster.png');
      form.append('name', rosterName || 'Roster');
      await axios.post('/api/admin/rosters/post', form);
      flash('Posted to Discord.');
    } catch (err) { flash(err.response?.data?.error || 'Post failed.', false); }
    finally { setBusy(false); }
  };

  const activeMember = activeId ? byId[activeId] : null;

  // Fill is standby, not a real party, so it's counted apart from the total.
  const slottedCount = BOARD_PARTY_IDS.reduce((n, pid) => n + items[pid].length, 0);
  const fillCount = items[FILL_PARTY_ID].length;

  // On the Defaults tab "saved" means that default exists, not a roster id.
  const isSaved = editingDefault ? Boolean(defaults[defaultMode]) : Boolean(rosterId);
  const saveState = dirty
    ? { label: 'Unsaved changes', cls: `${WARN_TEXT} border-amber-500/50`, dot: 'bg-amber-500' }
    : isSaved
      ? { label: 'Saved', cls: `${GOOD_TEXT} border-emerald-500/40`, dot: 'bg-emerald-500' }
      : { label: editingDefault ? 'Not set up yet' : 'New board', cls: 'text-ash border-line', dot: 'bg-ash' };

  // The defaults the From default menu and the empty-board prompt can offer:
  // saved, with someone in a party.
  const defaultChoices = DEFAULT_MODES.map((mode) => ({
    mode,
    label: `${KIND_BUILD[mode]} default`,
    saved: defaults[mode],
    ...layoutSummary(defaults[mode]?.layout, { fillId: FILL_PARTY_ID }),
  }));
  const loadableDefaults = defaultChoices.filter((d) => d.saved && d.seated > 0);
  const boardEmpty = PARTY_IDS.every((pid) => items[pid].length === 0);

  // `inParty`: a party (or Fill) card, which puts the class beside the name.
  const memberCard = (id, { returnable = false, inParty = false } = {}) => (
    <SortableMember key={id} member={byId[id] || { id, name: 'Unknown' }} role={roles[id]} onRole={setRole}
      loa={boardLoa.get(id)} signup={boardSignups.get(id)} classMode={classMode} classInline={inParty}
      assignedClass={classAssignments[classMode][id]} onClassChange={(cls) => setMemberClass(classMode, id, cls)}
      selected={selected === id} onSelect={selectMember} onReturn={returnable ? returnToPool : undefined} />
  );

  return (
    <PageShell width="full" paddingX="px-2">
      {/* Building for a night, or editing the defaults that night's roster can
          start from. Leaving either asks first if the board has unsaved work. */}
      <div role="tablist" aria-label="Parties view" className="inline-flex rounded-full border border-line bg-panel p-0.5 mb-3">
        {[['event', 'Event rosters', showEventRosters], ['defaults', 'Defaults', showDefaults]].map(([key, label, open]) => (
          <button key={key} type="button" role="tab" aria-selected={view === key} onClick={open}
            className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-colors ${view === key ? 'bg-brass text-white' : 'text-ash hover:text-bone'}`}>
            {label}
          </button>
        ))}
      </div>

      {editingDefault ? (
        <header className="panel rounded-lg p-3 mb-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="flex flex-col gap-1">
            <span className="eyebrow text-[10px] text-ash flex items-center gap-1.5">
              <LayoutTemplate className="w-3.5 h-3.5" /> Default roster for
            </span>
            <div role="tablist" aria-label="Which default" className="inline-flex rounded-lg border border-line bg-hall p-0.5">
              {DEFAULT_MODES.map((m) => (
                <button key={m} type="button" role="tab" aria-selected={defaultMode === m} onClick={() => switchDefaultMode(m)}
                  className={`px-4 py-1 rounded-md text-sm font-bold tracking-wide transition-colors ${defaultMode === m ? BUILD_CHIP_ON[KIND_BUILD[m]] : 'text-ash hover:text-bone'}`}>
                  {KIND_BUILD[m]}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-3 flex-1 basis-64 justify-center min-w-0">
            <h1 className="font-display text-lg text-bone">{KIND_BUILD[defaultMode]} default</h1>
            <span className={`inline-flex items-center gap-1.5 text-xs font-semibold border rounded-full px-2.5 py-0.5 whitespace-nowrap ${saveState.cls}`}>
              <span className={`w-1.5 h-1.5 rounded-full ${saveState.dot}`} />{saveState.label}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Picking a roster copies its parties in; the select snaps back,
                since it's an action, not a view of what's open. */}
            <select value="" onChange={(e) => copyIntoDefault(e.target.value)} disabled={busy || saved.length === 0}
              aria-label="Copy from a saved roster" title="Start this default from a roster you already built"
              className="bg-hall border border-line rounded-lg px-2 py-2 text-bone text-sm focus:outline-none focus:border-brass w-56 max-w-full">
              <option value="">{saved.length ? 'Copy from a saved roster…' : 'No saved rosters to copy'}</option>
              {saved.map((r) => (
                <option key={r.id} value={r.id}>{r.name}{r.event_date ? ` · ${r.event_date}` : ''}</option>
              ))}
            </select>
            <button type="button" onClick={clearDefault} disabled={busy} title="Put everyone back in the pool"
              className={`${HEADER_BTN} text-oxblood hover:border-oxblood/50`}>
              <Eraser className="w-4 h-4" /> Clear
            </button>
            <Button size="none" className="px-4 py-2" disabled={busy} onClick={saveDefault}><Save className="w-4 h-4" /> Save default</Button>
          </div>
        </header>
      ) : (
      /* Header, split by job: the night you're building for, the roster
          itself, then what you do with it: the saved-roster dropdown with
          Load, New, Duplicate and Delete, then Save and Post. */
      <header className="panel rounded-lg p-3 mb-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex flex-col gap-1">
          <span className="eyebrow text-[10px] text-ash flex items-center gap-1.5">
            <CalendarDays className="w-3.5 h-3.5" /> Building for
          </span>
          <div className="flex flex-wrap gap-2">
            <input type="date" value={loaDate} onChange={(e) => changeLoaDate(e.target.value)} aria-label="Date"
              className="bg-hall border border-line rounded px-2 py-1.5 text-bone text-sm focus:outline-none focus:border-brass"
              title="The occasion this roster is for. LOAs and signups are checked against it, and it's saved with the roster." />
            <select value={loaEvent} onChange={(e) => changeLoaEvent(e.target.value)} aria-label="Event"
              className="bg-hall border border-line rounded px-2 py-1.5 text-bone text-sm focus:outline-none focus:border-brass max-w-[16rem]">
              <option value="">All events</option>
              {/* After-midnight events belong to this night but land on the next
                  calendar day, so the day is shown to head off "why is the 12:30
                  AM one under Saturday?". */}
              {eventsForDate.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}{s.event_time ? ` — ${fmtTimeEst(s.event_time)}` : ''}
                  {isAfterMidnight(s.event_time) ? ` ${DAY_ABBR[s.day_of_week]}` : ''}
                </option>
              ))}
              {oneOffs.map((o) => (
                <option key={o.id} value={`signup:${o.id}`}>
                  {o.title}{o.event_time ? ` — ${fmtTimeEst(o.event_time)}` : ''}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-center gap-3 flex-1 basis-64 justify-center min-w-0">
          <label className="relative min-w-0 flex items-center gap-1.5">
            <span className="sr-only">Roster name</span>
            <input value={rosterName} onChange={(e) => setRosterName(e.target.value)} placeholder="Name this roster"
              className="bg-transparent border-0 border-b border-dashed border-line focus:border-brass focus:outline-none font-display text-lg text-bone placeholder:text-ash/60 px-0 py-0.5 w-56 min-w-0" />
            <Pencil className="w-3.5 h-3.5 text-ash/60 shrink-0" aria-hidden="true" />
          </label>
          <span className={`inline-flex items-center gap-1.5 text-xs font-semibold border rounded-full px-2.5 py-0.5 whitespace-nowrap ${saveState.cls}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${saveState.dot}`} />{saveState.label}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Classes and roles for" className="inline-flex rounded-full border border-line bg-hall p-0.5">
            {['pvp', 'pve'].map((m) => (
              <button key={m} type="button" aria-pressed={classMode === m} onClick={() => setClassMode(m)}
                className={`px-3 py-1 rounded-full text-xs font-bold tracking-wide transition-colors ${classMode === m ? BUILD_CHIP_ON[KIND_BUILD[m]] : 'text-ash hover:text-bone'}`}>
                {KIND_BUILD[m]}
              </button>
            ))}
          </div>
          {/* Picking a saved roster loads it. New starts an empty board;
              Duplicate acts on the roster that's open, Delete on the one shown
              here — the open one, or the one a copy was just made from. */}
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Picking a roster loads it. The select only shows what's loaded:
                pickId moves when a load succeeds, so cancelling the unsaved-
                changes prompt leaves it showing the board's roster. */}
            <select value={pickId} onChange={(e) => load(e.target.value)} disabled={busy} aria-label="Saved rosters"
              title={loaEvent ? 'Pick a roster to load. One saved for another event or night is copied into this event as a new roster.' : 'Pick a roster to load'}
              className="bg-hall border border-line rounded-lg px-2 py-2 text-bone text-sm focus:outline-none focus:border-brass w-52 max-w-full">
              <option value="">{saved.length ? 'Choose a roster…' : 'No saved rosters'}</option>
              {saved.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}{r.event_date === loaDate ? ' · this night' : r.event_date ? ` · ${r.event_date}` : ''}
                </option>
              ))}
            </select>
            <FromDefaultMenu choices={defaultChoices} disabled={busy} onPick={startFromDefault} onEdit={showDefaults} />
            <button type="button" onClick={newBoard} disabled={busy} title="Start an empty board" className={HEADER_BTN}>
              <Plus className="w-4 h-4" /> New
            </button>
            <button type="button" onClick={duplicate} disabled={!rosterId || busy} className={HEADER_BTN}
              title={rosterId ? 'Save this board as a new roster, leaving the original untouched' : 'Load or save a roster first'}>
              <Copy className="w-4 h-4" /> Duplicate
            </button>
            <button type="button" onClick={del} disabled={!deleteId || busy}
              title={deleteId ? `Delete "${deleteName}"` : 'Choose a roster to delete'}
              className={`${HEADER_BTN} text-oxblood hover:border-oxblood/50`}>
              <Trash2 className="w-4 h-4" /> Delete
            </button>
          </div>
          <Button size="none" className="px-4 py-2" disabled={busy} onClick={save}><Save className="w-4 h-4" /> Save</Button>
          <Button variant="secondary" size="none" className="px-4 py-2" disabled={busy} onClick={post}><Send className="w-4 h-4" /> Post to Discord</Button>
        </div>
      </header>
      )}

      {editingDefault ? (
        <div aria-label="Board status" className="panel rounded-lg px-2.5 py-2 mb-4 flex flex-wrap items-center gap-2 text-sm text-ash">
          <Info className="w-4 h-4 shrink-0" />
          <span>
            A default isn&apos;t for any one night, so LOAs and signups aren&apos;t shown here. They&apos;re checked when you
            load it into an event with <b className="text-bone">From default</b>.
          </span>
          <span className="flex-1" />
          <span role="status" className={`text-xs ${msg ? (msg.ok ? GOOD_TEXT : 'text-oxblood') : 'sr-only'}`}>{msg?.text || ''}</span>
          <span className="text-xs whitespace-nowrap">
            <b className="font-mono text-bone">{slottedCount}</b> seated
            {' · '}<b className="font-mono text-bone">{fillCount}</b> in {partyNames[FILL_PARTY_ID] || 'Fill'}
          </span>
        </div>
      ) : (
      /* One status strip in place of the stacked bars: signups, LOA trouble,
          and the result of the last action. Each chip only appears when it has
          something to say, except signups, which always reports. */
      <div aria-label="Board status" className="panel rounded-lg px-2.5 py-2 mb-4 flex flex-wrap items-center gap-2 text-sm">
        {/* Where this board came from, until it's saved as the night's own. */}
        {fromDefault && !rosterId && (
          <StatusChip tone="brand">
            <LayoutTemplate className="w-4 h-4 shrink-0 text-brass" />
            <span className="text-bone">
              Started from the <b>{KIND_BUILD[fromDefault]} default</b>. Save keeps it as this night&apos;s roster; the default itself doesn&apos;t change.
            </span>
          </StatusChip>
        )}

        {/* Nothing placed yet: offer the defaults rather than a blank start. */}
        {boardEmpty && !fromDefault && loadableDefaults.length > 0 && (
          <StatusChip tone="brand">
            <LayoutTemplate className="w-4 h-4 shrink-0 text-brass" />
            <span className="text-bone">Empty board. Start from a default?</span>
            {loadableDefaults.map((d) => (
              <button key={d.mode} type="button" onClick={() => startFromDefault(d.mode)} disabled={busy}
                className="px-2 py-0.5 rounded border border-brass/60 text-xs font-semibold text-bone hover:bg-brass/10">
                {d.label}
              </button>
            ))}
          </StatusChip>
        )}

        {signupById.size > 0 ? (
          <StatusChip title="Who said they're coming. Everyone else just hasn't answered.">
            <ClipboardList className={`w-4 h-4 shrink-0 ${GOOD_TEXT}`} />
            <span className="text-bone">
              <b className="font-mono">{signupCounts.going}</b> signed up
              {signupCounts.waitlist > 0 && <>, <b className="font-mono">{signupCounts.waitlist}</b> waitlist</>}
            </span>
            {ROLES.map((r) => (
              <span key={r} title={`${r}s signed up`} className={`font-mono text-xs ${ROLE_STYLE[r].text}`}>
                {r[0]} {signupCounts.byRole[r]}
              </span>
            ))}
            {signupCounts.byRole.unroled > 0 && (
              <span className={`text-xs ${WARN_TEXT}`} title="Signed up with no role set. Seed parties leaves them in the pool.">
                +{signupCounts.byRole.unroled} no role
              </span>
            )}
            {signupCounts.inPool > 0 && (
              <button type="button" onClick={seedFromSignups}
                className={`px-2 py-0.5 rounded border border-emerald-500/60 text-xs font-semibold hover:bg-emerald-500/10 ${GOOD_TEXT}`}>
                Seed parties
              </button>
            )}
          </StatusChip>
        ) : (
          <StatusChip tone="muted">
            <ClipboardList className="w-4 h-4 shrink-0" /> No signups for this night yet
          </StatusChip>
        )}

        {/* Which parties lost someone since this roster was saved. Every change
            is applied by the officer, never automatically. */}
        {loaDiff && (
          <StatusChip tone="warn">
            <CalendarOff className="w-4 h-4 shrink-0" />
            <span>On LOA since this was saved: <span className="text-bone">{loaDiff.nowOut.map((m) => `${m.name} (${m.party})`).join(', ')}</span></span>
            <button type="button" onClick={() => setLoaDiff(null)} className="p-0.5 text-ash hover:text-bone" aria-label="Dismiss">
              <X className="w-3.5 h-3.5" />
            </button>
          </StatusChip>
        )}

        {/* Members definitely out, still on the board. */}
        {loaConflicts.full.length > 0 && (
          <StatusChip tone="danger">
            <AlertTriangle className="w-4 h-4 shrink-0 text-oxblood" />
            <span className="text-bone">
              {loaConflicts.fullInParties.length > 0 ? (
                <>
                  <b>{namesFor(loaConflicts.fullInParties)}</b> on LOA but in a party
                  {loaConflicts.full.length > loaConflicts.fullInParties.length
                    && `, ${loaConflicts.full.length - loaConflicts.fullInParties.length} more in the pool`}
                </>
              ) : (
                <><b className="font-mono">{loaConflicts.full.length}</b> in the pool on LOA</>
              )}
            </span>
            <button type="button" onClick={benchLoaConflicts}
              className="px-2 py-0.5 rounded bg-oxblood text-white text-xs font-semibold hover:opacity-90">
              Move {loaConflicts.full.length} to Absent
            </button>
          </StatusChip>
        )}

        {/* Benched for an absence that no longer applies: the counterpart to
            the conflict chip, and what keeps Absent from silting up as an
            officer moves between dates. */}
        {staleBenches.length > 0 && (
          <StatusChip tone="good">
            <CalendarCheck className={`w-4 h-4 shrink-0 ${GOOD_TEXT}`} />
            <span className="text-bone"><b>{namesFor(staleBenches)}</b> in Absent for an LOA that doesn&apos;t apply</span>
            <button type="button" onClick={() => returnFromAbsent(staleBenches)}
              className={`px-2 py-0.5 rounded border border-emerald-500/60 text-xs font-semibold hover:bg-emerald-500/10 ${GOOD_TEXT}`}>
              Return {staleBenches.length} to pool
            </button>
          </StatusChip>
        )}

        {/* Time-scoped absences that may or may not collide with what's being
            built. No bulk action: picking a specific event resolves them into a
            definite yes or no, and the card tooltips show each window. */}
        {loaConflicts.partial.length > 0 && (
          <StatusChip tone="warn">
            <Clock className="w-4 h-4 shrink-0" />
            <span>
              <b>{namesFor(loaConflicts.partial)}</b> out for part of the day. Hover for the window
              {!loaEvent && ', or pick an event to check it exactly'}.
            </span>
          </StatusChip>
        )}

        <span className="flex-1" />
        <span role="status" className={`text-xs ${msg ? (msg.ok ? GOOD_TEXT : 'text-oxblood') : 'sr-only'}`}>{msg?.text || ''}</span>
        <span className="text-xs text-ash whitespace-nowrap">
          <b className="font-mono text-bone">{slottedCount}</b> slotted
          {' · '}<b className="font-mono text-bone">{fillCount}</b> in {partyNames[FILL_PARTY_ID] || 'Fill'}
          {loaById.size > 0 && <>{' · '}<b className="font-mono text-oxblood">{loaById.size}</b> on LOA</>}
        </span>
      </div>
      )}

      <DndContext sensors={sensors} collisionDetection={collisionDetection}
        onDragStart={onDragStart} onDragOver={onDragOver} onDragEnd={onDragEnd} onDragCancel={endDrag}>
        <div className="grid grid-cols-1 lg:grid-cols-[280px_1fr] gap-4 items-start">
          {/* The pool: everyone not placed, in a box per role. Search and
              Signed up only narrow every box. */}
          <div className="panel rounded-lg p-3 flex flex-col lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)]">
            <div>
              <div className="flex items-center justify-between gap-2 mb-2">
                <h2 className="font-display text-bone text-[15px]">
                  Pool <span className="font-mono text-xs text-ash font-normal">{items.pool.length}</span>
                </h2>
                <div className="flex items-center gap-3">
                  {!editingDefault && (
                  <button type="button" role="switch" aria-checked={signedOnly} onClick={() => setSignedOnly((v) => !v)}
                    className={`inline-flex items-center gap-1.5 text-xs ${signedOnly ? 'text-bone' : 'text-ash hover:text-bone'}`}>
                    <span className={`relative inline-block w-6 h-3.5 rounded-full transition-colors ${signedOnly ? 'bg-emerald-500' : 'bg-line'}`}>
                      <span className={`absolute top-0.5 w-2.5 h-2.5 rounded-full bg-bone transition-all ${signedOnly ? 'left-3' : 'left-0.5'}`} />
                    </span>
                    Signed up only
                  </button>
                  )}
                  <button type="button" onClick={loadMembers} className="text-ash hover:text-brass" title="Reload members" aria-label="Reload members">
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search…" aria-label="Search the pool"
                className="w-full bg-hall border border-line rounded px-3 py-2 text-sm text-bone focus:outline-none focus:border-brass mb-3" />
            </div>
            <div className="flex-1 min-h-[60px] max-h-[60vh] lg:max-h-none overflow-auto space-y-3 pr-1">
              {loadingMembers ? (
                <div className="text-ash text-sm text-center py-6">Loading members…</div>
              ) : membersError ? (
                <ErrorBanner className="" compact>
                  {membersError}<button type="button" onClick={loadMembers} className="block mt-2 text-brass hover:text-brassbright">Retry</button>
                </ErrorBanner>
              ) : (
                <>
                  {POOL_BOXES.map(({ key, label, plural }) => (
                    <PoolBox key={key} id={`${POOL_BOX_PREFIX}${key}`} ids={pool[key]} label={label}
                      style={ROLE_STYLE[key]} selecting={Boolean(selected)} onPlace={placeAt('pool')}
                      collapsed={poolCollapsed.includes(key)} onToggle={() => togglePoolBox(key)}
                      emptyText={poolFiltered ? `No ${plural} match` : `No ${plural} in the pool`}
                      renderMember={(id) => memberCard(id)} />
                  ))}
                  {/* Only there when someone needs a role set. */}
                  {pool.none.length > 0 && (
                    <PoolBox id={`${POOL_BOX_PREFIX}none`} ids={pool.none} label="No role"
                      hint="Set T / H / D on the card" selecting={Boolean(selected)} onPlace={placeAt('pool')}
                      collapsed={poolCollapsed.includes('none')} onToggle={() => togglePoolBox('none')}
                      renderMember={(id) => memberCard(id)} />
                  )}
                </>
              )}
            </div>
          </div>

          <div className="min-w-0">
            {/* Six across on wide screens, so the 12 parties read as two rows
                of 6. Narrower screens step down the columns. */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3 items-start">
              {BOARD_PARTY_IDS.map((pid) => (
                <PartyCard key={pid} pid={pid} name={partyNames[pid]} onRename={(v) => renameParty(pid, v)}
                  ids={items[pid]} roles={roles} selecting={Boolean(selected)} onPlace={placeAt(pid)}
                  renderMember={(id) => memberCard(id, { returnable: true, inParty: true })} />
              ))}
            </div>

            {/* The bench: Fill (standby) and Absent, side by side under the
                parties, laid out as wrapping grids. */}
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 mt-4">
              <BenchBox id={FILL_PARTY_ID} ids={items[FILL_PARTY_ID]} selecting={Boolean(selected)} onPlace={placeAt(FILL_PARTY_ID)}
                tone="border-amber-500/40 bg-amber-500/[0.03]" dot="bg-amber-500"
                title={(
                  <input value={partyNames[FILL_PARTY_ID]} onChange={(e) => renameParty(FILL_PARTY_ID, e.target.value)}
                    onClick={(e) => e.stopPropagation()} aria-label="Standby group name"
                    className="bg-transparent font-display text-bone text-sm tracking-[0.06em] focus:outline-none focus:text-brassbright w-28" />
                )}
                count={`${fillCount}/${PARTY_SIZE}`} hint="Standby: fills in if someone drops" emptyText="Drop backups here"
                renderMember={(id) => memberCard(id, { returnable: true, inParty: true })} />
              <BenchBox id="absent" ids={items.absent} selecting={Boolean(selected)} onPlace={placeAt('absent')}
                tone="border-oxblood/40 bg-oxblood/[0.03]" dot="bg-oxblood"
                title={<h2 className="font-display text-bone text-sm tracking-[0.06em]">Absent</h2>}
                count={String(items.absent.length)} hint="Not playing this night" emptyText="Drop absent members here"
                renderMember={(id) => memberCard(id, { returnable: true })} />
            </div>

            <p className="mt-3 text-xs text-ash">
              Drag members between the pool, parties and bench, or click a member and then click where they go (Esc to cancel).
              Double-click someone in a party or on the bench to send them back to the pool.
              T / H / D on a card sets that member&apos;s {KIND_BUILD[classMode]} role for every roster.
            </p>
          </div>
        </div>

        <DragOverlay>{activeMember ? <MemberCardBase member={activeMember} role={roles[activeMember.id]} loa={boardLoa.get(activeMember.id)} signup={boardSignups.get(activeMember.id)} overlay /> : null}</DragOverlay>
      </DndContext>
    </PageShell>
  );
}

const CHIP_TONE = {
  neutral: 'border-line bg-panelup/40',
  muted: 'border-line text-ash',
  warn: `border-amber-500/40 ${WARN_TEXT}`,
  danger: 'border-oxblood/50 bg-oxblood/10',
  good: 'border-emerald-500/40',
  brand: 'border-brass/45 bg-brass/[0.06]',
};

// The header's From default menu: each default with how full it is and when
// it was last saved, and a way to the Defaults tab. One not set up yet is
// listed but can't be picked, so the menu says why rather than hiding it.
function FromDefaultMenu({ choices, disabled, onPick, onEdit }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  const pick = (fn) => () => { setOpen(false); fn(); };
  return (
    <div ref={ref} className="relative">
      <button type="button" onClick={() => setOpen((v) => !v)} disabled={disabled} aria-haspopup="menu" aria-expanded={open}
        title="Start this board from the PvP or PvE default" className={HEADER_BTN}>
        <LayoutTemplate className="w-4 h-4" /> From default <ChevronDown className="w-3.5 h-3.5 text-ash" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full mt-1 z-30 w-72 rounded-lg border border-line bg-panelup shadow-xl p-1.5">
          {choices.map((d) => {
            const usable = d.saved && d.seated > 0;
            return (
              <button key={d.mode} type="button" role="menuitem" disabled={!usable} onClick={pick(() => onPick(d.mode))}
                className="w-full text-left rounded-md px-3 py-2 hover:bg-line/60 disabled:opacity-50 disabled:hover:bg-transparent">
                <div className="text-sm font-semibold text-bone">{d.label}</div>
                <div className="text-[11px] text-ash">
                  {!d.saved ? 'Not set up yet'
                    : d.seated === 0 ? 'Saved with nobody in a party'
                      : `${d.seated} seated in ${d.parties} part${d.parties === 1 ? 'y' : 'ies'}${d.saved.updated_at ? ` · edited ${shortDay(d.saved.updated_at)}` : ''}`}
                </div>
              </button>
            );
          })}
          <div className="border-t border-line mt-1 pt-1">
            <button type="button" role="menuitem" onClick={pick(onEdit)}
              className="w-full text-left rounded-md px-3 py-2 text-xs text-brass hover:bg-line/60">
              Edit defaults
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function StatusChip({ tone = 'neutral', title, children }) {
  return (
    <span title={title} className={`inline-flex flex-wrap items-center gap-2 px-2.5 py-1 rounded-md border ${CHIP_TONE[tone]}`}>
      {children}
    </span>
  );
}

// The header's quieter buttons beside the roster dropdown: Load, New,
// Duplicate and Delete. Save and Post keep the stronger styles.
const HEADER_BTN = 'h-9 px-3 inline-flex items-center gap-1.5 rounded-lg border border-line text-sm text-bone hover:bg-panelup disabled:opacity-40 disabled:hover:bg-transparent';

// One party: six seats, always. Pips show the makeup at a glance, a missing
// tank or healer is called out (and named in the empty seat it belongs in),
// and a full party turns green.
function PartyCard({ pid, name, onRename, ids, roles, selecting, onPlace, renderMember }) {
  const mk = partyMakeup(ids, roles);
  return (
    <DroppableColumn id={pid} itemIds={ids} onClick={onPlace} selecting={selecting}
      className={`rounded-lg border bg-panel p-2.5 ${mk.full ? 'border-emerald-500/40' : 'border-line'}`}>
      <div className="flex items-center gap-1.5 mb-1.5">
        <input value={name} onChange={(e) => onRename(e.target.value)} onClick={(e) => e.stopPropagation()}
          aria-label={`Rename ${name}`}
          className="bg-transparent font-display text-bone text-sm tracking-[0.06em] focus:outline-none focus:text-brassbright min-w-0 flex-1" />
        <span className={`font-mono text-xs ${mk.full ? GOOD_TEXT : 'text-ash'}`}>{ids.length}/{PARTY_SIZE}</span>
      </div>
      <div className="flex gap-1 mb-2" aria-hidden="true">
        {Array.from({ length: PARTY_SIZE }, (_, i) => (i < mk.pips.length
          ? <span key={i} className={`flex-1 h-1.5 rounded-full ${mk.pips[i] ? ROLE_STYLE[mk.pips[i]].dot : 'bg-ash/40'}`} />
          : <span key={i} className="flex-1 h-1.5 rounded-full border border-dashed border-line" />))}
      </div>
      {mk.missing.length > 0 && (
        <div className={`text-[11px] font-semibold mb-1.5 ${WARN_TEXT}`}>
          No {mk.missing.map((r) => r.toLowerCase()).join(' or ')} yet
        </div>
      )}
      <div className="space-y-1">
        {ids.map(renderMember)}
        {mk.seats.map((need, i) => (
          <div key={`seat-${pid}-${i}`}
            className={`h-[30px] flex items-center px-2 rounded border border-dashed text-[11px] ${need ? `border-amber-500/50 ${WARN_TEXT}` : 'border-line text-ash/60'}`}>
            {need ? `Empty seat · needs a ${need.toLowerCase()}` : 'Empty seat'}
          </div>
        ))}
      </div>
    </DroppableColumn>
  );
}

// One role's share of the pool. All the boxes are the same pool underneath, so
// a drop or click-to-place on any of them sends the member back to the pool.
// The name in the header folds the box. A folded box still takes drops and
// still counts who's in it, so search results there aren't lost from view.
function PoolBox({ id, ids, label, style, hint, emptyText, selecting, onPlace, renderMember, collapsed, onToggle }) {
  return (
    <DroppableColumn id={id} itemIds={collapsed ? [] : ids} onClick={onPlace} selecting={selecting}
      className={`rounded-lg border border-line bg-panel/40 p-2 ${style ? `border-l-2 ${style.ring}` : 'border-dashed'}`}>
      <div className={`flex items-center gap-2 px-0.5 ${collapsed ? '' : 'mb-1.5'}`}>
        <button type="button" aria-expanded={!collapsed} onClick={(e) => { e.stopPropagation(); onToggle(); }}
          title={collapsed ? `Show ${label}` : `Hide ${label}`}
          className="flex items-center gap-2 min-w-0 rounded hover:bg-panelup/60 -ml-0.5 pl-0.5 pr-1.5">
          <ChevronDown className={`w-3.5 h-3.5 text-ash shrink-0 transition-transform ${collapsed ? '-rotate-90' : ''}`} />
          <span className={`w-2 h-2 rounded-full shrink-0 ${style ? style.dot : 'bg-ash/40'}`} />
          <h3 className={`font-display text-sm tracking-[0.06em] ${style ? style.text : 'text-ash'}`}>{label}</h3>
          <span className="font-mono text-xs text-ash">{ids.length}</span>
        </button>
        {hint && !collapsed && <span className="ml-auto text-[11px] text-ash">{hint}</span>}
      </div>
      {collapsed ? null : ids.length === 0 ? (
        <div className="text-ash/60 text-xs text-center py-2">{emptyText}</div>
      ) : (
        <div className="space-y-1">{ids.map(renderMember)}</div>
      )}
    </DroppableColumn>
  );
}

function BenchBox({ id, ids, selecting, onPlace, tone, dot, title, count, hint, emptyText, renderMember }) {
  return (
    <DroppableColumn id={id} itemIds={ids} strategy={rectSortingStrategy} onClick={onPlace} selecting={selecting}
      className={`rounded-lg border border-dashed p-3 ${tone}`}>
      <div className="flex items-center gap-2 mb-2">
        <span className={`w-2 h-2 rounded-full shrink-0 ${dot}`} />
        {title}
        <span className="font-mono text-xs text-ash">{count}</span>
        <span className="flex-1" />
        <span className="text-[11px] text-ash">{hint}</span>
      </div>
      {ids.length === 0 ? (
        <div className="text-ash/60 text-xs text-center py-3">{emptyText}</div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-1.5 max-h-[320px] overflow-auto pr-1">
          {ids.map(renderMember)}
        </div>
      )}
    </DroppableColumn>
  );
}

// Droppable container that also provides a SortableContext for its items.
// The pool and parties are single columns; the bench lays out as wrapping
// grids and passes rectSortingStrategy so drag previews shift correctly in two
// dimensions. While someone is picked up for click-to-place, every container
// is outlined and a click on it places them there.
function DroppableColumn({ id, itemIds, className, children, strategy = verticalListSortingStrategy, onClick, selecting }) {
  const { setNodeRef, isOver } = useDroppable({ id });
  const state = isOver ? 'ring-2 ring-brass/60' : selecting ? 'ring-1 ring-brass/40 cursor-pointer' : '';
  return (
    <SortableContext id={id} items={itemIds} strategy={strategy}>
      <div ref={setNodeRef} onClick={onClick} className={`${className} transition-shadow ${state}`}>
        {children}
      </div>
    </SortableContext>
  );
}

function SortableMember(props) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: props.member.id });
  const style = { transform: CSS.Transform.toString(transform), transition };
  return <MemberCardBase ref={setNodeRef} style={style} handle={{ ...attributes, ...listeners }} isDragging={isDragging} {...props} />;
}

// Nested controls (role buttons, the class select) keep their clicks to
// themselves, so using them never picks the card up or sends it to the pool.
const keepClick = {
  onPointerDown: (e) => e.stopPropagation(),
  onClick: (e) => e.stopPropagation(),
  onDoubleClick: (e) => e.stopPropagation(),
};

// `classInline`: the class goes beside the name (party cards) rather than
// beneath it (the pool and Absent).
const MemberCardBase = forwardRef(function MemberCardBase({ member, role, onRole, overlay, style, handle, isDragging, loa, signup, classMode, classInline, assignedClass, onClassChange, selected, onSelect, onReturn }, ref) {
  const rs = ROLE_STYLE[role];
  const classes = memberClasses(member, classMode);
  const current = assignedClass || classes[0];
  // A definite absence is dimmed and reddened; a partial one stays at full
  // strength in amber, because the member may well still be usable — the
  // difference is the whole point of showing the window.
  const partial = Boolean(loa?.partial);
  const loaTitle = loaSummary(loa);
  const hint = onReturn ? 'Double-click to send back to the pool' : null;
  const title = [loaTitle, hint].filter(Boolean).join(' · ') || undefined;

  // Their one class, or a picker when they have several (★ marks the main).
  // Beside the name it takes at most half the line, so the name keeps room.
  const classFit = classInline ? 'shrink-0 max-w-[50%]' : 'block w-full';
  let classLabel = null;
  if (classes.length === 1) {
    classLabel = <span className={`text-[10px] leading-tight text-ash truncate ${classFit}`}>{classes[0]}</span>;
  } else if (classes.length > 1 && onClassChange) {
    classLabel = (
      <select
        value={current} onChange={(e) => onClassChange(e.target.value)} {...keepClick}
        aria-label={`${member.name}'s class`}
        className={`text-[10px] bg-transparent text-ash hover:text-bone border-none focus:outline-none cursor-pointer truncate -ml-px ${classFit}`}
      >
        {classes.map((c, i) => <option key={c} value={c} className="bg-panelup text-bone">{c}{i === 0 ? ' ★' : ''}</option>)}
      </select>
    );
  }

  return (
    <div
      ref={ref} style={style} {...handle}
      onClick={onSelect ? (e) => { e.stopPropagation(); onSelect(member.id); } : undefined}
      onDoubleClick={onReturn ? (e) => { e.stopPropagation(); onReturn(member.id); } : undefined}
      aria-pressed={onSelect ? Boolean(selected) : undefined}
      title={title}
      className={`group relative flex items-center gap-1 bg-hall border border-line ${rs ? `border-l-2 ${rs.ring}` : ''} rounded px-1.5 py-1 cursor-grab active:cursor-grabbing select-none ${isDragging ? 'opacity-30' : ''} ${overlay ? 'shadow-xl ring-1 ring-brass/40' : ''} ${selected ? 'ring-2 ring-brass' : ''} ${loa && !partial ? 'opacity-50' : ''} ${partial && !selected ? 'ring-1 ring-amber-500/40' : ''}`}
    >
      {member.avatar
        ? <img src={member.avatar} alt="" className="w-5 h-5 rounded-full border border-line shrink-0" />
        : <span className="w-5 h-5 rounded-full bg-panelup border border-line shrink-0 flex items-center justify-center text-[9px] text-brass">{(member.name || '?').slice(0, 1).toUpperCase()}</span>}
      <div className="min-w-0 flex-1">
        <div className={classInline ? 'flex items-baseline gap-1.5 min-w-0' : undefined}>
          <span className={`text-sm leading-tight truncate block min-w-0 ${member.missing ? 'text-ash italic' : loa && !partial ? 'text-oxblood' : partial ? WARN_TEXT : 'text-bone'}`}
            title={loaTitle || (member.missing ? 'No longer in the server' : member.name)}>{member.name}</span>
          {classInline && classLabel}
        </div>
        {loa?.start_time && (
          <span className={`text-[10px] leading-tight truncate block ${partial ? WARN_TEXT : 'text-oxblood'}`}>
            {loa.end_time ? `out ${shortTime(loa.start_time)}–${shortTime(loa.end_time)}` : `out from ${shortTime(loa.start_time)}`}
          </span>
        )}
        {!classInline && classLabel}
      </div>
      {/* Signed up. Absence of this badge means nothing at all, so there's no
          counterpart marker for people who haven't answered. */}
      {signup && (
        <span title={signup === 'waitlist' ? 'On the signup waitlist' : 'Signed up for this occasion'}
          className={`text-[9px] font-bold leading-none shrink-0 ${signup === 'waitlist' ? WARN_TEXT : GOOD_TEXT}`}>
          {signup === 'waitlist' ? 'WL' : '✓'}
        </span>
      )}
      {loa && <CalendarOff className={`w-3.5 h-3.5 shrink-0 ${partial ? WARN_TEXT : 'text-oxblood'}`} />}
      {onRole && (
        <div className="flex gap-1 opacity-60 group-hover:opacity-100 transition-opacity" {...keepClick}>
          {ROLES.map((r) => (
            <button key={r} type="button" onClick={() => onRole(member.id, r)} aria-pressed={role === r}
              title={role === r ? `${member.name} is ${r} (click to clear)` : `Set ${member.name} as ${r}`}
              aria-label={role === r ? `Clear ${r}` : `Set as ${r}`}
              className={`w-5 h-5 rounded-full text-[9px] font-bold flex items-center justify-center border transition-colors ${role === r ? `${ROLE_STYLE[r].dot} text-neutral-950 border-transparent` : 'border-line text-ash hover:text-bone'}`}>
              {r[0]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
});
