// backend/test/vods.test.js — who owes a VOD, the three ways one comes in,
// and when the bot DMs about it (backend/vods.js, migrations/27_vods.sql).
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  createVods, createVodsRouter, categoryOf, cleanUrl, hostLabel, CATEGORY_PATTERNS, DM_GRACE_MS,
} = require('../vods');
const { permissionForPath } = require('../permissions');

const HOUR = 60 * 60 * 1000;

// ── A small in-memory supabase-js ───────────────────────────────────────────
// Enough of the query builder for vods.js, keeping the two keys the migration
// relies on: one vod_nights row per night, one submission per member per night.
const KEYS = {
  vod_nights: (r) => String(r.event_id),
  vod_submissions: (r) => `${r.event_id}|${r.discord_id}`,
  vod_settings: (r) => String(r.id),
};

function fakeDb(seed = {}, { missing = [] } = {}) {
  const tables = {
    events: [], event_attendance: [], event_schedule: [],
    vod_settings: [{ id: 1, categories: ['war'], due_hours: 48, remind_hours: 6, dm_after: true }],
    vod_nights: [], vod_submissions: [],
    ...structuredClone(seed),
  };
  missing.forEach((t) => delete tables[t]);

  return {
    tables,
    from(name) {
      let op = 'select';
      let payload = null;
      let returning = false;
      let columns = null;
      let range = null;
      const filters = [];
      const pick = (rows) => rows.map((r) => (columns ? Object.fromEntries(columns.map((c) => [c, r[c] ?? null])) : { ...r }));
      const run = () => {
        if (!tables[name]) return { data: null, error: { code: '42P01', message: `relation "${name}" does not exist` } };
        const hit = (r) => filters.every((f) => f(r));
        if (op === 'insert') {
          const rows = (Array.isArray(payload) ? payload : [payload]).map((p) => ({ ...p }));
          const key = KEYS[name];
          if (key) {
            const seen = new Set(tables[name].map(key));
            if (rows.some((r) => seen.has(key(r)))) return { data: null, error: { code: '23505', message: 'duplicate key' } };
          }
          tables[name].push(...rows);
          return { data: returning ? pick(rows) : null, error: null };
        }
        if (op === 'update') {
          const targets = tables[name].filter(hit);
          targets.forEach((r) => Object.assign(r, payload));
          return { data: returning ? pick(targets) : null, error: null };
        }
        let rows = tables[name].filter(hit);
        if (range) rows = rows.slice(range[0], range[1] + 1);
        return { data: pick(rows), error: null };
      };
      const q = {
        select(cols) {
          returning = true;
          if (cols && cols !== '*') columns = cols.split(',').map((c) => c.trim());
          return q;
        },
        insert(p) { op = 'insert'; payload = p; return q; },
        update(p) { op = 'update'; payload = p; return q; },
        eq(col, v) { filters.push((r) => String(r[col]) === String(v)); return q; },
        is(col, v) { filters.push((r) => (r[col] ?? null) === v); return q; },
        in(col, list) { const set = new Set(list.map(String)); filters.push((r) => set.has(String(r[col]))); return q; },
        gte(col, v) { filters.push((r) => r[col] != null && String(r[col]) >= String(v)); return q; },
        order() { return q; },
        range(a, b) { range = [a, b]; return q; },
        maybeSingle() {
          const out = run();
          return Promise.resolve(out.error ? out : { data: (out.data || [])[0] || null, error: null });
        },
        // A real thenable, as supabase-js's builder is: `.then(fn)` hands
        // back fn's result, so `query.then(must)` works inside Promise.all.
        then(resolve, reject) {
          return Promise.resolve().then(run).then(resolve, reject);
        },
      };
      return q;
    },
  };
}

// ── The world the tests run in ──────────────────────────────────────────────
// War on Sunday the 29th, attendance taken at 9:30 PM UTC; three people
// counted; Vesper on LOA. A Boonstone the night before, which needs nothing.
const WAR = '11111111-1111-4111-8111-111111111111';
const BOON = '22222222-2222-4222-8222-222222222222';
const TAKEN = Date.parse('2026-11-29T21:30:00Z');

