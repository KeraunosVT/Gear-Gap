// backend/test/scouting.test.js — the scouting report built from the Feuds
// page, and the buttons that send it.
//
// The claims worth holding:
//   - the post is three areas — Interests, Feuds, Notes — with each ticked
//     Priority player under the group for their class (Other if none fits),
//     callers under Caller, and who carries each meta item under Notes;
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
const player = (id, name, cls, extra = {}) => ({ id, name, class: cls, notes: '', priority: true, ...extra });
const GUILD = {
  id: 'g1',
  name: 'Iron Vow',
  notes: 'Heavy on ranged.\nTheir caller pushes left early.',
  players: [
    player('p1', 'Alpha', 'Steelheart', { caller: true, notes: 'Main caller.' }),
    player('p2', 'Bravo', 'Oracle', { swap_class: 'Seeker', meta_items: ['Gravity'] }),
    player('p3', 'Charlie', 'Scout', { meta_items: ['Fear Wand', 'Gravity'], party_type: 'Kill Squad' }),
    player('p4', 'Delta', 'Gladiator', { meta_items: ['Gravity'] }),
    player('p5', 'Echo', 'Paladin'),
    player('p6', 'Foxtrot', 'Scout', { priority: false }),
  ],
  parties: [{ name: 'Ridge group', player_ids: ['p1', 'p3'] }],
};
const META = ['Fear Wand', 'Gravity', 'Ramux GS'];
const fieldsOf = (embed) => embed.fields.map((f) => [f.name, f.value]);
const embedChars = (embeds) => embeds.reduce((n, e) => n + (e.author?.name || '').length + e.title.length
  + (e.description || '').length + (e.footer?.text || '').length
  + e.fields.reduce((m, f) => m + f.name.length + f.value.length, 0), 0);

