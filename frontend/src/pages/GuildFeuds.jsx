import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import axios from 'axios';
import { Swords, Plus, Pencil, Trash2, Link2, X, Send, Loader2, Check, ArrowUp, ArrowDown } from 'lucide-react';
import { useAuth } from '../auth';
import { PageShell } from '../components/ui/PageShell';
import Button from '../components/ui/Button';
import ErrorState from '../components/ui/ErrorState';
import EmptyState from '../components/ui/EmptyState';
import Modal from '../components/ui/Modal';
import Toast from '../components/ui/Toast';
import { useFlash } from '../components/ui/useFlash';
import ScoutPostModal from '../components/ScoutPostModal';
import { useSort, sortRows } from '../components/ui/Table';

// ── FEUDS ───────────────────────────────────────────────────────────────────
// The enemy guilds we keep notes on, written by the guild itself
// (backend/feuds.js). Officers holding 'attendance' put a guild on the page,
// rename it, remove it and post it to Discord. Everyone else can add its
// players — name, class, notes — edit or remove anyone's, write the guild's
// shared notes, and link players who usually play together into parties. A
// player can be in more than one party.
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

export default function GuildFeuds() {
  const { guildId } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const isOfficer = can('attendance');

  const [guilds, setGuilds] = useState(null);
  const [classes, setClasses] = useState([]);
  const [listError, setListError] = useState('');
  const [search, setSearch] = useState('');
  const [detail, setDetail] = useState(null);
  const [detailError, setDetailError] = useState('');
  const [adding, setAdding] = useState(false);
  const [msg, flash] = useFlash(5000);

  const loadList = useCallback(() => {
    setListError('');
    return axios.get('/api/feuds')
      .then((res) => {
        setGuilds(res.data.guilds || []);
        setClasses(res.data.classes || []);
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
  }, [selectedId]);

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

  if (!guilds && !listError) return <PageShell><EmptyState>Opening the feud book…</EmptyState></PageShell>;
  if (listError) {
    return (
      <PageShell>
        <ErrorState title="THE FEUD BOOK IS SHUT" message={listError} onRetry={loadList} />
      </PageShell>
    );
  }

  const open = detail && detail.id === selectedId ? detail : null;

  return (
    <PageShell>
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
          <Button size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setAdding(true)}>Add guild</Button>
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
                key={open.id} guild={open} classes={classes} isOfficer={isOfficer}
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
    </PageShell>
  );
}

// ── ONE GUILD ───────────────────────────────────────────────────────────────
function GuildPanel({ guild, classes, isOfficer, onChange, onRemoved, flash }) {
  const [linking, setLinking] = useState(false);
  const [picked, setPicked] = useState([]);
  const [renaming, setRenaming] = useState(false);
  const [removingGuild, setRemovingGuild] = useState(false);
  const [removingPlayer, setRemovingPlayer] = useState(null);
  const [scouting, setScouting] = useState(false);

  // Every party a player is in, by name — a player can be in several.
  const partiesOf = useMemo(() => {
    const out = {};
    guild.parties.forEach((pt) => pt.player_ids.forEach((id) => { (out[id] ||= []).push(pt.name); }));
    return out;
  }, [guild.parties]);

  // Name A–Z to start, the order the server sends. Sorting by class keeps
  // names A–Z inside each class: the sort is stable and the list arrives
  // name-sorted.
  const { key: sortKey, dir: sortDir, sortBy } = useSort(['name', 'class'], 'name', 'asc');
  const players = useMemo(() => sortRows(guild.players, sortKey, sortDir), [guild.players, sortKey, sortDir]);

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
              onClick={() => setScouting(true)} title="Post this guild's notes, players and parties to a Discord channel">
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
        <div className="flex items-baseline gap-3">
          <h3 className={EYEBROW}>Players</h3>
          <span className="text-sm text-ash">{guild.players.length} logged</span>
        </div>

        <AddPlayerForm guild={guild} classes={classes} onChange={onChange} />

        {guild.players.length === 0 ? (
          <div className="border border-line rounded-lg px-4 py-8 text-center text-sm text-ash">
            No players logged for this guild yet. Add the first one above.
          </div>
        ) : (
          <div className="overflow-x-auto border border-line rounded-lg">
            <table className="w-full min-w-[680px] text-sm border-collapse">
              <thead>
                <tr className="bg-panelup text-left">
                  {linking && <th scope="col" className="w-10 pl-4 py-2.5"><span className="sr-only">Select</span></th>}
                  <SortTh label="Name" sortKey="name" activeKey={sortKey} dir={sortDir} onSort={sortBy} className="w-[22%]" />
                  <SortTh label="Class" sortKey="class" activeKey={sortKey} dir={sortDir} onSort={sortBy} className="w-[18%]" />
                  <th scope="col" className="px-4 py-2.5 text-[11px] font-semibold tracking-[0.12em] uppercase text-ash">Notes</th>
                  <th scope="col" className="px-4 py-2.5 text-[11px] font-semibold tracking-[0.12em] uppercase text-ash w-[15%]">Added by</th>
                  <th scope="col" className="w-24 px-2 py-2.5"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {players.map((p) => (
                  <PlayerRow
                    key={p.id} guild={guild} player={p} classes={classes} parties={partiesOf[p.id] || []}
                    linking={linking} picked={picked.includes(p.id)} onPick={() => togglePick(p.id)}
                    onChange={onChange} onRemove={() => setRemovingPlayer(p)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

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
                    {p.name} <span className="font-medium text-ash">· {p.class}</span>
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
function AddPlayerForm({ guild, classes, onChange }) {
  const [name, setName] = useState('');
  const [cls, setCls] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const nameRef = useRef(null);

  const submit = async (e) => {
    e.preventDefault();
    if (!name.trim()) { setError('Give the player a name.'); return; }
    if (!cls) { setError('Pick their class.'); return; }
    setSaving(true);
    setError('');
    try {
      const res = await axios.post(`/api/feuds/${guild.id}/players`, { name, class: cls, notes });
      onChange(res.data.guild);
      setName('');
      setCls('');
      setNotes('');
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
        <input id="feud-p-name" ref={nameRef} value={name} onChange={(e) => { setName(e.target.value); setError(''); }}
          maxLength={40} placeholder="In-game name" className={FIELD} />
      </div>
      <div className="flex-[1_1_160px] min-w-0">
        <label htmlFor="feud-p-class" className={LABEL}>Class</label>
        <ClassSelect id="feud-p-class" value={cls} onChange={(v) => { setCls(v); setError(''); }} classes={classes} />
      </div>
      <div className="flex-[3_1_240px] min-w-0">
        <label htmlFor="feud-p-notes" className={LABEL}>Notes <span className="font-normal text-ash/80">(optional)</span></label>
        <input id="feud-p-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500}
          placeholder="What to watch for" className={FIELD} />
      </div>
      <Button type="submit" size="none" className="px-4 py-2.5 text-sm" disabled={saving}
        icon={saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}>
        Add player
      </Button>
      {error && <p className="basis-full text-sm text-oxblood">{error}</p>}
    </form>
  );
}

function ClassSelect({ id, value, onChange, classes }) {
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={FIELD}>
      <option value="">Pick a class…</option>
      {classes.map((c) => <option key={c} value={c}>{c}</option>)}
    </select>
  );
}

// ── ONE PLAYER ROW ──────────────────────────────────────────────────────────
// Anyone can edit or remove anyone's entry; the row says who added it.
function PlayerRow({ guild, player, classes, parties, linking, picked, onPick, onChange, onRemove }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [cls, setCls] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const start = () => {
    setName(player.name);
    setCls(player.class);
    setNotes(player.notes || '');
    setError('');
    setEditing(true);
  };

  const save = async (e) => {
    e?.preventDefault();
    setSaving(true);
    setError('');
    try {
      const res = await axios.patch(`/api/feuds/${guild.id}/players/${player.id}`, { name, class: cls, notes });
      onChange(res.data.guild);
      setEditing(false);
    } catch (err) {
      setError(errText(err, "Couldn't save that player."));
    } finally {
      setSaving(false);
    }
  };

  const cell = 'px-4 py-3 border-t border-line align-top';
  const changed = player.updated_by_name && player.updated_by_name !== player.created_by_name;

  if (editing) {
    return (
      <tr className="bg-panelup/60">
        {linking && <td className={`${cell} pl-4 pr-0`} />}
        <td className={cell}>
          <label className="sr-only" htmlFor={`feud-edit-name-${player.id}`}>Name</label>
          <input id={`feud-edit-name-${player.id}`} value={name} onChange={(e) => setName(e.target.value)} maxLength={40} className={FIELD} autoFocus />
        </td>
        <td className={cell}>
          <label className="sr-only" htmlFor={`feud-edit-class-${player.id}`}>Class</label>
          <ClassSelect id={`feud-edit-class-${player.id}`} value={cls} onChange={setCls} classes={classes} />
        </td>
        <td className={cell} colSpan={2}>
          <label className="sr-only" htmlFor={`feud-edit-notes-${player.id}`}>Notes</label>
          <input id={`feud-edit-notes-${player.id}`} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500}
            onKeyDown={(e) => { if (e.key === 'Enter') save(e); }} placeholder="What to watch for" className={FIELD} />
          {error && <p className="text-sm text-oxblood mt-2">{error}</p>}
        </td>
        <td className={`${cell} px-2 text-right whitespace-nowrap`}>
          <IconButton label={`Save ${player.name}`} onClick={save} disabled={saving}>
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
          </IconButton>
          <IconButton label="Cancel editing" onClick={() => setEditing(false)}><X className="w-4 h-4" /></IconButton>
        </td>
      </tr>
    );
  }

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
      <td className={cell}>
        <span className="inline-block px-2.5 py-0.5 rounded-full bg-brass/15 text-brassbright text-xs font-semibold">{player.class}</span>
      </td>
      <td className={`${cell} text-bone/90 leading-relaxed break-words whitespace-pre-line`}>
        {player.notes || <span className="text-ash/60">—</span>}
      </td>
      <td className={`${cell} text-xs text-ash`}>
        <div>{player.created_by_name || '—'}</div>
        {changed && <div className="text-ash/80 mt-0.5" title={`Last changed ${fmtDay(player.updated_at)}`}>edited by {player.updated_by_name}</div>}
      </td>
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
