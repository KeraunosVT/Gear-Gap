import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import axios from 'axios';
import { Swords, Plus, Pencil, Trash2, Link2, X, Send, Loader2, Check, ArrowUp, ArrowDown, ImageUp, ListChecks, ChevronDown } from 'lucide-react';
import { useAuth } from '../auth';
import { PageShell } from '../components/ui/PageShell';
import Button from '../components/ui/Button';
import ErrorState from '../components/ui/ErrorState';
import EmptyState from '../components/ui/EmptyState';
import Modal from '../components/ui/Modal';
import Toast from '../components/ui/Toast';
import { useFlash } from '../components/ui/useFlash';
import ScoutPostModal from '../components/ScoutPostModal';
import { useSort } from '../components/ui/Table';
import { diffRoster } from '../rosterDiff';

// ── FEUDS ───────────────────────────────────────────────────────────────────
// The enemy guilds we keep notes on, written by the guild itself
// (backend/feuds.js). Officers holding 'attendance' put a guild on the page,
// rename it, remove it and post it to Discord. Everyone else can add its
// players — name, class, swap class, meta item, party type, notes — edit or
// remove anyone's, write the guild's shared notes, and link players who
// usually play together into parties. A player can be in more than one party.
//
// The roster can also be updated from screenshots of their member list: new
// names are added and players no longer in it removed, after the member has
// checked both lists.
//
// /war-record/feuds opens the first guild A–Z; /war-record/feuds/:guildId
// opens that one, which is what the Discord post links to.

const FIELD = 'w-full bg-hall border border-line rounded-lg px-3 py-2.5 text-sm text-bone placeholder:text-ash/70 focus:outline-none focus:border-brass';
const LABEL = 'block text-xs font-medium text-ash mb-1.5';
const EYEBROW = 'eyebrow text-[11px] font-semibold text-brassbright';

const errText = (err, fallback) => err?.response?.data?.error || fallback;

const fmtDay = (ts) => (ts
  ? new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  : '');

const initials = (name) => String(name || '')
  .split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

// The player table's columns, in order. `choices` names the list in `options`
// a dropdown column picks from (`multi`: any number of them); every column
// sorts. Caller, Include and Priority are ticks (`flag`): Include puts a player
// in the Discord post, Priority lists them first and in bold there, and
// callers are listed under Caller. Include and Priority are officers' calls
// (`officer`): everyone sees them, only officers can change them.
const COLUMNS = [
  { key: 'name', label: 'Name', width: 'w-[16%]' },
  { key: 'class', label: 'Class', choices: 'classes', width: 'w-[12%]' },
  { key: 'swap_class', label: 'Swap Class', choices: 'classes', width: 'w-[12%]' },
  { key: 'meta_items', label: 'Meta Item', choices: 'meta_items', multi: true, width: 'w-[14%]' },
  { key: 'party_type', label: 'Party Type', choices: 'party_types', width: 'w-[11%]' },
  { key: 'notes', label: 'Notes' },
  { key: 'caller', label: 'Caller', width: 'w-[6%]', flag: true },
  { key: 'include', label: 'Include', width: 'w-[6%]', flag: true, officer: true },
  { key: 'priority', label: 'Priority', width: 'w-[7%]', flag: true, officer: true },
];
const FLAGS = COLUMNS.filter((c) => c.flag);
const DROPDOWNS = COLUMNS.filter((c) => c.choices);
const SORT_KEYS = COLUMNS.map((c) => c.key);
const EMPTY_OPTIONS = { classes: [], meta_items: [], party_types: [], choices: { meta_item: [], party_type: [] } };
const toOptions = (data) => ({
  classes: data.classes || [],
  meta_items: data.meta_items || [],
  party_types: data.party_types || [],
  choices: { meta_item: data.choices?.meta_item || [], party_type: data.choices?.party_type || [] },
});

// A–Z or Z–A on one column, with blanks always at the bottom (most players
// start with only a name, and a column full of blanks at the top hides the
// ones that are filled in). A tick column sorts ticked first, then unticked.
// Ties go by name.
function sortPlayers(rows, key, dir) {
  const sign = dir === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => {
    if (FLAGS.some((f) => f.key === key)) return ((Number(b[key] === true) - Number(a[key] === true)) * sign) || byName(a, b);
    const text = (v) => (Array.isArray(v) ? v.join(', ') : String(v ?? '')).trim();
    const va = text(a[key]);
    const vb = text(b[key]);
    if (!va !== !vb) return va ? -1 : 1;
    return (va.localeCompare(vb, undefined, { sensitivity: 'base' }) * sign) || byName(a, b);
  });
}