function world(overrides = {}) {
  return fakeDb({
    events: [
      { id: WAR, title: 'War vs Iron Vow', event_date: '2026-11-29', event_schedule_id: null, created_at: new Date(TAKEN).toISOString() },
      { id: BOON, title: 'Boonstone', event_date: '2026-11-28', event_schedule_id: null, created_at: '2026-11-28T22:00:00Z' },
    ],
    event_attendance: [
      { id: 'a1', event_id: WAR, discord_id: 'ravager', display_name: 'Ravager' },
      { id: 'a2', event_id: WAR, discord_id: 'lumen', display_name: 'Lumen' },
      { id: 'a3', event_id: WAR, discord_id: 'vesper', display_name: 'Vesper' },
      { id: 'a4', event_id: BOON, discord_id: 'ravager', display_name: 'Ravager' },
    ],
    ...overrides,
  });
}

const loaOn = (who) => ({ unavailableAcross: async (occ) => new Map(occ.map((o) => [o.key, new Set(o.key === WAR ? who : [])])) });

function make(db, { at = TAKEN + HOUR, loa = loaOn(['vesper']) } = {}) {
  const clock = { at };
  const vods = createVods(db, { loa, now: () => clock.at });
  return { vods, clock };
}

describe('event types', () => {
  let frontend;
  before(async () => {
    const file = path.join(__dirname, '..', '..', 'frontend', 'src', 'eventCategories.js');
    frontend = await import(pathToFileURL(file).href);
  });

  test('mirror the calendar: same keys and patterns, in the same order', () => {
    assert.deepEqual(
      CATEGORY_PATTERNS.map(([k, re]) => [k, re.source, re.flags]),
      frontend.CATEGORIES.map((c) => [c.key, c.match.source, c.match.flags]),
    );
  });

  test('read off the title the way the calendar does, and a picked type wins', () => {
    for (const title of ['War vs Iron Vow', 'War Games', 'In-House Wargame', 'Siege: Stonegard', 'Arch Boss', 'Movie night']) {
      assert.equal(categoryOf(title), frontend.categoryOf(title).key, title);
    }
    assert.equal(categoryOf('Movie night', 'siege'), 'siege');
    assert.equal(categoryOf('War', 'not_a_key'), 'war');
  });
});

describe('links', () => {
  test('web links only, kept whole', () => {
    assert.equal(cleanUrl('  https://youtu.be/abc  '), 'https://youtu.be/abc');
    assert.throws(() => cleanUrl(''), /Paste a link/);
    assert.throws(() => cleanUrl('javascript:alert(1)'), (e) => e.status === 400);
    assert.throws(() => cleanUrl('not a link'), (e) => e.status === 400);
    assert.throws(() => cleanUrl(`https://x.com/${'a'.repeat(600)}`), /too long/);
  });

  test('named by site', () => {
    assert.equal(hostLabel('https://www.youtube.com/watch?v=1'), 'YouTube');
    assert.equal(hostLabel('https://youtu.be/1'), 'YouTube');
    assert.equal(hostLabel('https://medal.tv/games/x'), 'Medal');
    assert.equal(hostLabel('https://m.twitch.tv/videos/1'), 'Twitch');
    assert.equal(hostLabel('https://example.org/v.mp4'), 'example.org');
  });
});