describe('buildScoutingPost', () => {
  test('three areas: Interests, Feuds, Notes, in that order', () => {
    const { embeds } = buildScoutingPost({ guild: GUILD, metaItems: META });
    assert.deepEqual(embeds.map((e) => e.title), ['Interests', 'Feuds', 'Notes']);
    assert.equal(embeds[0].author.name, '🔭 Scouting: Iron Vow');
  });

  test('Interests: callers, then tanks and healers by class; a caller is under their class too', () => {
    const [interests] = buildScoutingPost({ guild: GUILD, metaItems: META }).embeds;
    assert.deepEqual(fieldsOf(interests), [
      ['Caller (1)', '**Alpha** · Steelheart — Main caller.'],
      ['Tanks (Steelhearts) (1)', '**Alpha** — Main caller.'],
      ['Healer/Supports (1)', '**Bravo** · Oracle / Seeker'],
    ]);
  });

  test('Feuds: each group by class, and Other for any class no group names; unticked players are left out', () => {
    const [, feuds] = buildScoutingPost({ guild: GUILD, metaItems: META }).embeds;
    assert.deepEqual(fieldsOf(feuds), [
      ['Sprayers (1)', '**Charlie** · Kill Squad'],
      ['Glad (1)', '**Delta**'],
      ['Other (1)', '**Echo** · Paladin'],
    ]);
    assert.ok(!JSON.stringify(feuds).includes('Foxtrot'));
  });

  test('every group takes the classes it was given', () => {
    const cases = [
      ['Steelheart', 'Tanks (Steelhearts)'], ['Warden', 'Tanks (Warden)'], ['Crusader', 'Tank (Crusader)'],
      ['Oracle', 'Healer/Supports'], ['Seeker', 'Healer/Supports'], ['Ranger', 'Healer/Supports'],
      ['Scout', 'Sprayers'], ['Enigma', 'Range'], ['Spellblade', 'Range'], ['Lunarch', 'Range'],
      ['Predator', 'Predator'], ['Gladiator', 'Glad'], ['Shadowdancer', 'Shadow Dancers'], ['Ravager', 'Rav'],
      ['Scorpion', 'Scorps/Infil'], ['Infiltrator', 'Scorps/Infil'], ['Templar', 'Other'], [null, 'Other'],
    ];
    for (const [cls, group] of cases) {
      const { embeds } = buildScoutingPost({ guild: { ...GUILD, players: [player('p', 'Solo', cls)] } });
      const names = embeds.slice(0, 2).flatMap((e) => e.fields.map((f) => f.name));
      assert.deepEqual(names, [`${group} (1)`], `${cls}`);
    }
  });

  test('a group with several players uses its plural name', () => {
    const guild = { ...GUILD, players: [player('a', 'A', 'Predator'), player('b', 'B', 'Predator'), player('c', 'C', 'Ravager'), player('d', 'D', 'Ravager')] };
    const [, feuds] = buildScoutingPost({ guild }).embeds;
    assert.deepEqual(feuds.fields.map((f) => f.name), ['Predators (2)', 'Ravs (2)']);
  });

  test('Notes: the guild notes, then who carries each meta item in the list order; a player with two is under both', () => {
    const [, , notes] = buildScoutingPost({ guild: GUILD, metaItems: META, house: 'For The Plot' }).embeds;
    assert.equal(notes.description, 'Heavy on ranged.\nTheir caller pushes left early.');
    assert.deepEqual(fieldsOf(notes), [
      ['Fear Wand (1)', '**Charlie** · Scout'],
      ['Gravity (3)', '**Bravo** · Oracle / Seeker\n**Charlie** · Scout\n**Delta** · Gladiator'],
    ]);
    assert.equal(notes.footer.text, 'From the Feuds page · For The Plot');
  });

  test('a meta item no longer on the list still shows, after the listed ones', () => {
    const guild = { ...GUILD, players: [player('a', 'A', 'Scout', { meta_items: ['Old Bow'] }), player('b', 'B', 'Scout', { meta_items: ['Ramux GS'] })] };
    const [, , notes] = buildScoutingPost({ guild, metaItems: META }).embeds;
    assert.deepEqual(notes.fields.map((f) => f.name), ['Ramux GS (1)', 'Old Bow (1)']);
  });

  test('players on file but none ticked: Interests says how to pick them', () => {
    const guild = { ...GUILD, notes: '', players: [player('p1', 'Alpha', 'Scout', { priority: false })] };
    const { embeds } = buildScoutingPost({ guild });
    assert.match(embeds[0].description, /No priority players ticked yet/);
    assert.ok(embeds.every((e) => e.fields.length === 0));
    assert.equal(embeds[2].description, 'No guild notes yet.');
  });

  test('a guild with nothing on file says so', () => {
    const { embeds } = buildScoutingPost({ guild: { id: 'g', name: 'New Kids', notes: '', players: [], parties: [] } });
    assert.match(embeds[0].description, /Nothing on file for them yet/);
  });

  test('an area none of the ticked players fall into says so rather than posting empty', () => {
    const guild = { ...GUILD, players: [player('p1', 'Alpha', 'Scout')] };
    const [interests] = buildScoutingPost({ guild }).embeds;
    assert.equal(interests.description, 'None of their priority players here.');
  });

  test('long player notes are cut to one short line', () => {
    const guild = { ...GUILD, players: [player('p1', 'Alpha', 'Scout', { notes: `first line\n${'x'.repeat(300)}` })] };
    const line = buildScoutingPost({ guild }).embeds[1].fields[0].value;
    assert.ok(!line.includes('\n'), 'one line per player');
    assert.ok(line.endsWith('…'));
    assert.ok(line.length < 160);
  });

  test('the event line uses Discord timestamps and leads Interests; names are escaped', () => {
    const startsAt = '2026-11-07T01:00:00.000Z';
    const unix = Date.parse(startsAt) / 1000;
    const guild = { ...GUILD, players: [player('p1', 'x_Slayer_x', 'Scout')] };
    const { embeds } = buildScoutingPost({ guild, event: { title: 'Guild War', startsAt } });
    assert.equal(embeds[0].description.split('\n')[0], `**Guild War** · <t:${unix}:F> · <t:${unix}:R>`);
    assert.match(embeds[1].fields[0].value, /\*\*x\\_Slayer\\_x\*\*/);
  });

  test("the officer's note is the message text; none means none", () => {
    assert.equal(buildScoutingPost({ guild: GUILD, note: '  Healers on the left  ' }).content, 'Healers on the left');
    assert.equal(buildScoutingPost({ guild: GUILD }).content, undefined);
  });

  test('links the Feuds page from the header only when given an absolute URL', () => {
    assert.equal(buildScoutingPost({ guild: GUILD }).embeds[0].author.url, undefined);
    const [embed] = buildScoutingPost({ guild: GUILD, pageUrl: 'https://x.test/war-record/feuds/g1' }).embeds;
    assert.equal(embed.author.url, 'https://x.test/war-record/feuds/g1');
  });

  test('stays inside Discord’s limits with a huge roster and long notes', () => {
    const classes = ['Steelheart', 'Oracle', 'Scout', 'Enigma', 'Predator', 'Gladiator', 'Ravager', 'Templar'];
    const players = Array.from({ length: 300 }, (_, i) => player(`p${i}`, `Player${i}`, classes[i % classes.length], {
      notes: 'y'.repeat(100), meta_items: [META[i % 3], META[(i + 1) % 3]], caller: i % 10 === 0,
    }));
    const { embeds } = buildScoutingPost({ guild: { ...GUILD, notes: 'n'.repeat(5000), players }, metaItems: META });
    embeds.forEach((e) => {
      assert.ok((e.description || '').length <= 4096);
      assert.ok(e.fields.length <= 25);
      e.fields.forEach((f) => assert.ok(f.value.length <= 1024, `${f.name} is ${f.value.length}`));
    });
    const total = embedChars(embeds);
    assert.ok(total <= 6000, `the message's embeds are ${total} characters`);
    assert.match(embeds[1].fields[0].value, /…and \d+ more$/);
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
      feud_players: [{ id: '00000000-0000-4000-8000-0000000000a1', guild_id: G1, name: 'Alpha', class: 'Scout', notes: '', priority: true, meta_items: ['Gravity'] }],
      feud_choices: [{ id: '00000000-0000-4000-8000-0000000000c1', kind: 'meta_item', name: 'Gravity', position: 0 }],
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
    const [interests, feuds, notes] = posted[0].payload.embeds;
    assert.equal(interests.author.name, '🔭 Scouting: Iron Vow');
    assert.match(interests.description, /^\*\*Guild War\*\* · <t:\d+:F>/);
    assert.deepEqual(feuds.fields, [{ name: 'Sprayers (1)', value: '**Alpha**' }]);
    assert.equal(notes.description, 'Heavy ranged.');
    assert.deepEqual(notes.fields, [{ name: 'Gravity (1)', value: '**Alpha** · Scout' }], 'the Meta Item list is read for the post');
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