export default function GuildFeuds() {
  const { guildId } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const isOfficer = can('attendance');

  const [guilds, setGuilds] = useState(null);
  const [options, setOptions] = useState(EMPTY_OPTIONS);
  const [listError, setListError] = useState('');
  const [search, setSearch] = useState('');
  const [detail, setDetail] = useState(null);
  const [detailError, setDetailError] = useState('');
  const [adding, setAdding] = useState(false);
  const [editingLists, setEditingLists] = useState(false);
  // Bumped to fetch the open guild again: renaming a choice renames it on
  // players, so the table needs the new spelling.
  const [reloadKey, setReloadKey] = useState(0);
  const [msg, flash] = useFlash(5000);

  const loadList = useCallback(() => {
    setListError('');
    return axios.get('/api/feuds')
      .then((res) => {
        setGuilds(res.data.guilds || []);
        setOptions(toOptions(res.data));
      })
      .catch((err) => setListError(errText(err, 'Could not load the Feuds page.')));
  }, []);

  useEffect(() => { loadList(); }, [loadList]);

  // The one in the URL, else the first on the list.
  const selectedId = guildId || guilds?.[0]?.id || null;

  useEffect(() => {
    if (!selectedId) return undefined;
    let live = true;
    setDetailError('');
    axios.get(`/api/feuds/${selectedId}`)
      .then((res) => { if (live) setDetail(res.data.guild); })
      .catch((err) => {
        if (!live) return;
        setDetail(null);
        setDetailError(errText(err, 'Could not load that guild.'));
      });
    return () => { live = false; };
  }, [selectedId, reloadKey]);

  // A save anywhere in the panel answers with the whole guild; keep the list's
  // name and player count in step with it.
  const onGuildChange = useCallback((g) => {
    setDetail(g);
    setGuilds((list) => (list || [])
      .map((x) => (x.id === g.id ? { ...x, name: g.name, player_count: g.players.length } : x))
      .sort(byName));
  }, []);

  const onAdded = (g) => {
    setAdding(false);
    setGuilds((list) => [...(list || []), { ...g, player_count: 0 }].sort(byName));
    navigate(`/war-record/feuds/${g.id}`);
    flash(`${g.name} is on the page. Anyone can add its players now.`);
  };

  const onRemoved = (g) => {
    setGuilds((list) => (list || []).filter((x) => x.id !== g.id));
    setDetail(null);
    navigate('/war-record/feuds');
    flash(`${g.name} is off the page.`);
  };

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (guilds || []).filter((g) => g.name.toLowerCase().includes(q));
  }, [guilds, search]);

  if (!guilds && !listError) return <PageShell width="full"><EmptyState>Opening the feud book…</EmptyState></PageShell>;
  if (listError) {
    return (
      <PageShell width="full">
        <ErrorState title="THE FEUD BOOK IS SHUT" message={listError} onRetry={loadList} />
      </PageShell>
    );
  }

  const open = detail && detail.id === selectedId ? detail : null;

  return (
    <PageShell width="full">
      <div className="flex flex-wrap items-end justify-between gap-4 mb-8">
        <div>
          <div className="flex items-center gap-3 mb-2">
            <Swords className="w-6 h-6 text-brass" />
            <h1 className="font-display text-2xl tracking-wide text-bone">FEUDS</h1>
          </div>
          <p className="text-ash text-sm max-w-xl">
            The guilds we fight and who they field. Officers add the guild — everyone can add players, classes
            and notes.
          </p>
        </div>
        {isOfficer && (
          <div className="flex flex-wrap gap-2">
            <Button variant="neutral" size="sm" className="border border-line" icon={<ListChecks className="w-4 h-4" />}
              onClick={() => setEditingLists(true)} title="Edit the Meta Item and Party Type choices">
              Edit lists
            </Button>
            <Button size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setAdding(true)}>Add guild</Button>
          </div>
        )}
      </div>

      {guilds.length === 0 ? (
        <div className="panel rounded-lg p-10 text-center">
          <p className="text-bone mb-1">No guilds on the page yet.</p>
          <p className="text-ash text-sm">
            {isOfficer ? 'Add the first one, and the guild can start filling it in.' : 'An officer adds a guild first; then anyone can fill it in.'}
          </p>
        </div>
      ) : (
        <div className="flex flex-wrap gap-6 items-start">
          <aside className="flex-[1_1_260px] min-w-0 space-y-3">
            <label htmlFor="feud-search" className="sr-only">Search guilds</label>
            <input
              id="feud-search" type="search" value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder="Search guilds…" className={FIELD}
            />
            <nav aria-label="Guilds" className="panel rounded-lg p-1.5 space-y-0.5">
              {shown.map((g) => {
                const on = g.id === selectedId;
                return (
                  <button
                    key={g.id} type="button" aria-current={on ? 'page' : undefined}
                    onClick={() => navigate(`/war-record/feuds/${g.id}`)}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-md text-left transition-colors border ${
                      on ? 'bg-panelup border-line' : 'border-transparent hover:bg-panelup'}`}
                  >
                    <span className="w-9 h-9 shrink-0 rounded-md bg-line text-brassbright font-display text-xs font-semibold flex items-center justify-center">
                      {initials(g.name)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-semibold text-bone truncate">{g.name}</span>
                      <span className="block text-xs text-ash">
                        {g.player_count} player{g.player_count === 1 ? '' : 's'}
                      </span>
                    </span>
                  </button>
                );
              })}
              {shown.length === 0 && <p className="px-3 py-4 text-sm text-ash">No guild matching that.</p>}
            </nav>
            {!isOfficer && (
              <p className="text-xs text-ash px-1">Missing a guild? Ask an officer to add it.</p>
            )}
          </aside>

          <section className="flex-[999_1_560px] min-w-0">
            {open ? (
              <GuildPanel
                key={open.id} guild={open} options={options} isOfficer={isOfficer}
                onChange={onGuildChange} onRemoved={onRemoved} flash={flash}
              />
            ) : detailError ? (
              <div className="panel rounded-lg p-8 text-center">
                <p className="text-bone mb-4">{detailError}</p>
                <Button size="sm" variant="secondary" onClick={() => navigate('/war-record/feuds')}>Back to the list</Button>
              </div>
            ) : (
              <div className="panel rounded-lg"><EmptyState>Reading their file…</EmptyState></div>
            )}
          </section>
        </div>
      )}

      {/* Pinned to the bottom of the screen: most actions happen far down a
          long roster, where a banner at the top of the page would go unseen. */}
      {msg && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 w-[min(92vw,30rem)] [&>div]:mb-0 shadow-lg" role="status">
          <Toast msg={msg} />
        </div>
      )}

      {adding && <AddGuildModal onClose={() => setAdding(false)} onAdded={onAdded} />}
      {editingLists && (
        <ChoicesModal
          options={options} onClose={() => setEditingLists(false)}
          onSaved={(data) => {
            setEditingLists(false);
            setOptions(toOptions(data));
            setReloadKey((k) => k + 1);
            flash('Lists saved.');
          }}
        />
      )}
    </PageShell>
  );
}

// ── ONE GUILD ───────────────────────────────────────────────────────────────
function GuildPanel({ guild, options, isOfficer, onChange, onRemoved, flash }) {
  const [linking, setLinking] = useState(false);
  const [picked, setPicked] = useState([]);
  const [renaming, setRenaming] = useState(false);
  const [removingGuild, setRemovingGuild] = useState(false);
  const [removingPlayer, setRemovingPlayer] = useState(null);
  const [scouting, setScouting] = useState(false);
  const [importing, setImporting] = useState(false);

  // Every party a player is in, by name — a player can be in several.
  const partiesOf = useMemo(() => {
    const out = {};
    guild.parties.forEach((pt) => pt.player_ids.forEach((id) => { (out[id] ||= []).push(pt.name); }));
    return out;
  }, [guild.parties]);

  // Name A–Z to start. Any column sorts; see sortPlayers.
  const { key: sortKey, dir: sortDir, sortBy } = useSort(SORT_KEYS, 'name', 'asc');
  const players = useMemo(() => sortPlayers(guild.players, sortKey, sortDir), [guild.players, sortKey, sortDir]);

  const stopLinking = () => { setLinking(false); setPicked([]); };
  const togglePick = (id) => setPicked((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));

  return (
    <div className="panel rounded-xl p-5 sm:p-6 space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-2xl text-bone tracking-wide break-words">{guild.name}</h2>
          {guild.created_by_name && (
            <p className="text-ash text-xs mt-1">Added by {guild.created_by_name} · {fmtDay(guild.created_at)}</p>
          )}
        </div>
        {isOfficer && (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="none" className="px-3 py-1.5 text-sm" icon={<Send className="w-3.5 h-3.5" />}
              onClick={() => setScouting(true)} title="Post this guild's included players, notes and meta items to a Discord channel, as a picture of a table">
              Post to Discord
            </Button>
            <Button variant="neutral" size="none" className="px-3 py-1.5 text-sm border border-line" icon={<Pencil className="w-3.5 h-3.5" />}
              onClick={() => setRenaming(true)}>
              Rename
            </Button>
            <Button variant="destructive" size="none" className="px-3 py-1.5 text-sm border border-line" icon={<Trash2 className="w-3.5 h-3.5" />}
              onClick={() => setRemovingGuild(true)}>
              Remove guild
            </Button>
          </div>
        )}
      </div>

      <GuildNotes guild={guild} onChange={onChange} />

      <Parties
        guild={guild} linking={linking} picked={picked}
        onStart={() => { setLinking(true); setPicked([]); }} onStop={stopLinking}
        onChange={onChange} flash={flash}
      />

      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-baseline gap-3">
            <h3 className={EYEBROW}>Players</h3>
            <span className="text-sm text-ash">
              {guild.players.length} logged · {guild.players.filter((p) => p.include).length} included
              {' · '}{guild.players.filter((p) => p.priority).length} priority
            </span>
          </div>
          <Button variant="neutral" size="none" className="px-3 py-1.5 text-sm border border-line" icon={<ImageUp className="w-3.5 h-3.5" />}
            onClick={() => setImporting(true)} title="Read their member list from screenshots: add new names, remove players who've left">
            Update from screenshots
          </Button>
        </div>

        <AddPlayerForm guild={guild} options={options} isOfficer={isOfficer} onChange={onChange} />

        {guild.players.length === 0 ? (
          <div className="border border-line rounded-lg px-4 py-8 text-center text-sm text-ash">
            No players logged for this guild yet. Add the first one above, or update from screenshots of their member list.
          </div>
        ) : (
          <div className="overflow-x-auto border border-line rounded-lg">
            <table className="w-full min-w-[1240px] text-sm border-collapse">
              <thead>
                <tr className="bg-panelup text-left">
                  {linking && <th scope="col" className="w-10 pl-4 py-2.5"><span className="sr-only">Select</span></th>}
                  {COLUMNS.map((c) => (
                    <SortTh key={c.key} label={c.label} sortKey={c.key} activeKey={sortKey} dir={sortDir} onSort={sortBy} className={c.width || ''} />
                  ))}
                  <th scope="col" className="w-24 px-2 py-2.5"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {players.map((p) => (
                  <PlayerRow
                    key={p.id} guild={guild} player={p} options={options} isOfficer={isOfficer} parties={partiesOf[p.id] || []}
                    linking={linking} picked={picked.includes(p.id)} onPick={() => togglePick(p.id)}
                    onChange={onChange} onRemove={() => setRemovingPlayer(p)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {importing && (
        <ImportNamesModal
          guild={guild} options={options} onClose={() => setImporting(false)}
          onDone={(res) => {
            setImporting(false);
            onChange(res.guild);
            const count = (n) => `${n} player${n === 1 ? '' : 's'}`;
            const gone = res.removed_parties || [];
            flash(`Added ${count(res.added.length)}, removed ${count(res.removed.length)}.${
              gone.length ? ` ${gone.join(', ')} had nobody else left, so ${gone.length === 1 ? 'it was' : 'they were'} unlinked.` : ''}`);
          }}
        />
      )}
      {scouting && (
        <ScoutPostModal
          guild={guild.name} guildId={guild.id}
          onClose={() => setScouting(false)}
          onPosted={(text) => { setScouting(false); flash(text); }}
        />
      )}
      {renaming && (
        <RenameGuildModal guild={guild} onClose={() => setRenaming(false)}
          onRenamed={(g) => { setRenaming(false); onChange({ ...guild, name: g.name }); flash(`Renamed to ${g.name}.`); }} />
      )}
      {removingGuild && (
        <RemoveGuildModal guild={guild} onClose={() => setRemovingGuild(false)}
          onRemoved={() => { setRemovingGuild(false); onRemoved(guild); }} />
      )}
      {removingPlayer && (
        <RemovePlayerModal
          guild={guild} player={removingPlayer} parties={partiesOf[removingPlayer.id] || []}
          onClose={() => setRemovingPlayer(null)}
          onRemoved={(res) => {
            setRemovingPlayer(null);
            setPicked((list) => list.filter((id) => id !== removingPlayer.id));
            onChange(res.guild);
            const gone = res.removed_parties || [];
            flash(gone.length
              ? `${removingPlayer.name} removed. ${gone.join(', ')} had nobody else left, so ${gone.length === 1 ? 'it was' : 'they were'} unlinked too.`
              : `${removingPlayer.name} removed.`);
          }}
        />
      )}
    </div>
  );
}

// ── GUILD NOTES ─────────────────────────────────────────────────────────────
// One shared block. A save only lands on the version the editor started
// from; if someone else saved meanwhile, their text is offered and nothing
// is lost either way.
function GuildNotes({ guild, onChange }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [base, setBase] = useState(null);
  const [conflict, setConflict] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const start = () => {
    setDraft(guild.notes || '');
    setBase(guild.notes_updated_at || null);
    setConflict(null);
    setError('');
    setEditing(true);
  };

  const save = async (force = false) => {
    setSaving(true);
    setError('');
    try {
      const res = await axios.put(`/api/feuds/${guild.id}/notes`, { notes: draft, base_updated_at: base, force });
      onChange(res.data.guild);
      setEditing(false);
      setConflict(null);
    } catch (err) {
      if (err.response?.status === 409) setConflict(err.response.data);
      else setError(errText(err, "Couldn't save the notes."));
    } finally {
      setSaving(false);
    }
  };

  const takeTheirs = () => {
    setDraft(conflict.notes || '');
    setBase(conflict.notes_updated_at || null);
    setConflict(null);
  };

  return (
    <section className="space-y-2.5">
      <div className="flex items-center justify-between gap-3">
        <h3 className={EYEBROW}>Guild notes</h3>
        {!editing && (
          <Button variant="neutral" size="none" className="px-3 py-1.5 text-sm border border-line" icon={<Pencil className="w-3.5 h-3.5" />} onClick={start}>
            Edit
          </Button>
        )}
      </div>

      {editing ? (
        <div className="space-y-3">
          <label htmlFor="feud-guild-notes" className="sr-only">Guild notes</label>
          <textarea
            id="feud-guild-notes" rows={5} value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus
            placeholder="How they play, when they show up, who calls…" className={`${FIELD} leading-relaxed resize-y`}
          />
          {conflict && (
            <div className="rounded-lg border border-brass/40 bg-panelup px-4 py-3 text-sm space-y-3">
              <p className="text-bone">
                {conflict.error} Their version is below — keep yours, or take theirs and edit from there.
              </p>
              <p className="text-ash whitespace-pre-line border-l-2 border-line pl-3">{conflict.notes || '(they cleared the notes)'}</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" size="none" className="px-3 py-1.5 text-sm" onClick={takeTheirs}>Use their version</Button>
                <Button variant="neutral" size="none" className="px-3 py-1.5 text-sm border border-line" disabled={saving} onClick={() => save(true)}>
                  Save mine anyway
                </Button>
              </div>
            </div>
          )}
          {error && <p className="text-sm text-oxblood">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="neutral" size="sm" onClick={() => setEditing(false)}>Cancel</Button>
            <Button size="sm" disabled={saving || Boolean(conflict)} onClick={() => save(false)}
              icon={saving ? <Loader2 className="w-4 h-4 animate-spin" /> : null}>
              Save notes
            </Button>
          </div>
        </div>
      ) : (
        <div className="bg-hall border border-line rounded-lg px-4 py-3.5">
          {guild.notes ? (
            <p className="text-sm text-bone/90 leading-relaxed whitespace-pre-line break-words">{guild.notes}</p>
          ) : (
            <p className="text-sm text-ash">No notes yet. Anyone can add what they know about this guild.</p>
          )}
          {guild.notes_updated_by_name && (
            <p className="text-xs text-ash mt-2">Edited by {guild.notes_updated_by_name} · {fmtDay(guild.notes_updated_at)}</p>
          )}
        </div>
      )}
    </section>
  );
}

// ── USUAL PARTIES ───────────────────────────────────────────────────────────
// Linking ticks players in the table below; the bar here names and saves the
// party. A player can be in more than one.
function Parties({ guild, linking, picked, onStart, onStop, onChange, flash }) {
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  const nameOf = useMemo(() => Object.fromEntries(guild.players.map((p) => [p.id, p])), [guild.players]);

  const start = () => { setName(''); setError(''); onStart(); };

  const save = async () => {
    if (picked.length < 2) { setError('Tick at least two players in the table below.'); return; }
    setSaving(true);
    setError('');
    try {
      const res = await axios.post(`/api/feuds/${guild.id}/parties`, { name, player_ids: picked });
      onChange(res.data.guild);
      onStop();
    } catch (err) {
      setError(errText(err, "Couldn't save that party."));
    } finally {
      setSaving(false);
    }
  };

  const unlink = async (pt) => {
    setBusy(pt.id);
    try {
      const res = await axios.delete(`/api/feuds/${guild.id}/parties/${pt.id}`);
      onChange(res.data.guild);
      flash(`${pt.name} unlinked.`);
    } catch (err) {
      flash(errText(err, "Couldn't unlink that party."), false);
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className={EYEBROW}>Usual parties</h3>
          <span className="text-sm text-ash">Players who tend to queue together</span>
        </div>
        {!linking && guild.players.length >= 2 && (
          <Button variant="neutral" size="none" className="px-3 py-1.5 text-sm border border-line" icon={<Link2 className="w-3.5 h-3.5" />} onClick={start}>
            Link players
          </Button>
        )}
      </div>

      {linking && (
        <div className="rounded-lg border border-brass/60 bg-hall p-4 flex flex-wrap items-end gap-3">
          <p className="basis-full text-sm text-bone/90">
            Tick the players in the table below who usually play together.{' '}
            <strong className="text-bone">{picked.length === 0 ? 'None picked yet.' : `${picked.length} picked.`}</strong>
          </p>
          <div className="flex-[1_1_220px] min-w-0">
            <label htmlFor="feud-party-name" className={LABEL}>Party name <span className="font-normal text-ash/80">(optional)</span></label>
            <input id="feud-party-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={40}
              placeholder="e.g. Ridge group" className={FIELD} />
          </div>
          <Button variant="neutral" size="sm" onClick={onStop}>Cancel</Button>
          <Button size="sm" disabled={saving} onClick={save} icon={saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}>
            Save party
          </Button>
          {error && <p className="basis-full text-sm text-oxblood">{error}</p>}
        </div>
      )}

      {guild.parties.length > 0 ? (
        <div className="grid gap-2.5 grid-cols-[repeat(auto-fill,minmax(240px,1fr))]">
          {guild.parties.map((pt) => (
            <div key={pt.id} className="bg-hall border border-line rounded-lg p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 min-w-0 text-sm font-semibold text-bone">
                  <Link2 className="w-3.5 h-3.5 text-brassbright shrink-0" />
                  <span className="truncate">{pt.name}</span>
                </span>
                <button
                  type="button" onClick={() => unlink(pt)} disabled={busy === pt.id}
                  aria-label={`Unlink ${pt.name}`} title="Unlink this party"
                  className="p-1.5 rounded-md text-ash hover:text-oxblood hover:bg-panelup transition-colors disabled:opacity-40"
                >
                  {busy === pt.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {pt.player_ids.map((id) => nameOf[id]).filter(Boolean).map((p) => (
                  <span key={p.id} className="inline-flex items-baseline gap-1 px-2.5 py-1 rounded-full bg-panelup border border-line text-xs font-semibold text-bone">
                    {p.name} {p.class && <span className="font-medium text-ash">· {p.class}</span>}
                  </span>
                ))}
              </div>
              {pt.created_by_name && <p className="text-xs text-ash">Linked by {pt.created_by_name}</p>}
            </div>
          ))}
        </div>
      ) : !linking && (
        <p className="text-sm text-ash">
          {guild.players.length >= 2
            ? 'No parties linked yet. If a few of their players always show up together, link them.'
            : 'Once two or more players are logged, you can link the ones who play together.'}
        </p>
      )}
    </section>
  );
}

// ── ADD A PLAYER ────────────────────────────────────────────────────────────
// Only the name is needed; every dropdown can be filled in later.
const BLANK_PLAYER = { name: '', class: '', swap_class: '', meta_items: [], party_type: '', notes: '' };
// A form value as the row has it (a list for meta items, text for the rest),
// and whether a form value differs from what the player has.
const fromPlayer = (player, key) => (Array.isArray(BLANK_PLAYER[key]) ? [...(player[key] || [])] : (player[key] || ''));
const sameValue = (a, b) => (Array.isArray(a) ? JSON.stringify(a) === JSON.stringify(b || []) : a === (b || ''));

function AddPlayerForm({ guild, options, isOfficer, onChange }) {
  const [form, setForm] = useState(BLANK_PLAYER);
  // Only the ticks this member may set; the server refuses the others.
  const myFlags = FLAGS.filter((f) => isOfficer || !f.officer);
  const noFlags = () => Object.fromEntries(myFlags.map((f) => [f.key, false]));
  const [flags, setFlags] = useState(noFlags);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const nameRef = useRef(null);

  const set = (key) => (v) => { setForm((f) => ({ ...f, [key]: v })); setError(''); };

  const submit = async (e) => {
    e.preventDefault();
    if (!form.name.trim()) { setError('Give the player a name.'); return; }
    setSaving(true);
    setError('');
    try {
      const res = await axios.post(`/api/feuds/${guild.id}/players`, { ...form, ...flags });
      onChange(res.data.guild);
      setForm(BLANK_PLAYER);
      setFlags(noFlags());
      // Straight on to the next one — players are usually logged a few at a time.
      nameRef.current?.focus();
    } catch (err) {
      setError(errText(err, "Couldn't add that player."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3 bg-hall border border-dashed border-line rounded-lg p-4">
      <div className="flex-[1_1_160px] min-w-0">
        <label htmlFor="feud-p-name" className={LABEL}>Name</label>
        <input id="feud-p-name" ref={nameRef} value={form.name} onChange={(e) => set('name')(e.target.value)}
          maxLength={40} placeholder="In-game name" className={FIELD} />
      </div>
      {DROPDOWNS.map((c) => (
        <div key={c.key} className="flex-[1_1_150px] min-w-0">
          <label htmlFor={`feud-p-${c.key}`} className={LABEL}>{c.label}</label>
          {c.multi
            ? <MultiChoice id={`feud-p-${c.key}`} value={form[c.key]} onChange={set(c.key)} choices={options[c.choices]} />
            : <ChoiceSelect id={`feud-p-${c.key}`} value={form[c.key]} onChange={set(c.key)} choices={options[c.choices]} />}
        </div>
      ))}
      <div className="flex-[3_1_240px] min-w-0">
        <label htmlFor="feud-p-notes" className={LABEL}>Notes <span className="font-normal text-ash/80">(optional)</span></label>
        <input id="feud-p-notes" value={form.notes} onChange={(e) => set('notes')(e.target.value)} maxLength={500}
          placeholder="What to watch for" className={FIELD} />
      </div>
      {myFlags.map((f) => (
        <label key={f.key} className="flex items-center gap-2 py-2.5 text-sm text-bone cursor-pointer select-none">
          <input type="checkbox" checked={flags[f.key]} onChange={(e) => setFlags((x) => ({ ...x, [f.key]: e.target.checked }))}
            className="w-[18px] h-[18px] accent-[rgb(var(--color-brass))] cursor-pointer" />
          {f.label}
        </label>
      ))}
      <Button type="submit" size="none" className="px-4 py-2.5 text-sm" disabled={saving}
        icon={saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}>
        Add player
      </Button>
      {error && <p className="basis-full text-sm text-oxblood">{error}</p>}
    </form>
  );
}

// One dropdown. Blank means "not set". A value no longer on the list (the list
// changed after it was picked) still shows, so editing something else on the
// row doesn't silently drop it.
function ChoiceSelect({ id, value, onChange, choices = [], className = FIELD }) {
  const all = value && !choices.includes(value) ? [value, ...choices] : choices;
  return (
    <select id={id} value={value || ''} onChange={(e) => onChange(e.target.value)} className={className}>
      <option value="">{choices.length ? '—' : 'No choices set yet'}</option>
      {all.map((c) => <option key={c} value={c}>{c}</option>)}
    </select>
  );
}

// A Caller, Include or Priority tick. Saves as soon as it's clicked, on its
// own, whether or not the row is open for editing. `locked`: shown but not
// changeable (Include and Priority, for anyone but an officer).
const FLAG_TEXT = {
  caller: { label: (n) => `${n} is a caller`, title: 'Callers are listed under Caller in the Discord post' },
  include: { label: (n) => `Include ${n} in the Discord post`, title: 'Included players go into the Discord post' },
  priority: { label: (n) => `${n} is a priority player`, title: 'Priority players are listed first, in bold, in the Discord post' },
};

function FlagToggle({ field, guild, player, onChange, locked = false }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toggle = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await axios.patch(`/api/feuds/${guild.id}/players/${player.id}`, { [field]: !player[field] });
      onChange(res.data.guild);
    } catch (err) {
      setError(errText(err, "Couldn't save that."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <input
        type="checkbox" checked={player[field] === true} onChange={toggle} disabled={busy || locked}
        aria-label={FLAG_TEXT[field].label(player.name)}
        title={locked ? `${FLAG_TEXT[field].title}. Only officers can change this.` : FLAG_TEXT[field].title}
        className="w-[18px] h-[18px] mt-0.5 accent-[rgb(var(--color-brass))] cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
      />
      {error && <p className="text-xs text-oxblood mt-1">{error}</p>}
    </>
  );
}

// Several choices from one list: a button showing what's picked, opening a
// list of ticks. Kept in the list's order. `inline` opens the list in place
// rather than floating it, for the player table, whose sideways scroll would
// clip a floating list. A value no longer on the list still shows, ticked.
function MultiChoice({ id, value = [], onChange, choices = [], className = FIELD, inline = false }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const all = [...choices, ...value.filter((v) => !choices.includes(v))];
  const toggle = (c) => {
    const next = new Set(value.includes(c) ? value.filter((v) => v !== c) : [...value, c]);
    onChange(all.filter((x) => next.has(x)));
  };

  return (
    <div ref={ref} className="relative">
      <button
        type="button" id={id} aria-expanded={open} onClick={() => setOpen((o) => !o)}
        className={`${className} flex items-center justify-between gap-2 text-left`}
      >
        <span className={`truncate ${value.length ? '' : 'text-ash'}`}>
          {value.length ? value.join(', ') : choices.length ? '—' : 'No choices set yet'}
        </span>
        <ChevronDown className={`w-4 h-4 shrink-0 text-ash transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className={`${inline ? 'mt-1' : 'absolute z-30 mt-1 min-w-full w-max max-w-[18rem] shadow-lg'} bg-hall border border-line rounded-lg p-1`}>
          {all.length === 0 && <p className="px-3 py-2 text-sm text-ash">No choices set yet.</p>}
          {all.map((c) => (
            <label key={c} className="flex items-center gap-2 px-2.5 py-2 rounded-md text-sm text-bone hover:bg-panelup cursor-pointer">
              <input type="checkbox" checked={value.includes(c)} onChange={() => toggle(c)}
                className="w-4 h-4 accent-[rgb(var(--color-brass))] cursor-pointer" />
              <span className="break-words">{c}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

// ── ONE PLAYER ROW ──────────────────────────────────────────────────────────
// Anyone can edit or remove anyone's entry; the row says who added it.
function PlayerRow({ guild, player, options, isOfficer, parties, linking, picked, onPick, onChange, onRemove }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(BLANK_PLAYER);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const start = () => {
    setForm(Object.fromEntries(Object.keys(BLANK_PLAYER).map((k) => [k, fromPlayer(player, k)])));
    setError('');
    setEditing(true);
  };
  const set = (key) => (v) => setForm((f) => ({ ...f, [key]: v }));

  const save = async (e) => {
    e?.preventDefault();
    // Only what changed: someone else may have filled in another column since
    // this row was opened, and that shouldn't be written back over.
    const changes = Object.fromEntries(Object.entries(form).filter(([k, v]) => !sameValue(v, player[k])));
    if (!Object.keys(changes).length) { setEditing(false); return; }
    setSaving(true);
    setError('');
    try {
      const res = await axios.patch(`/api/feuds/${guild.id}/players/${player.id}`, changes);
      onChange(res.data.guild);
      setEditing(false);
    } catch (err) {
      setError(errText(err, "Couldn't save that player."));
    } finally {
      setSaving(false);
    }
  };

  const cell = 'px-4 py-3 border-t border-line align-top';
  const editCell = 'px-2 py-3 border-t border-line align-top';
  const compact = 'w-full bg-hall border border-line rounded-lg px-2 py-2 text-sm text-bone focus:outline-none focus:border-brass';
  const changed = player.updated_by_name && player.updated_by_name !== player.created_by_name;
  const onEnter = (e) => { if (e.key === 'Enter') save(e); };

  if (editing) {
    return (
      <tr className="bg-panelup/60">
        {linking && <td className={`${cell} pl-4 pr-0`} />}
        <td className={editCell}>
          <label className="sr-only" htmlFor={`feud-edit-name-${player.id}`}>Name</label>
          <input id={`feud-edit-name-${player.id}`} value={form.name} onChange={(e) => set('name')(e.target.value)}
            onKeyDown={onEnter} maxLength={40} className={compact} autoFocus />
        </td>
        {DROPDOWNS.map((c) => (
          <td key={c.key} className={editCell}>
            <label className="sr-only" htmlFor={`feud-edit-${c.key}-${player.id}`}>{c.label}</label>
            {c.multi ? (
              <MultiChoice id={`feud-edit-${c.key}-${player.id}`} value={form[c.key]} onChange={set(c.key)}
                choices={options[c.choices]} className={compact} inline />
            ) : (
              <ChoiceSelect id={`feud-edit-${c.key}-${player.id}`} value={form[c.key]} onChange={set(c.key)}
                choices={options[c.choices]} className={compact} />
            )}
          </td>
        ))}
        <td className={editCell}>
          <label className="sr-only" htmlFor={`feud-edit-notes-${player.id}`}>Notes</label>
          <input id={`feud-edit-notes-${player.id}`} value={form.notes} onChange={(e) => set('notes')(e.target.value)} maxLength={500}
            onKeyDown={onEnter} placeholder="What to watch for" className={compact} />
          {error && <p className="text-sm text-oxblood mt-2">{error}</p>}
        </td>
        {FLAGS.map((f) => (
          <td key={f.key} className={`${cell} text-center`}>
            <FlagToggle field={f.key} guild={guild} player={player} onChange={onChange} locked={f.officer && !isOfficer} />
          </td>
        ))}
        <td className={`${cell} px-2 text-right whitespace-nowrap`}>
          <IconButton label={`Save ${player.name}`} onClick={save} disabled={saving}>
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          </IconButton>
          <IconButton label="Cancel editing" onClick={() => setEditing(false)}><X className="w-4 h-4" /></IconButton>
        </td>
      </tr>
    );
  }

  const blank = <span className="text-ash/60">—</span>;
  const pill = (v) => (v
    ? <span className="inline-block px-2.5 py-0.5 rounded-full bg-brass/15 text-brassbright text-xs font-semibold">{v}</span>
    : blank);

  return (
    <tr className="hover:bg-panelup/50 transition-colors">
      {linking && (
        <td className={`${cell} pl-4 pr-0`}>
          <input type="checkbox" checked={picked} onChange={onPick} aria-label={`Add ${player.name} to this party`}
            className="w-[18px] h-[18px] mt-0.5 accent-[rgb(var(--color-brass))] cursor-pointer" />
        </td>
      )}
      <td className={cell}>
        <div className="font-semibold text-bone break-words">{player.name}</div>
        {parties.length > 0 && (
          <div className="flex flex-wrap gap-x-2.5 gap-y-0.5 mt-1">
            {parties.map((pt) => (
              <span key={pt} className="inline-flex items-center gap-1 text-xs text-ash">
                <Link2 className="w-3 h-3" /> {pt}
              </span>
            ))}
          </div>
        )}
      </td>
      <td className={cell}>{pill(player.class)}</td>
      <td className={cell}>{pill(player.swap_class)}</td>
      <td className={cell}>
        {player.meta_items?.length ? (
          <div className="flex flex-wrap gap-1">
            {player.meta_items.map((m) => (
              <span key={m} className="inline-block px-2 py-0.5 rounded-full bg-panelup border border-line text-xs font-semibold text-bone">{m}</span>
            ))}
          </div>
        ) : blank}
      </td>
      <td className={`${cell} text-bone/90 break-words`}>{player.party_type || blank}</td>
      <td className={`${cell} text-bone/90 leading-relaxed break-words whitespace-pre-line`}>
        {player.notes || blank}
        <div className="text-xs text-ash mt-1 whitespace-normal" title={changed ? `Last changed ${fmtDay(player.updated_at)}` : undefined}>
          Added by {player.created_by_name || 'someone'}
          {changed && <> · edited by {player.updated_by_name}</>}
        </div>
      </td>
      {FLAGS.map((f) => (
        <td key={f.key} className={`${cell} text-center`}>
          <FlagToggle field={f.key} guild={guild} player={player} onChange={onChange} locked={f.officer && !isOfficer} />
        </td>
      ))}
      <td className={`${cell} px-2 py-1.5 text-right whitespace-nowrap`}>
        <IconButton label={`Edit ${player.name}`} onClick={start}><Pencil className="w-4 h-4" /></IconButton>
        <IconButton label={`Remove ${player.name}`} onClick={onRemove} danger><Trash2 className="w-4 h-4" /></IconButton>
      </td>
    </tr>
  );
}

// The shared SortableTh is styled for the app's other tables; this one keeps
// the roster's own header look, and puts the click on a button so the
// keyboard can reach it.
function SortTh({ label, sortKey, activeKey, dir, onSort, className = '' }) {
  const active = activeKey === sortKey;
  return (
    <th scope="col" aria-sort={active ? (dir === 'desc' ? 'descending' : 'ascending') : 'none'} className={`px-4 py-2.5 ${className}`}>
      <button
        type="button" onClick={() => onSort(sortKey)}
        className={`inline-flex items-center gap-1 text-[11px] font-semibold tracking-[0.12em] uppercase transition-colors hover:text-bone ${active ? 'text-bone' : 'text-ash'}`}
      >
        {label}
        {active && (dir === 'desc' ? <ArrowDown className="w-3 h-3 text-brass" /> : <ArrowUp className="w-3 h-3 text-brass" />)}
      </button>
    </th>
  );
}

function IconButton({ label, onClick, disabled, danger, children }) {
  return (
    <button
      type="button" onClick={onClick} disabled={disabled} aria-label={label} title={label}
      className={`inline-flex items-center justify-center w-9 h-9 rounded-md text-ash hover:bg-panelup transition-colors disabled:opacity-40 ${
        danger ? 'hover:text-oxblood' : 'hover:text-brassbright'}`}
    >
      {children}
    </button>
  );
}

// ── MODALS ──────────────────────────────────────────────────────────────────
function useSubmit(fn) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const run = async (e) => {
    e?.preventDefault();
    setSaving(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(errText(err, "That didn't work."));
    } finally {
      setSaving(false);
    }
  };
  return { saving, error, setError, run };
}

function ModalActions({ onClose, saving, label, danger = false, icon }) {
  return (
    <div className="flex justify-end gap-3 mt-6">
      <Button type="button" variant="neutral" size="none" className="px-4 py-2" onClick={onClose}>Cancel</Button>
      <Button type="submit" size="none" disabled={saving}
        className={`px-5 py-2 ${danger ? '!bg-oxblood hover:!bg-oxblood/90 !text-white' : ''}`}
        icon={saving ? <Loader2 className="w-4 h-4 animate-spin" /> : icon}>
        {label}
      </Button>
    </div>
  );
}

function AddGuildModal({ onClose, onAdded }) {
  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const { saving, error, setError, run } = useSubmit(async () => {
    const res = await axios.post('/api/admin/feuds', { name, notes });
    onAdded(res.data.guild);
  });
  return (
    <Modal onClose={onClose} maxWidth="max-w-md">
      <form onSubmit={run}>
        <div className="eyebrow text-brass text-[11px] mb-3">Officers only</div>
        <h2 className="font-display text-xl text-bone tracking-[0.06em] mb-1">Add a guild</h2>
        <p className="text-ash text-sm mb-5">Once it's on the page, any member can add its players, classes and notes.</p>
        <label htmlFor="feud-new-guild" className={LABEL}>Guild name</label>
        <input id="feud-new-guild" value={name} onChange={(e) => { setName(e.target.value); setError(''); }} maxLength={40}
          placeholder="Exactly as it shows in game" autoFocus className={`${FIELD} mb-4`} />
        <label htmlFor="feud-new-notes" className={LABEL}>Starting notes <span className="font-normal text-ash/80">(optional)</span></label>
        <textarea id="feud-new-notes" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)}
          placeholder="Why they're on the list, when we meet them…" className={`${FIELD} resize-y`} />
        {error && <p className="text-sm text-oxblood mt-3">{error}</p>}
        <ModalActions onClose={onClose} saving={saving} label="Add guild" icon={<Plus className="w-4 h-4" />} />
      </form>
    </Modal>
  );
}

function RenameGuildModal({ guild, onClose, onRenamed }) {
  const [name, setName] = useState(guild.name);
  const { saving, error, setError, run } = useSubmit(async () => {
    const res = await axios.patch(`/api/admin/feuds/${guild.id}`, { name });
    onRenamed(res.data.guild);
  });
  return (
    <Modal onClose={onClose} maxWidth="max-w-md">
      <form onSubmit={run}>
        <div className="eyebrow text-brass text-[11px] mb-3">Officers only</div>
        <h2 className="font-display text-xl text-bone tracking-[0.06em] mb-1">Rename {guild.name}</h2>
        <p className="text-ash text-sm mb-5">Its players, notes and parties stay as they are.</p>
        <label htmlFor="feud-rename" className={LABEL}>New name</label>
        <input id="feud-rename" value={name} onChange={(e) => { setName(e.target.value); setError(''); }} maxLength={40} autoFocus className={FIELD} />
        {error && <p className="text-sm text-oxblood mt-3">{error}</p>}
        <ModalActions onClose={onClose} saving={saving} label="Rename" icon={<Pencil className="w-4 h-4" />} />
      </form>
    </Modal>
  );
}

function RemoveGuildModal({ guild, onClose, onRemoved }) {
  const { saving, error, run } = useSubmit(async () => {
    await axios.delete(`/api/admin/feuds/${guild.id}`);
    onRemoved();
  });
  const n = guild.players.length;
  return (
    <Modal onClose={onClose} maxWidth="max-w-md">
      <form onSubmit={run}>
        <div className="eyebrow text-oxblood text-[11px] mb-3">Officers only</div>
        <h2 className="font-display text-xl text-bone tracking-[0.06em] mb-1">Remove {guild.name}?</h2>
        <p className="text-ash text-sm">
          This deletes the guild's notes{n ? `, all ${n} player${n === 1 ? '' : 's'}` : ''}
          {guild.parties.length ? ` and ${guild.parties.length} part${guild.parties.length === 1 ? 'y' : 'ies'}` : ''} for
          everyone. It can't be undone.
        </p>
        {error && <p className="text-sm text-oxblood mt-3">{error}</p>}
        <ModalActions onClose={onClose} saving={saving} label="Remove guild" danger icon={<Trash2 className="w-4 h-4" />} />
      </form>
    </Modal>
  );
}

function RemovePlayerModal({ guild, player, parties, onClose, onRemoved }) {
  const { saving, error, run } = useSubmit(async () => {
    const res = await axios.delete(`/api/feuds/${guild.id}/players/${player.id}`);
    onRemoved(res.data);
  });
  return (
    <Modal onClose={onClose} maxWidth="max-w-md">
      <form onSubmit={run}>
        <h2 className="font-display text-xl text-bone tracking-[0.06em] mb-1">Remove {player.name}?</h2>
        <p className="text-ash text-sm">
          They come off {guild.name} for everyone
          {parties.length ? `, and out of ${parties.join(', ')}` : ''}.
          {player.created_by_name ? ` Added by ${player.created_by_name}.` : ''}
        </p>
        {error && <p className="text-sm text-oxblood mt-3">{error}</p>}
        <ModalActions onClose={onClose} saving={saving} label="Remove" danger icon={<Trash2 className="w-4 h-4" />} />
      </form>
    </Modal>
  );
}

// ── UPDATE THE ROSTER FROM SCREENSHOTS ──────────────────────────────────────
// Pick, drop or paste screenshots of their member list; the server reads the
// names (backend/feuds.js), and ../rosterDiff.js compares them with the
// players on file: new names to add, players no longer in the list to remove,
// everyone else kept as they are (notes and ticks included). A name the
// reader got slightly wrong keeps the player it belongs to. Nothing changes
// until the member has checked both lists and applied them. More screenshots
// can be read in before applying: every page of a long member list, so
// nobody on a page not read is taken for gone.
const MAX_SCAN_IMAGES = 7;

function ImportNamesModal({ guild, options, onClose, onDone }) {
  const [files, setFiles] = useState([]);
  const [read, setRead] = useState([]);
  // Changes to a name to add, by the name as read: { name, class, skip }.
  const [edits, setEdits] = useState({});
  // Players to remove that the member chose to keep.
  const [keep, setKeep] = useState(() => new Set());
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);

  const diff = useMemo(() => diffRoster(read, guild.players), [read, guild.players]);

  const addFiles = useCallback((list) => {
    const images = [...(list || [])].filter((f) => f.type?.startsWith('image/'));
    if (!images.length) { setError("That isn't an image. Use PNG or JPG screenshots."); return; }
    setError('');
    setFiles((cur) => [...cur, ...images].slice(0, MAX_SCAN_IMAGES));
  }, []);

  // A screenshot copied with Print Screen or the snipping tool can be pasted
  // straight in.
  useEffect(() => {
    const onPaste = (e) => {
      const pasted = e.clipboardData?.files;
      if (pasted?.length) { e.preventDefault(); addFiles(pasted); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addFiles]);

  const readNames = async () => {
    if (!files.length) { setError('Add a screenshot first.'); return; }
    setReading(true);
    setError('');
    try {
      const form = new FormData();
      files.forEach((f) => form.append('images', f));
      const res = await axios.post(`/api/feuds/${guild.id}/players/read`, form);
      const names = res.data.names || [];
      if (!names.length) {
        setError('No names found. Try a screenshot cropped to the member list.');
        return;
      }
      // Added to what's been read so far, each name once.
      setRead((cur) => {
        const have = new Set(cur.map((n) => n.toLowerCase()));
        return [...cur, ...names.filter((n) => !have.has(n.toLowerCase()))];
      });
      setFiles([]);
    } catch (err) {
      setError(errText(err, "Couldn't read that screenshot."));
    } finally {
      setReading(false);
    }
  };

  const edit = (n, patch) => setEdits((cur) => ({ ...cur, [n]: { ...cur[n], ...patch } }));
  const toggleKeep = (id) => setKeep((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const adds = diff.add
    .map((n) => ({ read: n, name: edits[n]?.name ?? n, class: edits[n]?.class ?? '', skip: Boolean(edits[n]?.skip) }));
  const toAdd = adds.filter((a) => !a.skip && a.name.trim());
  const toRemove = diff.remove.filter((p) => !keep.has(p.id));
  // Most of the roster leaving at once is far more likely a page of the
  // member list not read than a real exodus.
  const manyGone = toRemove.length >= 5 && toRemove.length > guild.players.length / 4;

  const apply = async () => {
    if (!toAdd.length && !toRemove.length) return;
    setSaving(true);
    setError('');
    try {
      const res = await axios.post(`/api/feuds/${guild.id}/players/sync`, {
        add: toAdd.map((a) => ({ name: a.name, class: a.class })),
        remove: toRemove.map((p) => p.id),
      });
      onDone(res.data);
    } catch (err) {
      setError(errText(err, "Couldn't update the roster."));
    } finally {
      setSaving(false);
    }
  };

  const compact = 'w-full bg-hall border border-line rounded-lg px-2 py-1.5 text-sm text-bone focus:outline-none focus:border-brass';
  const tick = 'w-[18px] h-[18px] accent-[rgb(var(--color-brass))] cursor-pointer';
  const th = 'px-2 py-2 text-[11px] font-semibold tracking-[0.12em] uppercase text-ash text-left';
  const tags = (p) => [p.include && 'Included', p.priority && 'Priority', p.caller && 'Caller', p.notes && 'Has notes'].filter(Boolean);
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  return (
    <Modal onClose={onClose} maxWidth="max-w-3xl" scrollable>
      <h2 className="font-display text-xl text-bone tracking-[0.06em] mb-1">Update the roster from screenshots</h2>
      <p className="text-ash text-sm mb-5">
        Screenshot {guild.name}&apos;s whole member list in game (every page) and add it here. New names are added and anyone
        no longer in the list is removed; everyone else keeps their notes and ticks. Nothing changes until you apply it.
      </p>

      <div
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
        className={`rounded-lg border border-dashed p-4 text-center transition-colors ${dragging ? 'border-brass bg-panelup' : 'border-line bg-hall'}`}
      >
        <input
          type="file" accept="image/*" multiple className="sr-only" id="feud-scan-files"
          onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }}
        />
        <p className="text-sm text-bone/90 mb-3">
          Drop screenshots here, paste one with Ctrl+V, or{' '}
          <label htmlFor="feud-scan-files" className="text-brassbright underline cursor-pointer">choose files</label>.
          <span className="block text-xs text-ash mt-1">Up to {MAX_SCAN_IMAGES} at a time; read more before applying if the list is longer.</span>
        </p>
        {files.length > 0 && (
          <ul className="flex flex-wrap justify-center gap-2 mb-3">
            {files.map((f, i) => (
              <li key={`${f.name}-${i}`} className="inline-flex items-center gap-1.5 pl-3 pr-1 py-1 rounded-full bg-panelup border border-line text-xs text-bone">
                <span className="max-w-[12rem] truncate">{f.name || `Pasted image ${i + 1}`}</span>
                <button type="button" aria-label={`Remove ${f.name || 'image'}`} onClick={() => setFiles((cur) => cur.filter((_, j) => j !== i))}
                  className="p-0.5 rounded-full text-ash hover:text-oxblood">
                  <X className="w-3.5 h-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <Button size="sm" disabled={reading || !files.length} onClick={readNames}
          icon={reading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ImageUp className="w-4 h-4" />}>
          {reading ? 'Reading names…' : read.length ? 'Read these too' : 'Read names'}
        </Button>
      </div>

      {read.length > 0 && (
        <div className="mt-5 space-y-5">
          <p className="text-sm text-bone">
            {plural(read.length, 'name')} read · <strong>{toAdd.length} to add</strong> · <strong>{toRemove.length} to remove</strong>
            {' · '}{diff.kept.length} unchanged
          </p>

          {manyGone && (
            <div className="rounded-lg border border-oxblood/60 bg-oxblood/10 px-4 py-3 text-sm text-bone">
              That would remove {toRemove.length} of their {guild.players.length} players. If their member list has more pages,
              read those screenshots too before applying, or untick the players who are still there.
            </div>
          )}

          <section className="space-y-2">
            <h3 className={EYEBROW}>New: to add ({adds.length})</h3>
            {adds.length === 0 ? (
              <p className="text-sm text-ash">Nobody new.</p>
            ) : (
              <div className="border border-line rounded-lg overflow-hidden">
                <table className="w-full text-sm border-collapse">
                  <thead><tr className="bg-panelup">
                    <th scope="col" className={`${th} w-10 pl-3`}><span className="sr-only">Add</span></th>
                    <th scope="col" className={th}>Name</th>
                    <th scope="col" className={`${th} w-[38%]`}>Class <span className="normal-case tracking-normal font-normal">(optional)</span></th>
                  </tr></thead>
                  <tbody>
                    {adds.map((a) => (
                      <tr key={a.read} className={`border-t border-line ${a.skip ? 'opacity-60' : ''}`}>
                        <td className="pl-3 py-1.5 align-middle">
                          <input type="checkbox" checked={!a.skip} onChange={() => edit(a.read, { skip: !a.skip })}
                            aria-label={`Add ${a.name}`} className={tick} />
                        </td>
                        <td className="px-2 py-1.5">
                          <label className="sr-only" htmlFor={`feud-scan-name-${a.read}`}>Name</label>
                          <input id={`feud-scan-name-${a.read}`} value={a.name} maxLength={40} className={compact}
                            onChange={(e) => edit(a.read, { name: e.target.value })} />
                        </td>
                        <td className="px-2 py-1.5">
                          <label className="sr-only" htmlFor={`feud-scan-class-${a.read}`}>Class</label>
                          <ChoiceSelect id={`feud-scan-class-${a.read}`} value={a.class} onChange={(v) => edit(a.read, { class: v })}
                            choices={options.classes} className={compact} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="space-y-2">
            <h3 className={EYEBROW}>Not in the screenshots: to remove ({diff.remove.length})</h3>
            {diff.remove.length === 0 ? (
              <p className="text-sm text-ash">Everyone on file is still in their member list.</p>
            ) : (
              <div className="border border-line rounded-lg overflow-hidden">
                <table className="w-full text-sm border-collapse">
                  <thead><tr className="bg-panelup">
                    <th scope="col" className={`${th} w-10 pl-3`}><span className="sr-only">Remove</span></th>
                    <th scope="col" className={th}>Name</th>
                    <th scope="col" className={th}>Class</th>
                    <th scope="col" className={th}>On file</th>
                  </tr></thead>
                  <tbody>
                    {diff.remove.map((p) => {
                      const going = !keep.has(p.id);
                      return (
                        <tr key={p.id} className={`border-t border-line ${going ? '' : 'opacity-60'}`}>
                          <td className="pl-3 py-2 align-middle">
                            <input type="checkbox" checked={going} onChange={() => toggleKeep(p.id)}
                              aria-label={`Remove ${p.name}`} className={tick} />
                          </td>
                          <td className="px-2 py-2 font-semibold text-bone">{p.name}</td>
                          <td className="px-2 py-2 text-bone/90">{[p.class, p.swap_class].filter(Boolean).join(' / ') || '—'}</td>
                          <td className="px-2 py-2 text-xs text-ash">{tags(p).join(' · ') || '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {diff.kept.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer text-ash hover:text-bone">
                Unchanged ({diff.kept.length}){diff.kept.some((k) => k.readAs) ? ', some matched to a close name' : ''}
              </summary>
              <ul className="mt-2 flex flex-wrap gap-1.5">
                {diff.kept.map((k) => (
                  <li key={k.player.id} className="px-2.5 py-1 rounded-full bg-panelup border border-line text-xs text-bone">
                    {k.player.name}
                    {k.readAs && <span className="text-ash"> · read as {k.readAs}</span>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {error && <p className="text-sm text-oxblood mt-3">{error}</p>}

      <div className="flex justify-end gap-3 mt-6">
        <Button type="button" variant="neutral" size="none" className="px-4 py-2" onClick={onClose}>Cancel</Button>
        {read.length > 0 && (
          <Button type="button" size="none" className="px-5 py-2" disabled={saving || (!toAdd.length && !toRemove.length)} onClick={apply}
            icon={saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}>
            {!toAdd.length && !toRemove.length ? 'No changes' : `Add ${toAdd.length}, remove ${toRemove.length}`}
          </Button>
        )}
      </div>
    </Modal>
  );
}

// ── THE DROPDOWN LISTS (officers) ───────────────────────────────────────────
// The Meta Item and Party Type choices: add, rename, reorder, remove. Each
// list is saved whole (backend/feuds.js setChoices). Renaming a choice renames
// it on every player who had it; removing one leaves those players as they
// are.
const CHOICE_LISTS = [
  { kind: 'meta_item', label: 'Meta Items', placeholder: 'e.g. Gravity' },
  { kind: 'party_type', label: 'Party Types', placeholder: 'e.g. Kill Squad' },
];
let choiceSeq = 0;

function ChoicesModal({ options, onClose, onSaved }) {
  const [lists, setLists] = useState(() => Object.fromEntries(CHOICE_LISTS.map(({ kind }) => [
    kind, options.choices[kind].map((c) => ({ key: ++choiceSeq, id: c.id, name: c.name })),
  ])));
  const [drafts, setDrafts] = useState({ meta_item: '', party_type: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const edit = (kind, fn) => { setLists((cur) => ({ ...cur, [kind]: fn(cur[kind]) })); setError(''); };
  const move = (kind, i, by) => edit(kind, (list) => {
    const next = [...list];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    return next;
  });
  const addDraft = (kind) => {
    const name = drafts[kind].trim();
    if (!name) return;
    if (lists[kind].some((c) => c.name.trim().toLowerCase() === name.toLowerCase())) {
      setError(`${name} is already on the list.`);
      return;
    }
    edit(kind, (list) => [...list, { key: ++choiceSeq, id: null, name }]);
    setDrafts((d) => ({ ...d, [kind]: '' }));
  };

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      let last = null;
      for (const { kind } of CHOICE_LISTS) {
        // Anything typed in the add box but not added yet goes on too.
        const pending = drafts[kind].trim();
        const items = [...lists[kind], ...(pending ? [{ id: null, name: pending }] : [])]
          .map(({ id, name }) => (id ? { id, name } : { name }));
        const res = await axios.put(`/api/admin/feuds/choices/${kind}`, { items });
        last = res.data;
      }
      onSaved(last);
    } catch (err) {
      setError(errText(err, "Couldn't save the lists."));
    } finally {
      setSaving(false);
    }
  };

  const small = 'w-full bg-hall border border-line rounded-lg px-3 py-2 text-sm text-bone placeholder:text-ash/70 focus:outline-none focus:border-brass';

  return (
    <Modal onClose={onClose} maxWidth="max-w-2xl" scrollable>
      <form onSubmit={save}>
        <div className="eyebrow text-brass text-[11px] mb-3">Officers only</div>
        <h2 className="font-display text-xl text-bone tracking-[0.06em] mb-1">Edit the dropdown lists</h2>
        <p className="text-ash text-sm mb-5">
          What members can pick for a player&apos;s Meta Item and Party Type, in the order shown. Renaming one renames it on every
          player who has it. Removing one leaves players who have it as they are.
        </p>
        <div className="grid gap-6 sm:grid-cols-2">
          {CHOICE_LISTS.map(({ kind, label, placeholder }) => (
            <section key={kind} className="space-y-2">
              <h3 className={EYEBROW}>{label}</h3>
              {lists[kind].length === 0 && <p className="text-sm text-ash">Nothing on this list.</p>}
              <ul className="space-y-1.5">
                {lists[kind].map((c, i) => (
                  <li key={c.key} className="flex items-center gap-1">
                    <label className="sr-only" htmlFor={`feud-choice-${c.key}`}>{label} {i + 1}</label>
                    <input id={`feud-choice-${c.key}`} value={c.name} maxLength={40} className={small}
                      onChange={(e) => edit(kind, (list) => list.map((x) => (x.key === c.key ? { ...x, name: e.target.value } : x)))} />
                    <IconButton label={`Move ${c.name} up`} disabled={i === 0} onClick={() => move(kind, i, -1)}>
                      <ArrowUp className="w-4 h-4" />
                    </IconButton>
                    <IconButton label={`Move ${c.name} down`} disabled={i === lists[kind].length - 1} onClick={() => move(kind, i, 1)}>
                      <ArrowDown className="w-4 h-4" />
                    </IconButton>
                    <IconButton label={`Remove ${c.name}`} danger onClick={() => edit(kind, (list) => list.filter((x) => x.key !== c.key))}>
                      <X className="w-4 h-4" />
                    </IconButton>
                  </li>
                ))}
              </ul>
              <div className="flex items-center gap-2 pt-1">
                <label className="sr-only" htmlFor={`feud-choice-new-${kind}`}>New {label}</label>
                <input id={`feud-choice-new-${kind}`} value={drafts[kind]} maxLength={40} placeholder={placeholder} className={small}
                  onChange={(e) => setDrafts((d) => ({ ...d, [kind]: e.target.value }))}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addDraft(kind); } }} />
                <Button type="button" variant="neutral" size="none" className="px-3 py-2 text-sm border border-line shrink-0"
                  icon={<Plus className="w-3.5 h-3.5" />} onClick={() => addDraft(kind)}>
                  Add
                </Button>
              </div>
            </section>
          ))}
        </div>
        {error && <p className="text-sm text-oxblood mt-4">{error}</p>}
        <ModalActions onClose={onClose} saving={saving} label="Save lists" icon={<Check className="w-4 h-4" />} />
      </form>
    </Modal>
  );
}