describe('who owes one', () => {
  test('the event-type rule decides, and a night switch beats it either way', async () => {
    const db = world();
    const { vods } = make(db);
    let { nights } = await vods.listNights({ days: 3650 });
    assert.deepEqual(nights.map((n) => [n.title, n.required]), [['War vs Iron Vow', true], ['Boonstone', false]]);

    await vods.setRequired(BOON, true, { id: 'o', username: 'Officer' });
    await vods.setRequired(WAR, false, { id: 'o', username: 'Officer' });
    ({ nights } = await vods.listNights({ days: 3650 }));
    assert.deepEqual(nights.map((n) => [n.required, n.override, n.rule_required]), [[false, false, true], [true, true, false]]);

    // null goes back to the rule.
    await vods.setRequired(WAR, null, { id: 'o' });
    ({ nights } = await vods.listNights({ days: 3650 }));
    assert.equal(nights[0].required, true);
    await assert.rejects(vods.setRequired(WAR, 'yes', { id: 'o' }), (e) => e.status === 400);
  });

  test('everyone counted, LOA excused, due 48 hours after attendance', async () => {
    const { vods } = make(world());
    const { night, members } = await vods.review(WAR);
    assert.equal(night.due_at, new Date(TAKEN + 48 * HOUR).toISOString());
    assert.deepEqual(members.map((m) => [m.discord_id, m.status]), [['lumen', 'owed'], ['ravager', 'owed'], ['vesper', 'excused']]);
    assert.deepEqual(night.counts, { attendees: 3, sent: 0, late: 0, owed: 2, missing: 0, excused: 1 });
  });

  test('an unreadable LOA excuses nobody, and says so', async () => {
    const { vods } = make(world(), { loa: { unavailableAcross: async () => { throw new Error('down'); } } });
    const out = await vods.review(WAR);
    assert.equal(out.loa_checked, false);
    assert.equal(out.members.find((m) => m.discord_id === 'vesper').status, 'owed');
  });

  test('past the deadline, owed becomes missing', async () => {
    const { vods } = make(world(), { at: TAKEN + 49 * HOUR });
    const { members } = await vods.review(WAR);
    assert.equal(members[0].status, 'missing');
  });
});

