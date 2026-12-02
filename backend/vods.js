// backend/vods.js — VOD submissions: who owes a recording of which night, and
// the links they've sent.
//
// ── WHO OWES ONE ────────────────────────────────────────────────────────────
// A logged night (an `events` row) needs VODs when officers say so: by its
// event type (vod_settings.categories, keys from frontend/src/eventCategories.js)
// or by a switch on that one night (vod_nights.required, which wins either
// way). Everyone the night's attendance counted owes one, read live from
// event_attendance, except members an LOA covered for that night.
//
// ── WHEN IT'S DUE ───────────────────────────────────────────────────────────
// due_hours after attendance was taken (events.created_at), unless officers
// moved that night's deadline (vod_nights.due_at). A VOD sent after the
// deadline is still taken, and reads as late. "Late" is measured on the first
// send: changing the link afterwards doesn't make it late.
//
// ── THREE WAYS IN, ONE RECORD ───────────────────────────────────────────────
// The My VODs page, the Send VOD button in the bot's DM and /vod all call
// submit(), so the rules can't drift apart between them. Each row remembers
// which way it came in, for the officers' review.
//
// Nothing is uploaded. The video stays wherever the member put it and this
// keeps the link — http(s) only, so a link can never run script on the page
// that shows it.
const express = require('express');
const { fetchAll } = require('./pagedRead');

// Mirrors CATEGORIES in frontend/src/eventCategories.js: the same keys and
// patterns, in the same order, because the first match wins. vods.test.js
// holds the two in step.
const CATEGORY_PATTERNS = [
  ['in_house', /in[\s-]*house/i],
  ['world_dungeon', /dungeon/i],
  ['world_boss', /world\s*boss|field\s*boss/i],
  ['arch_boss', /arch\s*boss/i],
  ['boonstone', /boonstone/i],
  ['riftstone', /riftstone/i],
  ['war_games', /war\s*games?|wargame/i],
  ['siege', /siege/i],
  ['war', /\bwar\b/i],
  ['guild_contract', /contract/i],
  ['raid', /raid/i],
  ['tax_delivery', /tax/i],
  ['lawless_wilds', /lawless/i],
  ['world_event', /world\s*event/i],
];
const OTHER = 'other';
const CATEGORY_KEYS = new Set([...CATEGORY_PATTERNS.map(([k]) => k), OTHER]);

// The type a night was given on the schedule wins; otherwise it's read off the
// title, as the calendar does.
function categoryOf(title, key = null) {
  if (key && CATEGORY_KEYS.has(key)) return key;
  const t = String(title || '');
  return (CATEGORY_PATTERNS.find(([, re]) => re.test(t)) || [OTHER])[0];
}

const NEEDS_MIGRATION = 'VODs need migration 27 to be run first.';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// How far back the pages look, and how old a night can be and still take a VOD.
const WINDOW_DAYS = 30;
// The first DM waits this long after attendance is taken, so an officer can
// switch a night off before anyone is pinged about it.
const DM_GRACE_MS = 30 * 60 * 1000;
// Nights the sweep looks at. A deadline is at most 14 days out (due_hours caps
// at 336), so nothing older can still be owed a DM.
const SWEEP_DAYS = 15;
const MAX_URL = 500;
const MAX_EXTEND_HOURS = 168;

const DEFAULTS = Object.freeze({ categories: [], due_hours: 48, remind_hours: 6, dm_after: true });
const VIA = new Set(['site', 'dm', 'command']);
const STATUS_ORDER = { missing: 0, owed: 1, late: 2, sent: 3, excused: 4 };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// Postgres's "no such table", or PostgREST's word for the same thing.
const isMissingTable = (err) => Boolean(err) && (err.code === '42P01' || err.code === 'PGRST205');
const isUniqueViolation = (err) => Boolean(err) && err.code === '23505';

function who(user) {
  return {
    id: user?.id != null ? String(user.id) : null,
    name: String(user?.username || user?.name || '').trim().slice(0, 80) || null,
  };
}

