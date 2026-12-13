// backend/feuds.js — the Feuds page: enemy guilds the guild keeps notes on.
//
// A hand-kept list (migrations/26_feuds.sql). Officers add, rename and remove
// a guild (./admin/feuds.js, behind 'feuds'); any member can then add its
// players — name, class, notes — edit or remove anyone's, write the guild's
// shared notes, and link players who usually play together into parties. A
// player can be in more than one party.
//
// Everything a person writes keeps who wrote it, by Discord id and the name
// they had at the time; the page shows the name.
//
// A player has a name, and optionally a class, a swap class, a meta item, a
// party type and notes (migration 30; a player carries any number of meta
// items since migration 33), and three ticks: Include (migration 34) puts them
// in the Discord post (./scouting.js), Priority (migration 31) lists them
// first and in bold there, and Caller (migration 32) puts them under Caller.
// Include and Priority are Feuds officers' calls (the 'feuds' permission):
// the member routes refuse them from anyone else. Caller is anyone's. The class dropdowns use the class list
// below; Meta Item and Party Type use feud_choices, lists any member edits on
// the page (setChoices). The roster can
// also be synced from screenshots of the guild's member list (syncPlayers):
// names not on file are added, with only a name, and players no longer in
// the list are removed.
//
// This file is the rules and the data layer (createFeuds) plus the member
// routes (createFeudsRouter), mounted at /api/feuds by server.js. The Discord
// post built from the same data is ./scouting.js.
const express = require('express');
const multer = require('multer');
const { fetchAll } = require('./pagedRead');
const { userHas } = require('./permissions');
const vision = require('./vision');
const weaponClasses = require('../shared/weaponClasses.json');

const MAX_GUILD_NAME = 40;
const MAX_PLAYER_NAME = 40;
const MAX_PARTY_NAME = 40;
const MAX_GUILD_NOTES = 4000;
const MAX_PLAYER_NOTES = 500;
// Two makes a party. Twenty is far past any real group and only stops a
// request from linking a whole roster at once.
const MIN_PARTY = 2;
const MAX_PARTY = 20;
// One member list screenshot holds a few dozen names; a few screenshots cover
// a big guild. The cap only stops one request from writing hundreds of rows.
const MAX_BULK_PLAYERS = 150;
// A sync can take out at most this many players at once: a whole roster, but
// not an unbounded list of ids.
const MAX_SYNC_REMOVE = 300;
const MAX_SCAN_IMAGES = 7;
const MAX_SCAN_BYTES = 15 * 1024 * 1024;

// The class list, from the one class vocabulary the site has. Stored in its
// canonical spelling whatever case it arrives in.
const CLASS_NAMES = [...new Set(Object.values(weaponClasses))].sort((a, b) => a.localeCompare(b));

// The officer-kept dropdown lists (feud_choices.kind), with the player column
// each fills and the words its messages use.
const CHOICE_KINDS = {
  // meta_items is an array on the player: renaming a choice replaces it in place.
  meta_item: { column: 'meta_items', listKey: 'meta_items', label: 'meta item', array: true },
  party_type: { column: 'party_type', listKey: 'party_types', label: 'party type' },
};
const MAX_CHOICES = 50;
const MAX_CHOICE_NAME = 40;

const byLower = (list) => new Map(list.map((c) => [c.toLowerCase(), c]));
const CLASS_BY_LOWER = byLower(CLASS_NAMES);

const NEEDS_MIGRATION = 'The Feuds page needs migration 26 to be run first.';
const NEEDS_MIGRATION_30 = 'The Feuds page needs migration 30 to be run first.';
// A player column that isn't there: 34's include, or an earlier one's on a
// database that is further behind.
const NEEDS_MIGRATION_COLUMNS = 'The Feuds page needs migration 34 (and 30 to 33, if they have not run) to be run first.';
// The ticks only officers may change.
const OFFICER_FLAGS = ['include', 'priority'];
const isOfficer = (user) => userHas(user, 'feuds');
const MAX_META_ITEMS = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GUILD_COLUMNS = 'id, name, notes, notes_updated_by_name, notes_updated_at, created_by_name, created_at';
const PLAYER_COLUMNS = 'id, guild_id, name, class, swap_class, meta_items, party_type, include, priority, caller, notes, created_by_name, created_at, updated_by_name, updated_at';
const PARTY_COLUMNS = 'id, guild_id, name, created_by_name, created_at';

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

// One line: whitespace collapsed, trimmed, clipped. Null when nothing is left.
function cleanLine(v, max) {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return s || null;
}

