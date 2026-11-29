// frontend/src/pages/WarMap.jsx — a whiteboard over a map for war planning.
//
// Upload (or paste, or drop) a map image, then draw the plan on it: freehand
// lines, arrows for movement, shaded zones, numbered markers for parties, and
// text notes. Export flattens the image and drawings into one PNG to post in
// Discord.
//
// Saved maps are shared by every officer who can open the page
// (backend/admin/warMaps.js). Each open tab remembers which saved version it
// came from, so the page can say whether it has unsaved changes, and a save
// that would replace another officer's newer one asks first. A map added from
// this machine is a blob URL until its first save uploads the image.
import { useState, useRef, useEffect, useCallback } from 'react';
import axios from 'axios';
import {
  Map as MapIcon, MousePointer2, Hand, Pencil, MoveUpRight, Square, Circle, Type, MapPin, Eraser,
  Undo2, Redo2, Trash2, Download, Maximize, ZoomIn, ZoomOut, X, ImagePlus, Plus, Copy, Save, FolderOpen, Loader2,
} from 'lucide-react';
import { PageShell } from '../components/ui/PageShell';
import Button from '../components/ui/Button';
import Modal from '../components/ui/Modal';
import Toast from '../components/ui/Toast';
import { useFlash } from '../components/ui/useFlash';
import { useT } from '../i18n';
import { useAuth } from '../auth';
import { fmtDatetime } from '../timeUtils';
import RestrictedGate from '../components/ui/RestrictedGate';
import {
  COLORS, SIZES, Shape, SelectionBox, translate, isMeaningful, unitFor, strokeFor, fontFor, markerFor, TEXT_FONT,
} from '../components/warmap/shapes';

const TOOLS = [
  { id: 'select', icon: MousePointer2, key: 'v' },
  { id: 'pan', icon: Hand, key: 'h' },
  { id: 'pen', icon: Pencil, key: 'p' },
  { id: 'arrow', icon: MoveUpRight, key: 'a' },
  { id: 'rect', icon: Square, key: 'r' },
  { id: 'ellipse', icon: Circle, key: 'o' },
  { id: 'text', icon: Type, key: 't' },
  { id: 'marker', icon: MapPin, key: 'm' },
  { id: 'erase', icon: Eraser, key: 'e' },
];
const CURSOR = { select: 'default', pan: 'grab', text: 'text', erase: 'cell' };
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 16;
const HISTORY = 100;

let seq = 0;
const newId = () => `${Date.now().toString(36)}-${(seq++).toString(36)}`;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isTyping = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
const shapeIdAt = (el) => el?.closest?.('[data-shape-id]')?.getAttribute('data-shape-id') || null;

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

const API = '/api/admin/war-maps';
const UPLOAD_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

// Has this tab got anything a save would keep? A map never saved counts once
// something is drawn on it; a saved one once it differs from what was saved.
// Shapes compare by reference: every edit makes a new array, and undoing back
// to the saved state lands on the saved array itself.
const hasUnsaved = (m) => (m.savedId
  ? m.shapes !== m.savedShapes || m.name !== m.savedName
  : m.shapes.length > 0);

// A tab for a map loaded from the server.
const fromSaved = (row) => ({
  id: newId(), savedId: row.id, savedAt: row.updated_at, savedBy: row.updated_by_name,
  name: row.name, savedName: row.name, src: `${API}/${row.id}/image`, local: false, file: null,
  w: row.width, h: row.height, shapes: row.shapes || [], savedShapes: row.shapes || [], past: [], future: [],
});

// The image to upload on a first save, as a type the bucket takes. A pasted
// GIF or BMP is redrawn as PNG; anything else goes up as it came.
async function uploadable(m) {
  const blob = m.file || await (await fetch(m.src)).blob();
  if (UPLOAD_TYPES[blob.type]) return blob;
  const img = await loadImage(m.src);
  const canvas = document.createElement('canvas');
  canvas.width = m.w;
  canvas.height = m.h;
  canvas.getContext('2d').drawImage(img, 0, 0);
  return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('empty'))), 'image/png'));
}

// Officers only, on the Parties key (see the sidebar entry). Gated in a
// wrapper so the board's window listeners (paste, shortcuts) never attach for
// anyone who can't open it.
export default function WarMap() {
  const { can } = useAuth();
  if (!can('parties')) return <RestrictedGate />;
  return <WarMapBoard />;
}

