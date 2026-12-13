// backend/test/feuds.test.js — the Feuds page, driven over real HTTP.
//
// What has to hold:
//   - Feuds officers alone put a guild on the page (the admin routes, behind
//     'feuds'), and a name can't go on twice in different case;
//   - any member can add a player, and edit or remove anyone's, with who added
//     and who last changed it kept;
//   - a player can be in several parties; a party needs two people and is
//     never a copy of another; removing a player dissolves any party it leaves
//     with one;
//   - two people editing the guild notes at once can't silently overwrite
//     each other.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const {
  createFeuds, createFeudsRouter, tidyNames,
  NEEDS_MIGRATION, NEEDS_MIGRATION_30, NEEDS_MIGRATION_COLUMNS, MAX_PLAYER_NOTES, MAX_BULK_PLAYERS, MAX_SCAN_IMAGES, CLASS_NAMES,
} = require('../feuds');
const registerFeuds = require('../admin/feuds');
const createAuditLog = require('../auditLog');
const { permissionForPath } = require('../permissions');
const { createFakeDb } = require('./fakeFeudsDb');

// The dropdown lists every test starts with, as migration 30 seeds them.
const OPTIONS = { metaItems: ['Gravity', 'Fear Wand', 'Ramux GS'], partyTypes: ['Point Party', 'Kill Squad', 'Range Party', 'Melee Party'] };
const seedChoices = () => ({
  audit_log: [],
  feud_choices: [
    ...OPTIONS.metaItems.map((name, position) => ({ id: crypto.randomUUID(), kind: 'meta_item', name, position })),
    ...OPTIONS.partyTypes.map((name, position) => ({ id: crypto.randomUUID(), kind: 'party_type', name, position })),
  ],
});

let db;
let server;
let base;
// What the stand-in screenshot reader answers, and every call it got.
let readerReply;
let readerCalls;
const fakeReader = async (images) => {
  readerCalls.push(images);
  if (readerReply instanceof Error) throw readerReply;
  return readerReply;
};

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: req.get('x-id') || '111', username: req.get('x-user') || 'Vex' };
    // A Feuds officer holds 'feuds'; x-perms gives any other set.
    if (req.get('x-officer')) req.user.permissions = ['feuds'];
    if (req.get('x-perms')) req.user.permissions = req.get('x-perms').split(',');
    next();
  });
  // Fresh per request, so each test's database is the one the routes see.
  // The audit log in front of both, as server.js mounts it.
  app.use('/api/feuds', (req, res, next) => createAuditLog(db).logUnder('/feuds')(req, res, next));
  app.use('/api/admin', (req, res, next) => createAuditLog(db).log(req, res, next));
  app.use('/api/feuds', (req, res, next) => createFeudsRouter(createFeuds(db), { readNames: fakeReader })(req, res, next));
  app.use('/api/admin', (req, res, next) => {
    const router = express.Router();
    registerFeuds(router, { supabase: db });
    router(req, res, next);
  });
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

beforeEach(() => {
  db = createFakeDb(seedChoices());
  readerReply = [];
  readerCalls = [];
});

