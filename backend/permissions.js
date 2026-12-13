// backend/permissions.js — named admin capabilities, and which routes need them.
//
// Access used to be one isAdmin boolean covering the whole /api/admin mount, so
// an officer who ran loot council could also delete war records. Capabilities
// are named after the feature groups auditLog.js already uses, since that table
// had effectively categorised every admin route.
//
// Holds its own Supabase client rather than being a createX(supabase) factory
// like loa/attendance: auth.js is a plain module that reads env directly, and
// threading a client through it would mean changing its export shape and every
// import for no behavioural gain.
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const supabase = SUPABASE_URL && SUPABASE_SERVICE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
  : null;

// The full set. Anything not listed here is rejected when granting, so a typo
// in the admin UI can't create a capability that silently matches nothing.
const ALL_PERMISSIONS = [
  { key: 'match', label: 'War Records', hint: 'Upload, edit and delete matches' },
  { key: 'parties', label: 'Parties', hint: 'Roster builder and member roles' },
  { key: 'attendance', label: 'Attendance', hint: 'Voice snapshots, event logs, signups, and posting scouting from a signup' },
  // The officer side of the Feuds page. Players, notes, parties, Caller and
  // the screenshot sync are open to every member (/api/feuds).
  { key: 'feuds', label: 'Feuds', hint: 'Add, rename and remove guilds; edit the dropdown lists; tick Include and Priority; post scouting reports' },
  { key: 'gear', label: 'Gear Levels', hint: 'Guild-wide gear level table' },
  { key: 'names', label: 'Merge Names', hint: 'Reconcile in-game names to players' },
  { key: 'schedule', label: 'Event Schedule', hint: 'Recurring event schedule' },
  // Who voted in a poll is seen on Discord, through the officers-only button
  // on each poll, which checks the officer roles rather than this key. This
  // key does show who answered what in a questionnaire, on its Responses page.
  { key: 'polls', label: 'Polls', hint: 'Create, close and delete polls and questionnaires; see questionnaire responses by name' },
  { key: 'audit', label: 'Audit Log', hint: 'View the admin audit log' },
  { key: 'permissions', label: 'Permissions', hint: 'Grant capabilities to roles and members' },
  // Editing this one can lock people out of the site, which is why the save
  // itself refuses to remove the actor's own officer role rather than relying
  // on this key being granted carefully.
  { key: 'settings', label: 'Guild Settings', hint: 'House identity, Discord channels and role wiring' },
  { key: 'loa.admin', label: 'LOA Officer', hint: "See LOA reasons, cancel others', file on behalf" },
  // Checked inline by the /api/builds routes, which are member routes like
  // /api/shards — there is no admin page, only officer controls on the
  // members' Builds page.
  { key: 'builds', label: 'Builds', hint: "Pick and order key stats, fix values on members' builds" },
  { key: 'loot.awards', label: 'Loot — Awards', hint: 'Award and revoke items, tag builds' },
  { key: 'loot.catalog', label: 'Loot — Catalog', hint: 'Manage loot items and categories' },
  { key: 'loot.currency', label: 'Loot — Lucent & Shards', hint: 'Grant and edit currency' },
  { key: 'loot.requests', label: 'Loot — Requests', hint: 'Log and decide Lucent requests' },
];
const PERMISSION_KEYS = new Set(ALL_PERMISSIONS.map((p) => p.key));

