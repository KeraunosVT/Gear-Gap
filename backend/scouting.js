// backend/scouting.js — one enemy guild's scouting report, as a Discord post.
//
// What the guild has written about them on the Feuds page — the players
// ticked Priority, sorted by role into Interests and Feuds, and a Notes area
// with who carries each meta item and the guild notes — put in the channel
// before a fight, when people are actually looking. Sent by hand: the Post to Discord button on the Feuds page, or Post
// scouting on a signup whose opponent is set. There is no automatic post.
//
// Knows nothing about the gateway: posting goes over REST (discord.js's
// postToChannel), so the admin route needs no gateway connection.
const { createFeuds } = require('./feuds');
const { postToChannel } = require('./discord');
const guildConfig = require('./guildConfig');

// Discord's embed limits. The description is held well under its own 4096 so
// it plus three full fields stays inside the 6000 an embed may carry in all.
const FIELD_MAX = 1024;
const DESC_MAX = 2400;
const PLAYER_NOTE_MAX = 120;

// Up to `limit` whole lines that fit in `max` characters, then one line saying
// how many were left out. Whole lines only — cutting mid-line would halve a
// name. Room for the "…and N more" line is reserved before it's needed.
function fitLines(lines, { max = FIELD_MAX, limit = Infinity } = {}) {
  const out = [];
  let used = 0;
  for (const line of lines) {
    const leftAfter = lines.length - out.length - 1;
    const reserve = leftAfter > 0 ? `\n…and ${leftAfter} more`.length : 0;
    const sep = out.length ? 1 : 0;
    if (out.length >= limit || used + sep + line.length + reserve > max) break;
    out.push(line);
    used += sep + line.length;
  }
  const dropped = lines.length - out.length;
  if (dropped > 0) out.push(`…and ${dropped} more`);
  return out.join('\n');
}

