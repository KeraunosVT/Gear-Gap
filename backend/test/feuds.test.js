// backend/test/feuds.test.js — the Feuds page, driven over real HTTP.
//
// What has to hold:
//   - officers alone put a guild on the page (the admin routes, behind
//     'attendance'), and a name can't go on twice in different case;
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
const { createFeuds, createFeudsRouter, NEEDS_MIGRATION, MAX_PLAYER_NOTES, CLASS_NAMES } = require('../feuds');
const registerFeuds = require('../admin/feuds');
const { permissionForPath } = require('../permissions');
const { createFakeDb } = require('./fakeFeudsDb');

let db;
let server;
let base;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: req.get('x-id') || '111', username: req.get('x-user') || 'Vex' };
    next();
  });
  // Fresh per request, so each test's database is the one the routes see.
  app.use('/api/feuds', (req, res, next) => createFeudsRouter(createFeuds(db))(req, res, next));
  app.use('/api/admin', (req, res, next) => {
    const router = express.Router();
    registerFeuds(router, { supabase: db });
    router(req, res, next);
  });
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

beforeEach(() => { db = createFakeDb(); });

async function call(method, path, body, user) {
  const headers = { 'content-type': 'application/json' };
  if (user) { headers['x-user'] = user.name; headers['x-id'] = user.id; }
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

const OFFICER = { id: '1', name: 'Officer A' };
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
  test('the officer routes sit behind attendance, the member ones behind nothing extra', () => {
    assert.equal(permissionForPath('/feuds'), 'attendance');
    assert.equal(permissionForPath('/feuds/abc'), 'attendance');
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

  test('a player needs a name and a real class; one name per guild in any case', async () => {
    const g = await addGuild();
    assert.equal((await addPlayer(g.id, { name: '', class: 'Scout' })).status, 400);
    assert.equal((await addPlayer(g.id, { name: 'One', class: 'Wizard' })).status, 400);
    assert.equal((await addPlayer(g.id, { name: 'One' })).status, 400);
    assert.equal((await addPlayer(g.id, { name: 'One', class: 'Scout' })).status, 200);
    const dupe = await addPlayer(g.id, { name: 'ONE', class: 'Ranger' });
    assert.equal(dupe.status, 409);
    assert.match(dupe.body.error, /already on Iron Covenant/);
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

describe('before migration 26', () => {
  test('every route says so rather than failing blind', async () => {
    db = createFakeDb({}, { missing: ['feud_guilds', 'feud_players', 'feud_parties', 'feud_party_members'] });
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
