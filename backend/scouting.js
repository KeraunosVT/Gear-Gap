// backend/scouting.js — one enemy guild's scouting report, as a Discord post.
//
// What the guild has written about them on the Feuds page — the guild notes,
// the players ticked Priority with their class and notes, and the parties they
// usually run — put in the channel before a fight, when people are actually
// looking. Sent by hand: the Post to Discord button on the Feuds page, or Post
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

// Players added from a screenshot have no class yet; they're counted on the
// end as "class unknown" rather than mixed in with the rest.
function classMixLine(players) {
  const counts = {};
  let unknown = 0;
  players.forEach((p) => {
    if (p.class) counts[p.class] = (counts[p.class] || 0) + 1;
    else unknown += 1;
  });
  const parts = Object.entries(counts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, n]) => `${n} ${md(name)}`);
  if (unknown) parts.push(`${unknown} class unknown`);
  return parts.join(' · ');
}

// "Scout / Ranger · Item · Frontline": whichever of class, swap class, meta
// item and party type are filled in.
function playerDetail(p) {
  const cls = [p.class, p.swap_class].filter(Boolean).map(md).join(' / ');
  return [cls, md(p.meta_item || ''), md(p.party_type || '')].filter(Boolean).join(' · ');
}

/**
 * The post itself. Pure — no I/O — so the wording is testable.
 *
 * @param {object} guild  A Feuds guild as feuds.getGuild() returns it: name,
 *   notes, players [{ id, name, class, swap_class, meta_item, party_type,
 *   priority, notes }], parties [{ name, player_ids }]. Everything on a player
 *   but the name may be empty. Only players with priority true are posted.
 * @param {{ title: string, startsAt: string|Date|null }} [event]  The signup
 *   this is for, when there is one.
 * @param {string} [note]  The officer's own line, posted as message text.
 * @param {string} [house]  Footer branding.
 * @param {string} [pageUrl]  Absolute link to the guild on the Feuds page.
 */
function buildScoutingPost({ guild, event = null, note = '', house = '', pageUrl = null }) {
  // Only players ticked Priority on the Feuds page: the list, the class count
  // and the party lines alike.
  const everyone = guild?.players || [];
  const players = everyone.filter((p) => p.priority === true);
  const parties = guild?.parties || [];
  const notes = String(guild?.notes || '').trim();

  const desc = [];
  if (event?.title) {
    const unix = event.startsAt ? Math.floor(new Date(event.startsAt).getTime() / 1000) : null;
    desc.push(unix ? `**${md(event.title)}** · <t:${unix}:F> · <t:${unix}:R>` : `**${md(event.title)}**`);
  }
  if (notes) desc.push(notes);
  if (!notes && !everyone.length) desc.push('Nothing on file for them yet — add what you know on the Feuds page.');
  else if (!players.length) desc.push('No priority players ticked yet — tick Priority on the Feuds page to list them here.');

  const fields = [];
  if (players.length) {
    fields.push({ name: 'Classes', value: classMixLine(players).slice(0, FIELD_MAX) });
    fields.push({
      name: `Priority players (${players.length})`,
      value: fitLines(players.map((p) => {
        const detail = playerDetail(p);
        const line = detail ? `**${md(p.name)}** · ${detail}` : `**${md(p.name)}**`;
        const said = oneLine(p.notes);
        return said ? `${line} — ${clip(said, PLAYER_NOTE_MAX)}` : line;
      })),
    });
  }

  const nameOf = new Map(players.map((p) => [p.id, p.name]));
  const partyLines = parties
    .map((pt) => ({ name: pt.name, members: (pt.player_ids || []).map((id) => nameOf.get(id)).filter(Boolean) }))
    .filter((pt) => pt.members.length)
    .map((pt) => `**${md(pt.name)}** — ${pt.members.map(md).join(', ')}`);
  if (partyLines.length) fields.push({ name: 'Usual parties', value: fitLines(partyLines) });

  const embed = {
    title: `🔭 Scouting: ${guild?.name || 'Unknown guild'}`.slice(0, 256),
    description: clip(desc.join('\n\n'), DESC_MAX),
    color: 0xc9973a,
    fields,
    footer: { text: `From the Feuds page${house ? ` · ${house}` : ''}`.slice(0, 2048) },
    timestamp: new Date().toISOString(),
  };
  if (pageUrl) embed.url = pageUrl;

  const content = String(note || '').trim().slice(0, 1500);
  return { content: content || undefined, embeds: [embed] };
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
  const payload = buildScoutingPost({
    guild, event, note,
    house: guildConfig.get().house,
    pageUrl: feudsPageUrl(guild.id),
  });
  await postToChannel(channelId, payload);
  return { enemy: guild.name };
}

module.exports = {
  buildScoutingPost,
  loadScoutingGuild,
  postScouting,
  fitLines,
};