async function call(method, path, body, user) {
  const headers = { 'content-type': 'application/json' };
  if (user) { headers['x-user'] = user.name; headers['x-id'] = user.id; }
  if (user?.officer) headers['x-officer'] = '1';
  if (user?.perms) headers['x-perms'] = user.perms.join(',');
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

const OFFICER = { id: '1', name: 'Officer A', officer: true };
const OFFICER_B = { id: '4', name: 'Officer B', officer: true };
const MEMBER_B = { id: '2', name: 'Member B' };
const MEMBER_C = { id: '3', name: 'Member C' };

async function addGuild(name = 'Iron Covenant', extra = {}) {
  const res = await call('POST', '/api/admin/feuds', { name, ...extra }, OFFICER);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.guild;
}
async function addPlayer(guildId, fields, user = MEMBER_B) {
  return call('POST', `/api/feuds/${guildId}/players`, fields, user);
}
const playerNamed = (guild, name) => guild.players.find((p) => p.name === name);

describe('guilds — officers only', () => {
  test('the officer routes sit behind feuds, the member ones behind nothing extra', () => {
    assert.equal(permissionForPath('/feuds'), 'feuds');
    assert.equal(permissionForPath('/feuds/abc'), 'feuds');
  });

  test('adding one records who added it, and its starting notes', async () => {
    const guild = await addGuild('  Iron   Covenant ', { notes: 'Tuesday sieges.' });
    assert.equal(guild.name, 'Iron Covenant');
    assert.equal(guild.created_by_name, 'Officer A');
    assert.equal(guild.notes, 'Tuesday sieges.');
    assert.equal(guild.notes_updated_by_name, 'Officer A');
    assert.equal(db.tables.feud_guilds[0].created_by, '1');
  });

  test('a name already on the page is refused in any case; a blank one is refused', async () => {
    await addGuild('Iron Covenant');
    assert.equal((await call('POST', '/api/admin/feuds', { name: 'iron covenant' }, OFFICER)).status, 409);
    assert.equal((await call('POST', '/api/admin/feuds', { name: '   ' }, OFFICER)).status, 400);
    assert.equal(db.tables.feud_guilds.length, 1);
  });

  test('rename: to a free name works, onto another guild is refused, a gone guild is a 404', async () => {
    const a = await addGuild('Iron Vow');
    await addGuild('Ashen Pact');
    assert.equal((await call('PATCH', `/api/admin/feuds/${a.id}`, { name: 'Iron Covenant' }, OFFICER)).body.guild.name, 'Iron Covenant');
    assert.equal((await call('PATCH', `/api/admin/feuds/${a.id}`, { name: 'ASHEN PACT' }, OFFICER)).status, 409);
    assert.equal((await call('PATCH', '/api/admin/feuds/not-a-uuid', { name: 'X' }, OFFICER)).status, 404);
    assert.equal((await call('PATCH', `/api/admin/feuds/${crypto.randomUUID()}`, { name: 'X' }, OFFICER)).status, 404);
  });

  test('removing a guild takes its players and parties with it', async () => {
    const g = await addGuild();
    await addPlayer(g.id, { name: 'One', class: 'Scout' });
    const { body } = await addPlayer(g.id, { name: 'Two', class: 'Templar' });
    await call('POST', `/api/feuds/${g.id}/parties`, { player_ids: body.guild.players.map((p) => p.id) });
    assert.equal((await call('DELETE', `/api/admin/feuds/${g.id}`, undefined, OFFICER)).status, 200);
    assert.deepEqual(
      [db.tables.feud_guilds.length, db.tables.feud_players.length, db.tables.feud_parties.length, db.tables.feud_party_members.length],
      [0, 0, 0, 0],
    );
    assert.equal((await call('GET', `/api/feuds/${g.id}`)).status, 404);
  });

  test('the list is A–Z whatever the case, with a player count, and carries the class list', async () => {
    const z = await addGuild('zephyr');
    await addGuild('Ashen Pact');
    await addPlayer(z.id, { name: 'One', class: 'Scout' });
    const { body } = await call('GET', '/api/feuds');
    assert.deepEqual(body.guilds.map((g) => [g.name, g.player_count]), [['Ashen Pact', 0], ['zephyr', 1]]);
    assert.equal(body.classes.length, 45);
    assert.ok(body.classes.includes('Steelheart'));
    assert.deepEqual(body.meta_items, OPTIONS.metaItems);
    assert.deepEqual(body.party_types, OPTIONS.partyTypes);
  });
});

describe('players — any member', () => {
  test('adding one stores the class in its own spelling and says who added it', async () => {
    const g = await addGuild();
    const res = await addPlayer(g.id, { name: ' Player  One ', class: 'scout', notes: '  Main caller.  ' });
    assert.equal(res.status, 200);
    const p = playerNamed(res.body.guild, 'Player One');
    assert.equal(p.class, 'Scout');
    assert.equal(p.notes, 'Main caller.');
    assert.equal(p.created_by_name, 'Member B');
    assert.equal(p.updated_by_name, 'Member B');
    assert.equal(p.created_by, undefined, 'Discord ids stay out of the reply');
  });

  test('a player needs a name; a class is optional but must be real; one name per guild in any case', async () => {
    const g = await addGuild();
    assert.equal((await addPlayer(g.id, { name: '', class: 'Scout' })).status, 400);
    assert.equal((await addPlayer(g.id, { name: 'One', class: 'Wizard' })).status, 400);
    const bare = await addPlayer(g.id, { name: 'One' });
    assert.equal(bare.status, 200);
    assert.equal(playerNamed(bare.body.guild, 'One').class, null);
    const dupe = await addPlayer(g.id, { name: 'ONE', class: 'Ranger' });
    assert.equal(dupe.status, 409);
    assert.match(dupe.body.error, /already on Iron Covenant/);
  });

  test('swap class, meta item and party type are stored in the list’s spelling; off-list values are refused', async () => {
    const g = await addGuild();
    const res = await addPlayer(g.id, { name: 'One', class: 'Scout', swap_class: 'ranger', meta_items: ['fear wand', 'GRAVITY', 'Fear Wand'], party_type: 'KILL SQUAD' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const p = playerNamed(res.body.guild, 'One');
    assert.deepEqual([p.class, p.swap_class, p.meta_items, p.party_type], ['Scout', 'Ranger', ['Fear Wand', 'Gravity'], 'Kill Squad']);

    const bad = [{ swap_class: 'Wizard' }, { meta_items: ['Gravity', 'Spoon'] }, { party_type: 'Picnic' }];
    for (const extra of bad) {
      const r = await addPlayer(g.id, { name: 'Two', ...extra });
      assert.equal(r.status, 400, JSON.stringify(extra));
    }
    assert.equal(db.tables.feud_players.length, 1);
  });

  test('include and priority start off; an officer can tick them when adding, and toggle each on its own', async () => {
    const g = await addGuild();
    await addPlayer(g.id, { name: 'One' });
    const { body } = await addPlayer(g.id, { name: 'Two', include: true, priority: true, party_type: 'Kill Squad' }, OFFICER);
    assert.deepEqual(body.guild.players.map((p) => [p.name, p.include, p.priority]), [['One', false, false], ['Two', true, true]]);

    const two = playerNamed(body.guild, 'Two');
    const off = await call('PATCH', `/api/feuds/${g.id}/players/${two.id}`, { priority: false }, OFFICER_B);
    assert.equal(off.status, 200);
    const after = playerNamed(off.body.guild, 'Two');
    assert.deepEqual([after.include, after.priority, after.party_type, after.updated_by_name], [true, false, 'Kill Squad', 'Officer B']);
    // Anything but a real true is off.
    const one = playerNamed(body.guild, 'One');
    const odd = await call('PATCH', `/api/feuds/${g.id}/players/${one.id}`, { include: 'yes' }, OFFICER);
    assert.equal(playerNamed(odd.body.guild, 'One').include, false);
  });

  test('attendance alone is not a Feuds officer: include and priority are refused', async () => {
    const g = await addGuild();
    const { body } = await addPlayer(g.id, { name: 'One' });
    const attendanceOnly = { id: '5', name: 'Attendance Officer', perms: ['attendance'] };
    const res = await call('PATCH', `/api/feuds/${g.id}/players/${body.guild.players[0].id}`, { include: true }, attendanceOnly);
    assert.equal(res.status, 403);
    assert.equal(db.tables.feud_players[0].include, false);
  });

  test('a member who is not an officer cannot tick include or priority, anywhere', async () => {
    const g = await addGuild();
    const { body } = await addPlayer(g.id, { name: 'One' }, MEMBER_B);
    const id = body.guild.players[0].id;
    for (const fields of [{ include: true }, { priority: true }, { include: false }]) {
      const res = await call('PATCH', `/api/feuds/${g.id}/players/${id}`, { notes: 'x', ...fields }, MEMBER_B);
      assert.equal(res.status, 403, JSON.stringify(fields));
      assert.match(res.body.error, /Only officers/);
    }
    assert.equal((await addPlayer(g.id, { name: 'Two', priority: true }, MEMBER_B)).status, 403);
    const bulk = await call('POST', `/api/feuds/${g.id}/players/sync`, { add: [{ name: 'Three', include: true }] }, MEMBER_B);
    assert.equal(bulk.status, 403);
    assert.deepEqual(db.tables.feud_players.map((p) => [p.name, p.include, p.priority, p.notes]), [['One', false, false, '']], 'nothing changed');
  });

  test('caller starts off and is ticked on its own, like priority', async () => {
    const g = await addGuild();
    const { body } = await addPlayer(g.id, { name: 'One', caller: true });
    const one = playerNamed(body.guild, 'One');
    assert.deepEqual([one.caller, one.priority], [true, false]);
    const res = await call('PATCH', `/api/feuds/${g.id}/players/${one.id}`, { caller: false });
    assert.equal(playerNamed(res.body.guild, 'One').caller, false);
    const bare = await addPlayer(g.id, { name: 'Two' });
    assert.equal(playerNamed(bare.body.guild, 'Two').caller, false);
  });

  test('players added in bulk are off include and priority unless an officer sends them ticked', async () => {
    const g = await addGuild();
    const res = await call('POST', `/api/feuds/${g.id}/players/sync`, { add: [{ name: 'One', include: true }, { name: 'Two' }] }, OFFICER);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.guild.players.map((p) => [p.include, p.priority]), [[true, false], [false, false]]);
  });

  test('an edit can clear a dropdown with a blank, and leaves the ones it did not send', async () => {
    const g = await addGuild();
    const { body } = await addPlayer(g.id, { name: 'One', class: 'Scout', meta_items: ['Gravity'], party_type: 'Point Party' });
    const id = playerNamed(body.guild, 'One').id;
    const res = await call('PATCH', `/api/feuds/${g.id}/players/${id}`, { meta_items: [], swap_class: 'Seeker' });
    assert.equal(res.status, 200);
    const p = res.body.guild.players[0];
    assert.deepEqual([p.class, p.swap_class, p.meta_items, p.party_type], ['Scout', 'Seeker', [], 'Point Party']);
  });

  test('the same name can be on two different guilds', async () => {
    const a = await addGuild('Iron Covenant');
    const b = await addGuild('Ashen Pact');
    assert.equal((await addPlayer(a.id, { name: 'One', class: 'Scout' })).status, 200);
    assert.equal((await addPlayer(b.id, { name: 'One', class: 'Scout' })).status, 200);
  });

  test('notes are clipped to their limit rather than refused', async () => {
    const g = await addGuild();
    const { body } = await addPlayer(g.id, { name: 'One', class: 'Scout', notes: 'x'.repeat(MAX_PLAYER_NOTES + 50) });
    assert.equal(playerNamed(body.guild, 'One').notes.length, MAX_PLAYER_NOTES);
  });

  test('a guild that is gone is a 404', async () => {
    assert.equal((await addPlayer(crypto.randomUUID(), { name: 'One', class: 'Scout' })).status, 404);
  });

  test("anyone can edit someone else's player; only what was sent changes, and the adder is kept", async () => {
    const g = await addGuild();
    const { body } = await addPlayer(g.id, { name: 'One', class: 'Scout', notes: 'Caller' }, MEMBER_B);
    const id = playerNamed(body.guild, 'One').id;
    const res = await call('PATCH', `/api/feuds/${g.id}/players/${id}`, { class: 'Seeker' }, MEMBER_C);
    assert.equal(res.status, 200);
    const p = res.body.guild.players[0];
    assert.deepEqual([p.name, p.class, p.notes], ['One', 'Seeker', 'Caller']);
    assert.equal(p.created_by_name, 'Member B');
    assert.equal(p.updated_by_name, 'Member C');
  });

  test('an edit that would duplicate a name, or clear it, is refused', async () => {
    const g = await addGuild();
    await addPlayer(g.id, { name: 'One', class: 'Scout' });
    const { body } = await addPlayer(g.id, { name: 'Two', class: 'Scout' });
    const id = playerNamed(body.guild, 'Two').id;
    assert.equal((await call('PATCH', `/api/feuds/${g.id}/players/${id}`, { name: 'one' })).status, 409);
    assert.equal((await call('PATCH', `/api/feuds/${g.id}/players/${id}`, { name: '  ' })).status, 400);
    assert.equal((await call('PATCH', `/api/feuds/${g.id}/players/${crypto.randomUUID()}`, { name: 'Three' })).status, 404);
  });

  test("a player can't be edited through a different guild", async () => {
    const a = await addGuild('Iron Covenant');
    const b = await addGuild('Ashen Pact');
    const { body } = await addPlayer(a.id, { name: 'One', class: 'Scout' });
    const id = body.guild.players[0].id;
    assert.equal((await call('PATCH', `/api/feuds/${b.id}/players/${id}`, { notes: 'x' })).status, 404);
    assert.equal((await call('DELETE', `/api/feuds/${b.id}/players/${id}`)).status, 200);
    assert.equal(db.tables.feud_players.length, 1, 'still there');
  });
});

describe('parties', () => {
  let g;
  let ids;
  beforeEach(async () => {
    g = await addGuild();
    for (const [name, cls] of [['One', 'Scout'], ['Two', 'Templar'], ['Three', 'Seeker'], ['Four', 'Steelheart']]) {
      await addPlayer(g.id, { name, class: cls });
    }
    const { body } = await call('GET', `/api/feuds/${g.id}`);
    ids = Object.fromEntries(body.guild.players.map((p) => [p.name, p.id]));
  });
  const link = (playerIds, name, user = MEMBER_B) => call('POST', `/api/feuds/${g.id}/parties`, { name, player_ids: playerIds }, user);

  test('needs at least two players, all from this guild', async () => {
    assert.equal((await link([ids.One])).status, 400);
    assert.equal((await link([ids.One, ids.One])).status, 400, 'the same player twice is one player');
    const other = await addGuild('Ashen Pact');
    const { body } = await addPlayer(other.id, { name: 'Elsewhere', class: 'Scout' });
    assert.equal((await link([ids.One, body.guild.players[0].id])).status, 400);
    assert.equal(db.tables.feud_parties.length, 0);
  });

  test('a player can be in more than one party', async () => {
    assert.equal((await link([ids.One, ids.Four], 'Ridge group')).status, 200);
    const res = await link([ids.One, ids.Two, ids.Four], 'Front line', MEMBER_C);
    assert.equal(res.status, 200);
    const parties = res.body.guild.parties;
    assert.deepEqual(parties.map((p) => p.name), ['Front line', 'Ridge group']);
    assert.ok(parties.every((p) => p.player_ids.includes(ids.One)));
    assert.equal(parties[0].created_by_name, 'Member C');
  });

  test('the same set of players twice, or a name already used, is refused', async () => {
    await link([ids.One, ids.Four], 'Ridge group');
    const same = await link([ids.Four, ids.One], 'Another');
    assert.equal(same.status, 409);
    assert.match(same.body.error, /already linked as Ridge group/);
    assert.equal((await link([ids.Two, ids.Three], 'ridge GROUP')).status, 409);
  });

  test('with no name it is numbered, skipping a number already taken', async () => {
    await link([ids.One, ids.Two], 'Party 2');
    const res = await link([ids.Three, ids.Four]);
    assert.ok(res.body.guild.parties.some((p) => p.name === 'Party 3'));
  });

  test('unlinking removes the party and leaves the players', async () => {
    const { body } = await link([ids.One, ids.Two], 'Pair');
    const res = await call('DELETE', `/api/feuds/${g.id}/parties/${body.guild.parties[0].id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.guild.parties, []);
    assert.equal(res.body.guild.players.length, 4);
  });

  test('removing a player takes them out of every party, and dissolves any left with one', async () => {
    await link([ids.One, ids.Two], 'Pair');
    await link([ids.One, ids.Three, ids.Four], 'Trio');
    const res = await call('DELETE', `/api/feuds/${g.id}/players/${ids.One}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.removed_parties, ['Pair']);
    assert.deepEqual(res.body.guild.parties.map((p) => [p.name, p.player_ids.length]), [['Trio', 2]]);
    assert.equal(db.tables.feud_party_members.length, 2);
  });
});

describe('guild notes', () => {
  test('anyone can write them; the first save starts from no version', async () => {
    const g = await addGuild();
    const res = await call('PUT', `/api/feuds/${g.id}/notes`, { notes: 'Heavy ranged.', base_updated_at: null }, MEMBER_B);
    assert.equal(res.status, 200);
    assert.equal(res.body.guild.notes, 'Heavy ranged.');
    assert.equal(res.body.guild.notes_updated_by_name, 'Member B');
  });

  test('a save that started from an older version is refused, naming who saved, and leaves their text', async () => {
    const g = await addGuild();
    const first = await call('PUT', `/api/feuds/${g.id}/notes`, { notes: 'Mine', base_updated_at: null }, MEMBER_B);
    const res = await call('PUT', `/api/feuds/${g.id}/notes`, { notes: 'Theirs', base_updated_at: null }, MEMBER_C);
    assert.equal(res.status, 409);
    assert.match(res.body.error, /Member B changed these notes/);
    assert.equal(res.body.notes, 'Mine');
    assert.equal(res.body.notes_updated_at, first.body.guild.notes_updated_at);
    assert.equal(db.tables.feud_guilds[0].notes, 'Mine');
  });

  test('saving from the current version lands, however its timestamp is written; forcing overrides', async () => {
    const g = await addGuild();
    const first = await call('PUT', `/api/feuds/${g.id}/notes`, { notes: 'One', base_updated_at: null });
    const at = first.body.guild.notes_updated_at;
    const sameMomentOtherSpelling = at.replace('Z', '+00:00');
    const second = await call('PUT', `/api/feuds/${g.id}/notes`, { notes: 'Two', base_updated_at: sameMomentOtherSpelling });
    assert.equal(second.status, 200);
    assert.equal(second.body.guild.notes, 'Two');
    const forced = await call('PUT', `/api/feuds/${g.id}/notes`, { notes: 'Three', base_updated_at: at, force: true });
    assert.equal(forced.status, 200);
    assert.equal(forced.body.guild.notes, 'Three');
  });

  test('blank lines are kept, runs of them squeezed, trailing spaces dropped', async () => {
    const g = await addGuild();
    const res = await call('PUT', `/api/feuds/${g.id}/notes`, { notes: 'One  \r\n\r\n\r\n\r\nTwo', base_updated_at: null });
    assert.equal(res.body.guild.notes, 'One\n\nTwo');
  });
});

describe('syncing the roster — the screenshot import', () => {
  const sync = (guildId, add = [], remove = [], user = MEMBER_B) => call('POST', `/api/feuds/${guildId}/players/sync`, { add, remove }, user);
  const names = (guild) => guild.players.map((p) => p.name);

  test('adds every new name, skipping ones already on the guild or twice in the list', async () => {
    const g = await addGuild();
    await addPlayer(g.id, { name: 'Alpha', class: 'Scout' });
    const res = await sync(g.id, [{ name: 'alpha' }, { name: 'Bravo', class: 'templar' }, { name: 'Charlie' }, { name: 'BRAVO' }], [], MEMBER_C);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.added, ['Bravo', 'Charlie']);
    assert.deepEqual(res.body.skipped, ['alpha', 'BRAVO']);
    assert.deepEqual(res.body.removed, []);
    assert.deepEqual(res.body.guild.players.map((p) => [p.name, p.class]), [['Alpha', 'Scout'], ['Bravo', 'Templar'], ['Charlie', null]]);
    assert.equal(playerNamed(res.body.guild, 'Charlie').created_by_name, 'Member C');
  });

  test('removes the players sent, adds the rest, and leaves everyone else as they were', async () => {
    const g = await addGuild();
    await addPlayer(g.id, { name: 'Stays', class: 'Scout', notes: 'Keep me' });
    await addPlayer(g.id, { name: 'Left1' });
    const { body } = await addPlayer(g.id, { name: 'Left2' });
    const ids = Object.fromEntries(body.guild.players.map((p) => [p.name, p.id]));
    const res = await sync(g.id, [{ name: 'Joined' }], [ids.Left1, ids.Left2]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.added, res.body.removed], [['Joined'], ['Left1', 'Left2']]);
    assert.deepEqual(names(res.body.guild), ['Joined', 'Stays']);
    assert.equal(playerNamed(res.body.guild, 'Stays').notes, 'Keep me');
  });

  test('a removal can be the whole change; a party left with one person goes too', async () => {
    const g = await addGuild();
    await addPlayer(g.id, { name: 'One' });
    await addPlayer(g.id, { name: 'Two' });
    const { body } = await addPlayer(g.id, { name: 'Three' });
    const ids = Object.fromEntries(body.guild.players.map((p) => [p.name, p.id]));
    await call('POST', `/api/feuds/${g.id}/parties`, { name: 'Pair', player_ids: [ids.One, ids.Two] });
    await call('POST', `/api/feuds/${g.id}/parties`, { name: 'Trio', player_ids: [ids.One, ids.Two, ids.Three] });
    const res = await sync(g.id, [], [ids.One]);
    assert.deepEqual(res.body.removed_parties, ['Pair']);
    assert.deepEqual(res.body.guild.parties.map((p) => [p.name, p.player_ids.length]), [['Trio', 2]]);
  });

  test('ids that are not on this guild are ignored; a name being removed can be added back', async () => {
    const a = await addGuild('Iron Covenant');
    const b = await addGuild('Ashen Pact');
    const other = (await addPlayer(b.id, { name: 'Elsewhere' })).body.guild.players[0].id;
    const { body } = await addPlayer(a.id, { name: 'Kael', class: 'Scout' });
    const res = await sync(a.id, [{ name: 'kael' }], [body.guild.players[0].id, other, 'not-an-id']);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.removed, res.body.added], [['Kael'], ['kael']]);
    assert.equal(db.tables.feud_players.filter((p) => p.guild_id === b.id).length, 1, 'the other guild is untouched');
  });

  test('one bad addition changes nothing, removals included; empty or oversized is refused', async () => {
    const g = await addGuild();
    const { body } = await addPlayer(g.id, { name: 'Left' });
    const id = body.guild.players[0].id;
    assert.equal((await sync(g.id, [{ name: 'Alpha' }, { name: 'Bravo', class: 'Wizard' }], [id])).status, 400);
    assert.equal((await sync(g.id, [{ name: 'Alpha' }, { name: '  ' }], [id])).status, 400);
    assert.deepEqual(db.tables.feud_players.map((p) => p.name), ['Left'], 'nothing removed or added');
    assert.equal((await sync(g.id, [], [])).status, 400);
    const many = Array.from({ length: MAX_BULK_PLAYERS + 1 }, (_, i) => ({ name: `P${i}` }));
    assert.equal((await sync(g.id, many)).status, 400);
  });

  test('a guild that is gone is a 404', async () => {
    assert.equal((await sync(crypto.randomUUID(), [{ name: 'Alpha' }])).status, 404);
  });
});