// A pasted link, or a 400 that says what's wrong with it.
function cleanUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw httpError(400, 'Paste a link to your VOD.');
  let u;
  try {
    u = new URL(s);
  } catch {
    throw httpError(400, "That doesn't look like a link. Paste the whole address, starting with https://");
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw httpError(400, 'Only web links (https://…) can be sent as a VOD.');
  }
  if (!u.hostname.includes('.')) throw httpError(400, "That doesn't look like a link to a video site.");
  const out = u.toString();
  if (out.length > MAX_URL) throw httpError(400, `That link is too long (${MAX_URL} characters at most).`);
  return out;
}

const HOSTS = [
  [/(^|\.)youtube\.com$|^youtu\.be$/, 'YouTube'],
  [/(^|\.)medal\.tv$/, 'Medal'],
  [/(^|\.)twitch\.tv$/, 'Twitch'],
  [/(^|\.)kick\.com$/, 'Kick'],
  [/(^|\.)streamable\.com$/, 'Streamable'],
  [/(^|\.)drive\.google\.com$/, 'Google Drive'],
  [/(^|\.)dropbox\.com$/, 'Dropbox'],
  [/(^|\.)outplayed\.tv$/, 'Outplayed'],
];

// "YouTube", "Medal", or the bare host for anything else.
function hostLabel(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^(www|m)\./, '');
  } catch {
    return null;
  }
  const known = HOSTS.find(([re]) => re.test(host));
  return known ? known[1] : host;
}

function cleanSettings(row) {
  const r = row || {};
  const int = (v, d) => (Number.isInteger(v) ? v : d);
  return {
    categories: Array.isArray(r.categories) ? r.categories.filter((k) => CATEGORY_KEYS.has(k)) : [...DEFAULTS.categories],
    due_hours: int(r.due_hours, DEFAULTS.due_hours),
    remind_hours: int(r.remind_hours, DEFAULTS.remind_hours),
    dm_after: typeof r.dm_after === 'boolean' ? r.dm_after : DEFAULTS.dm_after,
    updated_by_name: r.updated_by_name || null,
    updated_at: r.updated_at || null,
  };
}

