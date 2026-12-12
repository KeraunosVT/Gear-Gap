// backend/test/scouting.test.js — the scouting report built from the Feuds
// page, and the buttons that send it.
//
// The claims worth holding:
//   - the post carries what members wrote: the guild notes, every player with
//     class and notes, and the usual parties by name;
//   - a guild with nothing on file says so rather than posting an empty embed;
//   - a signup's opponent is looked up on the Feuds page ignoring case and
//     spacing, and one that isn't there is refused, not posted blank.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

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
    postToChannel: async (channelId, payload) => {
      if (refusePost) throw Object.assign(new Error('nope'), { response: { data: { message: 'Missing Access' } } });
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

const { buildScoutingPost, fitLines } = require('../scouting');
const createEventSignups = require('../eventSignups');
const createAdminRouter = require('../admin');
const { createFakeDb } = require('./fakeFeudsDb');

const inMinutes = (m) => new Date(Date.now() + m * 60_000).toISOString();

// Ticked Priority unless a test says otherwise: only ticked players are posted.
const player = (id, name, cls, notes = '', priority = true) => ({ id, name, class: cls, notes, priority });
const GUILD = {
  id: 'g1',
  name: 'Iron Vow',
  notes: 'Heavy on ranged.\nTheir caller pushes left early.',
  players: [
    player('p1', 'Alpha', 'Scout', 'Main caller.'),
    player('p2', 'Bravo', 'Templar', 'Healer — focus them.'),
    player('p3', 'Charlie', 'Scout'),
  ],
  parties: [{ name: 'Ridge group', player_ids: ['p1', 'p3'] }],
};

describe('buildScoutingPost', () => {
  test('carries the guild notes, the class mix, every player and the parties', () => {
    const [embed] = buildScoutingPost({ guild: GUILD }).embeds;
    assert.equal(embed.title, '🔭 Scouting: Iron Vow');
    assert.equal(embed.description, 'Heavy on ranged.\nTheir caller pushes left early.');
    assert.deepEqual(embed.fields.map((f) => f.name), ['Classes', 'Priority players (3)', 'Usual parties']);
    assert.equal(embed.fields[0].value, '2 Scout · 1 Templar');
    assert.deepEqual(embed.fields[1].value.split('\n'), [
      '**Alpha** · Scout — Main caller.',
      '**Bravo** · Templar — Healer — focus them.',
      '**Charlie** · Scout',
    ]);
    assert.equal(embed.fields[2].value, '**Ridge group** — Alpha, Charlie');
    assert.equal(embed.footer.text, 'From the Feuds page');
  });

  test('a player in two parties is named in both', () => {
    const guild = { ...GUILD, parties: [...GUILD.parties, { name: 'Front line', player_ids: ['p1', 'p2'] }] };
    const parties = buildScoutingPost({ guild }).embeds[0].fields[2].value.split('\n');
    assert.deepEqual(parties, ['**Ridge group** — Alpha, Charlie', '**Front line** — Alpha, Bravo']);
  });

  test('a player shows whichever of swap class, meta item and party type are filled; no class is counted apart', () => {
    const guild = {
      ...GUILD,
      players: [
        { ...player('p1', 'Alpha', 'Scout'), swap_class: 'Ranger', meta_item: 'Big_Bow', party_type: 'Frontline' },
        { ...player('p2', 'Bravo', null), party_type: 'Bomb' },
        player('p3', 'Charlie', null, 'Seen at Ridge.'),
      ],
      parties: [],
    };
    const [embed] = buildScoutingPost({ guild }).embeds;
    assert.equal(embed.fields[0].value, '1 Scout · 2 class unknown');
    assert.deepEqual(embed.fields[1].value.split('\n'), [
      '**Alpha** · Scout / Ranger · Big\\_Bow · Frontline',
      '**Bravo** · Bomb',
      '**Charlie** — Seen at Ridge.',
    ]);
  });

  test('only players ticked Priority are posted: the list, the class count and the parties', () => {
    const guild = {
      ...GUILD,
      players: [
        player('p1', 'Alpha', 'Scout'),
        player('p2', 'Bravo', 'Templar', 'Healer.', false),
        player('p3', 'Charlie', 'Scout', '', false),
      ],
      parties: [{ name: 'Ridge group', player_ids: ['p1', 'p2'] }, { name: 'Back line', player_ids: ['p2', 'p3'] }],
    };
    const [embed] = buildScoutingPost({ guild }).embeds;
    assert.deepEqual(embed.fields.map((f) => [f.name, f.value]), [
      ['Classes', '1 Scout'],
      ['Priority players (1)', '**Alpha** · Scout'],
      ['Usual parties', '**Ridge group** — Alpha'],
    ]);
  });

  test('players on file but none ticked: the post says how to pick them', () => {
    const guild = { ...GUILD, notes: '', players: [player('p1', 'Alpha', 'Scout', '', false)], parties: [] };
    const [embed] = buildScoutingPost({ guild }).embeds;
    assert.match(embed.description, /No priority players ticked yet/);
    assert.deepEqual(embed.fields, []);
  });

  test('a guild with nothing on file says so', () => {
    const [embed] = buildScoutingPost({ guild: { id: 'g', name: 'New Kids', notes: '', players: [], parties: [] } }).embeds;
    assert.match(embed.description, /Nothing on file for them yet/);
    assert.deepEqual(embed.fields, []);
  });

  test('long player notes are cut to one short line', () => {
    const guild = { ...GUILD, players: [player('p1', 'Alpha', 'Scout', `first line\n${'x'.repeat(300)}`)], parties: [] };
    const line = buildScoutingPost({ guild }).embeds[0].fields[1].value;
    assert.ok(!line.includes('\n'), 'one line per player');
    assert.ok(line.endsWith('…'));
    assert.ok(line.length < 160);
  });

  test('the event line uses Discord timestamps and leads; names are escaped', () => {
    const startsAt = '2026-11-07T01:00:00.000Z';
    const unix = Date.parse(startsAt) / 1000;
    const guild = { ...GUILD, players: [player('p1', 'x_Slayer_x', 'Scout')], parties: [] };
    const [embed] = buildScoutingPost({ guild, event: { title: 'Guild War', startsAt } }).embeds;
    assert.equal(embed.description.split('\n')[0], `**Guild War** · <t:${unix}:F> · <t:${unix}:R>`);
    assert.match(embed.fields[1].value, /\*\*x\\_Slayer\\_x\*\*/);
  });

  test("the officer's note is the message text; none means none", () => {
    assert.equal(buildScoutingPost({ guild: GUILD, note: '  Healers on the left  ' }).content, 'Healers on the left');
    assert.equal(buildScoutingPost({ guild: GUILD }).content, undefined);
  });

  test('links the Feuds page only when given an absolute URL, and brands the footer', () => {
    assert.equal(buildScoutingPost({ guild: GUILD }).embeds[0].url, undefined);
    const [embed] = buildScoutingPost({ guild: GUILD, pageUrl: 'https://x.test/war-record/feuds/g1', house: 'For The Plot' }).embeds;
    assert.equal(embed.url, 'https://x.test/war-record/feuds/g1');
    assert.equal(embed.footer.text, 'From the Feuds page · For The Plot');
  });

  test('stays inside Discord’s limits with a huge roster and long notes', () => {
    const players = Array.from({ length: 200 }, (_, i) => player(`p${i}`, `Player${i}`, 'Scout', 'y'.repeat(100)));
    const [embed] = buildScoutingPost({ guild: { ...GUILD, notes: 'n'.repeat(5000), players, parties: [] } }).embeds;
    const total = embed.title.length + embed.description.length + embed.footer.text.length
      + embed.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
    assert.ok(embed.description.length <= 4096);
    embed.fields.forEach((f) => assert.ok(f.value.length <= 1024, `${f.name} is ${f.value.length}`));
    assert.ok(total <= 6000, `embed is ${total} characters`);
    assert.match(embed.fields[1].value, /…and \d+ more$/);
  });
});

describe('fitLines', () => {
  test('stops at the line limit and says how many were left out', () => {
    assert.equal(fitLines(['a', 'b', 'c', 'd'], { limit: 2 }), 'a\nb\n…and 2 more');
  });

  test('never exceeds the character limit, and never cuts a line', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `player-${String(i).padStart(2, '0')} — Scout`);
    const out = fitLines(lines, { max: 200 });
    assert.ok(out.length <= 200, `got ${out.length} chars`);
    const kept = out.split('\n');
    assert.match(kept.at(-1), /^…and \d+ more$/);
    kept.slice(0, -1).forEach((l) => assert.ok(lines.includes(l), `"${l}" is a whole line`));
    assert.equal(kept.length - 1 + Number(kept.at(-1).match(/\d+/)[0]), 50);
  });

  test('everything fits: no trailer', () => {
    assert.equal(fitLines(['a', 'b']), 'a\nb');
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

describe('POST /scouting/post', () => {
  const G1 = '00000000-0000-4000-8000-000000000001';
  let db;
  const handler = () => {
    const router = createAdminRouter(db, { listTextChannels: () => [] }, { priorities: new Set() }, { load: async () => ({}) });
    return router.stack.find((l) => l.route?.path === '/scouting/post' && l.route.methods.post).route.stack[0].handle;
  };
  const call = (body) => new Promise((resolve, reject) => {
    let status = 200;
    Promise.resolve(handler()({ body, user: { id: 'o' } }, {
      status(s) { status = s; return this; },
      json: (b) => resolve({ status, body: b }),
    })).catch(reject);
  });

  beforeEach(() => {
    posted.length = 0;
    refusePost = false;
    scoutingChannel = null;
    db = createFakeDb({
      feud_guilds: [{ id: G1, name: 'Iron Vow', notes: 'Heavy ranged.' }],
      feud_players: [{ id: '00000000-0000-4000-8000-0000000000a1', guild_id: G1, name: 'Alpha', class: 'Scout', notes: '', priority: true }],
      signup_events: [
        { id: 'war', title: 'Guild War', status: 'open', opponent_guild: 'iron   VOW', starts_at: inMinutes(40) },
        { id: 'stranger', title: 'Guild War', status: 'open', opponent_guild: 'Nobody Knows', starts_at: inMinutes(40) },
        { id: 'bare', title: 'Riftstone', status: 'open', opponent_guild: null, starts_at: inMinutes(40) },
      ],
    });
  });

  test("posting for a signup finds its opponent on the Feuds page and adds the event line", async () => {
    const res = await call({ signup_id: 'war', channel_id: 'chan' });
    assert.equal(res.status, 200);
    assert.equal(res.body.enemy, 'Iron Vow', "the Feuds page's own spelling");
    assert.equal(posted.length, 1);
    assert.equal(posted[0].channelId, 'chan');
    const [embed] = posted[0].payload.embeds;
    assert.equal(embed.title, '🔭 Scouting: Iron Vow');
    assert.match(embed.description, /^\*\*Guild War\*\* · <t:\d+:F>/);
    assert.match(embed.description, /Heavy ranged\./);
    assert.equal(embed.fields[1].value, '**Alpha** · Scout');
  });

  test("an opponent who isn't on the Feuds page is refused, saying so", async () => {
    const res = await call({ signup_id: 'stranger', channel_id: 'chan' });
    assert.equal(res.status, 404);
    assert.match(res.body.error, /Nobody Knows isn't on the Feuds page yet/);
    assert.equal(posted.length, 0);
  });

  test("a refused post reports Discord's reason", async () => {
    refusePost = true;
    const res = await call({ signup_id: 'war', channel_id: 'chan' });
    assert.equal(res.status, 502);
    assert.match(res.body.error, /Missing Access/);
  });

  test('a signup with no opponent is refused, not posted blank', async () => {
    const res = await call({ signup_id: 'bare', channel_id: 'chan' });
    assert.equal(res.status, 400);
    assert.equal(posted.length, 0);
  });

  test('no channel picked and none configured is refused', async () => {
    const res = await call({ guild_id: G1 });
    assert.equal(res.status, 400);
    assert.equal(posted.length, 0);
  });

  test('from the Feuds page: the guild by id, falling back to the Scouting channel', async () => {
    scoutingChannel = 'scout-chan';
    const res = await call({ guild_id: G1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.enemy, 'Iron Vow');
    assert.equal(posted[0].channelId, 'scout-chan');
  });

  test('a guild id that has been removed is a 404', async () => {
    const res = await call({ guild_id: '00000000-0000-4000-8000-0000000000ff', channel_id: 'chan' });
    assert.equal(res.status, 404);
    assert.equal(posted.length, 0);
  });
});