describe('reading names off a screenshot', () => {
  async function read(guildId, files) {
    const form = new FormData();
    files.forEach(([name, type]) => form.append('images', new Blob([Buffer.from('fake image')], { type }), name));
    const res = await fetch(`${base}/api/feuds/${guildId}/players/read`, { method: 'POST', body: form });
    // An upload refused by multer has no JSON body here: the app's error
    // handler that words it lives in server.js.
    const text = await res.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { error: text }; }
    return { status: res.status, body };
  }

  test('sends every image to the reader and answers with the names, tidied; saves nothing', async () => {
    const g = await addGuild();
    readerReply = ['Alpha', '  Bravo  Two ', 'alpha', '', 'Charlie'];
    const res = await read(g.id, [['one.png', 'image/png'], ['two.jpg', 'image/jpeg']]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.names, ['Alpha', 'Bravo Two', 'Charlie']);
    assert.equal(readerCalls.length, 1);
    assert.deepEqual(readerCalls[0].map((i) => i.mimeType), ['image/png', 'image/jpeg']);
    assert.equal(db.tables.feud_players.length, 0);
  });

  test(`takes up to ${MAX_SCAN_IMAGES} screenshots at once, and refuses more`, async () => {
    const g = await addGuild();
    readerReply = ['Alpha'];
    const shot = (i) => [`s${i}.png`, 'image/png'];
    const ok = await read(g.id, Array.from({ length: MAX_SCAN_IMAGES }, (_, i) => shot(i)));
    assert.equal(MAX_SCAN_IMAGES, 7);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(readerCalls[0].length, MAX_SCAN_IMAGES);
    const tooMany = await read(g.id, Array.from({ length: MAX_SCAN_IMAGES + 1 }, (_, i) => shot(i)));
    assert.notEqual(tooMany.status, 200);
    assert.equal(readerCalls.length, 1, 'the reader is not called for too many');
  });

  test('no file, or a file that is not an image, is refused without calling the reader', async () => {
    const g = await addGuild();
    assert.equal((await read(g.id, [])).status, 400);
    assert.equal((await read(g.id, [['notes.txt', 'text/plain']])).status, 415);
    assert.equal(readerCalls.length, 0);
  });

  test('a guild that is gone is a 404, without calling the reader', async () => {
    assert.equal((await read(crypto.randomUUID(), [['one.png', 'image/png']])).status, 404);
    assert.equal(readerCalls.length, 0);
  });

  test('a reader failure is a plain message, not its own error', async () => {
    const g = await addGuild();
    readerReply = new Error('GEMINI_API_KEY is not set');
    const res = await read(g.id, [['one.png', 'image/png']]);
    assert.equal(res.status, 502);
    assert.match(res.body.error, /Couldn't read names/);
  });

  test('tidyNames drops blanks and case-insensitive repeats, and clips long names', () => {
    assert.deepEqual(tidyNames(['A', 'a', ' ', null, 'B']), ['A', 'B']);
    assert.equal(tidyNames(['x'.repeat(60)])[0].length, 40);
    assert.deepEqual(tidyNames('not a list'), []);
  });
});