function createVods(supabase, { identities = null, loa = null, now = () => Date.now() } = {}) {
  const must = ({ data, error }) => {
    if (error) throw error;
    return data;
  };

  async function getSettings() {
    return cleanSettings(must(await supabase.from('vod_settings')
      .select('categories, due_hours, remind_hours, dm_after, updated_by_name, updated_at')
      .eq('id', 1).maybeSingle()));
  }

  async function saveSettings(body, user) {
    const b = body || {};
    const current = await getSettings();
    const next = { ...current };

    if (b.categories !== undefined) {
      if (!Array.isArray(b.categories)) throw httpError(400, 'Event types must be a list.');
      next.categories = [...new Set(b.categories.map(String))].filter((k) => CATEGORY_KEYS.has(k));
    }
    if (b.due_hours !== undefined) {
      const n = Number(b.due_hours);
      if (!Number.isInteger(n) || n < 1 || n > 336) throw httpError(400, 'The deadline has to be between 1 hour and 14 days after the night.');
      next.due_hours = n;
    }
    if (b.remind_hours !== undefined) {
      const n = Number(b.remind_hours);
      if (!Number.isInteger(n) || n < 0 || n > 168) throw httpError(400, 'The reminder has to be between 0 and 168 hours before the deadline.');
      next.remind_hours = n;
    }
    if (b.dm_after !== undefined) next.dm_after = Boolean(b.dm_after);
    if (next.remind_hours >= next.due_hours) {
      throw httpError(400, 'The reminder has to come before the deadline: make it fewer hours than the deadline.');
    }

    const actor = who(user);
    const row = {
      id: 1,
      categories: next.categories,
      due_hours: next.due_hours,
      remind_hours: next.remind_hours,
      dm_after: next.dm_after,
      updated_by: actor.id,
      updated_by_name: actor.name,
      updated_at: new Date(now()).toISOString(),
    };
    const updated = must(await supabase.from('vod_settings').update(row).eq('id', 1).select('id'));
    if (!updated || !updated.length) must(await supabase.from('vod_settings').insert(row));
    return cleanSettings(row);
  }

  // Logged nights with what VODs need to know about each: its type, whether
  // VODs are required and why, and its deadline. Either the nights since a
  // date, or the given ids.
  async function loadNights({ since = null, ids = null, createdSince = null } = {}) {
    let q = supabase.from('events').select('id, title, event_date, event_schedule_id, created_at');
    if (ids) q = q.in('id', ids);
    if (since) q = q.gte('event_date', since);
    if (createdSince) q = q.gte('created_at', createdSince);
    const events = must(await q.order('event_date', { ascending: false })) || [];
    if (!events.length) return { settings: await getSettings(), nights: [] };

    const eventIds = events.map((e) => e.id);
    const scheduleIds = [...new Set(events.map((e) => e.event_schedule_id).filter(Boolean))];
    const [settings, overrides, schedule] = await Promise.all([
      getSettings(),
      supabase.from('vod_nights').select('*').in('event_id', eventIds).then(must),
      scheduleIds.length
        ? supabase.from('event_schedule').select('id, category').in('id', scheduleIds).then(must)
        : Promise.resolve([]),
    ]);
    const catBySchedule = new Map((schedule || []).map((s) => [String(s.id), s.category || null]));
    const byEvent = new Map((overrides || []).map((n) => [String(n.event_id), n]));

    const nights = events.map((e) => {
      const n = byEvent.get(String(e.id)) || null;
      const category = categoryOf(e.title, e.event_schedule_id ? catBySchedule.get(String(e.event_schedule_id)) : null);
      const ruleRequired = settings.categories.includes(category);
      const override = typeof n?.required === 'boolean' ? n.required : null;
      const due = n?.due_at ? Date.parse(n.due_at) : Date.parse(e.created_at) + settings.due_hours * HOUR;
      return {
        id: e.id,
        title: e.title,
        event_date: e.event_date,
        event_schedule_id: e.event_schedule_id || null,
        created_at: e.created_at,
        category,
        rule_required: ruleRequired,
        override,
        required: override ?? ruleRequired,
        due_at: new Date(due).toISOString(),
        deadline_moved: Boolean(n?.due_at),
        dm_sent_at: n?.dm_sent_at || null,
        reminder_sent_at: n?.reminder_sent_at || null,
      };
    });
    return { settings, nights };
  }

  async function loadNight(eventId) {
    if (!eventId || !UUID_RE.test(String(eventId))) throw httpError(404, 'That night no longer exists.');
    const { settings, nights } = await loadNights({ ids: [eventId] });
    if (!nights.length) throw httpError(404, 'That night no longer exists.');
    return { settings, night: nights[0] };
  }

  // Who was counted at each night, every VOD sent for them, and who an LOA
  // covered. LOA is best-effort: if it can't be read, nobody is excused and
  // `loaChecked` says so, rather than the page failing.
  async function loadPeople(nights, { discordId = null } = {}) {
    const ids = nights.map((n) => n.id);
    if (!ids.length) return { attendance: [], submissions: [], excused: new Map(), loaChecked: true };
    const att = (build) => (discordId ? build().eq('discord_id', String(discordId)) : build());
    const [attendance, submissions] = await Promise.all([
      fetchAll(() => att(() => supabase.from('event_attendance')
        .select('event_id, discord_id, display_name').in('event_id', ids)).order('id'), { label: 'event_attendance' }),
      fetchAll(() => att(() => supabase.from('vod_submissions')
        .select('event_id, discord_id, display_name, url, via, submitted_at, updated_at').in('event_id', ids))
        .order('event_id').order('discord_id'), { label: 'vod_submissions' }),
    ]);
    let excused = new Map();
    let loaChecked = true;
    if (loa && nights.some((n) => n.required)) {
      try {
        excused = await loa.unavailableAcross(nights.filter((n) => n.required).map((n) => ({
          key: String(n.id), date: n.event_date, eventScheduleId: n.event_schedule_id,
        })));
      } catch (err) {
        console.error('vods: LOA lookup failed, nobody excused:', err.message);
        loaChecked = false;
      }
    }
    return { attendance, submissions, excused, loaChecked };
  }

  function statusFor(night, sub, isExcused, at) {
    if (sub) return Date.parse(sub.submitted_at) > Date.parse(night.due_at) ? 'late' : 'sent';
    if (isExcused) return 'excused';
    return at > Date.parse(night.due_at) ? 'missing' : 'owed';
  }

  function counts(rows) {
    const c = { attendees: rows.length, sent: 0, late: 0, owed: 0, missing: 0, excused: 0 };
    rows.forEach((r) => { c[r.status] += 1; });
    return c;
  }

  // Every member counted at each night, with where their VOD stands.
  async function membersByNight(nights, opts = {}) {
    const { attendance, submissions, excused, loaChecked } = await loadPeople(nights, opts);
    const ids = identities ? await identities.load() : null;
    const subs = new Map(submissions.map((s) => [`${s.event_id}|${s.discord_id}`, s]));
    const at = now();
    const out = new Map(nights.map((n) => [String(n.id), []]));
    attendance.forEach((a) => {
      const night = nights.find((n) => String(n.id) === String(a.event_id));
      if (!night) return;
      const sub = subs.get(`${a.event_id}|${a.discord_id}`) || null;
      const isExcused = Boolean(excused.get(String(night.id))?.has(String(a.discord_id)));
      out.get(String(night.id)).push({
        discord_id: String(a.discord_id),
        display_name: (ids ? ids.displayNameFor(String(a.discord_id), a.display_name) : a.display_name) || 'Member',
        status: statusFor(night, sub, isExcused, at),
        url: sub?.url || null,
        host: sub ? hostLabel(sub.url) : null,
        via: sub?.via || null,
        submitted_at: sub?.submitted_at || null,
        updated_at: sub?.updated_at || null,
      });
    });
    return { byNight: out, loaChecked };
  }

  const sortMembers = (rows) => rows.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
    || a.display_name.localeCompare(b.display_name, undefined, { sensitivity: 'base' }));

  const sinceDate = (days) => new Date(now() - (days - 1) * DAY).toISOString().slice(0, 10);

  // Upsert by hand: update the row if there is one, else insert it. A row
  // inserted by someone else between the two is updated on a second try.
  async function patchNight(eventId, fields) {
    const updated = must(await supabase.from('vod_nights').update(fields).eq('event_id', eventId).select('event_id'));
    if (updated && updated.length) return;
    const { error } = await supabase.from('vod_nights').insert({ event_id: eventId, ...fields });
    if (!error) return;
    if (!isUniqueViolation(error)) throw error;
    must(await supabase.from('vod_nights').update(fields).eq('event_id', eventId));
  }

  return {
    getSettings,
    saveSettings,

    // The officers' list: recent nights, whether each needs VODs, and how
    // many have come in.
    async listNights({ days = WINDOW_DAYS } = {}) {
      const { settings, nights } = await loadNights({ since: sinceDate(days) });
      const { byNight, loaChecked } = await membersByNight(nights);
      return {
        settings,
        loa_checked: loaChecked,
        nights: nights.map((n) => ({ ...n, counts: counts(byNight.get(String(n.id)) || []) })),
      };
    },

    // One night in full, for the officers' review.
    async review(eventId) {
      const { settings, night } = await loadNight(eventId);
      const { byNight, loaChecked } = await membersByNight([night]);
      const members = sortMembers(byNight.get(String(night.id)) || []);
      return { settings, loa_checked: loaChecked, night: { ...night, counts: counts(members) }, members };
    },

    // A member's own: every night they were counted at that needs a VOD, with
    // where theirs stands. Only theirs — other members' links aren't sent.
    async listForMember(discordId, { days = WINDOW_DAYS } = {}) {
      const { nights } = await loadNights({ since: sinceDate(days) });
      const required = nights.filter((n) => n.required);
      const { byNight } = await membersByNight(required, { discordId });
      return required
        .map((n) => {
          const mine = (byNight.get(String(n.id)) || [])[0];
          if (!mine) return null;
          return {
            id: n.id, title: n.title, event_date: n.event_date, category: n.category, due_at: n.due_at,
            status: mine.status, url: mine.url, host: mine.host, via: mine.via,
            submitted_at: mine.submitted_at, updated_at: mine.updated_at,
          };
        })
        .filter(Boolean)
        .sort((a, b) => {
          const open = (r) => (r.status === 'owed' || r.status === 'missing' ? 0 : 1);
          return open(a) - open(b)
            || (open(a) === 0 ? Date.parse(a.due_at) - Date.parse(b.due_at) : String(b.event_date).localeCompare(String(a.event_date)));
        });
    },

    // Who still owes a VOD for a night (not sent, not excused). What the DMs go to.
    async owedBy(eventId, { onlyIds = null } = {}) {
      const { night } = await loadNight(eventId);
      if (!night.required) return { night, members: [] };
      const { byNight } = await membersByNight([night]);
      let members = (byNight.get(String(night.id)) || []).filter((m) => m.status === 'owed' || m.status === 'missing');
      if (onlyIds) {
        const only = new Set(onlyIds.map(String));
        members = members.filter((m) => only.has(m.discord_id));
      }
      return { night, members };
    },

    async submit({ eventId, discordId, displayName = null, url, via = 'site' }) {
      if (!VIA.has(via)) throw httpError(400, 'Unknown way of sending a VOD.');
      const link = cleanUrl(url);
      const { night } = await loadNight(eventId);
      if (!night.required) throw httpError(400, `${night.title} doesn't need a VOD.`);
      if (now() - Date.parse(night.created_at) > (WINDOW_DAYS + 1) * DAY) {
        throw httpError(400, `${night.title} is too long ago to send a VOD for. Give the link to an officer instead.`);
      }

      const counted = must(await supabase.from('event_attendance').select('discord_id')
        .eq('event_id', night.id).eq('discord_id', String(discordId)).maybeSingle());
      if (!counted) {
        throw httpError(403, `You weren't counted at ${night.title}, so there's no VOD to send for it. If you were there, ask for late attendance first.`);
      }

      const ids = identities ? await identities.load() : null;
      const name = String((ids ? ids.displayNameFor(String(discordId), displayName) : displayName) || '').slice(0, 120) || null;
      const stamp = new Date(now()).toISOString();
      const existing = must(await supabase.from('vod_submissions').select('submitted_at')
        .eq('event_id', night.id).eq('discord_id', String(discordId)).maybeSingle());

      let submittedAt = existing?.submitted_at || stamp;
      if (existing) {
        must(await supabase.from('vod_submissions').update({ url: link, via, display_name: name, updated_at: stamp })
          .eq('event_id', night.id).eq('discord_id', String(discordId)));
      } else {
        const { error } = await supabase.from('vod_submissions').insert({
          event_id: night.id, discord_id: String(discordId), display_name: name,
          url: link, via, submitted_at: stamp, updated_at: stamp,
        });
        if (error && !isUniqueViolation(error)) throw error;
        // A double-click raced us in. Theirs is the first send; this one
        // changes the link.
        if (error) {
          must(await supabase.from('vod_submissions').update({ url: link, via, display_name: name, updated_at: stamp })
            .eq('event_id', night.id).eq('discord_id', String(discordId)));
          const row = must(await supabase.from('vod_submissions').select('submitted_at')
            .eq('event_id', night.id).eq('discord_id', String(discordId)).maybeSingle());
          submittedAt = row?.submitted_at || stamp;
        }
      }
      return {
        event_id: night.id,
        event_title: night.title,
        event_date: night.event_date,
        url: link,
        host: hostLabel(link),
        changed: Boolean(existing),
        status: Date.parse(submittedAt) > Date.parse(night.due_at) ? 'late' : 'sent',
      };
    },

    // Officers: true or false sets this night's switch, null goes back to the
    // event-type rule.
    async setRequired(eventId, value, user) {
      if (value !== true && value !== false && value !== null) throw httpError(400, 'Required must be on, off or back to the rule.');
      await loadNight(eventId);
      const actor = who(user);
      await patchNight(eventId, {
        required: value, updated_by: actor.id, updated_by_name: actor.name, updated_at: new Date(now()).toISOString(),
      });
      return (await loadNight(eventId)).night;
    },

    // Officers: push this night's deadline back. The reminder is re-armed so it
    // goes out again before the new deadline.
    async extendDeadline(eventId, hours, user) {
      const h = Number(hours);
      if (!Number.isInteger(h) || h < 1 || h > MAX_EXTEND_HOURS) throw httpError(400, `Extend by 1 to ${MAX_EXTEND_HOURS} hours.`);
      const { night } = await loadNight(eventId);
      const from = Math.max(Date.parse(night.due_at), now());
      const actor = who(user);
      await patchNight(eventId, {
        due_at: new Date(from + h * HOUR).toISOString(),
        reminder_sent_at: null,
        updated_by: actor.id, updated_by_name: actor.name, updated_at: new Date(now()).toISOString(),
      });
      return (await loadNight(eventId)).night;
    },

    // What the sweep should DM now. 'after' is the DM once attendance is
    // taken; 'reminder' the one before the deadline. When the night is already
    // inside the reminder window by the time the first DM goes, that one DM
    // counts as both, so nobody gets two in a row. Nights past their deadline
    // get nothing automatic — officers can still press DM the missing.
    async pendingDms() {
      let loaded;
      try {
        loaded = await loadNights({ createdSince: new Date(now() - SWEEP_DAYS * DAY).toISOString() });
      } catch (err) {
        if (isMissingTable(err)) return [];
        throw err;
      }
      const { settings, nights } = loaded;
      const at = now();
      const out = [];
      nights.forEach((n) => {
        const due = Date.parse(n.due_at);
        if (!n.required || at >= due) return;
        const pastGrace = at >= Date.parse(n.created_at) + DM_GRACE_MS;
        if (!pastGrace) return;
        const inRemind = settings.remind_hours > 0 && !n.reminder_sent_at && at >= due - settings.remind_hours * HOUR;
        if (settings.dm_after && !n.dm_sent_at) out.push({ night: n, kind: 'after', alsoReminder: inRemind });
        else if (inRemind) out.push({ night: n, kind: 'reminder', alsoReminder: false });
      });
      return out;
    },

    // Claim a DM so it goes out once however many sweeps race for it: the
    // UPDATE only matches while the column is still empty. True if this caller
    // won it.
    async claimDm(eventId, kind, { alsoReminder = false } = {}) {
      const col = kind === 'after' ? 'dm_sent_at' : 'reminder_sent_at';
      const stamp = new Date(now()).toISOString();
      const { error: insErr } = await supabase.from('vod_nights').insert({ event_id: eventId });
      if (insErr && !isUniqueViolation(insErr)) throw insErr;
      const fields = { [col]: stamp };
      if (alsoReminder) fields.reminder_sent_at = stamp;
      const won = must(await supabase.from('vod_nights').update(fields)
        .eq('event_id', eventId).is(col, null).select('event_id'));
      return Boolean(won && won.length);
    },

    // /vod's event list: nights this member still owes a VOD for, soonest
    // deadline first, then ones already sent (to change the link).
    async choicesFor(discordId) {
      const rows = await this.listForMember(discordId, { days: WINDOW_DAYS });
      return rows.filter((r) => r.status !== 'excused');
    },
  };
}

