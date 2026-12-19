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
// The post is text, so people can copy a name straight into the game: a
// message line at the top, then Interests and Feuds each as a monospace table
// in a code block (Role | Player | Class, priority players starred), then the
// guild notes and meta items. buildScoutingSheet decides what goes in it
// (plain data); buildScoutingMessages lays that out as Discord messages,
// split into as many as the 2000-character limit needs. Both are tested here.
//
// Knows nothing about the gateway: posting goes over REST (discord.js's
// postToChannel), so the admin route needs no gateway connection.
const { createFeuds } = require('./feuds');
const { postToChannel } = require('./discord');

const CONTENT_MAX = 2000;
const NOTE_MAX = 1500;
// A player's note is one line under their name in the table; a longer one is
// cut so the table stays a table.
const PLAYER_NOTE_MAX = 90;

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
// a priority (starred).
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
 * What the report holds. Pure — no I/O — so it's testable.
 *
 * @param {object} guild  A Feuds guild as feuds.getGuild() returns it: name,
 *   notes, players [{ name, class, swap_class, meta_items, party_type,
 *   include, priority, caller, notes }]. Everything on a player but the name
 *   may be empty. Only players with include true are in it, except that
 *   every player ticked Caller is listed under Caller.
 * @param {string[]} [metaItems]  The Meta Item list, for the meta items' order.
 * @returns {{ notice, interests, feuds, notes, meta }}
 *   `interests` and `feuds` are [{ label, rows: [{ name, priority, class, note }] }];
 *   `meta` is [{ item, players: [name] }]; `notice` is a line to show in place
 *   of players when there are none to show, else null.
 */