describe('the dropdown lists — any member', () => {
  const save = (kind, items, user = MEMBER_B) => call('PUT', `/api/feuds/choices/${kind}`, { items }, user);
  const listOf = async (kind) => (await call('GET', '/api/feuds')).body.choices[kind];

  test('any member can save a list, and the save is audit-logged naming the list', async () => {
    const list = await listOf('party_type');
    const res = await save('party_type', [...list, { name: 'Bomb Squad' }], MEMBER_C);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.party_types.includes('Bomb Squad'));
    for (let i = 0; i < 50 && !db.tables.audit_log.length; i++) await new Promise((r) => setTimeout(r, 5));
    const [e] = db.tables.audit_log;
    assert.deepEqual([e.feature, e.path, e.display_name, e.body.about], ['Feuds', '/feuds/choices/party_type', 'Member C', { list: 'Party Types' }]);
    // The officers' route it used to be is gone.
    const old = await fetch(`${base}/api/admin/feuds/choices/party_type`, {
      method: 'PUT', headers: { 'content-type': 'application/json', 'x-officer': '1' }, body: JSON.stringify({ items: [] }),
    });
    assert.equal(old.status, 404);
  });

  test('the page gets both lists in their order, as names and with ids', async () => {
    const { body } = await call('GET', '/api/feuds');
    assert.deepEqual(body.meta_items, OPTIONS.metaItems);
    assert.deepEqual(body.party_types, OPTIONS.partyTypes);
    assert.deepEqual(body.choices.party_type.map((c) => c.name), OPTIONS.partyTypes);
    assert.ok(body.choices.meta_item.every((c) => c.id));
  });

  test('adding, reordering and removing in one save; a new choice is usable straight away', async () => {
    const [gravity, fear, ramux] = await listOf('meta_item');
    const res = await save('meta_item', [{ id: ramux.id, name: 'Ramux GS' }, { name: ' Tevent  Sword ' }, { id: gravity.id, name: 'Gravity' }]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.meta_items, ['Ramux GS', 'Tevent Sword', 'Gravity']);
    assert.ok(!res.body.meta_items.includes(fear.name));
    assert.equal(db.tables.feud_choices.find((c) => c.name === 'Tevent Sword').created_by_name, 'Member B');

    const g = await addGuild();
    assert.equal((await addPlayer(g.id, { name: 'One', meta_items: ['tevent sword'] })).status, 200);
    assert.equal((await addPlayer(g.id, { name: 'Two', meta_items: ['Fear Wand'] })).status, 400, 'removed from the list');
  });

  test('renaming a choice renames it on every player who had it; removing one leaves players as they were', async () => {
    const g = await addGuild();
    await addPlayer(g.id, { name: 'One', party_type: 'Kill Squad' });
    await addPlayer(g.id, { name: 'Two', party_type: 'Melee Party' });
    const list = await listOf('party_type');
    const items = list.filter((c) => c.name !== 'Melee Party')
      .map((c) => (c.name === 'Kill Squad' ? { id: c.id, name: 'Dive Squad' } : c));
    assert.equal((await save('party_type', items)).status, 200);
    const { body } = await call('GET', `/api/feuds/${g.id}`);
    assert.equal(playerNamed(body.guild, 'One').party_type, 'Dive Squad');
    assert.equal(playerNamed(body.guild, 'Two').party_type, 'Melee Party');
    assert.deepEqual(await listOf('meta_item').then((l) => l.map((c) => c.name)), OPTIONS.metaItems, 'the other list is untouched');
  });

  test('renaming a meta item renames it in every player’s list; removing one leaves it on players, still editable', async () => {
    const g = await addGuild();
    await addPlayer(g.id, { name: 'One', meta_items: ['Gravity', 'Fear Wand'] });
    await addPlayer(g.id, { name: 'Two', meta_items: ['Ramux GS'] });
    const list = await listOf('meta_item');
    const items = list.filter((c) => c.name !== 'Fear Wand')
      .map((c) => (c.name === 'Gravity' ? { id: c.id, name: 'Gravity Staff' } : c));
    assert.equal((await save('meta_item', items)).status, 200);
    const { body } = await call('GET', `/api/feuds/${g.id}`);
    const one = playerNamed(body.guild, 'One');
    assert.deepEqual(one.meta_items, ['Gravity Staff', 'Fear Wand']);
    assert.deepEqual(playerNamed(body.guild, 'Two').meta_items, ['Ramux GS']);

    // Fear Wand is off the list but One keeps it through an edit that adds another item.
    const res = await call('PATCH', `/api/feuds/${g.id}/players/${one.id}`, { meta_items: ['Gravity Staff', 'Fear Wand', 'Ramux GS'] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(playerNamed(res.body.guild, 'One').meta_items, ['Gravity Staff', 'Fear Wand', 'Ramux GS']);
    // ...but nobody new can be given it.
    const two = playerNamed(body.guild, 'Two');
    assert.equal((await call('PATCH', `/api/feuds/${g.id}/players/${two.id}`, { meta_items: ['Fear Wand'] })).status, 400);
  });

  test('blank or repeated names, an unknown list, or an id that is gone are refused, changing nothing', async () => {
    const before = structuredClone(db.tables.feud_choices);
    assert.equal((await save('meta_item', [{ name: 'Gravity' }, { name: 'gravity' }])).status, 400);
    assert.equal((await save('meta_item', [{ name: '  ' }])).status, 400);
    assert.equal((await save('weapon', [{ name: 'X' }])).status, 404);
    assert.equal((await save('meta_item', [{ id: crypto.randomUUID(), name: 'X' }])).status, 409);
    assert.deepEqual(db.tables.feud_choices, before);
  });

  test('a list can be emptied', async () => {
    const res = await save('party_type', []);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.party_types, []);
  });
});