// ── ROUTES ─────────────────────────────────────────────────────────────────
// The error a route answers with: the rule's own message and status, "needs
// migration 27" for a missing table, and a plain failure for anything else.
function sendError(res, err, fallback) {
  if (isMissingTable(err)) return res.status(503).json({ error: NEEDS_MIGRATION });
  if (err?.status) return res.status(err.status).json({ error: err.message });
  console.error('vods:', err?.code, err?.message);
  return res.status(500).json({ error: fallback });
}

const routeWith = (vods) => (fallback, fn) => async (req, res) => {
  if (!vods) return res.status(503).json({ error: 'Database not configured.' });
  try {
    await fn(req, res);
  } catch (err) {
    sendError(res, err, fallback);
  }
};

// The member routes, at /api/vods. Always the caller's own: the session's id,
// never one from the body.
function createVodsRouter(vods) {
  const router = express.Router();
  const route = routeWith(vods);

  router.get('/mine', route("Couldn't load your VODs.", async (req, res) => {
    res.json({ nights: await vods.listForMember(req.user.id) });
  }));

  // { event_id, url }
  router.post('/mine', route("Couldn't send that VOD.", async (req, res) => {
    res.json(await vods.submit({
      eventId: req.body?.event_id,
      discordId: req.user.id,
      displayName: req.user.username,
      url: req.body?.url,
      via: 'site',
    }));
  }));

  return router;
}

module.exports = {
  createVods,
  createVodsRouter,
  sendError,
  routeWith,
  isMissingTable,
  categoryOf,
  cleanUrl,
  hostLabel,
  CATEGORY_PATTERNS,
  CATEGORY_KEYS,
  NEEDS_MIGRATION,
  WINDOW_DAYS,
  DM_GRACE_MS,
};