function buildScoutingSheet({ guild, metaItems = [] }) {
  const everyone = guild?.players || [];
  const all = [...everyone].sort(byName);
  const players = all.filter((p) => p.include === true);
  const callers = all.filter((p) => p.caller === true);
  const notes = String(guild?.notes || '').trim();

  let notice = null;
  if (!notes && !everyone.length) notice = 'Nothing on file for them yet. Add what you know on the Feuds page.';
  else if (!players.length && !callers.length) notice = 'Nobody is included yet. An officer ticks Include on the Feuds page to list players here.';

  return {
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
 * The top of the post: the guild, the event when there is one (as Discord
 * timestamps, which show in each reader's own time), the officer's note, and
 * a link to the guild on the Feuds page. The link is in <> so Discord doesn't
 * add a preview card.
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

// ── THE MESSAGES ────────────────────────────────────────────────────────────
// The post is built from pieces that are never split (the top, a code block,
// one line of notes) and packed into as few messages as fit, in order.

const width = (s) => [...String(s)].length;
const padTo = (s, n) => s + ' '.repeat(Math.max(1, n - width(s)));
// Inside a code block nothing is markdown, but a backtick would end the block.
const plain = (s) => String(s ?? '').replace(/`/g, "'");
const clip = (s, max) => (s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`);

// Discord can't colour message text, so each heading carries a coloured
// square: gold Interests, red Feuds, blue for the notes.
const SQUARES = { Interests: '🟨', Feuds: '🟥', 'Guild notes': '🟦', 'Meta items': '🟦' };
const heading = (title) => `${SQUARES[title] ? `${SQUARES[title]} ` : ''}**${title}**`;

// Interests or Feuds as code blocks: one, or more when a long roster passes
// the limit. A group moves whole to the next block when it fits there; one
// too long for any block is split, and its role is named again on the
// continuation. Columns are as wide as the longest role and name.
function tablePieces(title, groups, max) {
  if (!groups.length) return [];
  const roleW = Math.max(4, ...groups.map((g) => width(g.label))) + 2;
  const nameW = Math.max(6, ...groups.flatMap((g) => g.rows.map((r) => width(plain(r.name))))) + 4;
  const head = padTo('ROLE', roleW) + padTo('  PLAYER', nameW) + 'CLASS';
  const rowLines = (label, r) => {
    const lines = [padTo(plain(label), roleW) + padTo(`${r.priority ? '★' : ' '} ${plain(r.name)}`, nameW) + (plain(r.class) || '—')];
    if (r.note) lines.push(`${' '.repeat(roleW + 2)}↳ ${clip(plain(r.note), PLAYER_NOTE_MAX)}`);
    return lines;
  };

  const pieces = [];
  let lines = [];
  const open = () => `${heading(title)}${pieces.length ? ' (continued)' : ''}\n\`\`\`\n${head}\n`;
  const size = (ls) => open().length + ls.join('\n').length + 4; // "\n```"
  const flush = () => {
    if (lines.length) pieces.push(`${open()}${lines.join('\n')}\n\`\`\``);
    lines = [];
  };
  groups.forEach((g) => {
    const whole = g.rows.flatMap((r, i) => rowLines(i ? '' : g.label, r));
    if (lines.length && size([...lines, ...whole]) > max && size(whole) <= max) flush();
    g.rows.forEach((r, i) => {
      let add = rowLines(i ? '' : g.label, r);
      if (lines.length && size([...lines, ...add]) > max) {
        flush();
        add = rowLines(g.label, r);
      }
      lines.push(...add);
    });
  });
  flush();
  return pieces;
}

// A bold heading and its lines, the heading kept with the first line.
function textPieces(title, lines, max) {
  return lines.filter((l) => l.trim()).map((l, i) => clip(i ? l : `${heading(title)}\n${l}`, max));
}

/**
 * The post as Discord messages, in order, each within 2000 characters.
 *
 * @param {object} sheet  buildScoutingSheet's result.
 * @param {string} head   buildScoutingContent's result: the top of the post.
 * @returns {string[]}
 */
function buildScoutingMessages({ sheet, head, max = CONTENT_MAX }) {
  const starred = [...sheet.interests, ...sheet.feuds].some((g) => g.rows.some((r) => r.priority));
  const pieces = [
    head,
    ...(sheet.notice ? [sheet.notice] : []),
    ...(starred ? ['-# ★ priority player'] : []),
    ...tablePieces('Interests', sheet.interests, max),
    ...tablePieces('Feuds', sheet.feuds, max),
    ...textPieces('Guild notes', String(sheet.notes || '').split('\n').map(md), max),
    ...textPieces('Meta items', sheet.meta.map((m) => `**${md(m.item)}** · ${m.players.map(md).join(', ')}`), max),
  ];
  return pieces.reduce((out, piece) => {
    const last = out.length - 1;
    if (last >= 0 && out[last].length + 1 + piece.length <= max) out[last] += `\n${piece}`;
    else out.push(piece);
    return out;
  }, []);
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

// The post's messages, for the guild named by id or by name: what the window
// previews, and what posting sends.
async function scoutingMessages(supabase, { guildId = null, enemy = '', event = null, note = '' }) {
  const guild = await loadScoutingGuild(supabase, { guildId, enemy });
  const { meta_items: metaItems } = await createFeuds(supabase).getOptions();
  const sheet = buildScoutingSheet({ guild, metaItems });
  const head = buildScoutingContent({ guild, event, note, pageUrl: feudsPageUrl(guild.id) });
  return { guild, messages: buildScoutingMessages({ sheet, head }) };
}

// Post the report, one message after another. It is built again here, so it
// shows the guild as it is now and a guild removed meanwhile is refused rather
// than posted. Throws on a bad channel or Discord refusing, saying how many
// messages had gone up when it wasn't the first; the caller decides how to
// answer.
async function postScouting(supabase, { guildId = null, enemy = '', channelId, event = null, note = '' }) {
  const { guild, messages } = await scoutingMessages(supabase, { guildId, enemy, event, note });
  for (let i = 0; i < messages.length; i += 1) {
    try {
      await postToChannel(channelId, { content: messages[i] });
    } catch (err) {
      if (i) err.partial = `${i} of ${messages.length} messages went up before that.`;
      throw err;
    }
  }
  return { enemy: guild.name, messages: messages.length };
}

module.exports = {
  buildScoutingSheet,
  buildScoutingContent,
  buildScoutingMessages,
  scoutingMessages,
  loadScoutingGuild,
  postScouting,
  INTERESTS, FEUDS,
};
