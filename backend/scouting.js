// backend/scouting.js — one enemy guild's scouting report, as a Discord post.
//
// What the guild has written about them on the Feuds page — the players an
// officer ticked Include, sorted by role into Interests and Feuds (the ones
// ticked Priority first in each, in bold), the guild notes
// and who carries each meta item — put in the channel before a fight, when
// people are actually looking. Sent by hand: the Post to Discord button on
// the Feuds page, or Post scouting on a signup whose opponent is set. There is
// no automatic post.
//
// The post is one picture of a table, with a short message above it. This
// file decides what goes in it (buildScoutingSheet: plain data, tested here);
// the page draws the picture from that data (frontend/src/scoutingSheet.js)
// and sends it back to be posted, the way the Parties board posts rosters.
// Drawing in the browser keeps the server free of an image library.
//
// Knows nothing about the gateway: posting goes over REST (discord.js's
// postImageToChannel), so the admin route needs no gateway connection.
const { createFeuds } = require('./feuds');
const { postImageToChannel } = require('./discord');
const guildConfig = require('./guildConfig');

const CONTENT_MAX = 2000;
const NOTE_MAX = 1500;

// ── THE GROUPS ──────────────────────────────────────────────────────────────
// Interests (who to find first) and Feuds (who we fight), each a list of
// groups. A group takes players by class, except Caller, which takes anyone
// ticked Caller, and Other, which takes every class no group names (and
// players with no class), so a ticked player is never left out. A caller is
// listed under Caller and under their class.
//
// Caller is the one group that doesn't need Include: knowing who calls
// matters whoever else is posted, so every player ticked Caller is listed
// there (`everyone`). Under their class, and under meta items, they need
// Include like anyone else.
//
// `one`/`many` are the group's name for one player and for several.
const INTERESTS = [
  { one: 'Caller', many: 'Callers', test: (p) => p.caller === true, everyone: true },
  { one: 'Tanks', classes: ['Steelheart', 'Warden', 'Crusader'] },
  { one: 'Healer/Supports', classes: ['Oracle', 'Seeker', 'Ranger'] },
];
const FEUDS = [
  { one: 'Sprayers', classes: ['Scout'] },
  { one: 'Range', classes: ['Enigma', 'Spellblade', 'Lunarch'] },
  { one: 'Melee', classes: ['Predator', 'Gladiator', 'Shadowdancer'] },
  { one: 'Kill Squad', classes: ['Ravager', 'Scorpion', 'Infiltrator'] },
  { one: 'Other', rest: true },
];
const GROUPED_CLASSES = new Set([...INTERESTS, ...FEUDS].flatMap((g) => g.classes || []));

