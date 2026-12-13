// backend/test/scouting.test.js — the scouting report built from the Feuds
// page, and the buttons that send it.
//
// The claims worth holding:
//   - the report (the data the page draws as a picture) sorts each included
//     player into the Interests or Feuds group for their class (Other if
//     none fits), callers under Caller too, priority players first and
//     marked, and lists who carries each meta item in the Meta Item list's
//     order;
//   - a guild with nothing on file, or nobody included, says so;
//   - the message above the picture names the guild, the event and the note;
//   - a signup's opponent is looked up on the Feuds page ignoring case and
//     spacing, and one that isn't there is refused, not posted blank;
//   - only an image is posted, to the channel picked.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

// ── Stubs, installed before anything requires them ─────────────────────────
const posted = [];
let refusePost = false;
const DISCORD = require.resolve('../discord');
require.cache[DISCORD] = {
  id: DISCORD, filename: DISCORD, loaded: true,
  exports: {
    listMembers: async () => [],
    listRoles: async () => [],
    postEmbed: async () => null,
    postImage: async () => null,
    postToChannel: async () => null,
    postImageToChannel: async (channelId, buffer, filename, contentType, payload) => {
      if (refusePost) throw Object.assign(new Error('nope'), { response: { data: { message: 'Missing Access' } } });
      posted.push({ channelId, buffer, filename, contentType, payload });
    },
  },
};

let scoutingChannel = null;
const CFG = require.resolve('../guildConfig');
require.cache[CFG] = {
  id: CFG, filename: CFG, loaded: true,
  exports: {
    get: () => ({ tag: 'FTP', house: 'For The Plot', aliases: [], timezone: 'America/New_York', day_start: '01:00' }),
    aliasMap: () => ({ FTP: 'FTP' }),
    scoutingChannelId: () => scoutingChannel,
    calendarChannelId: () => 'cal-channel',
    signupChannelId: () => null,
  },
};

const { buildScoutingSheet, buildScoutingContent } = require('../scouting');
const createEventSignups = require('../eventSignups');
const createAdminRouter = require('../admin');
const { createFakeDb } = require('./fakeFeudsDb');

const inMinutes = (m) => new Date(Date.now() + m * 60_000).toISOString();

// Included unless a test says otherwise: only included players are posted.
const player = (id, name, cls, extra = {}) => ({ id, name, class: cls, notes: '', include: true, ...extra });
const GUILD = {
  id: 'g1',
  name: 'Iron Vow',
  notes: 'Heavy on ranged.\nTheir caller pushes left early.',
  players: [
    player('p1', 'Alpha', 'Steelheart', { caller: true, notes: 'Main  caller.' }),
    player('p2', 'Bravo', 'Oracle', { swap_class: 'Seeker', meta_items: ['Gravity'] }),
    player('p3', 'Charlie', 'Scout', { meta_items: ['Fear Wand', 'Gravity'], party_type: 'Kill Squad' }),
    player('p4', 'Delta', 'Gladiator', { meta_items: ['Gravity'] }),
    player('p5', 'Echo', 'Paladin'),
    player('p6', 'Foxtrot', 'Scout', { include: false }),
  ],
};
const META = ['Fear Wand', 'Gravity', 'Ramux GS'];
const labels = (groups) => groups.map((g) => g.label);