// Route prefix -> capability, same matching rule as auditLog's FEATURE_PREFIXES:
// an exact match or a '/'-bounded prefix, so '/loot' can't swallow '/loot-x'.
// Order doesn't matter except that longer prefixes must win, which the sort
// below guarantees — '/loot/items' has to beat a bare '/loot'.
const ROUTE_PERMISSIONS = [
  { prefix: '/match', permission: 'match' },
  { prefix: '/maps', permission: 'match' },
  { prefix: '/rosters', permission: 'parties' },
  { prefix: '/member-roles', permission: 'parties' },
  // The Members page: current roster, former members, who was in on a night.
  // Who's on the roster is the Parties officer's question, so it takes that
  // key rather than a new one that would start granted to nobody. Not caught
  // by the shared '/members' read — the boundary rule needs a '/' after it.
  { prefix: '/membership', permission: 'parties' },
  { prefix: '/loa/unavailable', permission: 'parties' },
  // Saved War Map plans. Placing the parties is the Parties officer's job, so
  // it takes that key rather than a new one that would start granted to
  // nobody. Not caught by '/maps' (the war record's map list): the boundary
  // rule needs a '/' after the prefix.
  { prefix: '/war-maps', permission: 'parties' },
  { prefix: '/voice-channels', permission: 'attendance' },
  { prefix: '/events', permission: 'attendance' },
  { prefix: '/attendance', permission: 'attendance' },
  // Running signups is the front half of the attendance loop and the same
  // officers do both, so it reuses that capability rather than adding a key
  // nobody has been granted yet.
  { prefix: '/signups', permission: 'attendance' },
  // Except the party builder's feed, which Parties gates on 'parties' — same
  // carve-out as /loa/unavailable above, and for the same reason: a parties
  // officer has to be able to read it. The sort below puts this first.
  { prefix: '/signups/by-occasion', permission: 'parties' },
  // Posting a scouting report: from the Feuds page by whoever runs Feuds, and
  // from a signup by whoever runs signups and set its opponent. Either will
  // do — the post only shows what's on the Feuds page.
  { prefix: '/scouting', permission: ['feuds', 'attendance'] },
  // The Feuds page's officer side: which guilds are on it, the dropdown lists.
  // (Include and Priority are member routes that check 'feuds' themselves.)
  // Players, notes and parties are member routes (/api/feuds).
  { prefix: '/feuds', permission: 'feuds' },
  // Which logged nights need VODs, and reviewing what came in. The same
  // officers take attendance, and who owes a VOD is read off it, so it goes
  // with them rather than a new key that would start out granted to nobody.
  // Sending your own VOD is a member route (/api/vods).
  { prefix: '/vods', permission: 'attendance' },
  // Not covered by '/attendance': the boundary rule requires an exact match or a
  // '/'-separated prefix, so a hyphen doesn't count. That strictness is what
  // stops '/events' swallowing '/event-schedule', and it needs its own rule here.
  { prefix: '/attendance-stats', permission: 'attendance' },
  { prefix: '/gear-ilvl', permission: 'gear' },
  { prefix: '/identities', permission: 'names' },
  { prefix: '/unmapped-names', permission: 'names' },
  { prefix: '/event-schedule', permission: 'schedule' },
  { prefix: '/polls', permission: 'polls' },
  { prefix: '/audit-log', permission: 'audit' },
  { prefix: '/permissions', permission: 'permissions' },
  { prefix: '/settings', permission: 'settings' },
  // Awarding is the exception under /loot; everything else there — categories,
  // items, and the whole questlog import/link family — manages the catalog, so
  // the bare prefix falls to loot.catalog and only /loot/awards is an award.
  { prefix: '/loot/awards', permission: 'loot.awards' },
  // Needs its own rule for the same reason /loot/awards does: without it the
  // bare '/loot' below claims it and a catalog-only officer could read who has
  // been given what. Gated on awards rather than currency because the table is
  // readable without the currency half — the route omits those columns for a
  // caller who doesn't also hold loot.currency, rather than refusing outright.
  { prefix: '/loot/fairness', permission: 'loot.awards' },
  { prefix: '/loot', permission: 'loot.catalog' },
  { prefix: '/currency-awards', permission: 'loot.currency' },
  // The Shards page's Priority tab. Same capability as the per-member shard
  // priorities and weapon ranking on that page — deciding whose shards go out
  // first is one job.
  { prefix: '/shard-priority', permission: 'loot.awards' },
  { prefix: '/lucent-requests', permission: 'loot.requests' },
].sort((a, b) => b.prefix.length - a.prefix.length);

// Read-only endpoints every admin page leans on — the member picker appears on
// Parties, LOA, Lucent & Shards and Lucent Requests. Gating these on one
// capability would stop a loot officer loading the list they need, so they take
// any capability at all instead.
// '/market-potentials' is third-party auction-house data, not guild data — it
// prices requests but reveals nothing about the guild, so any officer can read
// it whichever loot capability they hold.
const ANY_PERMISSION_PATHS = ['/whoami', '/members', '/market-potentials'];

const matches = (path, prefix) => path === prefix || path.startsWith(`${prefix}/`);

// The capability a path needs: a permission key, a list of keys any one of
// which will do, ANY for the shared reads, or null when nothing matches —
// null fails closed at the call site rather than falling through as public.
const ANY = Symbol('any-permission');