// Free text that keeps its line breaks. Empty is allowed: clearing notes is a
// real edit.
function cleanNotes(v, max) {
  return String(v ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

const cleanClass = (v) => CLASS_BY_LOWER.get(String(v ?? '').trim().toLowerCase()) || null;

// An optional dropdown value: blank is null, a value on the list comes back in
// the list's spelling, anything else is refused with `message`.
function cleanChoice(v, lookup, message) {
  const raw = String(v ?? '').trim();
  if (!raw) return null;
  const hit = lookup.get(raw.toLowerCase());
  if (!hit) throw httpError(400, message);
  return hit;
}

const sameName = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

// Two timestamps that are the same moment, however each was formatted; or
// both absent.
function sameMoment(a, b) {
  if (!a || !b) return !a && !b;
  return Date.parse(a) === Date.parse(b);
}

// Postgres's "no such table", or PostgREST's word for the same thing.
const isMissingTable = (err) => Boolean(err) && (err.code === '42P01' || err.code === 'PGRST205');
// The same for a column: what a read or a write naming a column from migration
// 30 to 34 gets before it has run.
const isMissingColumn = (err) => Boolean(err) && (err.code === '42703' || err.code === 'PGRST204');
const isUniqueViolation = (err) => Boolean(err) && err.code === '23505';

function who(user) {
  return { id: user?.id != null ? String(user.id) : null, name: cleanLine(user?.username, 80) || 'Member' };
}

function createFeuds(supabase) {
  // Throws the database error on, so the route can tell a missing migration
  // from anything else.
  const check = ({ data, error }) => {
    if (error) throw error;
    return data;
  };

  function guildIdOrThrow(id) {
    if (!UUID_RE.test(String(id || ''))) throw httpError(404, 'That guild is no longer on the page.');
    return String(id);
  }

  async function guildRow(id) {
    const row = check(await supabase.from('feud_guilds').select(GUILD_COLUMNS).eq('id', guildIdOrThrow(id)).maybeSingle());
    if (!row) throw httpError(404, 'That guild is no longer on the page.');
    return row;
  }

  async function partiesWithMembers(guildId) {
    const parties = check(await supabase.from('feud_parties').select(PARTY_COLUMNS).eq('guild_id', guildId).order('id'));
    if (!parties?.length) return [];
    const links = await fetchAll(() => supabase.from('feud_party_members')
      .select('party_id, player_id').in('party_id', parties.map((p) => p.id))
      .order('party_id').order('player_id'), { label: 'party members' });
    return parties.map((p) => ({
      ...p,
      player_ids: links.filter((l) => l.party_id === p.id).map((l) => l.player_id),
    }));
  }

  // Every guild on the page, A–Z, with how many players each has on file.
  async function listGuilds() {
    const [guilds, players] = await Promise.all([
      fetchAll(() => supabase.from('feud_guilds').select(GUILD_COLUMNS).order('id'), { label: 'feud guilds' }),
      fetchAll(() => supabase.from('feud_players').select('id, guild_id').order('id'), { label: 'feud players' }),
    ]);
    const counts = {};
    players.forEach((p) => { counts[p.guild_id] = (counts[p.guild_id] || 0) + 1; });
    return guilds.map((g) => ({ ...g, player_count: counts[g.id] || 0 })).sort(byName);
  }

  // One guild in full: its notes, players A–Z, and parties as lists of
  // player ids.
  async function getGuild(id) {
    const guild = await guildRow(id);
    const [players, parties] = await Promise.all([
      fetchAll(() => supabase.from('feud_players').select(PLAYER_COLUMNS).eq('guild_id', guild.id).order('id'), { label: 'feud players' }),
      partiesWithMembers(guild.id),
    ]);
    return { ...guild, players: players.sort(byName), parties: parties.sort(byName) };
  }

  // A guild by name, as a signup's opponent names it: case and spacing
  // ignored. Null when it isn't on the page.
  async function findGuildByName(name) {
    const want = cleanLine(name, 200);
    if (!want) return null;
    const rows = await fetchAll(() => supabase.from('feud_guilds').select('id, name').order('id'), { label: 'feud guilds' });
    const hit = rows.find((g) => sameName(cleanLine(g.name, 200), want));
    return hit ? getGuild(hit.id) : null;
  }

  // ── OFFICERS ──────────────────────────────────────────────────────────────
  async function addGuild({ name, notes }, user) {
    const clean = cleanLine(name, MAX_GUILD_NAME);
    if (!clean) throw httpError(400, 'Give the guild a name.');
    const text = cleanNotes(notes, MAX_GUILD_NOTES);
    const by = who(user);
    const now = new Date().toISOString();
    const { data, error } = await supabase.from('feud_guilds').insert({
      name: clean,
      notes: text,
      ...(text ? { notes_updated_by: by.id, notes_updated_by_name: by.name, notes_updated_at: now } : {}),
      created_by: by.id,
      created_by_name: by.name,
      created_at: now,
    }).select(GUILD_COLUMNS).single();
    if (isUniqueViolation(error)) throw httpError(409, `${clean} is already on the page.`);
    if (error) throw error;
    return data;
  }

  async function renameGuild(id, name) {
    const clean = cleanLine(name, MAX_GUILD_NAME);
    if (!clean) throw httpError(400, 'Give the guild a name.');
    const { data, error } = await supabase.from('feud_guilds')
      .update({ name: clean }).eq('id', guildIdOrThrow(id)).select(GUILD_COLUMNS);
    if (isUniqueViolation(error)) throw httpError(409, `${clean} is already on the page.`);
    if (error) throw error;
    if (!data?.length) throw httpError(404, 'That guild is no longer on the page.');
    return data[0];
  }

  // Its players and parties go with it (on delete cascade).
  async function removeGuild(id) {
    check(await supabase.from('feud_guilds').delete().eq('id', guildIdOrThrow(id)));
  }

  // ── MEMBERS ───────────────────────────────────────────────────────────────
  // The guild's shared notes. `baseUpdatedAt` is the notes_updated_at the
  // editor started from: the save only lands if nobody has saved since, so two
  // people writing at once can't silently replace each other's text. The
  // check is part of the UPDATE, not a read before it.
  async function setGuildNotes(id, { notes, baseUpdatedAt = null, force = false }, user) {
    const guildId = guildIdOrThrow(id);
    const text = cleanNotes(notes, MAX_GUILD_NOTES);
    const by = who(user);
    // Saves if the notes are still at `version` (or at all, when forced) and
    // says whether a row changed.
    const attempt = async (version, checkVersion) => {
      let q = supabase.from('feud_guilds').update({
        notes: text, notes_updated_by: by.id, notes_updated_by_name: by.name, notes_updated_at: new Date().toISOString(),
      }).eq('id', guildId);
      if (checkVersion) q = version ? q.eq('notes_updated_at', version) : q.is('notes_updated_at', null);
      return Boolean(check(await q.select('id'))?.length);
    };

    if (!(await attempt(baseUpdatedAt || null, !force))) {
      // Nothing changed: the guild is gone (404 from guildRow), someone saved
      // in between, or the editor's timestamp is the same moment written
      // differently — retried once against the stored spelling.
      let current = await guildRow(guildId);
      if (!force && sameMoment(current.notes_updated_at, baseUpdatedAt)) {
        if (await attempt(current.notes_updated_at, true)) return getGuild(guildId);
        current = await guildRow(guildId);
      }
      throw httpError(409, `${current.notes_updated_by_name || 'Someone'} changed these notes while you were editing.`, {
        notes: current.notes, notes_updated_by_name: current.notes_updated_by_name, notes_updated_at: current.notes_updated_at,
      });
    }
    return getGuild(guildId);
  }

  // ── THE DROPDOWN LISTS ────────────────────────────────────────────────────
  // Every choice of both kinds, each list in its own order.
  async function choiceRows() {
    const { data, error } = await supabase.from('feud_choices').select('id, kind, name, position').order('position');
    if (isMissingTable(error)) throw httpError(503, NEEDS_MIGRATION_30);
    if (error) throw error;
    return (data || []).sort((a, b) => (a.position - b.position) || byName(a, b));
  }

  // What the page's dropdowns offer: names for each list, and the rows with
  // their ids under `choices`, which the officers' editor saves against.
  async function getOptions() {
    const rows = await choiceRows();
    const out = { classes: CLASS_NAMES, choices: {} };
    for (const [kind, { listKey }] of Object.entries(CHOICE_KINDS)) {
      const mine = rows.filter((r) => r.kind === kind);
      out[listKey] = mine.map((r) => r.name);
      out.choices[kind] = mine.map(({ id, name }) => ({ id, name }));
    }
    return out;
  }

  // The lookups playerFields checks values against.
  async function choiceLookups() {
    const rows = await choiceRows();
    return Object.fromEntries(Object.keys(CHOICE_KINDS)
      .map((kind) => [kind, byLower(rows.filter((r) => r.kind === kind).map((r) => r.name))]));
  }

  // Replace one list with `items`, in order (any member). An item with the id of
  // an existing choice keeps it, renamed if its name changed, and every player
  // who had the old name gets the new one. A choice left out is removed;
  // players who had it keep it as written. An item with no id is new.
  async function setChoices(kind, items, user) {
    const spec = CHOICE_KINDS[kind];
    if (!spec) throw httpError(404, 'There is no such list.');
    const list = Array.isArray(items) ? items : [];
    if (list.length > MAX_CHOICES) throw httpError(400, `A list can have at most ${MAX_CHOICES} choices.`);

    const current = (await choiceRows()).filter((r) => r.kind === kind);
    const byId = new Map(current.map((r) => [r.id, r]));
    const seen = new Set();
    const wanted = list.map((item, position) => {
      const name = cleanLine(item?.name, MAX_CHOICE_NAME);
      if (!name) throw httpError(400, `Every ${spec.label} needs a name.`);
      if (seen.has(name.toLowerCase())) throw httpError(400, `${name} is on the list twice.`);
      seen.add(name.toLowerCase());
      const id = item?.id ? String(item.id) : null;
      if (id && !byId.has(id)) throw httpError(409, 'Someone else changed this list while you were editing. Reload and try again.');
      return { id, name, position };
    });

    const keep = new Set(wanted.filter((w) => w.id).map((w) => w.id));
    const gone = current.filter((r) => !keep.has(r.id));
    if (gone.length) check(await supabase.from('feud_choices').delete().in('id', gone.map((r) => r.id)));

    const by = who(user);
    for (const w of wanted.filter((x) => x.id)) {
      const before = byId.get(w.id);
      if (before.name === w.name && before.position === w.position) continue;
      const { error } = await supabase.from('feud_choices').update({ name: w.name, position: w.position }).eq('id', w.id);
      if (isUniqueViolation(error)) throw httpError(409, `Two names swapped places. Save one rename, then the other.`);
      if (error) throw error;
      if (before.name !== w.name) await renameOnPlayers(spec, before.name, w.name);
    }

    const fresh = wanted.filter((w) => !w.id);
    if (fresh.length) {
      const now = new Date().toISOString();
      const { error } = await supabase.from('feud_choices').insert(fresh.map((w) => ({
        kind, name: w.name, position: w.position, created_by: by.id, created_by_name: by.name, created_at: now,
      })));
      if (isUniqueViolation(error)) throw httpError(409, 'Someone else changed this list while you were editing. Reload and try again.');
      if (error) throw error;
    }
    return getOptions();
  }

  // A renamed choice, renamed on every player who has it.
  async function renameOnPlayers(spec, from, to) {
    if (!spec.array) {
      check(await supabase.from('feud_players').update({ [spec.column]: to }).eq(spec.column, from));
      return;
    }
    const rows = await fetchAll(() => supabase.from('feud_players').select(`id, ${spec.column}`)
      .contains(spec.column, [from]).order('id'), { label: 'players with that choice' });
    for (const row of rows) {
      const next = [...new Set(row[spec.column].map((v) => (v === from ? to : v)))];
      check(await supabase.from('feud_players').update({ [spec.column]: next }).eq('id', row.id));
    }
  }

  // The meta items a player carries: each on the list, in the list's spelling,
  // once, at most MAX_META_ITEMS. `keep` holds items the player already has,
  // which stay allowed after they come off the list, so editing a player
  // doesn't force dropping one.
  function cleanMetaItems(v, lookup, keep = []) {
    const raw = Array.isArray(v) ? v : (v == null || v === '' ? [] : [v]);
    const kept = new Map(keep.map((k) => [String(k).toLowerCase(), k]));
    const out = [];
    for (const item of raw) {
      const s = String(item ?? '').trim();
      if (!s) continue;
      const hit = lookup.get(s.toLowerCase()) || kept.get(s.toLowerCase());
      if (!hit) throw httpError(400, 'Pick meta items from the list.');
      if (!out.includes(hit)) out.push(hit);
    }
    if (out.length > MAX_META_ITEMS) throw httpError(400, `A player can carry at most ${MAX_META_ITEMS} meta items.`);
    return out;
  }

  function playerFields(input, { partial = false, lookups, keepMeta = [], officer = false } = {}) {
    if (!officer && OFFICER_FLAGS.some((f) => input[f] !== undefined)) {
      throw httpError(403, 'Only officers can tick Include or Priority.');
    }
    const out = {};
    if (!partial || input.name !== undefined) {
      const name = cleanLine(input.name, MAX_PLAYER_NAME);
      if (!name) throw httpError(400, 'Give the player a name.');
      out.name = name;
    }
    // Every dropdown is optional; a blank one clears it.
    if (!partial || input.class !== undefined) out.class = cleanChoice(input.class, CLASS_BY_LOWER, 'Pick a class from the list.');
    if (!partial || input.swap_class !== undefined) {
      out.swap_class = cleanChoice(input.swap_class, CLASS_BY_LOWER, 'Pick a swap class from the list.');
    }
    if (!partial || input.meta_items !== undefined) out.meta_items = cleanMetaItems(input.meta_items, lookups.meta_item, keepMeta);
    if (!partial || input.party_type !== undefined) {
      out.party_type = cleanChoice(input.party_type, lookups.party_type, 'Pick a party type from the list.');
    }
    if (!partial || input.notes !== undefined) out.notes = cleanNotes(input.notes, MAX_PLAYER_NOTES);
    // Only a real true ticks any of them.
    if (!partial || input.include !== undefined) out.include = input.include === true;
    if (!partial || input.priority !== undefined) out.priority = input.priority === true;
    if (!partial || input.caller !== undefined) out.caller = input.caller === true;
    return out;
  }

  async function addPlayer(guildId, input, user) {
    const guild = await guildRow(guildId);
    const fields = playerFields(input || {}, { lookups: await choiceLookups(), officer: isOfficer(user) });
    const by = who(user);
    const now = new Date().toISOString();
    const { error } = await supabase.from('feud_players').insert({
      guild_id: guild.id, ...fields,
      created_by: by.id, created_by_name: by.name, created_at: now,
      updated_by: by.id, updated_by_name: by.name, updated_at: now,
    });
    if (isUniqueViolation(error)) throw httpError(409, `${fields.name} is already on ${guild.name}.`);
    // The guild went between the read and the insert.
    if (error?.code === '23503') throw httpError(404, 'That guild is no longer on the page.');
    if (error) throw error;
    return getGuild(guild.id);
  }

  // The screenshot import's changes, in one call: add the names it found that
  // aren't on the guild, and remove the players who weren't in the
  // screenshots (they've left). `remove` is player ids; one no longer on the
  // guild is ignored. A name to add that's already on the guild (and staying)
  // is skipped. Every addition is checked before anything changes, so a bad
  // one changes nothing. Removing works as removePlayer does: a party left
  // with one person goes too.
  async function syncPlayers(guildId, { add, remove } = {}, user) {
    const guild = await getGuild(guildId);
    const adds = Array.isArray(add) ? add : [];
    const removeIds = new Set((Array.isArray(remove) ? remove : []).map(String));
    if (!adds.length && !removeIds.size) throw httpError(400, 'Nothing to change: tick a name to add or a player to remove.');
    if (adds.length > MAX_BULK_PLAYERS) throw httpError(400, `Add at most ${MAX_BULK_PLAYERS} players at a time.`);
    if (removeIds.size > MAX_SYNC_REMOVE) throw httpError(400, `Remove at most ${MAX_SYNC_REMOVE} players at a time.`);

    const gone = guild.players.filter((pl) => removeIds.has(pl.id));
    const goneIds = new Set(gone.map((pl) => pl.id));
    const lookups = await choiceLookups();
    const officer = isOfficer(user);
    const taken = new Set(guild.players.filter((pl) => !goneIds.has(pl.id)).map((pl) => pl.name.toLowerCase()));
    const rows = [];
    const skipped = [];
    for (const item of adds) {
      const fields = playerFields(item || {}, { lookups, officer });
      const key = fields.name.toLowerCase();
      if (taken.has(key)) { skipped.push(fields.name); continue; }
      taken.add(key);
      rows.push(fields);
    }

    let removedParties = [];
    if (gone.length) {
      check(await supabase.from('feud_players').delete().in('id', [...goneIds]).eq('guild_id', guild.id));
      const parties = await partiesWithMembers(guild.id);
      const broken = parties.filter((pt) => pt.player_ids.length < MIN_PARTY);
      if (broken.length) check(await supabase.from('feud_parties').delete().in('id', broken.map((pt) => pt.id)));
      removedParties = broken.map((pt) => pt.name);
    }

    if (rows.length) {
      const by = who(user);
      const now = new Date().toISOString();
      const { error } = await supabase.from('feud_players').insert(rows.map((fields) => ({
        guild_id: guild.id, ...fields,
        created_by: by.id, created_by_name: by.name, created_at: now,
        updated_by: by.id, updated_by_name: by.name, updated_at: now,
      })));
      // Someone added one of these names between the read and the insert. The
      // insert is all or nothing, so none of the additions went in.
      if (isUniqueViolation(error)) {
        throw httpError(409, `Someone added one of those names just now${gone.length ? ' (the removals went through)' : ''}. Read the screenshot again and retry.`);
      }
      if (error?.code === '23503') throw httpError(404, 'That guild is no longer on the page.');
      if (error) throw error;
    }
    return {
      guild: await getGuild(guild.id),
      added: rows.map((r) => r.name),
      removed: gone.map((pl) => pl.name),
      skipped,
      removed_parties: removedParties,
    };
  }

  async function updatePlayer(guildId, playerId, input, user) {
    const guild = await guildRow(guildId);
    if (!UUID_RE.test(String(playerId || ''))) throw httpError(404, 'That player has been removed.');
    let keepMeta = [];
    if (input?.meta_items !== undefined) {
      const current = check(await supabase.from('feud_players').select('meta_items')
        .eq('id', String(playerId)).eq('guild_id', guild.id).maybeSingle());
      if (!current) throw httpError(404, 'That player has been removed.');
      keepMeta = current.meta_items || [];
    }
    const fields = playerFields(input || {}, { partial: true, lookups: await choiceLookups(), keepMeta, officer: isOfficer(user) });
    if (!Object.keys(fields).length) return getGuild(guild.id);
    const by = who(user);
    const { data, error } = await supabase.from('feud_players')
      .update({ ...fields, updated_by: by.id, updated_by_name: by.name, updated_at: new Date().toISOString() })
      .eq('id', String(playerId)).eq('guild_id', guild.id).select('id');
    if (isUniqueViolation(error)) throw httpError(409, `${fields.name} is already on ${guild.name}.`);
    if (error) throw error;
    if (!data?.length) throw httpError(404, 'That player has been removed.');
    return getGuild(guild.id);
  }

  // Taking a player out also takes them out of every party; a party left with
  // one person isn't a party, so it goes too. Answers with the names of any
  // that went, so the page can say so.
  async function removePlayer(guildId, playerId) {
    const guild = await guildRow(guildId);
    if (!UUID_RE.test(String(playerId || ''))) return { guild: await getGuild(guild.id), removed_parties: [] };
    check(await supabase.from('feud_players').delete().eq('id', String(playerId)).eq('guild_id', guild.id));
    const parties = await partiesWithMembers(guild.id);
    const broken = parties.filter((p) => p.player_ids.length < MIN_PARTY);
    if (broken.length) check(await supabase.from('feud_parties').delete().in('id', broken.map((p) => p.id)));
    return { guild: await getGuild(guild.id), removed_parties: broken.map((p) => p.name) };
  }

  async function addParty(guildId, { name, player_ids: playerIds } = {}, user) {
    const guild = await getGuild(guildId);
    const ids = [...new Set((Array.isArray(playerIds) ? playerIds : []).map(String))];
    if (ids.length < MIN_PARTY) throw httpError(400, 'Pick at least two players.');
    if (ids.length > MAX_PARTY) throw httpError(400, `A party can have at most ${MAX_PARTY} players.`);
    const onGuild = new Set(guild.players.map((p) => p.id));
    if (!ids.every((id) => onGuild.has(id))) throw httpError(400, `Every player in a party has to be on ${guild.name}. Reload and try again.`);

    const key = (list) => [...list].sort().join(',');
    const dupe = guild.parties.find((p) => key(p.player_ids) === key(ids));
    if (dupe) throw httpError(409, `Those players are already linked as ${dupe.name}.`);

    let partyName = cleanLine(name, MAX_PARTY_NAME);
    if (!partyName) {
      // "Party 3", or the next number nobody has used.
      for (let n = guild.parties.length + 1; ; n++) {
        if (!guild.parties.some((p) => sameName(p.name, `Party ${n}`))) { partyName = `Party ${n}`; break; }
      }
    }
    if (guild.parties.some((p) => sameName(p.name, partyName))) throw httpError(409, `There is already a party called ${partyName}.`);

    const by = who(user);
    const { data: party, error } = await supabase.from('feud_parties').insert({
      guild_id: guild.id, name: partyName, created_by: by.id, created_by_name: by.name, created_at: new Date().toISOString(),
    }).select('id').single();
    if (isUniqueViolation(error)) throw httpError(409, `There is already a party called ${partyName}.`);
    if (error) throw error;

    const { error: mErr } = await supabase.from('feud_party_members')
      .insert(ids.map((player_id) => ({ party_id: party.id, player_id })));
    if (mErr) {
      // No half-made party: one with nobody in it would sit on the page empty.
      await supabase.from('feud_parties').delete().eq('id', party.id);
      if (mErr.code === '23503') throw httpError(409, 'One of those players was removed just now. Reload and try again.');
      throw mErr;
    }
    return getGuild(guild.id);
  }

  async function removeParty(guildId, partyId) {
    const guild = await guildRow(guildId);
    if (UUID_RE.test(String(partyId || ''))) {
      check(await supabase.from('feud_parties').delete().eq('id', String(partyId)).eq('guild_id', guild.id));
    }
    return getGuild(guild.id);
  }

  return {
    getOptions, setChoices,
    listGuilds, getGuild, findGuildByName,
    addGuild, renameGuild, removeGuild,
    setGuildNotes, addPlayer, syncPlayers, updatePlayer, removePlayer, addParty, removeParty,
  };
}

// ── READING NAMES OFF A SCREENSHOT ──────────────────────────────────────────
// Reads only. The page shows what was read; the member fixes typos, unticks
// anything wrong, and applies the difference through syncPlayers.
const NAMES_PROMPT = `These are screenshots from the game Throne and Liberty showing a guild's
member list (or a similar list of player characters, such as a party, raid or
scoreboard).

List every player character name you can see in the list, in the order shown,
top to bottom, across all images.

- Copy each name exactly, letter for letter, keeping capitals, accents and
  digits. Do not translate or "correct" them.
- Leave out everything that isn't a character's name: column headings, guild
  names, titles, ranks, levels, class or weapon names, online/offline status,
  dates, numbers, buttons and chat text.
- A name cut off at the edge of the picture: include what can be read.
- If the same name appears in more than one image, list it once.

Return ONLY a JSON object: { "names": ["Name1", "Name2", ...] }. If there are no
names, return { "names": [] }.`;

const NAMES_SCHEMA = {
  type: 'object',
  properties: { names: { type: 'array', items: { type: 'string' } } },
  required: ['names'],
  additionalProperties: false,
};

// What came back, tidied: one line each, clipped to a player name's length,
// blanks dropped, and the second of any two names that match ignoring case.
function tidyNames(names) {
  const seen = new Set();
  const out = [];
  for (const n of Array.isArray(names) ? names : []) {
    const name = cleanLine(n, MAX_PLAYER_NAME);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

async function readNamesFromImages(images) {
  const parsed = await vision.readImages({
    prompt: NAMES_PROMPT,
    images,
    schema: NAMES_SCHEMA,
    schemaName: 'feud_member_names',
    unavailable: 'reading names from a screenshot',
  });
  return parsed?.names;
}

const scanUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_SCAN_BYTES, files: MAX_SCAN_IMAGES },
});

// The error a route answers with: the rule's own message and status, "needs
// migration 26" for a missing table, "needs migration 34" for a missing column,
// and a plain failure for anything else.
function sendError(res, err, fallback) {
  if (isMissingTable(err)) return res.status(503).json({ error: NEEDS_MIGRATION });
  if (isMissingColumn(err)) return res.status(503).json({ error: NEEDS_MIGRATION_COLUMNS });
  if (err?.status) {
    const { status, message, ...extra } = err;
    return res.status(status).json({ error: message, ...extra });
  }
  console.error('feuds:', err?.code, err?.message);
  return res.status(500).json({ error: fallback });
}

// The member routes. Any signed-in member may use every one of them — the
// login wall in server.js is the only gate. Every write is audit-logged
// (server.js mounts the log in front); each route names the guild, player or
// party it touched in res.locals.audit, since the path only carries ids.
//
// `scanLimiter` goes in front of the screenshot route, which costs a vision
// request each time; server.js passes its per-member hourly limit. `readNames`
// is the reader itself, swapped out by the tests.
function createFeudsRouter(feuds, { scanLimiter = null, readNames = readNamesFromImages } = {}) {
  const router = express.Router();
  const route = (fallback, fn) => async (req, res) => {
    if (!feuds) return res.status(503).json({ error: 'Database not configured.' });
    try {
      await fn(req, res);
    } catch (err) {
      sendError(res, err, fallback);
    }
  };

  // The Meta Item or Party Type list, whole and in order:
  // { items: [{ id?, name }] }. Answers with every dropdown list. Any member.
  router.put('/choices/:kind', route("Couldn't save that list.", async (req, res) => {
    const out = await feuds.setChoices(req.params.kind, req.body?.items, req.user);
    res.locals.audit = { list: req.params.kind === 'party_type' ? 'Party Types' : 'Meta Items' };
    res.json(out);
  }));

  router.get('/', route("Couldn't load the Feuds page.", async (req, res) => {
    // One after the other: before migration 26 the guilds are what's missing,
    // and that's the message to show.
    const guilds = await feuds.listGuilds();
    res.json({ guilds, ...(await feuds.getOptions()) });
  }));

  router.get('/:id', route("Couldn't load that guild.", async (req, res) => {
    res.json({ guild: await feuds.getGuild(req.params.id) });
  }));

  const about = (res, guild, extra = {}) => { res.locals.audit = { guild: guild?.name, ...extra }; };
  const playerName = (guild, id) => guild?.players.find((p) => p.id === String(id))?.name;
  const partyName = (guild, id) => guild?.parties.find((p) => p.id === String(id))?.name;

  router.put('/:id/notes', route("Couldn't save the notes.", async (req, res) => {
    const { notes, base_updated_at: baseUpdatedAt, force } = req.body || {};
    const guild = await feuds.setGuildNotes(req.params.id, { notes, baseUpdatedAt, force: force === true }, req.user);
    about(res, guild, { what: 'guild notes' });
    res.json({ guild });
  }));

  router.post('/:id/players', route("Couldn't add that player.", async (req, res) => {
    const guild = await feuds.addPlayer(req.params.id, req.body, req.user);
    about(res, guild, { player: cleanLine(req.body?.name, MAX_PLAYER_NAME) });
    res.json({ guild });
  }));

  // The screenshot import: { add: [{ name, class? }], remove: [player id] }.
  router.post('/:id/players/sync', route("Couldn't update the roster.", async (req, res) => {
    const out = await feuds.syncPlayers(req.params.id, req.body || {}, req.user);
    about(res, out.guild, { added: out.added, removed: out.removed, skipped: out.skipped, unlinked_parties: out.removed_parties });
    res.json(out);
  }));

  // Reads names and saves nothing. The guild is checked first so a stale page
  // doesn't spend a vision request on a guild that's gone.
  const scan = [scanLimiter, scanUpload.array('images', MAX_SCAN_IMAGES)].filter(Boolean);
  router.post('/:id/players/read', ...scan, route("Couldn't read that screenshot.", async (req, res) => {
    res.locals.auditSkip = true; // reads only; the names are logged when added
    await feuds.getGuild(req.params.id);
    const files = req.files || [];
    if (!files.length) throw httpError(400, 'Add a screenshot of their member list.');
    if (files.some((f) => !f.mimetype?.startsWith('image/'))) {
      throw httpError(415, 'Please upload image files (PNG or JPG screenshots).');
    }
    let names;
    try {
      names = tidyNames(await readNames(files.map((f) => ({ buffer: f.buffer, mimeType: f.mimetype }))));
    } catch (err) {
      console.error('feuds: name read failed:', err?.message);
      throw httpError(502, "Couldn't read names from that screenshot. Try a clearer one, cropped to the member list.");
    }
    res.json({ names });
  }));

  router.patch('/:id/players/:playerId', route("Couldn't save that player.", async (req, res) => {
    const guild = await feuds.updatePlayer(req.params.id, req.params.playerId, req.body, req.user);
    about(res, guild, { player: playerName(guild, req.params.playerId) });
    res.json({ guild });
  }));

  // Names are read first: once it's gone, the player can't be named.
  router.delete('/:id/players/:playerId', route("Couldn't remove that player.", async (req, res) => {
    const before = await feuds.getGuild(req.params.id);
    const out = await feuds.removePlayer(req.params.id, req.params.playerId);
    about(res, before, { player: playerName(before, req.params.playerId), unlinked_parties: out.removed_parties });
    res.json(out);
  }));

  router.post('/:id/parties', route("Couldn't save that party.", async (req, res) => {
    const guild = await feuds.addParty(req.params.id, req.body, req.user);
    // The new party is the one with exactly these players: no two have the same set.
    const key = (ids) => [...new Set(ids.map(String))].sort().join(',');
    const want = key(Array.isArray(req.body?.player_ids) ? req.body.player_ids : []);
    const party = guild.parties.find((pt) => key(pt.player_ids) === want);
    about(res, guild, { party: party?.name, players: (party?.player_ids || []).map((id) => playerName(guild, id)) });
    res.json({ guild });
  }));

  router.delete('/:id/parties/:partyId', route("Couldn't unlink that party.", async (req, res) => {
    const before = await feuds.getGuild(req.params.id);
    const guild = await feuds.removeParty(req.params.id, req.params.partyId);
    about(res, before, { party: partyName(before, req.params.partyId) });
    res.json({ guild });
  }));

  return router;
}

module.exports = {
  createFeuds,
  createFeudsRouter,
  sendError,
  isMissingTable,
  cleanLine,
  cleanNotes,
  cleanClass,
  tidyNames,
  CLASS_NAMES, CHOICE_KINDS, MAX_CHOICES, MAX_CHOICE_NAME,
  MAX_GUILD_NAME, MAX_PLAYER_NAME, MAX_PARTY_NAME, MAX_GUILD_NOTES, MAX_PLAYER_NOTES, MIN_PARTY, MAX_PARTY,
  MAX_BULK_PLAYERS, MAX_SYNC_REMOVE, MAX_SCAN_IMAGES,
  NEEDS_MIGRATION, NEEDS_MIGRATION_30, NEEDS_MIGRATION_COLUMNS,
};