describe('buildScoutingSheet', () => {
  test('Interests: callers, then tanks and healers by class; a caller is under their class too', () => {
    const { interests } = buildScoutingSheet({ guild: GUILD, metaItems: META });
    assert.deepEqual(interests, [
      { label: 'Caller', rows: [{ name: 'Alpha', priority: false, class: 'Steelheart', note: 'Main caller.' }] },
      { label: 'Tanks', rows: [{ name: 'Alpha', priority: false, class: 'Steelheart', note: 'Main caller.' }] },
      { label: 'Healer/Supports', rows: [{ name: 'Bravo', priority: false, class: 'Oracle / Seeker', note: '' }] },
    ]);
  });

  test('Feuds: each group by class, and Other for any class no group names; players not included are left out', () => {
    const { feuds } = buildScoutingSheet({ guild: GUILD, metaItems: META });
    assert.deepEqual(feuds, [
      { label: 'Sprayers', rows: [{ name: 'Charlie', priority: false, class: 'Scout', note: '' }] },
      { label: 'Melee', rows: [{ name: 'Delta', priority: false, class: 'Gladiator', note: '' }] },
      { label: 'Other', rows: [{ name: 'Echo', priority: false, class: 'Paladin', note: '' }] },
    ]);
    assert.ok(!JSON.stringify(feuds).includes('Foxtrot'));
  });

  test('every group takes the classes it was given', () => {
    const cases = [
      ['Steelheart', 'Tanks'], ['Warden', 'Tanks'], ['Crusader', 'Tanks'],
      ['Oracle', 'Healer/Supports'], ['Seeker', 'Healer/Supports'], ['Ranger', 'Healer/Supports'],
      ['Scout', 'Sprayers'], ['Enigma', 'Range'], ['Spellblade', 'Range'], ['Lunarch', 'Range'],
      ['Predator', 'Melee'], ['Gladiator', 'Melee'], ['Shadowdancer', 'Melee'],
      ['Ravager', 'Kill Squad'], ['Scorpion', 'Kill Squad'], ['Infiltrator', 'Kill Squad'],
      ['Templar', 'Other'], [null, 'Other'],
    ];
    for (const [cls, group] of cases) {
      const sheet = buildScoutingSheet({ guild: { ...GUILD, players: [player('p', 'Solo', cls)] } });
      assert.deepEqual([...labels(sheet.interests), ...labels(sheet.feuds)], [group], `${cls}`);
    }
  });

  test('priority players come first in their group, marked; then the rest; each A–Z', () => {
    const guild = { ...GUILD, players: [
      player('a', 'Able', 'Scout'), player('b', 'Zed', 'Scout', { priority: true }),
      player('c', 'Cole', 'Scout'), player('d', 'Max', 'Scout', { priority: true }),
      player('e', 'Out', 'Scout', { priority: true, include: false }),
    ] };
    const [sprayers] = buildScoutingSheet({ guild }).feuds;
    assert.deepEqual(sprayers.rows.map((r) => [r.name, r.priority]), [['Max', true], ['Zed', true], ['Able', false], ['Cole', false]]);
  });

  test('a group mixes its classes, players A–Z, each with their class; Caller is Callers when there are several', () => {
    const guild = { ...GUILD, players: [
      player('a', 'Zed', 'Shadowdancer'), player('b', 'amy', 'Gladiator'), player('c', 'Cy', 'Predator'),
      player('d', 'Kai', 'Warden', { caller: true }), player('e', 'Lu', 'Crusader', { caller: true }),
    ] };
    const { interests, feuds } = buildScoutingSheet({ guild });
    assert.deepEqual(labels(interests), ['Callers', 'Tanks']);
    assert.deepEqual(feuds[0].rows.map((r) => [r.name, r.class]), [['amy', 'Gladiator'], ['Cy', 'Predator'], ['Zed', 'Shadowdancer']]);
  });

  test('meta items in the list order, each with who carries it; a player with two is under both', () => {
    const { meta, notes } = buildScoutingSheet({ guild: GUILD, metaItems: META });
    assert.deepEqual(meta, [
      { item: 'Fear Wand', players: ['Charlie'] },
      { item: 'Gravity', players: ['Bravo', 'Charlie', 'Delta'] },
    ]);
    assert.equal(notes, 'Heavy on ranged.\nTheir caller pushes left early.');
  });

  test('a meta item no longer on the list still shows, after the listed ones', () => {
    const guild = { ...GUILD, players: [player('a', 'A', 'Scout', { meta_items: ['Old Bow'] }), player('b', 'B', 'Scout', { meta_items: ['Ramux GS'] })] };
    assert.deepEqual(buildScoutingSheet({ guild, metaItems: META }).meta.map((m) => m.item), ['Ramux GS', 'Old Bow']);
  });

  test('title and subtitle name the guild and the house', () => {
    const sheet = buildScoutingSheet({ guild: GUILD, house: 'For The Plot' });
    assert.equal(sheet.title, 'Scouting: Iron Vow');
    assert.equal(sheet.subtitle, 'Priority players in bold · From the Feuds page · For The Plot');
    assert.equal(sheet.notice, null);
  });

  test('a caller is listed under Caller even when not included, but nowhere else', () => {
    const guild = { ...GUILD, players: [
      player('a', 'Boss', 'Steelheart', { caller: true, include: false, meta_items: ['Gravity'] }),
      player('b', 'Grunt', 'Scout'),
    ] };
    const sheet = buildScoutingSheet({ guild, metaItems: META });
    assert.deepEqual(sheet.interests.map((g) => [g.label, g.rows.map((r) => r.name)]), [['Caller', ['Boss']]]);
    assert.deepEqual(sheet.feuds.map((g) => [g.label, g.rows.map((r) => r.name)]), [['Sprayers', ['Grunt']]]);
    assert.deepEqual(sheet.meta, [], 'not included, so not under meta items');
  });

  test('a caller alone is enough to post: no notice', () => {
    const guild = { ...GUILD, players: [player('a', 'Boss', 'Steelheart', { caller: true, include: false })] };
    const sheet = buildScoutingSheet({ guild });
    assert.equal(sheet.notice, null);
    assert.deepEqual(sheet.feuds, []);
  });

  test('players on file but none included: a notice says how to pick them', () => {
    const guild = { ...GUILD, notes: '', players: [player('p1', 'Alpha', 'Scout', { include: false, priority: true })] };
    const sheet = buildScoutingSheet({ guild });
    assert.match(sheet.notice, /Nobody is included yet/);
    assert.deepEqual([sheet.interests, sheet.feuds, sheet.meta], [[], [], []]);
  });

  test('a guild with nothing on file says so', () => {
    const sheet = buildScoutingSheet({ guild: { id: 'g', name: 'New Kids', notes: '', players: [] } });
    assert.match(sheet.notice, /Nothing on file for them yet/);
  });
});