function permissionForPath(path) {
  if (ANY_PERMISSION_PATHS.some((p) => matches(path, p))) return ANY;
  const hit = ROUTE_PERMISSIONS.find((r) => matches(path, r.prefix));
  return hit ? hit.permission : null;
}

// Grants change rarely and are read on every login and hourly re-verify, so a
// short cache keeps that off the database without making revocation feel stale
// — the session itself already caches permissions for far longer.
const CACHE_TTL_MS = 60 * 1000;
let cache = null;
let cachedAt = 0;

async function loadGrants() {
  if (!supabase) return [];
  if (cache && Date.now() - cachedAt < CACHE_TTL_MS) return cache;
  const { data, error } = await supabase.from('permission_grants')
    .select('subject_type, subject_id, subject_label, permission');
  if (error) {
    // Serve a stale cache rather than silently dropping everyone's access; a
    // fresh boot with a broken database grants nothing, which fails closed.
    console.error('permission_grants load failed:', error.message);
    return cache || [];
  }
  cache = data || [];
  cachedAt = Date.now();
  return cache;
}

function invalidate() {
  cache = null;
  cachedAt = 0;
}

// Does this session hold a capability? Sessions issued before capabilities
// existed carry no permissions array; an old admin token counts as full access
// until its next re-verify, so deploying this doesn't sign everyone out or strip
// a working session mid-request.
//
// An officer-role session (fullAccess) holds every capability in the CURRENT
// list, not the list stored in its token. The token's copy is a snapshot from
// login or the last re-verify, so a capability added in a release — 'builds',
// say — was missing from every officer's session for up to an hour, and from
// the page until a reload, despite the promise that officer roles get "ones
// added in later releases" too.
function heldBy(user) {
  if (!user) return [];
  if (user.fullAccess) return ALL_PERMISSIONS.map((p) => p.key);
  if (Array.isArray(user.permissions)) return user.permissions;
  return user.isAdmin ? ALL_PERMISSIONS.map((p) => p.key) : [];
}

function userHas(user, permission) {
  return heldBy(user).includes(permission);
}

// May `user` use this /api/admin path? { ok, needed }: `needed` is the keys
// the path's rule names (any one will do), or null when no rule matches,
// which is a refusal. The one decision behind requireAdminArea, kept here so
// it's testable without a session.
function adminPathCheck(user, path) {
  const rule = permissionForPath(path);
  if (rule === ANY) return { ok: heldBy(user).length > 0, needed: null };
  if (!rule) return { ok: false, needed: null };
  const needed = Array.isArray(rule) ? rule : [rule];
  const held = heldBy(user);
  return { ok: needed.some((p) => held.includes(p)), needed };
}

// May `user` act on the record belonging to `targetId`? Their own, always; anyone
// else's only with `permission`. The one rule behind every member route that
// takes a :discordId — builds, shards, loot wishlist, gear screenshots — so it
// is written once and tested, rather than retyped inline per route.
//
// Ids are compared as strings. Discord ids are strings everywhere today, but a
// number slipping in on either side would make a strict compare quietly refuse
// the owner — or, written the other way round, quietly admit a stranger.
// No user or no target is a refusal.
function canActFor(user, targetId, permission) {
  if (!user || user.id == null || targetId == null || targetId === '') return false;
  if (String(user.id) === String(targetId)) return true;
  return Boolean(permission) && userHas(user, permission);
}

// Everything granted to any of this member's Discord roles, plus anything
// granted to them personally.
async function resolveFor({ roleIds = [], userId = null }) {
  const grants = await loadGrants();
  const roles = new Set(roleIds.map(String));
  const out = new Set();
  grants.forEach((g) => {
    if (!PERMISSION_KEYS.has(g.permission)) return; // stale key from an older release
    const applies = g.subject_type === 'role'
      ? roles.has(String(g.subject_id))
      : String(g.subject_id) === String(userId);
    if (applies) out.add(g.permission);
  });
  return [...out];
}

module.exports = {
  ALL_PERMISSIONS,
  PERMISSION_KEYS,
  ANY,
  permissionForPath,
  resolveFor,
  loadGrants,
  invalidate,
  heldBy,
  userHas,
  adminPathCheck,
  canActFor,
  supabase,
};