// Names are typed by members and copied from the game; one with an underscore
// or asterisk would otherwise italicise half the post. Notes are left as
// written, so a member's own **bold** still reads as bold.
const md = (s) => String(s ?? '').replace(/([\\*_`~|>])/g, '\\$1');

const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// ── THE THREE AREAS ─────────────────────────────────────────────────────────
// The post is three embeds, one per area: Interests (who to find first),
// Feuds (who we fight) and Notes (who carries a meta item, and the guild's
// own notes). Each group in an area is a field listing its players. A group
// takes players by class, except Caller, which takes anyone ticked Caller,
// and Other, which takes every class no group names (and players with no
// class), so a ticked player is never left out. A caller is listed under
// Caller and under their class.
//
// `one`/`many` are the field's name for one player and for several.
const INTERESTS = [
  { one: 'Caller', many: 'Callers', test: (p) => p.caller === true, showClass: true },
  { one: 'Tanks (Steelhearts)', classes: ['Steelheart'] },
  { one: 'Tanks (Warden)', classes: ['Warden'] },
  { one: 'Tank (Crusader)', classes: ['Crusader'] },
  { one: 'Healer/Supports', classes: ['Oracle', 'Seeker', 'Ranger'] },
];
const FEUDS = [
  { one: 'Sprayers', classes: ['Scout'] },
  { one: 'Range', classes: ['Enigma', 'Spellblade', 'Lunarch'] },
  { one: 'Predator', many: 'Predators', classes: ['Predator'] },
  { one: 'Glad', many: 'Glads', classes: ['Gladiator'] },
  { one: 'Shadow Dancers', classes: ['Shadowdancer'] },
  { one: 'Rav', many: 'Ravs', classes: ['Ravager'] },
  { one: 'Scorps/Infil', classes: ['Scorpion', 'Infiltrator'] },
  { one: 'Other', rest: true, showClass: true },
];
const GROUPED_CLASSES = new Set([...INTERESTS, ...FEUDS].flatMap((g) => g.classes || []));

const AREA_COLORS = { interests: 0xc9973a, feuds: 0x9b2d30, notes: 0x5b7a99 };
// Discord refuses a message whose embeds carry more than 6000 characters in
// all; this leaves a little room.
const TOTAL_MAX = 5900;
const FIELDS_PER_EMBED = 25;

const byName = (a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' });

function takes(group, p) {
  if (group.test) return group.test(p);
  if (group.rest) return !GROUPED_CLASSES.has(p.class);
  return group.classes.includes(p.class);
}

// "**Name** · Oracle / Ranger · Kill Squad — their note". The class is shown
// where the group doesn't already say it; a swap class always is.
function playerLine(p, showClass) {
  const bits = [];
  if (showClass) bits.push([p.class || 'no class', p.swap_class].filter(Boolean).map(md).join(' / '));
  else if (p.swap_class) bits.push(`swaps to ${md(p.swap_class)}`);
  if (p.party_type) bits.push(md(p.party_type));
  let line = `**${md(p.name)}**${bits.length ? ` · ${bits.join(' · ')}` : ''}`;
  const said = oneLine(p.notes);
  if (said) line += ` — ${clip(said, PLAYER_NOTE_MAX)}`;
  return line;
}

function groupFields(groups, players) {
  return groups.map((g) => {
    const list = players.filter((p) => takes(g, p));
    if (!list.length) return null;
    const showClass = g.showClass ?? g.classes.length > 1;
    return { name: `${list.length === 1 ? g.one : (g.many || g.one)} (${list.length})`, lines: list.map((p) => playerLine(p, showClass)) };
  }).filter(Boolean);
}

// One field per meta item that a ticked player carries, in the order of the
// Meta Item list; an item no longer on the list goes after, A–Z. A player
// with several is under each.
function metaFields(players, metaItems) {
  const order = new Map(metaItems.map((m, i) => [m, i]));
  const byItem = new Map();
  players.forEach((p) => (p.meta_items || []).forEach((item) => {
    if (!byItem.has(item)) byItem.set(item, []);
    byItem.get(item).push(p);
  }));
  return [...byItem.keys()]
    .sort((a, b) => ((order.get(a) ?? Infinity) - (order.get(b) ?? Infinity)) || a.localeCompare(b))
    .map((item) => {
      const list = byItem.get(item);
      return {
        name: `${md(item)} (${list.length})`,
        lines: list.map((p) => {
          const cls = [p.class, p.swap_class].filter(Boolean).map(md).join(' / ');
          return `**${md(p.name)}**${cls ? ` · ${cls}` : ''}`;
        }),
      };
    });
}

/**
 * The post itself. Pure — no I/O — so the wording is testable.
 *
 * @param {object} guild  A Feuds guild as feuds.getGuild() returns it: name,
 *   notes, players [{ id, name, class, swap_class, meta_items, party_type,
 *   priority, caller, notes }]. Everything on a player but the name may be
 *   empty. Only players with priority true are posted.
 * @param {string[]} [metaItems]  The Meta Item list, for the Notes area's order.
 * @param {{ title: string, startsAt: string|Date|null }} [event]  The signup
 *   this is for, when there is one.
 * @param {string} [note]  The officer's own line, posted as message text.
 * @param {string} [house]  Footer branding.
 * @param {string} [pageUrl]  Absolute link to the guild on the Feuds page.
 */
function buildScoutingPost({ guild, metaItems = [], event = null, note = '', house = '', pageUrl = null }) {
  const everyone = guild?.players || [];
  const players = everyone.filter((p) => p.priority === true).sort(byName);
  const notes = String(guild?.notes || '').trim();

  const interestsDesc = [];
  if (event?.title) {
    const unix = event.startsAt ? Math.floor(new Date(event.startsAt).getTime() / 1000) : null;
    interestsDesc.push(unix ? `**${md(event.title)}** · <t:${unix}:F> · <t:${unix}:R>` : `**${md(event.title)}**`);
  }
  if (!notes && !everyone.length) interestsDesc.push('Nothing on file for them yet — add what you know on the Feuds page.');
  else if (!players.length) interestsDesc.push('No priority players ticked yet — tick Priority on the Feuds page to list them here.');

  const areas = [
    { key: 'interests', title: 'Interests', desc: interestsDesc.join('\n\n'), fields: groupFields(INTERESTS, players) },
    { key: 'feuds', title: 'Feuds', desc: '', fields: groupFields(FEUDS, players) },
    { key: 'notes', title: 'Notes', desc: clip(notes || 'No guild notes yet.', DESC_MAX), fields: metaFields(players, metaItems) },
  ];
  areas.forEach((a) => {
    a.fields = a.fields.slice(0, FIELDS_PER_EMBED);
    if (!a.fields.length && !a.desc && players.length) a.desc = 'None of their priority players here.';
  });

  const author = `🔭 Scouting: ${guild?.name || 'Unknown guild'}`.slice(0, 256);
  const footer = `From the Feuds page${house ? ` · ${house}` : ''}`.slice(0, 2048);

  // Every field gets its whole list when it all fits in Discord's total;
  // otherwise each is cut to an equal share, ending "…and N more".
  const all = areas.flatMap((a) => a.fields);
  const fixed = author.length + footer.length
    + areas.reduce((n, a) => n + a.title.length + a.desc.length + a.fields.reduce((m, f) => m + f.name.length, 0), 0);
  const full = all.reduce((n, f) => n + Math.min(FIELD_MAX, f.lines.join('\n').length), 0);
  const share = fixed + full <= TOTAL_MAX ? FIELD_MAX
    : Math.max(40, Math.min(FIELD_MAX, Math.floor((TOTAL_MAX - fixed) / Math.max(1, all.length))));

  const embeds = areas.map((a) => {
    const embed = {
      title: a.title,
      color: AREA_COLORS[a.key],
      fields: a.fields.map((f) => ({ name: f.name.slice(0, 256), value: fitLines(f.lines, { max: share }) })),
    };
    if (a.desc) embed.description = a.desc;
    return embed;
  });
  embeds[0].author = pageUrl ? { name: author, url: pageUrl } : { name: author };
  embeds[2].footer = { text: footer };
  embeds[2].timestamp = new Date().toISOString();

  const content = String(note || '').trim().slice(0, 1500);
  return { content: content || undefined, embeds };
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

// Load, build, post. Throws on a bad channel or Discord refusing; the caller
// decides how to answer.
async function postScouting(supabase, { guildId = null, enemy = '', channelId, event = null, note = '' }) {
  const guild = await loadScoutingGuild(supabase, { guildId, enemy });
  const { meta_items: metaItems } = await createFeuds(supabase).getOptions();
  const payload = buildScoutingPost({
    guild, metaItems, event, note,
    house: guildConfig.get().house,
    pageUrl: feudsPageUrl(guild.id),
  });
  await postToChannel(channelId, payload);
  return { enemy: guild.name };
}

module.exports = {
  buildScoutingPost,
  INTERESTS, FEUDS,
  loadScoutingGuild,
  postScouting,
  fitLines,
};