describe('buildScoutingContent', () => {
  test('names the guild; the event uses Discord timestamps; names are escaped', () => {
    const startsAt = '2026-11-07T01:00:00.000Z';
    const unix = Date.parse(startsAt) / 1000;
    const text = buildScoutingContent({ guild: { name: 'x_Vow' }, event: { title: 'Guild War', startsAt } });
    assert.equal(text, `🔭 **Scouting: x\\_Vow** · **Guild War** · <t:${unix}:F> · <t:${unix}:R>`);
  });

  test("the officer's note, then the page link in <> so Discord adds no preview", () => {
    const text = buildScoutingContent({ guild: GUILD, note: '  Healers on the left  ', pageUrl: 'https://x.test/war-record/feuds/g1' });
    assert.deepEqual(text.split('\n'), ['🔭 **Scouting: Iron Vow**', 'Healers on the left', '<https://x.test/war-record/feuds/g1>']);
  });

  test('stays inside Discord’s 2000 characters', () => {
    assert.ok(buildScoutingContent({ guild: GUILD, note: 'x'.repeat(5000), pageUrl: 'https://x.test/a' }).length <= 2000);
  });
});

describe('signup opponent', () => {
  let signups;
  beforeEach(() => {
    signups = createEventSignups(createFakeDb({
      signup_events: [{ id: 'war', status: 'open', opponent_guild: 'Iron Vow', starts_at: inMinutes(30) }],
    }));
  });

  test('tidies the name', async () => {
    const row = await signups.setOpponent('war', '  Iron   Covenant ');
    assert.equal(row.opponent_guild, 'Iron Covenant');
  });

  test('clearing the opponent stores null', async () => {
    const row = await signups.setOpponent('war', '   ');
    assert.equal(row.opponent_guild, null);
  });
});