const byName = (a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' });
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function takes(group, p) {
  if (group.test) return group.test(p);
  if (group.rest) return !GROUPED_CLASSES.has(p.class);
  return group.classes.includes(p.class);
}

// A row of a table: the name, "Oracle / Seeker", a note, and whether they're
// a priority (drawn bold).
const row = (p) => ({
  name: p.name,
  priority: p.priority === true,
  class: [p.class, p.swap_class].filter(Boolean).join(' / '),
  note: oneLine(p.notes),
});

// The groups that have anyone in them, each with its label and rows:
// priority players first, then the rest, each A–Z (`players` arrives A–Z and
// the sort is stable).
const priorityFirst = (a, b) => Number(b.priority === true) - Number(a.priority === true);
function groupsOf(groups, players, everyone) {
  return groups.map((g) => {
    const list = (g.everyone ? everyone : players).filter((p) => takes(g, p)).sort(priorityFirst);
    return list.length ? { label: list.length === 1 ? g.one : (g.many || g.one), rows: list.map(row) } : null;
  }).filter(Boolean);
}

// Each meta item a ticked player carries, in the order of the Meta Item list
// (an item no longer on it goes after, A–Z), with who carries it. A player
// with several is under each.
function metaOf(players, metaItems) {
  const order = new Map(metaItems.map((m, i) => [m, i]));
  const byItem = new Map();
  players.forEach((p) => (p.meta_items || []).forEach((item) => {
    if (!byItem.has(item)) byItem.set(item, []);
    byItem.get(item).push(p.name);
  }));
  return [...byItem.keys()]
    .sort((a, b) => ((order.get(a) ?? Infinity) - (order.get(b) ?? Infinity)) || a.localeCompare(b))
    .map((item) => ({ item, players: byItem.get(item) }));
}

/**
 * What the picture shows. Pure — no I/O — so it's testable; the page draws it.
 *
 * @param {object} guild  A Feuds guild as feuds.getGuild() returns it: name,
 *   notes, players [{ name, class, swap_class, meta_items, party_type,
 *   include, priority, caller, notes }]. Everything on a player but the name
 *   may be empty. Only players with include true are in it, except that
 *   every player ticked Caller is listed under Caller.
 * @param {string[]} [metaItems]  The Meta Item list, for the meta items' order.
 * @param {string} [house]  The guild's own name, for the subtitle.
 * @returns {{ title, subtitle, notice, interests, feuds, notes, meta }}
 *   `interests` and `feuds` are [{ label, rows: [{ name, priority, class, note }] }];
 *   `meta` is [{ item, players: [name] }]; `notice` is a line to show in place
 *   of players when there are none to show, else null.
 */
function buildScoutingSheet({ guild, metaItems = [], house = '' }) {
  const everyone = guild?.players || [];
  const all = [...everyone].sort(byName);
  const players = all.filter((p) => p.include === true);
  const callers = all.filter((p) => p.caller === true);
  const notes = String(guild?.notes || '').trim();

  let notice = null;
  if (!notes && !everyone.length) notice = 'Nothing on file for them yet. Add what you know on the Feuds page.';
  else if (!players.length && !callers.length) notice = 'Nobody is included yet. An officer ticks Include on the Feuds page to list players here.';

  return {
    title: `Scouting: ${guild?.name || 'Unknown guild'}`,
    subtitle: ['Priority players in bold', 'From the Feuds page', house].filter(Boolean).join(' · '),
    notice,
    interests: groupsOf(INTERESTS, players, all),
    feuds: groupsOf(FEUDS, players, all),
    notes,
    meta: metaOf(players, metaItems),
  };
}

// Names are typed by members and copied from the game; one with an underscore
// or asterisk would otherwise italicise half the message.
const md = (s) => String(s ?? '').replace(/([\\*_`~|>])/g, '\\$1');

/**
 * The message above the picture: the guild, the event when there is one (as
 * Discord timestamps, which show in each reader's own time), the officer's
 * note, and a link to the guild on the Feuds page. The link is in <> so
 * Discord doesn't add a preview card under the picture.
 */
function buildScoutingContent({ guild, event = null, note = '', pageUrl = null }) {
  let head = `🔭 **Scouting: ${md(guild?.name || 'Unknown guild')}**`;
  if (event?.title) {
    const unix = event.startsAt ? Math.floor(new Date(event.startsAt).getTime() / 1000) : null;
    head += unix ? ` · **${md(event.title)}** · <t:${unix}:F> · <t:${unix}:R>` : ` · **${md(event.title)}**`;
  }
  const lines = [head];
  const said = String(note || '').trim().slice(0, NOTE_MAX);
  if (said) lines.push(said);
  if (pageUrl) lines.push(`<${pageUrl}>`);
  return lines.join('\n').slice(0, CONTENT_MAX);
}

// An absolute link to the guild on the Feuds page, or null. APP_URL defaults
// to '/' for the login redirect, and a relative link means nothing inside
// Discord.
function feudsPageUrl(guildId) {
  const base = process.env.APP_URL || '';
  if (!/^https?:\/\//i.test(base)) return null;
  return `${base.replace(/\/+$/, '')}/war-record/feuds/${encodeURIComponent(guildId)}`;
}

// The guild, by id (the Feuds page's button) or by name (a signup's opponent,
// which is free text). Throws a 404 the button can show when it isn't on the
// page: a post with nothing in it helps nobody.
async function loadScoutingGuild(supabase, { guildId = null, enemy = '' }) {
  const feuds = createFeuds(supabase);
  if (guildId) return feuds.getGuild(guildId);
  const name = String(enemy || '').trim();
  if (!name) throw Object.assign(new Error('Name the guild to scout.'), { status: 400 });
  const guild = await feuds.findGuildByName(name);
  if (!guild) {
    throw Object.assign(new Error(`${name} isn't on the Feuds page yet. An officer can add it there, then post again.`), { status: 404 });
  }
  return guild;
}

// The sheet the page draws, for the guild named by id or by name.
async function scoutingSheet(supabase, { guildId = null, enemy = '' }) {
  const guild = await loadScoutingGuild(supabase, { guildId, enemy });
  const { meta_items: metaItems } = await createFeuds(supabase).getOptions();
  return { guild, sheet: buildScoutingSheet({ guild, metaItems, house: guildConfig.get().house }) };
}

// Post the picture the page drew, with the message above it. The guild is
// looked up again here, so the message names it as it is now and a guild
// removed meanwhile is refused rather than posted. Throws on a bad channel or
// Discord refusing; the caller decides how to answer.
async function postScouting(supabase, { guildId = null, enemy = '', channelId, event = null, note = '', image }) {
  const guild = await loadScoutingGuild(supabase, { guildId, enemy });
  const content = buildScoutingContent({ guild, event, note, pageUrl: feudsPageUrl(guild.id) });
  await postImageToChannel(channelId, image.buffer, 'scouting.png', image.mimeType, { content });
  return { enemy: guild.name };
}

module.exports = {
  buildScoutingSheet,
  buildScoutingContent,
  scoutingSheet,
  loadScoutingGuild,
  postScouting,
  INTERESTS, FEUDS,
};