describe('the audit log', () => {
  // An entry is written once the response has finished; wait for it.
  async function entries(n) {
    for (let i = 0; i < 50 && db.tables.audit_log.length < n; i++) await new Promise((r) => setTimeout(r, 5));
    return db.tables.audit_log;
  }
  const last = async (n) => (await entries(n)).at(-1);

  test('a member’s player edits are logged under Feuds, naming the guild and player', async () => {
    const g = await addGuild();
    await entries(1);
    const { body } = await addPlayer(g.id, { name: 'Alpha', class: 'Scout' }, MEMBER_B);
    let e = await last(2);
    assert.deepEqual([e.feature, e.method, e.path, e.discord_id, e.display_name], ['Feuds', 'POST', `/feuds/${g.id}/players`, '2', 'Member B']);
    assert.deepEqual(e.body.about, { guild: 'Iron Covenant', player: 'Alpha' });

    const id = body.guild.players[0].id;
    await call('PATCH', `/api/feuds/${g.id}/players/${id}`, { caller: true }, MEMBER_C);
    e = await last(3);
    assert.deepEqual([e.path, e.display_name], [`/feuds/${g.id}/players/${id}`, 'Member C']);
    assert.deepEqual(e.body, { about: { guild: 'Iron Covenant', player: 'Alpha' }, caller: true });

    await call('DELETE', `/api/feuds/${g.id}/players/${id}`, undefined, MEMBER_C);
    e = await last(4);
    assert.equal(e.method, 'DELETE');
    assert.deepEqual(e.body.about, { guild: 'Iron Covenant', player: 'Alpha', unlinked_parties: [] }, 'named though now gone');
  });

  test('notes, parties and roster syncs are logged with what they touched', async () => {
    const g = await addGuild();
    await call('PUT', `/api/feuds/${g.id}/notes`, { notes: 'Heavy ranged.', base_updated_at: null });
    assert.deepEqual((await last(2)).body.about, { guild: 'Iron Covenant', what: 'guild notes' });

    const bulk = await call('POST', `/api/feuds/${g.id}/players/sync`, { add: [{ name: 'One' }, { name: 'Two' }] });
    assert.deepEqual((await last(3)).body.about, { guild: 'Iron Covenant', added: ['One', 'Two'], removed: [], skipped: [], unlinked_parties: [] });

    const ids = bulk.body.guild.players.map((p) => p.id);
    const linked = await call('POST', `/api/feuds/${g.id}/parties`, { name: 'Pair', player_ids: ids });
    assert.deepEqual((await last(4)).body.about, { guild: 'Iron Covenant', party: 'Pair', players: ['One', 'Two'] });

    await call('DELETE', `/api/feuds/${g.id}/parties/${linked.body.guild.parties[0].id}`);
    assert.deepEqual((await last(5)).body.about, { guild: 'Iron Covenant', party: 'Pair' });
  });

  test('reads, refused writes and screenshot reads are not logged', async () => {
    const g = await addGuild();
    await entries(1);
    await call('GET', '/api/feuds');
    await call('GET', `/api/feuds/${g.id}`);
    assert.equal((await addPlayer(g.id, { name: '' })).status, 400);
    const form = new FormData();
    form.append('images', new Blob([Buffer.from('x')], { type: 'image/png' }), 'a.png');
    readerReply = ['Alpha'];
    assert.equal((await fetch(`${base}/api/feuds/${g.id}/players/read`, { method: 'POST', body: form })).status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(db.tables.audit_log.map((e) => e.path), ['/feuds']);
  });

  test('an officer renaming or removing a guild is logged with its name', async () => {
    const g = await addGuild('Iron Vow');
    await addPlayer(g.id, { name: 'One' });
    await call('PATCH', `/api/admin/feuds/${g.id}`, { name: 'Iron Covenant' }, OFFICER);
    assert.deepEqual((await last(3)).body.about, { guild: 'Iron Vow', renamed_to: 'Iron Covenant' });
    await call('DELETE', `/api/admin/feuds/${g.id}`, undefined, OFFICER);
    const e = await last(4);
    assert.deepEqual([e.feature, e.path, e.display_name], ['Feuds', `/feuds/${g.id}`, 'Officer A']);
    assert.deepEqual(e.body.about, { guild: 'Iron Covenant', players: 1, parties: 0 });
  });
});

describe('before migration 30', () => {
  test('a missing choices table says to run it', async () => {
    db = createFakeDb({}, { missing: ['feud_choices'] });
    const res = await call('GET', '/api/feuds');
    assert.equal(res.status, 503);
    assert.equal(res.body.error, NEEDS_MIGRATION_30);
  });

  test('a read naming a missing player column says which migration to run', async () => {
    // A database that answers every query as Postgres does for an unknown column.
    const fail = { data: null, error: { code: '42703', message: 'column feud_players.swap_class does not exist' } };
    const q = new Proxy({}, {
      get: (_, prop) => (prop === 'then' ? (resolve) => resolve(fail) : () => q),
    });
    db = { from: () => q };
    const res = await call('GET', '/api/feuds');
    assert.equal(res.status, 503);
    assert.equal(res.body.error, NEEDS_MIGRATION_COLUMNS);
  });
});

describe('before migration 26', () => {
  test('every route says so rather than failing blind', async () => {
    db = createFakeDb({}, { missing: ['feud_guilds', 'feud_players', 'feud_parties', 'feud_party_members', 'feud_choices'] });
    const list = await call('GET', '/api/feuds');
    assert.equal(list.status, 503);
    assert.equal(list.body.error, NEEDS_MIGRATION);
    assert.equal((await call('POST', '/api/admin/feuds', { name: 'X' }, OFFICER)).status, 503);
  });
});

test('the class list is the site’s one vocabulary, sorted', () => {
  assert.equal(CLASS_NAMES.length, new Set(CLASS_NAMES).size);
  assert.deepEqual(CLASS_NAMES, [...CLASS_NAMES].sort((a, b) => a.localeCompare(b)));
});