describe('the scouting routes', () => {
  const G1 = '00000000-0000-4000-8000-000000000001';
  let db;
  let server;
  let base;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { id: 'o', username: 'Officer' }; next(); });
    app.use('/api/admin', (req, res, next) => createAdminRouter(db, { listTextChannels: () => [] }, { priorities: new Set() }, { load: async () => ({}) })(req, res, next));
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => { server.closeAllConnections(); server.close(); });

  beforeEach(() => {
    posted.length = 0;
    refusePost = false;
    scoutingChannel = null;
    db = createFakeDb({
      feud_guilds: [{ id: G1, name: 'Iron Vow', notes: 'Heavy ranged.' }],
      feud_players: [{ id: '00000000-0000-4000-8000-0000000000a1', guild_id: G1, name: 'Alpha', class: 'Scout', notes: '', include: true, meta_items: ['Gravity'] }],
      feud_choices: [{ id: '00000000-0000-4000-8000-0000000000c1', kind: 'meta_item', name: 'Gravity', position: 0 }],
      signup_events: [
        { id: 'war', title: 'Guild War', status: 'open', opponent_guild: 'iron   VOW', starts_at: inMinutes(40) },
        { id: 'stranger', title: 'Guild War', status: 'open', opponent_guild: 'Nobody Knows', starts_at: inMinutes(40) },
        { id: 'bare', title: 'Riftstone', status: 'open', opponent_guild: null, starts_at: inMinutes(40) },
      ],
    });
  });

  const sheet = async (query) => {
    const res = await fetch(`${base}/api/admin/scouting/sheet?${new URLSearchParams(query)}`);
    return { status: res.status, body: await res.json() };
  };
  const post = async (fields, { image = true, type = 'image/png' } = {}) => {
    const form = new FormData();
    Object.entries(fields).forEach(([k, v]) => form.append(k, v));
    if (image) form.append('image', new Blob([Buffer.from('png bytes')], { type }), 'scouting.png');
    const res = await fetch(`${base}/api/admin/scouting/post`, { method: 'POST', body: form });
    return { status: res.status, body: await res.json() };
  };

  test('the sheet for a signup finds its opponent on the Feuds page and carries the event', async () => {
    const res = await sheet({ signup_id: 'war' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.enemy, 'Iron Vow', "the Feuds page's own spelling");
    assert.equal(res.body.event.title, 'Guild War');
    assert.deepEqual(res.body.sheet.feuds, [{ label: 'Sprayers', rows: [{ name: 'Alpha', priority: false, class: 'Scout', note: '' }] }]);
    assert.deepEqual(res.body.sheet.meta, [{ item: 'Gravity', players: ['Alpha'] }], 'the Meta Item list is read');
    assert.equal(res.body.sheet.notes, 'Heavy ranged.');
    assert.match(res.body.sheet.subtitle, /For The Plot/);
  });

  test("an opponent who isn't on the Feuds page is refused, saying so; no opponent is refused", async () => {
    const res = await sheet({ signup_id: 'stranger' });
    assert.equal(res.status, 404);
    assert.match(res.body.error, /Nobody Knows isn't on the Feuds page yet/);
    assert.equal((await sheet({ signup_id: 'bare' })).status, 400);
    assert.equal((await sheet({ guild_id: '00000000-0000-4000-8000-0000000000ff' })).status, 404);
  });

  test('posting sends the picture to the channel picked, with the message above it', async () => {
    const res = await post({ signup_id: 'war', channel_id: 'chan', note: 'Healers left' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.enemy, 'Iron Vow');
    assert.equal(posted.length, 1);
    const [p] = posted;
    assert.deepEqual([p.channelId, p.filename, p.contentType, p.buffer.toString()], ['chan', 'scouting.png', 'image/png', 'png bytes']);
    const lines = p.payload.content.split('\n');
    assert.match(lines[0], /^🔭 \*\*Scouting: Iron Vow\*\* · \*\*Guild War\*\* · <t:\d+:F>/);
    assert.equal(lines[1], 'Healers left');
  });

  test('from the Feuds page: the guild by id, falling back to the Scouting channel', async () => {
    scoutingChannel = 'scout-chan';
    const res = await post({ guild_id: G1 });
    assert.equal(res.status, 200);
    assert.equal(posted[0].channelId, 'scout-chan');
  });

  test('no picture, a file that is not an image, or no channel at all is refused, posting nothing', async () => {
    assert.equal((await post({ guild_id: G1, channel_id: 'chan' }, { image: false })).status, 400);
    assert.equal((await post({ guild_id: G1, channel_id: 'chan' }, { type: 'text/plain' })).status, 415);
    assert.equal((await post({ guild_id: G1 })).status, 400);
    assert.equal(posted.length, 0);
  });

  test("a guild removed meanwhile is a 404, and a refused post reports Discord's reason", async () => {
    assert.equal((await post({ guild_id: '00000000-0000-4000-8000-0000000000ff', channel_id: 'chan' })).status, 404);
    refusePost = true;
    const res = await post({ signup_id: 'war', channel_id: 'chan' });
    assert.equal(res.status, 502);
    assert.match(res.body.error, /Missing Access/);
  });
});
