// backend/feuds.js — the Feuds page: enemy guilds the guild keeps notes on.
//
// A hand-kept list (migrations/26_feuds.sql). Officers add, rename and remove
// a guild (./admin/feuds.js, behind 'attendance'); any member can then add its
// players — name, class, notes — edit or remove anyone's, write the guild's
// shared notes, and link players who usually play together into parties. A
// player can be in more than one party.
//
// Everything a person writes keeps who wrote it, by Discord id and the name
// they had at the time; the page shows the name.
//
// This file is the rules and the data layer (createFeuds) plus the member
// routes (createFeudsRouter), mounted at /api/feuds by server.js. The Discord
// post built from the same data is ./scouting.js.
const express = require('express');
const { fetchAll } = require('./pagedRead');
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

// The class list, from the one class vocabulary the site has. Stored in its
// canonical spelling whatever case it arrives in.
const CLASS_NAMES = [...new Set(Object.values(weaponClasses))].sort((a, b) => a.localeCompare(b));
const CLASS_BY_LOWER = new Map(CLASS_NAMES.map((c) => [c.toLowerCase(), c]));

const NEEDS_MIGRATION = 'The Feuds page needs migration 26 to be run first.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GUILD_COLUMNS = 'id, name, notes, notes_updated_by_name, notes_updated_at, created_by_name, created_at';
const PLAYER_COLUMNS = 'id, guild_id, name, class, notes, created_by_name, created_at, updated_by_name, updated_at';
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

  function playerFields(input, { partial = false } = {}) {
    const out = {};
    if (!partial || input.name !== undefined) {
      const name = cleanLine(input.name, MAX_PLAYER_NAME);
      if (!name) throw httpError(400, 'Give the player a name.');
      out.name = name;
    }
    if (!partial || input.class !== undefined) {
      const cls = cleanClass(input.class);
      if (!cls) throw httpError(400, 'Pick their class.');
      out.class = cls;
    }
    if (!partial || input.notes !== undefined) out.notes = cleanNotes(input.notes, MAX_PLAYER_NOTES);
    return out;
  }

  async function addPlayer(guildId, input, user) {
    const guild = await guildRow(guildId);
    const fields = playerFields(input || {});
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

  async function updatePlayer(guildId, playerId, input, user) {
    const guild = await guildRow(guildId);
    if (!UUID_RE.test(String(playerId || ''))) throw httpError(404, 'That player has been removed.');
    const fields = playerFields(input || {}, { partial: true });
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
    listGuilds, getGuild, findGuildByName,
    addGuild, renameGuild, removeGuild,
    setGuildNotes, addPlayer, updatePlayer, removePlayer, addParty, removeParty,
  };
}

// The error a route answers with: the rule's own message and status, "needs
// migration 26" for a missing table, and a plain failure for anything else.
function sendError(res, err, fallback) {
  if (isMissingTable(err)) return res.status(503).json({ error: NEEDS_MIGRATION });
  if (err?.status) {
    const { status, message, ...extra } = err;
    return res.status(status).json({ error: message, ...extra });
  }
  console.error('feuds:', err?.code, err?.message);
  return res.status(500).json({ error: fallback });
}

// The member routes. Any signed-in member may use every one of them — the
// login wall in server.js is the only gate.
function createFeudsRouter(feuds) {
  const router = express.Router();
  const route = (fallback, fn) => async (req, res) => {
    if (!feuds) return res.status(503).json({ error: 'Database not configured.' });
    try {
      await fn(req, res);
    } catch (err) {
      sendError(res, err, fallback);
    }
  };

  router.get('/', route("Couldn't load the Feuds page.", async (req, res) => {
    res.json({ guilds: await feuds.listGuilds(), classes: CLASS_NAMES });
  }));

  router.get('/:id', route("Couldn't load that guild.", async (req, res) => {
    res.json({ guild: await feuds.getGuild(req.params.id) });
  }));

  router.put('/:id/notes', route("Couldn't save the notes.", async (req, res) => {
    const { notes, base_updated_at: baseUpdatedAt, force } = req.body || {};
    res.json({ guild: await feuds.setGuildNotes(req.params.id, { notes, baseUpdatedAt, force: force === true }, req.user) });
  }));

  router.post('/:id/players', route("Couldn't add that player.", async (req, res) => {
    res.json({ guild: await feuds.addPlayer(req.params.id, req.body, req.user) });
  }));

  router.patch('/:id/players/:playerId', route("Couldn't save that player.", async (req, res) => {
    res.json({ guild: await feuds.updatePlayer(req.params.id, req.params.playerId, req.body, req.user) });
  }));

  router.delete('/:id/players/:playerId', route("Couldn't remove that player.", async (req, res) => {
    res.json(await feuds.removePlayer(req.params.id, req.params.playerId));
  }));

  router.post('/:id/parties', route("Couldn't save that party.", async (req, res) => {
    res.json({ guild: await feuds.addParty(req.params.id, req.body, req.user) });
  }));

  router.delete('/:id/parties/:partyId', route("Couldn't unlink that party.", async (req, res) => {
    res.json({ guild: await feuds.removeParty(req.params.id, req.params.partyId) });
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
  CLASS_NAMES,
  MAX_GUILD_NAME, MAX_PLAYER_NAME, MAX_PARTY_NAME, MAX_GUILD_NOTES, MAX_PLAYER_NOTES, MIN_PARTY, MAX_PARTY,
  NEEDS_MIGRATION,
};
