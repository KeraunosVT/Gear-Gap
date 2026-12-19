// backend/test/scouting.test.js — the scouting report built from the Feuds
// page, and the buttons that send it.
//
// The claims worth holding:
//   - the report sorts each included player into the Interests or Feuds
//     group for their class (Other if none fits), callers under Caller too,
//     priority players first and marked, and lists who carries each meta
//     item in the Meta Item list's order;
//   - a guild with nothing on file, or nobody included, says so;
//   - the top of the post names the guild, the event and the note;
//   - the post is text: Interests and Feuds as aligned tables in code blocks,
//     names as typed so they copy into the game, every message within
//     Discord's 2000 characters, a long roster split across messages;
//   - a signup's opponent is looked up on the Feuds page ignoring case and
//     spacing, and one that isn't there is refused, not posted blank;
//   - posting sends the messages previewed, in order, to the channel picked.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

// ── Stubs, installed before anything requires them ─────────────────────────
const posted = [];
let refuseAfter = Infinity; // posts this many, then Discord refuses
const DISCORD = require.resolve('../discord');
require.cache[DISCORD] = {
  id: DISCORD, filename: DISCORD, loaded: true,
  exports: {
    listMembers: async () => [],
    listRoles: async () => [],
    postEmbed: async () => null,
    postImage: async () => null,
    postImageToChannel: async () => null,
    postToChannel: async (channelId, payload) => {
      if (posted.length >= refuseAfter) throw Object.assign(new Error('nope'), { response: { data: { message: 'Missing Access' } } });
      posted.push({ channelId, payload });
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

const { buildScoutingSheet, buildScoutingContent, buildScoutingMessages } = require('../scouting');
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

  test('a guild with players included has no notice', () => {
    assert.equal(buildScoutingSheet({ guild: GUILD }).notice, null);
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

describe('buildScoutingMessages', () => {
  const build = (guild, max) => buildScoutingMessages({ sheet: buildScoutingSheet({ guild, metaItems: META }), head: 'HEAD', max });
  const fences = (s) => (s.match(/```/g) || []).length;

  test('a small guild is one message: the top, then each table in a code block with its columns lined up, then notes and meta items', () => {
    const messages = build(GUILD);
    assert.equal(messages.length, 1);
    const line = (role, name, cls) => role.padEnd(17) + name.padEnd(10) + cls;
    const feudLine = (role, name, cls) => role.padEnd(10) + name.padEnd(11) + cls;
    assert.equal(messages[0], [
      'HEAD',
      '🟨 **Interests**',
      '```',
      line('ROLE', '  PLAYER', 'CLASS'),
      line('Caller', '  Alpha', 'Steelheart'),
      `${' '.repeat(19)}↳ Main caller.`,
      line('Tanks', '  Alpha', 'Steelheart'),
      `${' '.repeat(19)}↳ Main caller.`,
      line('Healer/Supports', '  Bravo', 'Oracle / Seeker'),
      '```',
      '🟥 **Feuds**',
      '```',
      feudLine('ROLE', '  PLAYER', 'CLASS'),
      feudLine('Sprayers', '  Charlie', 'Scout'),
      feudLine('Melee', '  Delta', 'Gladiator'),
      feudLine('Other', '  Echo', 'Paladin'),
      '```',
      '🟦 **Guild notes**',
      'Heavy on ranged.',
      'Their caller pushes left early.',
      '🟦 **Meta items**',
      '**Fear Wand** · Charlie',
      '**Gravity** · Bravo, Charlie, Delta',
    ].join('\n'));
  });

  test('priority players are starred, with a line saying what the star means; none starred, no line', () => {
    const guild = { ...GUILD, players: [player('a', 'Zed', 'Scout', { priority: true }), player('b', 'Amy', 'Scout')] };
    const [text] = build(guild);
    assert.match(text, /^-# ★ priority player$/m);
    assert.match(text, /^Sprayers +★ Zed +Scout$/m);
    assert.match(text, /^ +Amy +Scout$/m);
    assert.doesNotMatch(build(GUILD)[0], /★/);
  });

  test('a name copies as typed: raw inside a table, escaped only where markdown would eat it; a backtick cannot break the block', () => {
    const guild = { ...GUILD, notes: '', players: [
      player('a', 'x_Bow*', 'Scout', { meta_items: ['Gravity'] }),
      player('b', 'Back`tick', 'Scout'),
    ] };
    const [text] = build(guild);
    assert.match(text, /^Sprayers +Back'tick +Scout$/m);
    assert.match(text, /^ +x_Bow\* +Scout$/m, 'no backslashes inside the code block');
    assert.match(text, /^\*\*Gravity\*\* · x\\_Bow\\\*$/m, 'escaped in the meta line, which is markdown');
    assert.equal(fences(text), 2, 'one table, opened and closed');
  });

  test('a long note under a name is cut to one line', () => {
    const guild = { ...GUILD, players: [player('a', 'A', 'Scout', { notes: 'word '.repeat(60) })] };
    const noteLine = build(guild)[0].split('\n').find((l) => l.includes('↳'));
    assert.ok(noteLine.trim().length <= 95, noteLine);
    assert.ok(noteLine.endsWith('…'));
  });

  test('a long roster splits across messages, each within the limit, each code block whole, nobody lost or doubled', () => {
    const players = Array.from({ length: 150 }, (_, i) => player(`p${i}`, `Player${String(i).padStart(3, '0')}`, i % 2 ? 'Scout' : 'Steelheart', { notes: i % 5 ? '' : 'Watch this one closely' }));
    const messages = build({ ...GUILD, players });
    assert.ok(messages.length > 2, `${messages.length} messages`);
    messages.forEach((m) => {
      assert.ok(m.length <= 2000, `${m.length} characters`);
      assert.equal(fences(m) % 2, 0, 'no code block left open');
    });
    const all = messages.join('\n');
    players.forEach((p) => assert.equal(all.split('\n').filter((l) => new RegExp(` ${p.name} `).test(l)).length, 1, p.name));
    assert.match(all, /^🟥 \*\*Feuds\*\* \(continued\)\n```\nROLE/m, 'a continued table repeats its heading, square and header row');
    // Every block of Sprayers names its role on its first row.
    const blocks = all.split('```').filter((_, i) => i % 2 === 1);
    blocks.filter((b) => /Scout/.test(b)).forEach((b) => assert.match(b.split('\n')[2], /^Sprayers /));
  });

  test('a group that fits in the next message moves there whole', () => {
    const players = [
      ...Array.from({ length: 30 }, (_, i) => player(`t${i}`, `Tank${i}`, 'Warden')),
      ...Array.from({ length: 6 }, (_, i) => player(`h${i}`, `Heal${i}`, 'Oracle')),
    ];
    const messages = build({ ...GUILD, notes: '', players }, 1000);
    const withHealers = messages.filter((m) => /Heal\d/.test(m));
    assert.equal(withHealers.length, 1, 'Healer/Supports is not split');
  });

  test('nobody included: the notice in place of the tables', () => {
    const guild = { ...GUILD, notes: '', players: [player('p1', 'Alpha', 'Scout', { include: false })] };
    assert.deepEqual(build(guild), [`HEAD\n${buildScoutingSheet({ guild }).notice}`]);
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
    refuseAfter = Infinity;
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

  const preview = async (query) => {
    const res = await fetch(`${base}/api/admin/scouting/preview?${new URLSearchParams(query)}`);
    return { status: res.status, body: await res.json() };
  };
  const post = async (fields) => {
    const res = await fetch(`${base}/api/admin/scouting/post`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
    });
    return { status: res.status, body: await res.json() };
  };

  test('the preview for a signup finds its opponent on the Feuds page and carries the event and the note', async () => {
    const res = await preview({ signup_id: 'war', note: 'Healers left' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.enemy, 'Iron Vow', "the Feuds page's own spelling");
    assert.equal(res.body.event.title, 'Guild War');
    assert.equal(res.body.messages.length, 1);
    const text = res.body.messages[0];
    assert.match(text, /^🔭 \*\*Scouting: Iron Vow\*\* · \*\*Guild War\*\* · <t:\d+:F>.*\nHealers left\n/);
    assert.match(text, /^Sprayers +Alpha +Scout$/m);
    assert.match(text, /\*\*Guild notes\*\*\nHeavy ranged\./);
    assert.match(text, /\*\*Gravity\*\* · Alpha/, 'the Meta Item list is read');
  });

  test("an opponent who isn't on the Feuds page is refused, saying so; no opponent is refused", async () => {
    const res = await preview({ signup_id: 'stranger' });
    assert.equal(res.status, 404);
    assert.match(res.body.error, /Nobody Knows isn't on the Feuds page yet/);
    assert.equal((await preview({ signup_id: 'bare' })).status, 400);
    assert.equal((await preview({ guild_id: '00000000-0000-4000-8000-0000000000ff' })).status, 404);
  });

  test('posting sends exactly the messages previewed, to the channel picked', async () => {
    const shown = (await preview({ signup_id: 'war', note: 'Healers left' })).body.messages;
    const res = await post({ signup_id: 'war', channel_id: 'chan', note: 'Healers left' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.enemy, res.body.messages], ['Iron Vow', 1]);
    assert.deepEqual(posted, shown.map((content) => ({ channelId: 'chan', payload: { content } })));
  });

  test('a long roster posts as several messages, in order', async () => {
    db.tables.feud_players.push(...Array.from({ length: 120 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, guild_id: G1, name: `Grunt${i}`, class: 'Scout', notes: '', include: true, meta_items: [],
    })));
    const shown = (await preview({ guild_id: G1 })).body.messages;
    assert.ok(shown.length > 1);
    const res = await post({ guild_id: G1, channel_id: 'chan' });
    assert.equal(res.body.messages, shown.length);
    assert.deepEqual(posted.map((p) => p.payload.content), shown);
  });

  test('when Discord refuses partway, the error says how many went up', async () => {
    db.tables.feud_players.push(...Array.from({ length: 120 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, guild_id: G1, name: `Grunt${i}`, class: 'Scout', notes: '', include: true, meta_items: [],
    })));
    refuseAfter = 1;
    const res = await post({ guild_id: G1, channel_id: 'chan' });
    assert.equal(res.status, 502);
    assert.match(res.body.error, /Missing Access\. 1 of \d+ messages went up before that\./);
  });

  test('from the Feuds page: the guild by id, falling back to the Scouting channel', async () => {
    scoutingChannel = 'scout-chan';
    const res = await post({ guild_id: G1 });
    assert.equal(res.status, 200);
    assert.equal(posted[0].channelId, 'scout-chan');
  });

  test('no channel at all is refused, posting nothing', async () => {
    assert.equal((await post({ guild_id: G1 })).status, 400);
    assert.equal(posted.length, 0);
  });

  test("a guild removed meanwhile is a 404, and a refused post reports Discord's reason", async () => {
    assert.equal((await post({ guild_id: '00000000-0000-4000-8000-0000000000ff', channel_id: 'chan' })).status, 404);
    refuseAfter = 0;
    const res = await post({ signup_id: 'war', channel_id: 'chan' });
    assert.equal(res.status, 502);
    assert.match(res.body.error, /Missing Access/);
  });
});