describe('sending a VOD', () => {
  test('saved once per member per night; changing the link keeps the first send', async () => {
    const db = world();
    const { vods, clock } = make(db);
    const first = await vods.submit({ eventId: WAR, discordId: 'ravager', url: 'https://youtu.be/one', via: 'dm' });
    assert.deepEqual([first.status, first.changed, first.host], ['sent', false, 'YouTube']);

    clock.at = TAKEN + 50 * HOUR; // past the deadline
    const again = await vods.submit({ eventId: WAR, discordId: 'ravager', url: 'https://medal.tv/two', via: 'command' });
    assert.deepEqual([again.status, again.changed], ['sent', true]);
    assert.equal(db.tables.vod_submissions.length, 1);
    assert.equal(db.tables.vod_submissions[0].url, 'https://medal.tv/two');
    assert.equal(db.tables.vod_submissions[0].via, 'command');
    assert.equal(db.tables.vod_submissions[0].submitted_at, new Date(TAKEN + HOUR).toISOString());
  });

  test('after the deadline it is taken, and late', async () => {
    const { vods } = make(world(), { at: TAKEN + 49 * HOUR });
    const out = await vods.submit({ eventId: WAR, discordId: 'lumen', url: 'https://twitch.tv/v/1', via: 'site' });
    assert.equal(out.status, 'late');
    const { members } = await vods.review(WAR);
    assert.equal(members.find((m) => m.discord_id === 'lumen').status, 'late');
  });

  test("refused for a night that doesn't need one, or from someone it didn't count", async () => {
    const { vods } = make(world());
    await assert.rejects(vods.submit({ eventId: BOON, discordId: 'ravager', url: 'https://youtu.be/x' }), (e) => e.status === 400 && /doesn't need a VOD/.test(e.message));
    await assert.rejects(vods.submit({ eventId: WAR, discordId: 'stranger', url: 'https://youtu.be/x' }), (e) => e.status === 403);
    await assert.rejects(vods.submit({ eventId: 'nope', discordId: 'ravager', url: 'https://youtu.be/x' }), (e) => e.status === 404);
    await assert.rejects(vods.submit({ eventId: WAR, discordId: 'ravager', url: 'https://youtu.be/x', via: 'carrier pigeon' }), (e) => e.status === 400);
  });

  test("a member's list is only their own, open ones first", async () => {
    const db = world();
    const { vods } = make(db);
    await vods.setRequired(BOON, true, { id: 'o' });
    await vods.submit({ eventId: BOON, discordId: 'ravager', url: 'https://youtu.be/b' });
    await vods.submit({ eventId: WAR, discordId: 'lumen', url: 'https://youtu.be/l' });
    const mine = await vods.listForMember('ravager', { days: 3650 });
    assert.deepEqual(mine.map((r) => [r.title, r.status, r.url]), [
      ['War vs Iron Vow', 'owed', null],
      ['Boonstone', 'sent', 'https://youtu.be/b'],
    ]);
  });

  test("the member route always files as the session's own member", async () => {
    const db = world();
    const { vods } = make(db);
    const router = createVodsRouter(vods);
    const layer = router.stack.find((l) => l.route?.path === '/mine' && l.route.methods.post);
    const handler = layer.route.stack[0].handle;
    let body = null;
    const res = { status() { return res; }, json(b) { body = b; return res; } };
    await handler({ user: { id: 'lumen', username: 'Lumen' }, body: { event_id: WAR, url: 'https://youtu.be/x', discord_id: 'ravager' } }, res);
    assert.equal(body.status, 'sent');
    assert.deepEqual(db.tables.vod_submissions.map((s) => [s.discord_id, s.via]), [['lumen', 'site']]);
  });

  test('a missing table reads as "needs migration 27"', async () => {
    const db = world();
    ['vod_settings', 'vod_nights', 'vod_submissions'].forEach((t) => delete db.tables[t]);
    const router = createVodsRouter(createVods(db, { now: () => TAKEN }));
    const handler = router.stack.find((l) => l.route?.path === '/mine' && l.route.methods.get).route.stack[0].handle;
    let status = 200;
    let body = null;
    const res = { status(s) { status = s; return res; }, json(b) { body = b; return res; } };
    await handler({ user: { id: 'ravager' } }, res);
    assert.equal(status, 503);
    assert.match(body.error, /migration 27/);
  });
});

describe('deadlines and settings', () => {
  test('extending moves the deadline from where it was and re-arms the reminder', async () => {
    const db = world();
    const { vods } = make(db);
    db.tables.vod_nights.push({ event_id: WAR, reminder_sent_at: '2026-12-01T16:00:00Z' });
    const night = await vods.extendDeadline(WAR, 24, { id: 'o', username: 'Officer' });
    assert.equal(night.due_at, new Date(TAKEN + 72 * HOUR).toISOString());
    assert.equal(night.deadline_moved, true);
    assert.equal(night.reminder_sent_at, null);
    await assert.rejects(vods.extendDeadline(WAR, 0, { id: 'o' }), (e) => e.status === 400);
  });

  test('settings are checked before they are saved', async () => {
    const { vods } = make(world());
    const saved = await vods.saveSettings({ categories: ['siege', 'war', 'nonsense', 'war'], due_hours: 24, remind_hours: 3 }, { id: 'o', username: 'Officer' });
    assert.deepEqual(saved.categories, ['siege', 'war']);
    assert.equal(saved.due_hours, 24);
    await assert.rejects(vods.saveSettings({ remind_hours: 24 }), /before the deadline/);
    await assert.rejects(vods.saveSettings({ due_hours: 0 }), (e) => e.status === 400);
    await assert.rejects(vods.saveSettings({ categories: 'war' }), (e) => e.status === 400);
  });
});

describe('when the bot DMs', () => {
  test('nothing inside the grace period, then once after the night', async () => {
    const db = world();
    const { vods, clock } = make(db, { at: TAKEN + 10 * 60 * 1000 });
    assert.deepEqual(await vods.pendingDms(), []);

    clock.at = TAKEN + DM_GRACE_MS;
    const due = await vods.pendingDms();
    assert.deepEqual(due.map((d) => [d.night.id, d.kind, d.alsoReminder]), [[WAR, 'after', false]]);

    assert.equal(await vods.claimDm(WAR, 'after'), true);
    assert.equal(await vods.claimDm(WAR, 'after'), false, 'a second claim loses');
    assert.deepEqual(await vods.pendingDms(), []);
  });

  test('the reminder comes inside its window, and never after the deadline', async () => {
    const db = world();
    db.tables.vod_nights.push({ event_id: WAR, dm_sent_at: new Date(TAKEN + HOUR).toISOString() });
    const { vods, clock } = make(db, { at: TAKEN + 41 * HOUR });
    assert.deepEqual(await vods.pendingDms(), []);

    clock.at = TAKEN + 42 * HOUR;
    assert.deepEqual((await vods.pendingDms()).map((d) => d.kind), ['reminder']);

    clock.at = TAKEN + 48 * HOUR;
    assert.deepEqual(await vods.pendingDms(), []);
  });

  test("a first DM already inside the reminder window counts as both", async () => {
    const db = world({ vod_settings: [{ id: 1, categories: ['war'], due_hours: 4, remind_hours: 3, dm_after: true }] });
    const { vods } = make(db, { at: TAKEN + 2 * HOUR });
    const [pending] = await vods.pendingDms();
    assert.deepEqual([pending.kind, pending.alsoReminder], ['after', true]);
    await vods.claimDm(WAR, 'after', { alsoReminder: true });
    assert.deepEqual(await vods.pendingDms(), []);
  });

  test('with the after-the-night DM off, only the reminder goes', async () => {
    const db = world({ vod_settings: [{ id: 1, categories: ['war'], due_hours: 48, remind_hours: 6, dm_after: false }] });
    const { vods, clock } = make(db, { at: TAKEN + 2 * HOUR });
    assert.deepEqual(await vods.pendingDms(), []);
    clock.at = TAKEN + 43 * HOUR;
    assert.deepEqual((await vods.pendingDms()).map((d) => d.kind), ['reminder']);
  });

  test('before migration 27 the sweep finds nothing rather than failing every minute', async () => {
    const db = world();
    delete db.tables.vod_settings;
    const { vods } = make(db);
    assert.deepEqual(await vods.pendingDms(), []);
  });

  test('DMs go to who still owes one, or the one member asked for', async () => {
    const db = world();
    const { vods } = make(db);
    await vods.submit({ eventId: WAR, discordId: 'lumen', url: 'https://youtu.be/l' });
    assert.deepEqual((await vods.owedBy(WAR)).members.map((m) => m.discord_id), ['ravager']);
    assert.deepEqual((await vods.owedBy(WAR, { onlyIds: ['lumen'] })).members, []);
  });
});

describe('access and the bot', () => {
  test("officers' routes need the attendance capability", () => {
    assert.equal(permissionForPath('/vods'), 'attendance');
    assert.equal(permissionForPath('/vods/nights/abc/remind'), 'attendance');
  });

  test('the DM names the night, its deadline and how to send', () => {
    const { vodDm, vodButtons, vodModal, vodSavedReply } = require('../discordGateway').__test;
    const night = { id: WAR, title: 'War *vs* Iron Vow', event_date: '2026-11-29', due_at: new Date(TAKEN + 48 * HOUR).toISOString() };
    const due = Math.floor((TAKEN + 48 * HOUR) / 1000);

    const after = vodDm(night, 'after', TAKEN + HOUR);
    assert.match(after, /War \\\*vs\\\* Iron Vow/);
    assert.match(after, new RegExp(`<t:${due}:R>`));
    assert.match(after, /Send VOD/);
    assert.match(vodDm(night, 'manual', TAKEN + 49 * HOUR), /marked late/);

    const [row] = vodButtons(WAR).map((r) => r.toJSON());
    assert.equal(row.components[0].custom_id, `vd:send:${WAR}`);
    assert.equal(vodModal(WAR).toJSON().custom_id, `vd:form:${WAR}`);

    assert.match(vodSavedReply({ event_title: 'War', event_date: '2026-11-29', changed: true, status: 'late' }, 'Run /vod again'), /Link changed.*marked late/);
  });
});