function WarMapBoard() {
  const { t } = useT();
  const [msg, flash] = useFlash();

  // Each open tab: { id, name, src, local, file, w, h, shapes, past, future,
  // savedId, savedAt, savedBy, savedName, savedShapes }. `id` is the tab's
  // own; `savedId` is the server's, null until the first save.
  const [maps, setMaps] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const map = maps.find((m) => m.id === activeId) || null;

  const [tool, setTool] = useState('pen');
  const [color, setColor] = useState(COLORS[0].hex);
  const [size, setSize] = useState('m');
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [draft, setDraft] = useState(null);       // shape being drawn
  const [moving, setMoving] = useState(null);     // { id, dx, dy } while dragging a shape
  const [erasing, setErasing] = useState(null);   // Set of ids hidden while the eraser drags
  const [selectedId, setSelectedId] = useState(null);
  const [textEdit, setTextEdit] = useState(null); // { x, y, value } in image space
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [saved, setSaved] = useState(null);       // the saved-maps list, null while loading
  const [savedError, setSavedError] = useState('');
  const [showSaved, setShowSaved] = useState(false);
  const [busy, setBusy] = useState(null);         // tab id being saved, or 'open:<id>' / 'delete:<id>'

  const stageRef = useRef(null);
  const svgRef = useRef(null);
  const fileRef = useRef(null);
  const dragRef = useRef(null);
  const textRef = useRef(null);
  const mapsRef = useRef(maps);
  mapsRef.current = maps;

  const unit = map ? unitFor(map.w, map.h) : 1;

  // ── History ──
  const commit = useCallback((next) => {
    setMaps((all) => all.map((m) => (m.id !== activeId ? m : {
      ...m, shapes: next, past: [...m.past, m.shapes].slice(-HISTORY), future: [],
    })));
  }, [activeId]);

  const undo = useCallback(() => {
    setSelectedId(null);
    setMaps((all) => all.map((m) => (m.id !== activeId || m.past.length === 0 ? m : {
      ...m, shapes: m.past[m.past.length - 1], past: m.past.slice(0, -1), future: [m.shapes, ...m.future],
    })));
  }, [activeId]);

  const redo = useCallback(() => {
    setSelectedId(null);
    setMaps((all) => all.map((m) => (m.id !== activeId || m.future.length === 0 ? m : {
      ...m, shapes: m.future[0], past: [...m.past, m.shapes], future: m.future.slice(1),
    })));
  }, [activeId]);

  // ── View ──
  const fit = useCallback((m = map) => {
    const el = stageRef.current;
    if (!m || !el) return;
    const k = Math.min(el.clientWidth / m.w, el.clientHeight / m.h) * 0.96;
    setView({ k, x: (el.clientWidth - m.w * k) / 2, y: (el.clientHeight - m.h * k) / 2 });
  }, [map]);

  // Fit whenever a different map comes up (including a freshly added one).
  useEffect(() => { if (map) fit(map); }, [activeId]);

  const zoomBy = useCallback((factor, cx, cy) => {
    const el = stageRef.current;
    if (!el) return;
    const ox = cx ?? el.clientWidth / 2;
    const oy = cy ?? el.clientHeight / 2;
    setView((v) => {
      const k = clamp(v.k * factor, MIN_ZOOM, MAX_ZOOM);
      const r = k / v.k;
      return { k, x: ox - (ox - v.x) * r, y: oy - (oy - v.y) * r };
    });
  }, []);

  // Native, non-passive, so the wheel zooms the map instead of scrolling the
  // page. Re-attached when the stage first appears (it isn't there until a
  // map is added).
  const hasMap = Boolean(map);
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      zoomBy(Math.exp(-e.deltaY * 0.0015), e.clientX - rect.left, e.clientY - rect.top);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomBy, hasMap]);

  const toImage = (e) => {
    const rect = stageRef.current.getBoundingClientRect();
    return { x: (e.clientX - rect.left - view.x) / view.k, y: (e.clientY - rect.top - view.y) / view.k };
  };

  // ── Adding and closing maps ──
  const addFiles = useCallback(async (files) => {
    const images = [...files].filter((f) => f.type.startsWith('image/'));
    if (images.length === 0) { if (files.length) flash(t('map.notImage'), false); return; }
    for (const file of images) {
      const src = URL.createObjectURL(file);
      try {
        const img = await loadImage(src);
        const m = {
          id: newId(), name: file.name.replace(/\.[^.]+$/, '') || t('map.untitled'), src, local: true, file,
          w: img.naturalWidth, h: img.naturalHeight, shapes: [], past: [], future: [],
          savedId: null, savedAt: null, savedBy: null, savedName: null, savedShapes: null,
        };
        setMaps((all) => [...all, m]);
        setActiveId(m.id);
        setSelectedId(null);
      } catch {
        URL.revokeObjectURL(src);
        flash(t('map.loadFailed'), false);
      }
    }
  }, [flash, t]);

  const switchTo = (id) => {
    textRef.current = null;
    setTextEdit(null);
    setSelectedId(null);
    setActiveId(id);
  };

  const dropTab = (m) => {
    if (m.local) URL.revokeObjectURL(m.src);
    const rest = mapsRef.current.filter((x) => x.id !== m.id);
    setMaps(rest);
    if (m.id === activeId) switchTo(rest[rest.length - 1]?.id || null);
  };

  const closeMap = (m) => {
    if (hasUnsaved(m) && !window.confirm(t('map.confirmClose', { name: m.name }))) return;
    dropTab(m);
  };

  // Free the blob URLs if the page is left with maps still open.
  useEffect(() => () => mapsRef.current.forEach((m) => { if (m.local) URL.revokeObjectURL(m.src); }), []);

  // A reload or closed tab would lose unsaved drawings, so the browser asks.
  // (Moving to another page inside the site isn't caught: the app's router
  // has no navigation blocker.)
  const anyUnsaved = maps.some(hasUnsaved);
  useEffect(() => {
    if (!anyUnsaved) return undefined;
    const onLeave = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onLeave);
    return () => window.removeEventListener('beforeunload', onLeave);
  }, [anyUnsaved]);

  // ── Saved maps ──
  const loadSaved = useCallback(() => axios.get(API)
    .then((res) => { setSaved(res.data.maps || []); setSavedError(''); })
    .catch((err) => { setSaved([]); setSavedError(err.response?.data?.error || t('map.savedLoadFailed')); }), [t]);

  useEffect(() => { loadSaved(); }, [loadSaved]);

  const openSaved = async (row) => {
    const open = mapsRef.current.find((m) => m.savedId === row.id);
    if (open) { switchTo(open.id); setShowSaved(false); return; }
    setBusy(`open:${row.id}`);
    try {
      const res = await axios.get(`${API}/${row.id}`);
      const m = fromSaved(res.data.map);
      setMaps((all) => [...all, m]);
      switchTo(m.id);
      setShowSaved(false);
    } catch (err) {
      flash(err.response?.data?.error || t('map.openFailed'), false);
      if (err.response?.status === 404) loadSaved();
    } finally {
      setBusy(null);
    }
  };

  const deleteSaved = async (row) => {
    if (!window.confirm(t('map.confirmDelete', { name: row.name }))) return;
    setBusy(`delete:${row.id}`);
    try {
      await axios.delete(`${API}/${row.id}`);
      // An open tab of it would only save into nothing; close it.
      const open = mapsRef.current.find((m) => m.savedId === row.id);
      if (open) dropTab(open);
      flash(t('map.deleted'));
    } catch (err) {
      flash(err.response?.data?.error || t('map.deleteFailed'), false);
    } finally {
      setBusy(null);
      loadSaved();
    }
  };

  // First save uploads the image; later ones send the drawings and name with
  // the version they started from. What was sent becomes the saved state, so
  // anything drawn while the request was out still shows as unsaved.
  const saveMap = async (m, { force = false } = {}) => {
    if (!m || busy === m.id) return;
    const name = m.name.trim();
    if (!name) { flash(t('map.nameNeeded'), false); return; }
    const shapes = m.shapes;
    setBusy(m.id);
    try {
      const fd = new FormData();
      fd.append('name', name);
      fd.append('shapes', JSON.stringify(shapes));
      let res;
      if (m.savedId) {
        if (m.savedAt) fd.append('base_updated_at', m.savedAt);
        if (force) fd.append('force', '1');
        res = await axios.put(`${API}/${m.savedId}`, fd);
      } else {
        const blob = await uploadable(m);
        fd.append('image', blob, `map.${UPLOAD_TYPES[blob.type] || 'png'}`);
        fd.append('width', String(m.w));
        fd.append('height', String(m.h));
        res = await axios.post(API, fd);
      }
      const row = res.data.map;
      setMaps((all) => all.map((x) => (x.id !== m.id ? x : {
        ...x, savedId: row.id, savedAt: row.updated_at, savedBy: row.updated_by_name,
        savedName: name, name: x.name === m.name ? name : x.name, savedShapes: shapes, file: null,
      })));
      flash(t('map.saveDone'));
      loadSaved();
    } catch (err) {
      const status = err.response?.status;
      if (status === 409) {
        const who = err.response.data?.updated_by_name || t('map.someone');
        // Awaited, so this call's finally runs after the forced save's own.
        if (window.confirm(t('map.conflict', { name: who }))) await saveMap(m, { force: true });
        else flash(t('map.conflictKept'), false);
        return;
      }
      if (status === 404 && m.savedId) {
        // Deleted by someone else: keep the drawings as a new, unsaved map.
        setMaps((all) => all.map((x) => (x.id !== m.id ? x : { ...x, savedId: null, savedAt: null, savedShapes: null, savedName: null })));
        flash(t('map.goneNew'), false);
        loadSaved();
        return;
      }
      flash(err.response?.data?.error || t('map.saveFailed'), false);
    } finally {
      setBusy((b) => (b === m.id ? null : b));
    }
  };

  const rename = (value) => setMaps((all) => all.map((x) => (x.id === activeId ? { ...x, name: value } : x)));

  // Paste a screenshot straight from the clipboard.
  useEffect(() => {
    const onPaste = (e) => {
      if (isTyping(document.activeElement)) return;
      const files = [...(e.clipboardData?.files || [])];
      if (files.length) { e.preventDefault(); addFiles(files); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addFiles]);

  // ── Text ──
  const commitText = useCallback(() => {
    const edit = textRef.current;
    textRef.current = null;
    setTextEdit(null);
    if (!edit || !edit.value.trim() || !map) return;
    commit([...map.shapes, {
      id: newId(), type: 'text', x: edit.x, y: edit.y, text: edit.value, color: edit.color, size: edit.size,
    }]);
  }, [map, commit]);

  const openText = (p) => {
    const edit = { x: p.x, y: p.y, value: '', color, size: fontFor(size, unit) };
    textRef.current = edit;
    setTextEdit(edit);
  };

  // ── Pointer ──
  const onPointerDown = (e) => {
    if (!map) return;
    if (textRef.current) { commitText(); return; }
    const panning = e.button === 1 || tool === 'pan' || spaceHeld;
    if (!panning && e.button !== 0) return;
    e.preventDefault();
    const stage = stageRef.current;

    if (panning) {
      dragRef.current = { mode: 'pan', sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
      stage.setPointerCapture(e.pointerId);
      return;
    }

    const p = toImage(e);
    const base = { id: newId(), color, width: strokeFor(size, unit) };
    switch (tool) {
      case 'select': {
        const id = shapeIdAt(e.target);
        setSelectedId(id);
        if (id) dragRef.current = { mode: 'move', id, start: p };
        break;
      }
      case 'erase': {
        const id = shapeIdAt(e.target);
        const hidden = new Set(id ? [id] : []);
        dragRef.current = { mode: 'erase', hidden };
        setErasing(hidden);
        break;
      }
      case 'text':
        openText(p);
        return;
      case 'marker': {
        const n = map.shapes.reduce((hi, s) => (s.type === 'marker' && s.color === color ? Math.max(hi, s.n) : hi), 0) + 1;
        commit([...map.shapes, { id: base.id, type: 'marker', x: p.x, y: p.y, n, color, r: markerFor(size, unit) }]);
        return;
      }
      case 'pen': {
        const shape = { ...base, type: 'pen', points: [[p.x, p.y]] };
        dragRef.current = { mode: 'draw', shape };
        setDraft(shape);
        break;
      }
      default: {
        const shape = { ...base, type: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y };
        dragRef.current = { mode: 'draw', shape };
        setDraft(shape);
      }
    }
    stage.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e) => {
    const d = dragRef.current;
    if (!d) return;
    if (d.mode === 'pan') {
      setView((v) => ({ ...v, x: d.vx + e.clientX - d.sx, y: d.vy + e.clientY - d.sy }));
      return;
    }
    const p = toImage(e);
    if (d.mode === 'draw') {
      const s = d.shape;
      let next;
      if (s.type === 'pen') {
        const [lx, ly] = s.points[s.points.length - 1];
        // Skip points closer than ~2 screen pixels; keeps long strokes light.
        if (Math.hypot(p.x - lx, p.y - ly) * view.k < 2) return;
        next = { ...s, points: [...s.points, [p.x, p.y]] };
      } else {
        next = { ...s, x2: p.x, y2: p.y };
      }
      d.shape = next;
      setDraft(next);
    } else if (d.mode === 'move') {
      d.dx = p.x - d.start.x;
      d.dy = p.y - d.start.y;
      setMoving({ id: d.id, dx: d.dx, dy: d.dy });
    } else if (d.mode === 'erase') {
      // Pointer capture pins e.target to the stage, so look under the pointer.
      const id = shapeIdAt(document.elementFromPoint(e.clientX, e.clientY));
      if (id && !d.hidden.has(id)) {
        d.hidden = new Set(d.hidden).add(id);
        setErasing(d.hidden);
      }
    }
  };

  const onPointerUp = () => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d || !map) return;
    if (d.mode === 'draw') {
      if (isMeaningful(d.shape, unit)) commit([...map.shapes, d.shape]);
      setDraft(null);
    } else if (d.mode === 'move') {
      // Read from the drag, not `moving` state, which can lag the last move.
      if (d.dx || d.dy) commit(map.shapes.map((s) => (s.id === d.id ? translate(s, d.dx, d.dy) : s)));
      setMoving(null);
    } else if (d.mode === 'erase') {
      if (d.hidden.size) commit(map.shapes.filter((s) => !d.hidden.has(s.id)));
      setErasing(null);
    }
  };

  // ── Actions ──
  const deleteSelected = useCallback(() => {
    if (!map || !selectedId) return;
    commit(map.shapes.filter((s) => s.id !== selectedId));
    setSelectedId(null);
  }, [map, selectedId, commit]);

  const clearAll = () => {
    if (!map || !map.shapes.length || !window.confirm(t('map.confirmClear'))) return;
    commit([]);
    setSelectedId(null);
  };

  // Image and drawings flattened at the image's natural size.
  const renderPng = async () => {
    const svg = svgRef.current.cloneNode(true);
    svg.querySelectorAll('[data-ui]').forEach((n) => n.remove());
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    svg.setAttribute('width', map.w);
    svg.setAttribute('height', map.h);
    const svgUrl = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }));
    try {
      const [base, overlay] = await Promise.all([loadImage(map.src), loadImage(svgUrl)]);
      const canvas = document.createElement('canvas');
      canvas.width = map.w;
      canvas.height = map.h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(base, 0, 0, map.w, map.h);
      ctx.drawImage(overlay, 0, 0, map.w, map.h);
      return await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('empty'))), 'image/png'));
    } finally {
      URL.revokeObjectURL(svgUrl);
    }
  };

  // Straight to the clipboard, for pasting into Discord. ClipboardItem takes
  // a promise so the write starts inside the click, which Safari insists on.
  const copyPng = async () => {
    if (!map || !svgRef.current) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': renderPng() })]);
      flash(t('map.copied'));
    } catch {
      flash(t('map.copyFailed'), false);
    }
  };

  const exportPng = async () => {
    if (!map || !svgRef.current) return;
    try {
      const blob = await renderPng();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${map.name}-plan.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch {
      flash(t('map.exportFailed'), false);
    }
  };

  // ── Keyboard ──
  useEffect(() => {
    const onDown = (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      // Before the typing check, so it also saves from the name field.
      if (mod && k === 's') { e.preventDefault(); if (map && !textRef.current) saveMap(map); return; }
      if (isTyping(e.target)) return;
      if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
      if (mod && k === 'y') { e.preventDefault(); redo(); return; }
      if (mod || e.altKey || !map) return;
      // Space on a focused button still presses it; anywhere else it pans.
      if (e.key === ' ' && e.target.tagName !== 'BUTTON') { e.preventDefault(); setSpaceHeld(true); return; }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) { e.preventDefault(); deleteSelected(); return; }
      if (e.key === 'Escape') { setSelectedId(null); return; }
      const hit = TOOLS.find((x) => x.key === k);
      if (hit) setTool(hit.id);
    };
    const onUp = (e) => { if (e.key === ' ') setSpaceHeld(false); };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    return () => { window.removeEventListener('keydown', onDown); window.removeEventListener('keyup', onUp); };
  }, [map, selectedId, undo, redo, deleteSelected, saveMap]);

  // Leaving the select tool drops the selection; it has no meaning elsewhere.
  useEffect(() => { if (tool !== 'select') setSelectedId(null); }, [tool]);

  // ── Drop ──
  const dropProps = {
    onDragOver: (e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setDropping(true); } },
    onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDropping(false); },
    onDrop: (e) => { e.preventDefault(); setDropping(false); addFiles(e.dataTransfer.files); },
  };

  // ── Render ──
  const shown = map
    ? map.shapes
      .filter((s) => !erasing?.has(s.id))
      .map((s) => (moving && s.id === moving.id ? translate(s, moving.dx, moving.dy) : s))
    : [];
  const selected = shown.find((s) => s.id === selectedId) || null;
  const hit = 14 * unit;
  const cursor = spaceHeld || tool === 'pan'
    ? (dragRef.current?.mode === 'pan' ? 'grabbing' : 'grab')
    : CURSOR[tool] || 'crosshair';

  const fileInput = (
    <input
      ref={fileRef} type="file" accept="image/*" multiple className="hidden"
      onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }}
    />
  );

  return (
    <PageShell width="full">
      <div className="flex items-center gap-3 mb-2">
        <MapIcon className="w-6 h-6 text-brass" />
        <h1 className="font-display text-2xl tracking-wide text-bone">{t('map.title')}</h1>
      </div>
      <p className="text-ash text-sm mb-1">{t('map.intro')}</p>
      <p className="text-ash/70 text-xs mb-6">{t('map.sharedNote')}</p>

      <Toast msg={msg} />
      {fileInput}

      {showSaved && (
        <Modal onClose={() => setShowSaved(false)} maxWidth="max-w-2xl" scrollable>
          <div className="flex items-center justify-between gap-3 mb-4">
            <h2 className="font-display text-lg text-bone tracking-wide">{t('map.savedMaps')}</h2>
            <button onClick={() => setShowSaved(false)} aria-label={t('map.closeSaved')} className="p-1 rounded text-ash hover:text-bone">
              <X className="w-4 h-4" />
            </button>
          </div>
          <SavedList saved={saved} error={savedError} busy={busy} onOpen={openSaved} onDelete={deleteSaved} />
        </Modal>
      )}

      {!map ? (
        <div className="space-y-8">
          <div
            {...dropProps}
            className={`panel rounded-lg border-2 border-dashed flex flex-col items-center justify-center text-center gap-4 px-6 py-16 transition-colors ${dropping ? 'border-brass bg-panelup' : 'border-line'}`}
          >
            <ImagePlus className="w-10 h-10 text-brass" />
            <div>
              <div className="font-display text-lg text-bone tracking-wide">{t('map.dropTitle')}</div>
              <p className="text-sm text-ash mt-1">{t('map.dropBody')}</p>
            </div>
            <Button size="sm" onClick={() => fileRef.current?.click()} icon={<ImagePlus className="w-4 h-4" />}>
              {t('map.choose')}
            </Button>
          </div>
          <div>
            <div className="eyebrow text-[10px] text-brass mb-3">{t('map.savedMaps')}</div>
            <SavedList saved={saved} error={savedError} busy={busy} onOpen={openSaved} onDelete={deleteSaved} />
          </div>
        </div>
      ) : (
        <>
          {/* Map tabs */}
          <div className="flex items-center gap-1 flex-wrap mb-3">
            {maps.map((m) => (
              <div
                key={m.id}
                className={`flex items-center gap-1 rounded-md border text-sm pl-3 pr-1 py-1 ${m.id === activeId ? 'border-brass/60 bg-panel text-bone' : 'border-line text-ash hover:text-bone'}`}
              >
                <button onClick={() => switchTo(m.id)} className="max-w-[14rem] truncate flex items-center gap-1.5">
                  {hasUnsaved(m) && <span className="w-1.5 h-1.5 rounded-full bg-brassbright shrink-0" title={t('map.unsaved')} />}
                  <span className="truncate">{m.name || t('map.untitled')}</span>
                </button>
                <button
                  onClick={() => closeMap(m)} title={t('map.closeMap', { name: m.name })} aria-label={t('map.closeMap', { name: m.name })}
                  className="p-1 rounded text-ash hover:text-oxblood"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
            <button
              onClick={() => fileRef.current?.click()}
              className="flex items-center gap-1.5 rounded-md border border-dashed border-line text-sm text-ash hover:text-bone hover:border-brass/60 px-3 py-1.5"
            >
              <Plus className="w-3.5 h-3.5" /> {t('map.addMap')}
            </button>
            <button
              onClick={() => { setShowSaved(true); loadSaved(); }}
              className="flex items-center gap-1.5 rounded-md border border-line text-sm text-ash hover:text-bone hover:border-brass/60 px-3 py-1.5"
            >
              <FolderOpen className="w-3.5 h-3.5" /> {t('map.savedMaps')}
            </button>
          </div>

          {/* Name, save state and Save */}
          <div className="panel rounded-t-lg border-b-0 flex items-center gap-x-4 gap-y-2 flex-wrap px-3 py-2">
            <label className="flex items-center gap-2 min-w-0">
              <span className="sr-only">{t('map.name')}</span>
              <input
                value={map.name} onChange={(e) => rename(e.target.value)} maxLength={80} placeholder={t('map.name')}
                className="w-64 max-w-full bg-hall border border-line rounded-md px-2.5 py-1.5 text-sm text-bone focus:outline-none focus:border-brass"
              />
            </label>
            <span className={`text-xs ${hasUnsaved(map) ? 'text-brassbright' : 'text-ash'}`}>
              {!map.savedId ? t('map.notSaved')
                : hasUnsaved(map) ? t('map.unsaved')
                  : map.savedBy ? t('map.savedBy', { when: fmtDatetime(map.savedAt), name: map.savedBy })
                    : t('map.savedWhen', { when: fmtDatetime(map.savedAt) })}
            </span>
            <Button
              size="none" className="px-3 py-1.5 text-sm ml-auto" onClick={() => saveMap(map)}
              disabled={busy === map.id || (map.savedId && !hasUnsaved(map))} title={t('map.saveTitle')}
              icon={busy === map.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            >
              {busy === map.id ? t('map.saving') : t('map.save')}
            </Button>
          </div>

          {/* Toolbar */}
          <div className="panel border-b-0 flex items-center gap-x-4 gap-y-2 flex-wrap px-3 py-2">
            <div className="flex items-center gap-0.5" role="toolbar" aria-label={t('map.tools')}>
              {TOOLS.map(({ id, icon: Icon }) => (
                <button
                  key={id} onClick={() => setTool(id)} title={t(`map.tool.${id}`)} aria-label={t(`map.tool.${id}`)} aria-pressed={tool === id}
                  className={`p-2 rounded-md transition-colors ${tool === id ? 'bg-brass text-ink' : 'text-ash hover:text-bone hover:bg-panelup'}`}
                >
                  <Icon className="w-4 h-4" />
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1" role="radiogroup" aria-label={t('map.color')}>
              {COLORS.map((c) => (
                <button
                  key={c.id} onClick={() => setColor(c.hex)} role="radio" aria-checked={color === c.hex}
                  title={t(`map.color.${c.id}`)} aria-label={t(`map.color.${c.id}`)}
                  className={`w-6 h-6 rounded-full border transition-transform ${color === c.hex ? 'ring-2 ring-brass ring-offset-2 ring-offset-panel scale-110' : 'border-line hover:scale-110'}`}
                  style={{ background: c.hex }}
                />
              ))}
            </div>

            <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t('map.size')}>
              {SIZES.map((sz) => (
                <button
                  key={sz} onClick={() => setSize(sz)} role="radio" aria-checked={size === sz} title={t(`map.size.${sz}`)}
                  className={`w-8 h-8 rounded-md flex items-center justify-center transition-colors ${size === sz ? 'bg-panelup text-bone' : 'text-ash hover:text-bone'}`}
                >
                  <span className="rounded-full bg-current" style={{ width: { s: 4, m: 8, l: 13 }[sz], height: { s: 4, m: 8, l: 13 }[sz] }} />
                </button>
              ))}
            </div>

            <div className="flex items-center gap-0.5">
              <IconButton label={t('map.undo')} onClick={undo} disabled={!map.past.length}><Undo2 className="w-4 h-4" /></IconButton>
              <IconButton label={t('map.redo')} onClick={redo} disabled={!map.future.length}><Redo2 className="w-4 h-4" /></IconButton>
              <IconButton label={t('map.deleteSelected')} onClick={deleteSelected} disabled={!selectedId}><X className="w-4 h-4" /></IconButton>
              <IconButton label={t('map.clear')} onClick={clearAll} disabled={!map.shapes.length} danger><Trash2 className="w-4 h-4" /></IconButton>
            </div>

            <div className="flex items-center gap-0.5 ml-auto">
              <IconButton label={t('map.zoomOut')} onClick={() => zoomBy(1 / 1.25)}><ZoomOut className="w-4 h-4" /></IconButton>
              <span className="font-mono text-xs text-ash w-12 text-center tabular-nums">{Math.round(view.k * 100)}%</span>
              <IconButton label={t('map.zoomIn')} onClick={() => zoomBy(1.25)}><ZoomIn className="w-4 h-4" /></IconButton>
              <IconButton label={t('map.fit')} onClick={() => fit()}><Maximize className="w-4 h-4" /></IconButton>
              <Button variant="secondary" size="none" className="px-3 py-1.5 text-sm ml-2" onClick={copyPng} icon={<Copy className="w-4 h-4" />}>
                {t('map.copy')}
              </Button>
              <Button size="none" className="px-3 py-1.5 text-sm ml-1" onClick={exportPng} icon={<Download className="w-4 h-4" />}>
                {t('map.export')}
              </Button>
            </div>
          </div>

          {/* Stage */}
          <div
            ref={stageRef} {...dropProps}
            onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
            onContextMenu={(e) => e.preventDefault()}
            className={`relative overflow-hidden rounded-b-lg border border-line bg-[#0b0b0c] h-[72vh] min-h-[420px] select-none ${dropping ? 'ring-2 ring-brass' : ''}`}
            style={{ cursor, touchAction: 'none' }}
          >
            <div
              className="absolute left-0 top-0"
              style={{ width: map.w, height: map.h, transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`, transformOrigin: '0 0' }}
            >
              <img src={map.src} alt={map.name} draggable={false} className="block w-full h-full pointer-events-none" />
              <svg ref={svgRef} viewBox={`0 0 ${map.w} ${map.h}`} width={map.w} height={map.h} className="absolute inset-0 overflow-visible">
                {shown.map((s) => <Shape key={s.id} s={s} hit={hit} />)}
                {draft && <g data-ui="1" pointerEvents="none"><Shape s={draft} hit={0} /></g>}
                {selected && <SelectionBox s={selected} />}
              </svg>
            </div>

            {textEdit && (
              <input
                autoFocus value={textEdit.value} placeholder={t('map.textPlaceholder')}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => { const next = { ...textEdit, value: e.target.value }; textRef.current = next; setTextEdit(next); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { e.preventDefault(); commitText(); }
                  if (e.key === 'Escape') { textRef.current = null; setTextEdit(null); }
                }}
                onBlur={commitText}
                className="absolute bg-black/40 outline-none border border-dashed border-white/70 rounded-sm px-1 font-bold"
                style={{
                  left: view.x + textEdit.x * view.k - 4, top: view.y + textEdit.y * view.k - 2,
                  fontSize: Math.max(12, textEdit.size * view.k), lineHeight: 1.15, color: textEdit.color, fontFamily: TEXT_FONT,
                  minWidth: '8rem', width: `${Math.max(8, textEdit.value.length + 2)}ch`,
                }}
              />
            )}
          </div>
          <p className="text-[11px] text-ash/70 mt-2">{t('map.hint')}</p>
        </>
      )}
    </PageShell>
  );
}

// The saved maps, newest first: on the empty page and in the Saved maps window.
function SavedList({ saved, error, busy, onOpen, onDelete }) {
  const { t } = useT();
  if (saved === null) return <p className="text-sm text-ash">{t('map.loadingSaved')}</p>;
  if (error) return <p className="text-sm text-oxblood">{error}</p>;
  if (saved.length === 0) return <p className="text-sm text-ash">{t('map.noSaved')}</p>;
  return (
    <div className="panel rounded-lg divide-y divide-line">
      {saved.map((row) => (
        <div key={row.id} className="flex items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <button onClick={() => onOpen(row)} className="text-bone hover:text-brassbright truncate block max-w-full text-left">
              {row.name}
            </button>
            <div className="text-xs text-ash truncate">
              {row.updated_by_name
                ? t('map.updatedBy', { when: fmtDatetime(row.updated_at), name: row.updated_by_name })
                : t('map.updatedWhen', { when: fmtDatetime(row.updated_at) })}
              <span className="font-mono tabular-nums"> · {row.width}×{row.height}</span>
            </div>
          </div>
          <Button
            variant="secondary" size="none" className="px-3 py-1.5 text-sm" onClick={() => onOpen(row)} disabled={busy === `open:${row.id}`}
            icon={busy === `open:${row.id}` ? <Loader2 className="w-4 h-4 animate-spin" /> : <FolderOpen className="w-4 h-4" />}
          >
            {t('map.open')}
          </Button>
          <IconButton label={t('map.delete')} onClick={() => onDelete(row)} disabled={busy === `delete:${row.id}`} danger>
            <Trash2 className="w-4 h-4" />
          </IconButton>
        </div>
      ))}
    </div>
  );
}

function IconButton({ label, onClick, disabled, danger, children }) {
  return (
    <button
      onClick={onClick} disabled={disabled} title={label} aria-label={label}
      className={`p-2 rounded-md transition-colors disabled:opacity-30 disabled:pointer-events-none text-ash hover:bg-panelup ${danger ? 'hover:text-oxblood' : 'hover:text-bone'}`}
    >
      {children}
    </button>
  );
}
