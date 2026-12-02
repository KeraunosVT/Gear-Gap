// backend/discordGateway.js — Lightweight discord.js gateway client.
// Maintains a WebSocket connection so we can read voice-channel state (which the
// REST API does not expose), and handles the guild's slash commands.
const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, MessageFlags, ChannelType,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
  LabelBuilder, StringSelectMenuBuilder,
  ContextMenuCommandBuilder, ApplicationCommandType,
} = require('discord.js');
const createEliteTimers = require('./eliteTimers');
const createLoa = require('./loa');
const createIdentities = require('./identities');
const createAttendance = require('./attendance');
const createEventSignups = require('./eventSignups');
const createLateAttendance = require('./lateAttendance');
const createPolls = require('./polls');
const createQuestionnaires = require('./questionnaires');
const createMemberTimezones = require('./memberTimezones');
const { createVods } = require('./vods');
const { listMembers } = require('./discord');
const guildConfig = require('./guildConfig');

// Only the three things that are identity or secret still come from the
// environment. Every channel, every role list and the house name are columns on
// guild_config, read through the getters below.
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const GUILD_ID = process.env.DISCORD_GUILD_ID;

// ── CONFIG GETTERS ──────────────────────────────────────────────────────────
// Every one of these is a function on purpose. The gateway process is long
// lived — it is the same process for weeks — so a value captured in a const
// here would outlive any number of settings saves and there would be no
// symptom beyond posts continuing to arrive in the old channel.
//
// houseName() is branding for embed footers. Not to be confused with GUILD_ID
// above, which is the Discord server's snowflake.
const houseName = () => guildConfig.get().house;
const loaChannelId = () => guildConfig.get().loa_channel_id;
const announceChannelId = () => guildConfig.get().announce_channel_id;
// Signups fall back to the announce channel, so the feature works before anyone
// configures a second one. The fallback lives in guildConfig.signupChannelId().
const signupChannelId = () => guildConfig.signupChannelId();
// The voice channel /attendance snaps when the officer names none and isn't
// sitting in one themselves.
const attendanceVoiceChannelId = () => guildConfig.get().attendance_voice_channel_id;
// Who gets DMed when someone cancels an LOA. Null means nobody, which is what
// this did before migration 018.
const loaNotifyDiscordId = () => guildConfig.get().loa_notify_discord_id;
// Same officer role list auth.js uses to gate the website's admin area, so
// "officer" means the same thing in Discord as it does on the site.
const adminRoleIds = () => guildConfig.get().admin_role_ids;

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// "21:00" -> "9:00 PM", for echoing a recurring LOA's start time back in chat.
function fmt12h(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

// ── A MEMBER'S OWN CLOCK, IN /loa ────────────────────────────────────────────
// /loa times are typed on the member's clock and stored on the guild's. Discord
// never tells a bot where a user is, so the zone comes from the `timezone`
// option (remembered once given) or from the website, which saves each
// member's browser timezone whenever they visit (member_timezones).
const TIMEZONE_OPTION_HELP = 'Your timezone — only needed once, it’s remembered (blank = the one saved for you)';

// The zones offered first, before the full IANA list. Mirrors the Settings
// picker on the website (TIMEZONE_OPTIONS in frontend/src/timeUtils.js).
const COMMON_TIMEZONES = [
  ['America/New_York', 'Eastern (ET)'],
  ['America/Chicago', 'Central (CT)'],
  ['America/Denver', 'Mountain (MT)'],
  ['America/Phoenix', 'Arizona (MST)'],
  ['America/Los_Angeles', 'Pacific (PT)'],
  ['America/Anchorage', 'Alaska (AKT)'],
  ['Pacific/Honolulu', 'Hawaii (HST)'],
  ['America/Mexico_City', 'Mexico City'],
  ['America/Sao_Paulo', 'Brasília (BRT)'],
  ['UTC', 'UTC'],
  ['Europe/London', 'London (GMT/BST)'],
  ['Europe/Paris', 'Central Europe (CET)'],
  ['Europe/Moscow', 'Moscow (MSK)'],
  ['Asia/Dubai', 'Dubai (GST)'],
  ['Asia/Kolkata', 'India (IST)'],
  ['Asia/Shanghai', 'China (CST)'],
  ['Asia/Tokyo', 'Japan (JST)'],
  ['Australia/Sydney', 'Sydney (AET)'],
];

// What people actually type for the North American zones.
const ZONE_ABBREVIATIONS = {
  et: 'America/New_York', est: 'America/New_York', edt: 'America/New_York', eastern: 'America/New_York',
  ct: 'America/Chicago', cst: 'America/Chicago', cdt: 'America/Chicago', central: 'America/Chicago',
  mt: 'America/Denver', mst: 'America/Denver', mdt: 'America/Denver', mountain: 'America/Denver',
  pt: 'America/Los_Angeles', pst: 'America/Los_Angeles', pdt: 'America/Los_Angeles', pacific: 'America/Los_Angeles',
  gmt: 'Europe/London', bst: 'Europe/London', utc: 'UTC',
};

let allZones = null;
const ianaZones = () => {
  if (!allZones) {
    try { allZones = Intl.supportedValuesOf('timeZone'); } catch { allZones = COMMON_TIMEZONES.map(([v]) => v); }
  }
  return allZones;
};

// A typed or picked timezone to an IANA name, or null. Autocomplete hands back
// the IANA value, but a member can also just type "CST" or "chicago".
function resolveTimezoneInput(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  const abbreviated = ZONE_ABBREVIATIONS[s.toLowerCase()];
  if (abbreviated) return abbreviated;
  if (createLoa.isValidTimeZone(s)) {
    // Intl accepts any casing; store the canonical spelling.
    return ianaZones().find((z) => z.toLowerCase() === s.toLowerCase()) || s;
  }
  const q = s.toLowerCase().replace(/\s+/g, '_');
  const common = COMMON_TIMEZONES.find(([v, label]) => label.toLowerCase().includes(s.toLowerCase()) || v.toLowerCase().includes(q));
  if (common) return common[0];
  return ianaZones().find((z) => z.toLowerCase().includes(q)) || null;
}

function timezoneChoices(query) {
  const q = String(query || '').trim().toLowerCase();
  const qz = q.replace(/\s+/g, '_');
  const label = (tz) => {
    const common = COMMON_TIMEZONES.find(([v]) => v === tz);
    return common ? `${common[1]} — ${tz}` : tz.replace(/_/g, ' ');
  };
  const abbreviated = ZONE_ABBREVIATIONS[q];
  const common = COMMON_TIMEZONES.map(([v]) => v)
    .filter((v) => !q || v === abbreviated || label(v).toLowerCase().includes(q) || v.toLowerCase().includes(qz));
  const rest = q ? ianaZones().filter((z) => z.toLowerCase().includes(qz) && !common.includes(z)) : [];
  return [...common, ...rest].slice(0, 25).map((tz) => ({ name: label(tz).slice(0, 100), value: tz }));
}

// Whose clock the typed times are on. Always the person typing them — an
// officer filing for someone else types on their own clock, same as on the
// website. The option wins (and is remembered); otherwise the saved zone;
// otherwise null, which means the guild's clock.
async function invokerTimezone(interaction) {
  const raw = interaction.options.getString('timezone');
  if (raw) {
    const tz = resolveTimezoneInput(raw);
    if (!tz) return { error: `I don't recognise "${raw}" as a timezone. Pick one from the list.` };
    // Best-effort: a failed save costs them typing it again next time.
    if (memberTimezones) memberTimezones.set(interaction.user.id, tz).catch(() => {});
    return { tz };
  }
  return { tz: memberTimezones ? await memberTimezones.get(interaction.user.id) : null };
}

// The guild's zone name for a night ("ET"), or for now when there's no date.
function guildZoneLabelFor(dateStr) {
  const ms = dateStr ? Date.parse(`${dateStr}T17:00:00Z`) : Date.now();
  return createLoa.zoneLabel(createLoa.guildTz(), Number.isFinite(ms) ? ms : Date.now());
}

// "from **9:00 PM ET** to **10:00 PM ET**" — guild-clock times, labelled.
function guildTimeRange(startTime, endTime, dateStr) {
  if (!startTime) return '';
  const zone = guildZoneLabelFor(dateStr);
  const at = (t) => `**${fmt12h(t)}${zone ? ` ${zone}` : ''}**`;
  return endTime ? ` from ${at(startTime)} to ${at(endTime)}` : ` from ${at(startTime)}`;
}

// The same times back on the member's clock, for the reply only they see:
// " (8:00 PM – 9:00 PM your time)". Empty when they're on the guild's clock.
function localTimeNote(startTime, endTime, tz, nightDate) {
  if (!startTime || !tz || tz === createLoa.guildTz()) return '';
  const local = (t) => fmt12h(createLoa.guildToLocalTime(t, tz, nightDate));
  return endTime ? ` (${local(startTime)} – ${local(endTime)} your time)` : ` (${local(startTime)} your time)`;
}

// When times were given but nothing says where the member is, they were read
// on the guild's clock — say so, and how to fix it for next time.
function unknownZoneHint(startTime, tz) {
  if (!startTime || tz) return '';
  const zone = guildZoneLabelFor(null) || 'guild time';
  return `\nTimes were read as ${zone}. In another timezone? Add the \`timezone\` option once and I'll remember it (visiting the website sets it too).`;
}

// Resolves a freeform time like "9:30pm", "930pm", "2130" or "930et" to the UTC
// instant it occurs today in the guild's timezone, for the /announce command.
// Strips a trailing ET/EST/EDT (redundant — the guild only operates in one zone)
// and expands compact digit shorthand ("930" -> "9:30") before handing off to
// loa.js's am/pm resolution — bare digits with no am/pm are read as 24-hour,
// same convention used everywhere else in this file, so the confirmation
// message always echoes the resolved time back for the officer to sanity-check.
function parseAnnounceTime(input) {
  let s = String(input || '').trim().replace(/\s*(et|est|edt)$/i, '').trim();
  const compact = /^(\d{1,2})(\d{2})\s*([ap]\.?m\.?)?$/i.exec(s);
  if (compact) s = `${compact[1]}:${compact[2]}${compact[3] ? ` ${compact[3]}` : ''}`;

  const hhmm = createLoa.parseTimeOfDay(s);
  if (!hhmm) return null;
  const [hour, minute] = hhmm.split(':').map(Number);
  return createEliteTimers.guildTimeToday(hour, minute);
}

let client = null;
let ready = false;
let eliteTimers = null;
let loa = null;
let identities = null;
let attendance = null;
let signups = null;
let lateAttendance = null;
let memberTimezones = null;
let polls = null;
let questionnaires = null;
let vods = null;
let sweepTimer = null;

function start(supabase) {
  if (!BOT_TOKEN || !GUILD_ID) {
    console.warn('⚠️  Discord gateway disabled — BOT_TOKEN or GUILD_ID missing.');
    return;
  }

  eliteTimers = supabase ? createEliteTimers(supabase) : null;
  identities = supabase ? createIdentities(supabase) : null;
  loa = supabase ? createLoa(supabase, identities) : null;
  attendance = supabase ? createAttendance(supabase) : null;
  signups = supabase ? createEventSignups(supabase, identities, loa) : null;
  lateAttendance = supabase ? createLateAttendance(supabase, identities) : null;
  memberTimezones = supabase ? createMemberTimezones(supabase) : null;
  polls = supabase ? createPolls(supabase) : null;
  questionnaires = supabase ? createQuestionnaires(supabase) : null;
  vods = supabase ? createVods(supabase, { identities, loa }) : null;

  client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
    ],
  });

  client.once('clientReady', async () => {
    ready = true;
    console.log('✅ Discord gateway connected');
    // /announce has no supabase dependency, so commands are always (re)registered
    // once the bot connects, regardless of which optional modules are configured.
    await registerCommands();
    startSignupSweep();
  });

  client.on('interactionCreate', handleInteraction);

  client.on('error', (err) => console.error('Discord gateway error:', err.message));

  client.login(BOT_TOKEN).catch((err) => {
    console.error('❌ Discord gateway login failed:', err.message);
  });
}

function getGuild() {
  if (!ready || !client) return null;
  return client.guilds.cache.get(GUILD_ID) || null;
}

// ── /elitetimer, /elitetimers, /loa ──────────────────────────────────────────
async function registerCommands() {
  if (!CLIENT_ID) {
    console.warn('⚠️  DISCORD_CLIENT_ID missing — commands were not registered.');
    return;
  }
  const commands = [];

  if (eliteTimers) {
    const reportCommand = new SlashCommandBuilder()
      .setName('elitetimer')
      .setDescription('Report an elite boss kill and start its respawn timer.')
      .addStringOption((opt) =>
        opt.setName('location').setDescription('Where it was killed').setRequired(true)
          .addChoices(...eliteTimers.locations.map((name) => ({ name, value: name })))
      )
      .addStringOption((opt) =>
        opt.setName('time').setDescription('Kill time, e.g. 6:40pm').setRequired(true)
      );

    const listCommand = new SlashCommandBuilder()
      .setName('elitetimers')
      .setDescription('Show the current respawn status of all elite bosses.');

    commands.push(reportCommand.toJSON(), listCommand.toJSON());
  }

  if (loa) {
    const loaCommand = new SlashCommandBuilder()
      .setName('loa')
      .setDescription('Manage your leave of absence.')
      .addSubcommand((sub) =>
        sub.setName('event')
          .setDescription('Request LOA for a single date — one event, or everything from a time onward.')
          .addStringOption((opt) => opt.setName('reason').setDescription('Visible to officers only').setRequired(true))
          // Optional, and so after `reason`: Discord rejects a required option
          // listed below an optional one. Blank means tonight; the dropdown
          // saves typing YYYY-MM-DD, since Discord has no date-picker option.
          .addStringOption((opt) => opt.setName('date').setDescription('Pick a date, or leave blank for today').setRequired(false).setAutocomplete(true))
          .addStringOption((opt) => opt.setName('event').setDescription('Which event (leave blank + set a start time for "everything after X")').setRequired(false).setAutocomplete(true))
          .addStringOption((opt) => opt.setName('start_time').setDescription('Absent from this time onward, in your time, e.g. 9:00 PM (blank = just the picked event)').setRequired(false))
          .addStringOption((opt) => opt.setName('end_time').setDescription('Back after this time, in your time, e.g. 10:00 PM (blank = out for the rest of the day)').setRequired(false))
          .addStringOption((opt) => opt.setName('timezone').setDescription(TIMEZONE_OPTION_HELP).setRequired(false).setAutocomplete(true))
          .addUserOption((opt) => opt.setName('member').setDescription('Officers only: submit on behalf of this member').setRequired(false))
      )
      .addSubcommand((sub) =>
        sub.setName('range')
          .setDescription('Request LOA for a date range.')
          .addStringOption((opt) => opt.setName('start_date').setDescription('First night you\u2019re out — pick from the list').setRequired(true).setAutocomplete(true))
          .addStringOption((opt) => opt.setName('end_date').setDescription('Last night you\u2019re out — pick from the list').setRequired(true).setAutocomplete(true))
          .addStringOption((opt) => opt.setName('reason').setDescription('Visible to officers only').setRequired(true))
          .addUserOption((opt) => opt.setName('member').setDescription('Officers only: submit on behalf of this member').setRequired(false))
      )
      .addSubcommand((sub) =>
        sub.setName('recurring')
          .setDescription('Always out on the same day every week, until cancelled.')
          .addStringOption((opt) => opt.setName('day').setDescription('Day of the week').setRequired(true)
            .addChoices(...DAY_NAMES.map((name, value) => ({ name, value: String(value) }))))
          .addStringOption((opt) => opt.setName('reason').setDescription('Visible to officers only').setRequired(true))
          .addStringOption((opt) => opt.setName('event').setDescription('Leave blank for the whole day').setRequired(false).setAutocomplete(true))
          .addStringOption((opt) => opt.setName('start_time').setDescription('Absent from this time onward, in your time, e.g. 9:00 PM (blank = all day)').setRequired(false))
          .addStringOption((opt) => opt.setName('end_time').setDescription('Back after this time, in your time, e.g. 10:00 PM (blank = out for the rest of the day)').setRequired(false))
          .addStringOption((opt) => opt.setName('timezone').setDescription(TIMEZONE_OPTION_HELP).setRequired(false).setAutocomplete(true))
          .addUserOption((opt) => opt.setName('member').setDescription('Officers only: submit on behalf of this member').setRequired(false))
      )
      .addSubcommand((sub) =>
        sub.setName('cancel')
          .setDescription('Cancel one of your upcoming LOAs (officers: anyone’s).')
          .addStringOption((opt) => opt.setName('entry').setDescription('Which LOA to cancel').setRequired(true).setAutocomplete(true))
      );

    commands.push(loaCommand.toJSON());
  }

  if (attendance) {
    const attendanceCommand = new SlashCommandBuilder()
      .setName('attendance')
      .setDescription('Officers: snap a voice channel and log attendance for a scheduled event.')
      .addStringOption((opt) =>
        opt.setName('event').setDescription('Which scheduled event').setRequired(true).setAutocomplete(true)
      )
      .addChannelOption((opt) =>
        opt.setName('channel').setDescription('Voice channel to snap (defaults to your current voice channel)')
          .addChannelTypes(ChannelType.GuildVoice).setRequired(false)
      )
      .addStringOption((opt) =>
        opt.setName('date').setDescription('Night, YYYY-MM-DD (defaults to tonight) — fill this in before the event for another night').setRequired(false)
      );

    commands.push(attendanceCommand.toJSON());

    // The one attendance command that is NOT officer-gated: a member asking to
    // be added to a night the snapshot missed. It writes a request, never an
    // attendance row.
    //
    // The event option is autocompleted, and the autocomplete IS the 24-hour
    // window: a member with nothing eligible sees an empty list, which reads as
    // "nothing to do here" rather than as being told no. The window is
    // re-checked server-side on submit regardless — a list being short is not a
    // permission check.
    const lateCommand = new SlashCommandBuilder()
      .setName('attendance-late')
      .setDescription("Ask an officer to add you to a night you attended but the snapshot missed.")
      .addStringOption((opt) =>
        opt.setName('event').setDescription('Which night').setRequired(true).setAutocomplete(true)
      )
      .addStringOption((opt) =>
        opt.setName('reason').setDescription('Anything that helps the officer decide').setRequired(false)
      );
    commands.push(lateCommand.toJSON());
  }

  // Send the VOD for a night that needs one, from any channel. The event list
  // is autocompleted with the nights this member owes one for, so there is
  // nothing to guess; the reply is only ever shown to them.
  if (vods) {
    const vodCommand = new SlashCommandBuilder()
      .setName('vod')
      .setDescription('Send your VOD for a night that needs one.')
      .addStringOption((opt) =>
        opt.setName('link').setDescription('Link to your VOD (YouTube, Medal, Twitch…)').setRequired(true).setMaxLength(500)
      )
      .addStringOption((opt) =>
        opt.setName('event').setDescription('Which night').setRequired(true).setAutocomplete(true)
      );
    commands.push(vodCommand.toJSON());
  }

  // No supabase dependency — this just posts a message, so it's always available
  // once the bot itself is running (missing channel/role config is reported at
  // run time instead of skipping registration).
  const announceCommand = new SlashCommandBuilder()
    .setName('announce')
    .setDescription('Officers: post a timed announcement (e.g. "get into CTA Comms") with a dynamic timestamp.')
    .addStringOption((opt) =>
      opt.setName('time').setDescription('e.g. 9:30pm, 930pm, 2130').setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('message').setDescription('Use {time} to place the time inline, e.g. "roll call {time} in CTA comms"').setRequired(false)
    )
    .addRoleOption((opt) =>
      opt.setName('role').setDescription('Role to ping (optional)').setRequired(false)
    );
  commands.push(announceCommand.toJSON());

  // Right-click a poll → Apps → Check poll votes. Officers only, checked when
  // it runs (like /announce), and the answer is only ever shown to them.
  commands.push(new ContextMenuCommandBuilder()
    .setName(POLL_CHECK_COMMAND)
    .setType(ApplicationCommandType.Message)
    .toJSON());

  try {
    const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
    console.log(`✅ Registered ${commands.length} slash command(s)`);
  } catch (err) {
    console.error('❌ Failed to register commands:', err.message);
  }
}

async function handleInteraction(interaction) {
  if (interaction.isAutocomplete()) return handleAutocomplete(interaction);
  // Buttons are namespaced by customId prefix so each family owns its own
  // handler: 'sg:' signups, 'et:' elite timers. Anything else falls through
  // rather than being handed to whichever handler happens to be first.
  if (interaction.isButton()) {
    if (interaction.customId.startsWith('et:')) return handleEliteButton(interaction);
    if (interaction.customId.startsWith('pl:')) return handlePollButton(interaction);
    if (interaction.customId.startsWith('qn:')) return handleQuestionnaireButton(interaction);
    if (interaction.customId.startsWith('rd:')) return handleRaidButton(interaction);
    if (interaction.customId.startsWith('vd:')) return handleVodButton(interaction);
    return handleSignupButton(interaction);
  }
  // Modals: the signup post's LOA reason box, a poll's write-in box, a
  // questionnaire's form, and the Send VOD box.
  if (interaction.isModalSubmit()) {
    if (interaction.customId.startsWith('sg:loaform:')) return handleSignupLoaForm(interaction);
    if (interaction.customId.startsWith('pl:wform:')) return handlePollWriteInForm(interaction);
    if (interaction.customId.startsWith('qn:form:')) return handleQuestionnaireForm(interaction);
    if (interaction.customId.startsWith('vd:form:')) return handleVodForm(interaction);
    return;
  }
  if (interaction.isMessageContextMenuCommand()) {
    if (interaction.commandName === POLL_CHECK_COMMAND) return handlePollCheck(interaction);
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName === 'elitetimer') return handleReport(interaction);
  if (interaction.commandName === 'elitetimers') return handleList(interaction);
  if (interaction.commandName === 'loa') return handleLoa(interaction);
  if (interaction.commandName === 'attendance') return handleAttendance(interaction);
  if (interaction.commandName === 'attendance-late') return handleAttendanceLate(interaction);
  if (interaction.commandName === 'announce') return handleAnnounce(interaction);
  if (interaction.commandName === 'vod') return handleVodCommand(interaction);
}

async function handleReport(interaction) {
  // Ack immediately — Discord requires a response within 3s, and the Supabase
  // round-trip below can occasionally be slower than that. Deferring buys 15 minutes.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (!eliteTimers) {
    return interaction.editReply('Elite timers are not configured right now.');
  }

  const location = interaction.options.getString('location');
  const timeInput = interaction.options.getString('time');
  const killedAt = eliteTimers.parseGuildTimeToday(timeInput);
  if (!killedAt) {
    return interaction.editReply(`Couldn't understand "${timeInput}" as a time. Try something like \`6:40pm\`.`);
  }

  try {
    const row = await eliteTimers.report(location, killedAt, interaction.user.username);
    const killedUnix = Math.floor(new Date(row.killed_at).getTime() / 1000);
    const spawnUnix = Math.floor(new Date(row.next_spawn_at).getTime() / 1000);
    // Edit the ephemeral placeholder to a quiet confirmation, then post the actual
    // timer info as a normal public follow-up — deleting the placeholder first caused
    // a "message could not be loaded" flash in Discord's client.
    await interaction.editReply('Recorded ✅');
    await interaction.followUp(
      `**${location}** killed at <t:${killedUnix}:t> — next spawn <t:${spawnUnix}:F> (<t:${spawnUnix}:R>).`
    );
  } catch (err) {
    console.error('elitetimer command error:', err.message);
    await interaction.editReply('Something went wrong saving that timer.');
  }
}

// ── THE TIMER BOARD ─────────────────────────────────────────────────────────
// One renderer shared by /elitetimers and every button that changes something,
// so the board can never disagree with itself depending on how it was drawn.
//
// Relative timestamps (<t:…:R>) are rendered live by Discord, so a board left
// in a channel keeps counting down on its own — the Refresh button is only for
// the parts that are text ("spawn window open" vs "spawns in"), and for picking
// up a report someone made with the command instead of a button.
async function eliteBoard() {
  const rows = await eliteTimers.all();
  const byLocation = Object.fromEntries(rows.map((r) => [r.location, r]));
  const now = Date.now();

  const lines = eliteTimers.locations.map((loc) => {
    const row = byLocation[loc];
    if (!row) return `**${loc}** — no report yet`;
    const spawnUnix = Math.floor(new Date(row.next_spawn_at).getTime() / 1000);
    if (new Date(row.next_spawn_at).getTime() > now) {
      return `**${loc}** — spawns <t:${spawnUnix}:R> (<t:${spawnUnix}:t>)`;
    }
    return `**${loc}** — spawn window open (last reported <t:${spawnUnix}:R>)`;
  });

  return {
    content: `${lines.join('\n')}\n\n-# Tap a boss to report it killed **just now**. Use \`/elitetimer\` for a kill that happened earlier.`,
    components: eliteButtons(byLocation, now),
  };
}

// A button per location, five to a row (Discord's limit), plus Refresh.
//
// Success styling for a boss whose window is open — the one you are most
// likely to be reporting — and Secondary for one still on cooldown, so a
// mistaken tap is visually distinct before you make it rather than after.
function eliteButtons(byLocation, now) {
  const buttons = eliteTimers.locations.map((loc) => {
    const row = byLocation[loc];
    const due = !row || new Date(row.next_spawn_at).getTime() <= now;
    return new ButtonBuilder()
      .setCustomId(`et:kill:${loc}`)
      .setLabel(loc)
      .setStyle(due ? ButtonStyle.Success : ButtonStyle.Secondary);
  });
  buttons.push(new ButtonBuilder().setCustomId('et:refresh').setLabel('↻').setStyle(ButtonStyle.Secondary));

  const rows = [];
  for (let i = 0; i < buttons.length; i += 5) {
    rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
  }
  return rows;
}

async function handleList(interaction) {
  await interaction.deferReply();

  if (!eliteTimers) {
    return interaction.editReply('Elite timers are not configured right now.');
  }

  try {
    await interaction.editReply(await eliteBoard());
  } catch (err) {
    console.error('elitetimers command error:', err.message);
    await interaction.editReply('Something went wrong reading the timers.');
  }
}

// ── ELITE TIMER BUTTONS ─────────────────────────────────────────────────────
// customId carries everything needed to act, so a board posted last week still
// works after a redeploy. No collector, for the same reason the signup buttons
// don't use one: collectors live in memory and die with the process, which
// would silently kill every board already in the channel.
//
//   et:kill:<location>              tap a boss on the board
//   et:refresh                      redraw the board
//   et:force:<messageId>:<location> confirm an overwrite (see below)
//
// The confirm step exists because reporting is destructive and a button is much
// easier to misclick than a typed command: it overwrites the stored timer and
// the previous kill time is gone. Tapping a boss that is ALREADY due needs no
// confirmation — there is nothing useful to lose. Tapping one still on cooldown
// asks first, because that is either a genuine early kill or a fat finger, and
// only the person tapping knows which.
async function handleEliteButton(interaction) {
  if (!eliteTimers) {
    return interaction.reply({ content: 'Elite timers are not configured right now.', flags: MessageFlags.Ephemeral });
  }

  const [, action, ...rest] = interaction.customId.split(':');

  try {
    if (action === 'refresh') {
      return await interaction.update(await eliteBoard());
    }

    if (action === 'kill') {
      // Location names may contain anything but were split on ':', so rejoin.
      const location = rest.join(':');
      if (!eliteTimers.locations.includes(location)) {
        return await interaction.reply({ content: `"${location}" isn't a tracked location any more.`, flags: MessageFlags.Ephemeral });
      }

      const existing = (await eliteTimers.all()).find((r) => r.location === location);
      const nextSpawn = existing ? new Date(existing.next_spawn_at).getTime() : 0;
      if (nextSpawn > Date.now()) {
        const spawnUnix = Math.floor(nextSpawn / 1000);
        return await interaction.reply({
          content: `**${location}** isn't due until <t:${spawnUnix}:t> (<t:${spawnUnix}:R>). Report it killed just now anyway?`,
          flags: MessageFlags.Ephemeral,
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
              .setCustomId(`et:force:${interaction.message.id}:${location}`)
              .setLabel('Yes, killed just now').setStyle(ButtonStyle.Danger),
          )],
        });
      }

      // The button is ON the board, so updating this interaction redraws it —
      // one atomic edit, no message id needed.
      const confirmation = await reportElite(interaction, location);
      await interaction.update(await eliteBoard());
      await interaction.followUp({ content: confirmation, flags: MessageFlags.Ephemeral });
      return undefined;
    }

    if (action === 'force') {
      const [messageId, ...locParts] = rest;
      const location = locParts.join(':');
      if (!eliteTimers.locations.includes(location)) {
        return await interaction.update({ content: `"${location}" isn't a tracked location any more.`, components: [] });
      }
      const confirmation = await reportElite(interaction, location);
      // Here the interaction's message is the ephemeral prompt, not the board.
      // Replacing it removes the confirm button so it can't be pressed twice.
      await interaction.update({ content: confirmation, components: [] });
      // The board is a different message, reached by the id the customId
      // carried. Best-effort: the timer is already saved, and a board that
      // failed to redraw must not read as a report that failed.
      const board = await interaction.channel?.messages.fetch(messageId).catch(() => null);
      if (board) await board.edit(await eliteBoard()).catch((err) => console.error('elite board redraw failed:', err.message));
      return undefined;
    }
  } catch (err) {
    console.error('elite timer button error:', err.message);
    const msg = { content: 'Something went wrong saving that timer.', flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) await interaction.followUp(msg).catch(() => {});
    else await interaction.reply(msg).catch(() => {});
  }
  return undefined;
}

// Records the kill at NOW and returns the line telling the tapper what it did.
// Attribution matches the slash command's, so a board report and a typed one
// are indistinguishable in the record.
async function reportElite(interaction, location) {
  const row = await eliteTimers.report(location, new Date(), displayNameFor(interaction.user));
  const spawnUnix = Math.floor(new Date(row.next_spawn_at).getTime() / 1000);
  return `**${location}** killed — next spawn <t:${spawnUnix}:t> (<t:${spawnUnix}:R>).`;
}

// ── /loa ──────────────────────────────────────────────────────────────────
// Matches the display name website logins use (see auth.js) rather than the
// guild nickname, so the same member shows up the same way in both places.
function displayNameFor(user) {
  return user.globalName || user.username || 'Member';
}

function isAdminMember(interaction) {
  const officerRoles = adminRoleIds();
  if (!officerRoles.length) return false;
  const roles = interaction.member?.roles?.cache;
  if (!roles) return false;
  return officerRoles.some((r) => roles.has(r));
}

// Who an LOA submission is for. Defaults to the invoker; if they passed the
// `member` option, this submits on that member's behalf instead — but only
// if the invoker actually holds an admin role, checked here rather than
// trusted from the option existing.
function resolveTarget(interaction) {
  const targetUser = interaction.options.getUser('member');
  if (!targetUser) {
    return { discordId: interaction.user.id, displayName: displayNameFor(interaction.user), onBehalf: false };
  }
  if (!isAdminMember(interaction)) {
    return { error: "Only officers can submit an LOA on someone else's behalf." };
  }
  return { discordId: targetUser.id, displayName: displayNameFor(targetUser), onBehalf: true };
}

// Renders a YYYY-MM-DD calendar date as a Discord timestamp tag (noon UTC —
// these are date-only values, so the exact hour doesn't matter, just the day).
function discordDate(dateStr) {
  const unix = Math.floor(new Date(`${dateStr}T12:00:00Z`).getTime() / 1000);
  return `<t:${unix}:D>`;
}

// Posts an LOA submission to the configured channel. Best-effort — a failure
// here (missing channel, missing permissions) shouldn't undo the LOA itself,
// which is already recorded by the time this runs. Returns the sent message's
// id (so the caller can remember it for later cleanup) or null if nothing sent.
async function announceLoa(text) {
  const loaChannel = loaChannelId();
  if (!loaChannel) return null;
  const guild = getGuild();
  const channel = guild?.channels.cache.get(loaChannel);
  if (!channel?.isTextBased()) {
    console.error(`LOA announce error: channel ${loaChannel} not found or not text-based (check the LOA channel in Guild Settings and the bot's permissions).`);
    return null;
  }
  try {
    const message = await channel.send(text);
    return message.id;
  } catch (err) {
    console.error('LOA announce error:', err.message);
    return null;
  }
}

// Renders the announcement line for an LOA entry. Kept in one place so an LOA
// filed on the website reads exactly like one filed with /loa — the two paths
// used to build this text separately, which is how they drift apart.
//
// Times are stored on the guild's clock and posted that way, labelled ("9:00 PM
// ET"), whatever clock the member typed them on.
function loaAnnouncement({ type, displayName, eventName, eventDate, startDate, endDate, dayOfWeek, startTime, endTime }) {
  const scope = eventName ? ` for **${eventName}**` : '';
  const timeRange = guildTimeRange(startTime, endTime, type === 'event' ? eventDate : null);
  if (type === 'range') {
    return `📋 **${displayName}** is on LOA — ${discordDate(startDate)} to ${discordDate(endDate)}`;
  }
  if (type === 'recurring') {
    return `📋 **${displayName}** is always on LOA every **${DAY_NAMES[dayOfWeek]}**${timeRange}${scope}`;
  }
  return `📋 **${displayName}** is on LOA${scope} — ${discordDate(eventDate)}${timeRange}`;
}

// Announces an LOA entry. Returns the message id so the caller can record it on
// the row — recording is left to the caller because each one holds its own loa
// instance (the gateway's is null until start() runs).
async function announceLoaEntry(entry) {
  return announceLoa(loaAnnouncement(entry));
}

// The same line, from a stored loa_entries row (plus the event_name the caller
// looked up) rather than the camelCase shape submit hands over.
function loaRowAnnouncement(entry) {
  return loaAnnouncement({
    type: entry.type,
    displayName: entry.display_name || 'Someone',
    eventName: entry.event_name,
    eventDate: entry.event_date,
    startDate: entry.start_date,
    endDate: entry.end_date,
    dayOfWeek: entry.day_of_week,
    startTime: entry.start_time,
    endTime: entry.end_time,
  });
}

// Rewrites an LOA's channel post after the entry is edited, so the channel
// never shows dates the LOA no longer has. Edited rather than reposted: a new
// message would bump it to the bottom and read as a second absence. Best-effort
// like deleteLoaMessage — a post someone removed by hand just stays removed.
async function editLoaMessage(messageId, entry) {
  const loaChannel = loaChannelId();
  if (!messageId || !loaChannel || !entry) return;
  const guild = getGuild();
  const channel = guild?.channels.cache.get(loaChannel);
  if (!channel?.isTextBased()) return;
  try {
    await channel.messages.edit(messageId, loaRowAnnouncement(entry));
  } catch (err) {
    console.error('LOA message edit error:', err.message);
  }
}

// Deletes a previously-announced LOA message when its entry is cancelled.
// Best-effort: an already-deleted message (e.g. an officer removed it by hand)
// or a missing channel/permission just gets logged, not surfaced to the caller
// — the LOA record is already gone by the time this runs either way.
async function deleteLoaMessage(messageId) {
  const loaChannel = loaChannelId();
  if (!messageId || !loaChannel) return;
  const guild = getGuild();
  const channel = guild?.channels.cache.get(loaChannel);
  if (!channel?.isTextBased()) return;
  try {
    await channel.messages.delete(messageId);
  } catch (err) {
    console.error('LOA message delete error:', err.message);
  }
}

// DMs one person when an LOA is cancelled.
//
// This exists because cancelling is the only LOA event that leaves no trace.
// Filing one posts to the LOA channel; cancelling *deletes* that post — the
// evidence is removed rather than added to — so anyone planning a night around
// who's out has no way to notice that someone came back. A DM is the point: it
// lands with the one person keeping track, which a channel post doesn't.
//
// Best-effort throughout, and never awaited by its callers. The LOA is already
// gone by the time this runs; a closed DM or an offline bot must not turn a
// successful cancellation into an error the member sees.
async function notifyLoaCancelled(entry, actor) {
  const target = loaNotifyDiscordId();
  if (!ready || !client || !target || !entry) return;

  // No point telling someone what they just did themselves.
  if (actor?.id && String(actor.id) === String(target)) return;

  // Same wording as the original announcement, so the notice reads as the
  // undoing of a specific post rather than as a separate kind of event.
  const summary = loaRowAnnouncement(entry).replace(/^📋 /, '');

  // Who cancelled it, but only when that isn't the member themselves —
  // "cancelled by an officer" is the part worth knowing, and saying "cancelled
  // by Sam" under Sam's own LOA is noise.
  const byOther = actor?.id && String(actor.id) !== String(entry.discord_id);
  const lines = [
    `🚫 **LOA cancelled** — was: ${summary}`,
    byOther ? `Cancelled by **${actor.name || actor.id}**.` : null,
    entry.reason ? `Original reason: ${String(entry.reason).slice(0, 300)}` : null,
  ].filter(Boolean);

  try {
    const user = await client.users.fetch(String(target));
    await user.send(lines.join('\n'));
  } catch (err) {
    console.warn(`LOA cancellation DM to ${target} failed:`, err.message);
  }
}

// One date lifted out of a standing absence, or put back. Worth a DM for the
// same reason a cancellation is (migration 018): somebody planning that night
// has the member down as out, and a change that only ever REMOVES a row is
// invisible to them — the board just quietly has one fewer name on it.
//
// `skipped` true means they're now available that night; false means the
// standing rule applies again after all.
async function notifyLoaOccurrence(entry, date, skipped, actor) {
  const target = loaNotifyDiscordId();
  if (!ready || !client || !target || !entry) return;
  if (actor?.id && String(actor.id) === String(target)) return;

  const who = entry.display_name || 'Someone';
  const scope = entry.event_name ? ` for **${entry.event_name}**` : '';
  const rule = `every **${DAY_NAMES[entry.day_of_week]}**${scope}`;

  const byOther = actor?.id && String(actor.id) !== String(entry.discord_id);
  const lines = [
    skipped
      ? `✅ **${who}** is available on ${discordDate(date)} after all — their standing LOA ${rule} still stands otherwise.`
      : `📋 **${who}** is back on LOA for ${discordDate(date)} — their standing LOA ${rule} applies again.`,
    byOther ? `Changed by **${actor.name || actor.id}**.` : null,
  ].filter(Boolean);

  try {
    const user = await client.users.fetch(String(target));
    await user.send(lines.join('\n'));
  } catch (err) {
    console.warn(`LOA occurrence DM to ${target} failed:`, err.message);
  }
}

// An LOA changed after it was filed. The channel post is rewritten in place
// (editLoaMessage), which is exactly the kind of change nobody notices, so the
// person tracking absences gets the before and after. Same rules as the
// cancellation notice: never to the person who made the change, and never
// awaited by its caller.
async function notifyLoaEdited(before, after, actor) {
  const target = loaNotifyDiscordId();
  if (!ready || !client || !target || !before || !after) return;
  if (actor?.id && String(actor.id) === String(target)) return;

  const was = loaRowAnnouncement(before).replace(/^📋 /, '');
  const now = loaRowAnnouncement(after).replace(/^📋 /, '');
  const reasonChanged = (before.reason || '') !== (after.reason || '');
  // Saved without changing anything — nothing to tell anyone.
  if (was === now && !reasonChanged) return;

  const byOther = actor?.id && String(actor.id) !== String(after.discord_id);
  const lines = [
    `✏️ **LOA changed** — was: ${was}`,
    was !== now ? `Now: ${now}` : null,
    reasonChanged && after.reason ? `New reason: ${String(after.reason).slice(0, 300)}` : null,
    byOther ? `Changed by **${actor.name || actor.id}**.` : null,
  ].filter(Boolean);

  try {
    const user = await client.users.fetch(String(target));
    await user.send(lines.join('\n'));
  } catch (err) {
    console.warn(`LOA edit DM to ${target} failed:`, err.message);
  }
}

async function handleLoa(interaction) {
  const sub = interaction.options.getSubcommand();
  if (sub === 'event') return handleLoaEvent(interaction);
  if (sub === 'range') return handleLoaRange(interaction);
  if (sub === 'recurring') return handleLoaRecurring(interaction);
  if (sub === 'cancel') return handleLoaCancel(interaction);
}

async function handleLoaEvent(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa) return interaction.editReply('LOA tracking is not configured right now.');

  const target = resolveTarget(interaction);
  if (target.error) return interaction.editReply(target.error);

  // Blank is tonight — the guild night, so a 12:30am filing lands on the
  // evening it belongs to.
  const date = interaction.options.getString('date') || createLoa.todayInGuildTz();
  const eventScheduleId = interaction.options.getString('event');
  const startTimeRaw = interaction.options.getString('start_time');
  const endTimeRaw = interaction.options.getString('end_time');
  const reason = interaction.options.getString('reason') || '';
  if (!eventScheduleId && !startTimeRaw) return interaction.editReply('Pick an event, a start time, or both.');

  const localStart = startTimeRaw ? loa.parseTimeOfDay(startTimeRaw) : null;
  if (startTimeRaw && !localStart) {
    return interaction.editReply(`Couldn't read "${startTimeRaw}" as a time — try something like 9:00 PM or 21:00.`);
  }
  const localEnd = endTimeRaw ? loa.parseTimeOfDay(endTimeRaw) : null;
  if (endTimeRaw && !localEnd) {
    return interaction.editReply(`Couldn't read "${endTimeRaw}" as a time — try something like 9:00 PM or 21:00.`);
  }
  const zone = await invokerTimezone(interaction);
  if (zone.error) return interaction.editReply(zone.error);
  // Typed on the member's clock; stored on the guild's.
  const startTime = localStart && createLoa.localToGuildTime(localStart, zone.tz, date);
  const endTime = localEnd && createLoa.localToGuildTime(localEnd, zone.tz, date);

  try {
    // displayName comes back resolved to the member's site alias — target's is
    // only the Discord-side fallback for someone with no identity row.
    const { id, displayName, eventName } = await loa.submitEvent({
      discordId: target.discordId,
      displayName: target.displayName,
      eventDate: date,
      eventScheduleId,
      startTime,
      endTime,
      reason,
    });
    const scope = eventName ? ` for **${eventName}**` : '';
    const timeRange = guildTimeRange(startTime, endTime, date) + localTimeNote(startTime, endTime, zone.tz, date);
    await interaction.editReply((target.onBehalf
      ? `Recorded ✅ — LOA submitted for **${displayName}** on ${date}${timeRange}${scope}.`
      : `Recorded ✅ — LOA submitted for ${date}${timeRange}${scope}.`) + unknownZoneHint(startTime, zone.tz));
    const messageId = await announceLoaEntry({
      type: 'event', displayName, eventName, eventDate: date, startTime, endTime,
    });
    if (messageId) await loa.setMessageId(id, messageId);
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong submitting that LOA.');
  }
}

async function handleLoaRange(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa) return interaction.editReply('LOA tracking is not configured right now.');

  const target = resolveTarget(interaction);
  if (target.error) return interaction.editReply(target.error);

  const startDate = interaction.options.getString('start_date');
  const endDate = interaction.options.getString('end_date');
  const reason = interaction.options.getString('reason') || '';

  try {
    const { id, displayName } = await loa.submitRange({
      discordId: target.discordId,
      displayName: target.displayName,
      startDate, endDate, reason,
    });
    await interaction.editReply(target.onBehalf
      ? `Recorded ✅ — LOA submitted for **${displayName}**, ${startDate} to ${endDate}.`
      : `Recorded ✅ — LOA submitted for ${startDate} to ${endDate}.`);
    const messageId = await announceLoaEntry({
      type: 'range', displayName, startDate, endDate,
    });
    if (messageId) await loa.setMessageId(id, messageId);
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong submitting that LOA.');
  }
}

async function handleLoaRecurring(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa) return interaction.editReply('LOA tracking is not configured right now.');

  const target = resolveTarget(interaction);
  if (target.error) return interaction.editReply(target.error);

  const dow = parseInt(interaction.options.getString('day'), 10);
  const eventScheduleId = interaction.options.getString('event') || null;
  const startTimeRaw = interaction.options.getString('start_time') || null;
  const endTimeRaw = interaction.options.getString('end_time') || null;
  const reason = interaction.options.getString('reason') || '';

  const localStart = startTimeRaw ? loa.parseTimeOfDay(startTimeRaw) : null;
  if (startTimeRaw && !localStart) {
    return interaction.editReply(`Couldn't read "${startTimeRaw}" as a time — try something like 9:00 PM or 21:00.`);
  }
  const localEnd = endTimeRaw ? loa.parseTimeOfDay(endTimeRaw) : null;
  if (endTimeRaw && !localEnd) {
    return interaction.editReply(`Couldn't read "${endTimeRaw}" as a time — try something like 9:00 PM or 21:00.`);
  }
  const zone = await invokerTimezone(interaction);
  if (zone.error) return interaction.editReply(zone.error);
  // A weekly rule has no date of its own, so the next night it covers decides
  // daylight saving. Not a valid day yet? submitRecurring rejects it below.
  const night = Number.isInteger(dow) && dow >= 0 && dow <= 6 ? createLoa.nextNightOn(dow) : null;
  const startTime = localStart && createLoa.localToGuildTime(localStart, zone.tz, night);
  const endTime = localEnd && createLoa.localToGuildTime(localEnd, zone.tz, night);

  try {
    const { id, displayName, eventName } = await loa.submitRecurring({
      discordId: target.discordId,
      displayName: target.displayName,
      dayOfWeek: dow,
      eventScheduleId,
      startTime,
      endTime,
      reason,
    });
    const scope = eventName ? ` for **${eventName}**` : '';
    const timeRange = guildTimeRange(startTime, endTime, null) + localTimeNote(startTime, endTime, zone.tz, night);
    await interaction.editReply((target.onBehalf
      ? `Recorded ✅ — **${displayName}** is now always out on **${DAY_NAMES[dow]}**${timeRange}${scope}.`
      : `Recorded ✅ — you're now always out on **${DAY_NAMES[dow]}**${timeRange}${scope}.`) + unknownZoneHint(startTime, zone.tz));
    const messageId = await announceLoaEntry({
      type: 'recurring', displayName, eventName, dayOfWeek: dow, startTime, endTime,
    });
    if (messageId) await loa.setMessageId(id, messageId);
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong submitting that LOA.');
  }
}

async function handleLoaCancel(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa) return interaction.editReply('LOA tracking is not configured right now.');

  const id = interaction.options.getString('entry');
  if (!id) return interaction.editReply('No LOA selected — pick one from the list.');

  try {
    // Officers can cancel anyone's LOA from Discord (matches the website,
    // where the LOA Board's cancel button shows for admins on any entry);
    // everyone else can only cancel their own, enforced in loa.cancel().
    const { messageId, entry } = await loa.cancel(id, interaction.user.id, isAdminMember(interaction));
    await interaction.editReply('Cancelled ✅');
    await deleteLoaMessage(messageId);
    // Not awaited: the cancellation is done and the member has been told, so a
    // slow or closed DM shouldn't sit in front of either.
    notifyLoaCancelled(entry, {
      id: interaction.user.id,
      name: interaction.member?.displayName || interaction.user.username,
    }).catch(() => {});
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong cancelling that LOA.');
  }
}

async function handleAutocomplete(interaction) {
  if (interaction.commandName === 'attendance') return autocompleteAttendanceEvent(interaction);
  if (interaction.commandName === 'attendance-late') return autocompleteLateEvent(interaction);
  if (interaction.commandName === 'vod') return autocompleteVodEvent(interaction);
  if (interaction.commandName !== 'loa') return interaction.respond([]).catch(() => {});
  if (interaction.options.getFocused(true).name === 'timezone') {
    return interaction.respond(timezoneChoices(interaction.options.getFocused())).catch(() => {});
  }
  const sub = interaction.options.getSubcommand();
  if (sub === 'event') return autocompleteLoaEvent(interaction);
  if (sub === 'range') return autocompleteLoaRange(interaction);
  if (sub === 'recurring') return autocompleteLoaRecurring(interaction);
  if (sub === 'cancel') return autocompleteLoaCancel(interaction);
  return interaction.respond([]).catch(() => {});
}

// Only the events on the night being logged: tonight, or the night in the
// `date` option when the officer has filled that in first. The whole week used
// to be offered, and picking Tuesday's event while logging Wednesday filed the
// snap against the wrong event. eventsForDate maps after-midnight events back
// to their night, so tonight's 12:30am boss is offered and tomorrow's isn't.
async function autocompleteAttendanceEvent(interaction) {
  if (!attendance || !loa) return interaction.respond([]).catch(() => {});
  const focused = interaction.options.getFocused().toLowerCase();
  const dateInput = interaction.options.getString('date');
  const date = dateInput && loa.isValidDate(dateInput) ? dateInput : createLoa.todayInGuildTz();
  const events = await loa.eventsForDate(date);
  // That night's one-offs too (signups with no schedule entry), as
  // `signup:<id>` so the two kinds of id can't collide. Soft-failed: the weekly
  // events are still worth offering without them.
  const oneOffs = signups ? await signups.oneOffsOn(date).catch(() => []) : [];
  if (events.length === 0 && oneOffs.length === 0) {
    // A placeholder, not an empty list: Discord shows "no options" for an
    // empty one, which reads as broken rather than "nothing runs tonight".
    return interaction.respond([{ name: `— nothing scheduled on ${date} —`, value: 'none' }]).catch(() => {});
  }
  // Labelled by the night it belongs to, matching how the guild talks about
  // it — an after-midnight event is stored on the next calendar day, so
  // DAY_NAMES[e.day_of_week] alone would name the wrong night.
  const weekly = events.map((e) => {
    const night = DAY_NAMES[createLoa.guildDayOfWeek(e.day_of_week, e.event_time)];
    const late = createLoa.isAfterMidnight(e.event_time) ? ' night' : '';
    return {
      name: e.event_time ? `${e.name} (${night}${late}, ${fmt12h(e.event_time)})` : `${e.name} (${night})`,
      value: e.id,
    };
  });
  const night = DAY_NAMES[new Date(`${date}T12:00:00`).getDay()];
  const single = oneOffs.map((o) => ({
    name: `${o.title} (one-off, ${night}${o.event_time ? `, ${fmt12h(o.event_time)}` : ''})`.slice(0, 100),
    value: `signup:${o.id}`,
  }));
  const choices = [...weekly, ...single]
    .filter((c) => c.name.toLowerCase().includes(focused))
    .slice(0, 25);
  await interaction.respond(choices).catch(() => {});
}

// 25 guild nights as autocomplete choices for the /loa date fields, starting
// at `from` (tonight by default) — Discord has no date-picker option type, so
// this is the nearest thing. Today and Tomorrow are labelled against `today`
// whatever the list starts from, so an end-date list that begins at the start
// date still names tonight correctly. Each choice can be found by what someone would type: "fri",
// "friday", "nov 14", "11/14" or "2026-11-14". A complete YYYY-MM-DD outside
// the list is offered as typed, so dates further out still work.
function loaDateChoices(today, query = '', from = today) {
  const base = new Date(`${from}T12:00:00Z`);
  const todayMs = new Date(`${today}T12:00:00Z`).getTime();
  const thisYear = new Date(todayMs).getUTCFullYear();
  const fmt = (d, opts) => d.toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
  const days = Array.from({ length: 25 }, (_, i) => {
    const d = new Date(base.getTime() + i * 86_400_000);
    const value = d.toISOString().slice(0, 10);
    const short = fmt(d, { weekday: 'short', month: 'short', day: 'numeric' })
      + (d.getUTCFullYear() !== thisYear ? `, ${d.getUTCFullYear()}` : '');
    const offset = Math.round((d.getTime() - todayMs) / 86_400_000);
    const name = offset === 0 ? `Today — ${short}` : offset === 1 ? `Tomorrow — ${short}` : short;
    const haystack = [
      name, value,
      fmt(d, { weekday: 'long' }), fmt(d, { month: 'long', day: 'numeric' }),
      `${d.getUTCMonth() + 1}/${d.getUTCDate()}`,
    ].join(' ').toLowerCase();
    return { name, value, haystack };
  });
  const q = String(query).trim().toLowerCase();
  const choices = days
    .filter((c) => !q || c.haystack.includes(q))
    .map(({ name, value }) => ({ name, value }));
  if (/^\d{4}-\d{2}-\d{2}$/.test(q) && !choices.some((c) => c.value === q)) {
    choices.unshift({ name: q, value: q });
  }
  return choices.slice(0, 25);
}

// Both range fields get the date list. The end date's starts at the chosen
// start date, so it can't offer a night before it — or at tonight when the
// start is blank or unreadable.
async function autocompleteLoaRange(interaction) {
  const focusedOption = interaction.options.getFocused(true);
  const today = createLoa.todayInGuildTz();
  let from = today;
  if (focusedOption.name === 'end_date') {
    const start = interaction.options.getString('start_date');
    if (loa && loa.isValidDate(start)) from = start;
  }
  await interaction.respond(loaDateChoices(today, focusedOption.value, from)).catch(() => {});
}

async function autocompleteLoaEvent(interaction) {
  if (!loa) return interaction.respond([]).catch(() => {});
  const focusedOption = interaction.options.getFocused(true);
  if (focusedOption.name === 'date') {
    return interaction.respond(loaDateChoices(createLoa.todayInGuildTz(), focusedOption.value)).catch(() => {});
  }
  // No date yet means tonight, the same default the command itself applies.
  const date = interaction.options.getString('date') || createLoa.todayInGuildTz();
  if (!loa.isValidDate(date)) return interaction.respond([]).catch(() => {});

  const focused = interaction.options.getFocused().toLowerCase();
  const events = await loa.eventsForDate(date);
  if (events.length === 0) {
    return interaction.respond([{ name: '— no events scheduled that day —', value: '' }]).catch(() => {});
  }
  const choices = events
    .filter((e) => e.name.toLowerCase().includes(focused))
    .slice(0, 25)
    .map((e) => ({ name: e.event_time ? `${e.name} (${e.event_time})` : e.name, value: e.id }));
  await interaction.respond(choices).catch(() => {});
}

// `event` is optional here (blank = whole day), so unlike autocompleteLoaEvent
// there's no placeholder needed for the zero-results case — the field just
// shows no suggestions and the member leaves it blank.
async function autocompleteLoaRecurring(interaction) {
  if (!loa) return interaction.respond([]).catch(() => {});
  const day = interaction.options.getString('day');
  const dow = day === null ? NaN : parseInt(day, 10);
  if (!Number.isInteger(dow) || dow < 0 || dow > 6) return interaction.respond([]).catch(() => {});

  const focused = interaction.options.getFocused().toLowerCase();
  const events = await loa.eventsForDay(dow);
  const choices = events
    .filter((e) => e.name.toLowerCase().includes(focused))
    .slice(0, 25)
    .map((e) => ({ name: e.event_time ? `${e.name} (${e.event_time})` : e.name, value: e.id }));
  await interaction.respond(choices).catch(() => {});
}

async function autocompleteLoaCancel(interaction) {
  if (!loa) return interaction.respond([]).catch(() => {});
  const admin = isAdminMember(interaction);
  const entries = admin ? await loa.all(true) : await loa.mine(interaction.user.id);
  const today = createLoa.todayInGuildTz();
  const upcoming = entries.filter((e) => {
    if (e.type === 'event') return e.event_date >= today;
    if (e.type === 'range') return e.end_date >= today;
    return true; // recurring — always current until explicitly cancelled
  });
  if (upcoming.length === 0) {
    return interaction.respond([{ name: '— no upcoming LOAs —', value: '' }]).catch(() => {});
  }
  const label = (e) => {
    const who = admin ? `${e.display_name} — ` : '';
    if (e.type === 'event') return `${who}Event — ${e.event_date}`;
    if (e.type === 'range') return `${who}Range — ${e.start_date} to ${e.end_date}`;
    return `${who}Recurring — ${DAY_NAMES[e.day_of_week]}`;
  };
  const focused = interaction.options.getFocused().toLowerCase();
  const choices = upcoming
    .map((e) => ({ name: label(e), value: e.id }))
    .filter((c) => c.name.toLowerCase().includes(focused))
    .slice(0, 25);
  await interaction.respond(choices).catch(() => {});
}

// ── /attendance ───────────────────────────────────────────────────────────
async function handleAttendance(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!attendance) return interaction.editReply('Attendance tracking is not configured right now.');
  if (!isAdminMember(interaction)) return interaction.editReply('Officers only.');

  const picked = interaction.options.getString('event');
  const dateInput = interaction.options.getString('date');
  const eventDate = dateInput || createLoa.todayInGuildTz();
  if (!loa.isValidDate(eventDate)) return interaction.editReply('Date must be in YYYY-MM-DD format.');

  if (picked === 'none') {
    return interaction.editReply(`Nothing is scheduled on ${eventDate}. Add it to the schedule on the Event Calendar first.`);
  }
  // The list only offers this night's events, but a value can still arrive
  // from a stale list (the date changed after the event was picked). Refused
  // rather than filed: the wrong event against a night is a quiet error that
  // misreports everyone's attendance for it.
  //
  // A one-off (`signup:<id>`) is recorded as a night with no schedule id under
  // its own title — how the Event Calendar matches attendance back to it.
  let ev;
  let eventScheduleId = null;
  if (picked.startsWith('signup:')) {
    const one = signups ? await signups.get(picked.slice('signup:'.length)).catch(() => null) : null;
    if (!one || one.event_schedule_id || one.status === 'cancelled') {
      return interaction.editReply('Unknown event — pick one from the list.');
    }
    if (one.event_date !== eventDate) {
      return interaction.editReply(`${one.title} isn't on ${eventDate}. Pick the event again after setting the date.`);
    }
    ev = { name: one.title };
  } else {
    ev = await attendance.getScheduleEvent(picked);
    if (!ev) return interaction.editReply('Unknown event — pick one from the list.');
    if (createLoa.guildDayOfWeek(ev.day_of_week, ev.event_time) !== new Date(`${eventDate}T12:00:00`).getDay()) {
      return interaction.editReply(`${ev.name} doesn't run on ${eventDate}. Pick the event again after setting the date.`);
    }
    eventScheduleId = picked;
  }

  // Three ways to find the channel, in order of how specific the intent is:
  // what the officer named on the command, where they are sitting, and the
  // guild's configured default. The default is last so it can never override
  // someone who said what they meant — but it is there so /attendance works
  // from a text channel, which is where officers usually run it.
  const channelOpt = interaction.options.getChannel('channel');
  const configuredVoice = attendanceVoiceChannelId();
  const channel = channelOpt
    || interaction.member?.voice?.channel
    || (configuredVoice ? getGuild()?.channels.cache.get(configuredVoice) : null);
  if (!channel) {
    return interaction.editReply(
      "You're not in a voice channel, and no default is set. Name one with the `channel` option, "
      + 'or pick an attendance voice channel in Guild Settings.'
    );
  }

  const members = getVoiceMembers(channel.id);
  if (members.length === 0) return interaction.editReply('No one is in that voice channel right now.');

  const ids = await identities.load();
  members.forEach((m) => { m.name = ids.displayNameFor(m.id, m.name); });

  try {
    await attendance.createEvent({ title: ev.name, eventDate, eventScheduleId, attendees: members });
  } catch (err) {
    return interaction.editReply(err.message || 'Something went wrong saving that attendance.');
  }

  let names = members.map((m) => m.name).join(', ');
  const header = `✅ Logged attendance for **${ev.name}** — ${eventDate} — ${members.length} member(s): `;
  if (header.length + names.length > 1900) {
    names = `${names.slice(0, 1900 - header.length)}…`;
  }
  await interaction.editReply(`${header}${names}`);

  notifyAttendance(members, ev.name, eventDate).catch(() => {});
}

// ── /attendance-late ──────────────────────────────────────────────────────
// The list a member could actually file against: recent nights they weren't
// snapped for, inside the 24-hour window, with no pending ask already. All of
// that is decided by lateAttendance.eligibleEvents, so this and the website
// can't drift apart about who may ask for what.
async function autocompleteLateEvent(interaction) {
  if (!lateAttendance) return interaction.respond([]).catch(() => {});
  try {
    const focused = interaction.options.getFocused().toLowerCase();
    const events = await lateAttendance.eligibleEvents(interaction.user.id);
    const choices = events
      .filter((e) => String(e.title || '').toLowerCase().includes(focused))
      .slice(0, 25)
      .map((e) => ({
        name: `${e.title}${e.event_date ? ` — ${e.event_date}` : ''}`.slice(0, 100),
        value: e.id,
      }));
    await interaction.respond(choices).catch(() => {});
  } catch (err) {
    console.error('attendance-late autocomplete error:', err.message);
    await interaction.respond([]).catch(() => {});
  }
}

async function handleAttendanceLate(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!lateAttendance) return interaction.editReply('Attendance tracking is not configured right now.');

  try {
    const out = await lateAttendance.request({
      eventId: interaction.options.getString('event'),
      // The invoker, always. There is no member option on this command and
      // there should not be one — adding someone else is an officer action,
      // and it lives on the website where it is audited.
      discordId: interaction.user.id,
      displayName: displayNameFor(interaction.user),
      reason: interaction.options.getString('reason'),
    });
    await interaction.editReply(
      `Asked an officer to add you to **${out.event_title}**. You'll get a DM either way.`
    );
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong filing that request.');
  }
}

// A DM, not a channel post. Being turned down is between the member and the
// officers — announcing it to the guild would make asking cost something, and
// the whole point is that correcting a missed snapshot should be cheap.
async function notifyLateAttendance(request) {
  if (!ready || !client || !request?.discord_id) return;
  const title = request.event?.title || 'that night';
  const text = request.status === 'approved'
    ? `✅ You've been added to attendance for **${title}**.`
    : `❌ Your late attendance request for **${title}** wasn't approved. Talk to an officer if you think that's wrong.`;
  try {
    const user = await client.users.fetch(String(request.discord_id));
    await user.send(text);
  } catch (err) {
    // Closed DMs are the common case and are not an error worth surfacing —
    // the decision is recorded either way, and the member sees it on the site.
    console.warn(`Late attendance DM to ${request.discord_id} failed:`, err.message);
  }
}

// ── VODs: the DM, its Send VOD button, and /vod ───────────────────────────
// A night that needs VODs DMs everyone it counted, once attendance has been
// taken and again before the deadline (backend/vods.js decides when; the sweep
// below sends). Each DM is about one night, so its Send VOD button already
// knows which night the link is for. /vod does the same from any channel, with
// the night picked from the ones this member owes. All three save through
// vods.submit(), the same call the My VODs page makes.

// The site's My VODs page, for a link button on the DM. Only when APP_URL is a
// full address; the default '/' means the site runs on the same host as the
// API and the bot has nowhere absolute to point.
const vodsPageUrl = () => {
  const base = String(process.env.APP_URL || '');
  return /^https?:\/\//i.test(base) ? `${base.replace(/\/+$/, '')}/vods` : null;
};

const unixOf = (iso) => Math.floor(Date.parse(iso) / 1000);

// "Sun, Nov 29" for a guild night.
const nightLabel = (dateStr) => new Date(`${dateStr}T12:00:00Z`)
  .toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });

// The DM. `kind` is 'after' (the night has been logged), 'reminder' (the
// deadline is close) or 'manual' (an officer pressed DM the missing).
function vodDm(night, kind, now = Date.now()) {
  const due = unixOf(night.due_at);
  const what = `**${escapeMd(night.title)}** on ${discordDate(night.event_date)}`;
  const lead = kind === 'after'
    ? `🎥 ${what} needs a VOD from everyone who was there, and you were counted. It's due <t:${due}:f> (<t:${due}:R>).`
    : Date.parse(night.due_at) <= now
      ? `⏰ We still need your VOD for ${what}. It was due <t:${due}:R>; send it anyway and it'll be marked late.`
      : `⏰ We still need your VOD for ${what}. It's due <t:${due}:f> (<t:${due}:R>).`;
  return `${lead}\nPut your recording on YouTube (unlisted is fine), Medal or Twitch, then press **Send VOD** and paste the link. \`/vod\` works too.`;
}

function vodButtons(eventId) {
  const row = new ActionRowBuilder().addComponents(new ButtonBuilder()
    .setCustomId(`vd:send:${eventId}`).setLabel('Send VOD').setEmoji('🎥').setStyle(ButtonStyle.Primary));
  const url = vodsPageUrl();
  if (url) row.addComponents(new ButtonBuilder().setLabel('Open My VODs').setStyle(ButtonStyle.Link).setURL(url));
  return [row];
}

function vodModal(eventId) {
  const input = new TextInputBuilder()
    .setCustomId('url')
    .setLabel('Link to your VOD (YouTube, Medal, Twitch)')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(500)
    .setPlaceholder('https://youtu.be/…');
  return new ModalBuilder()
    .setCustomId(`vd:form:${eventId}`)
    .setTitle('Send your VOD')
    .addComponents(new ActionRowBuilder().addComponents(input));
}

// What the member is told once a link is saved. `again` is how to change it.
function vodSavedReply(out, again) {
  const what = `**${escapeMd(out.event_title)}** (${nightLabel(out.event_date)})`;
  const late = out.status === 'late' ? ", marked late since it's past the deadline" : '';
  return `✅ ${out.changed ? 'Link changed' : 'VOD saved'} for ${what}${late}. Officers can watch it now.\n-# ${again} to change it.`;
}

// A modal has to be the first response, so this can't defer or look anything
// up: the night is checked when the form comes back.
async function handleVodButton(interaction) {
  const [, action, id] = interaction.customId.split(':');
  if (action !== 'send' || !id) return;
  if (!vods) return interaction.reply({ content: 'VODs are not available right now.', flags: MessageFlags.Ephemeral });
  return interaction.showModal(vodModal(id));
}

async function handleVodForm(interaction) {
  const id = interaction.customId.slice('vd:form:'.length);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!vods) return interaction.editReply('VODs are not available right now.');
  try {
    const out = await vods.submit({
      eventId: id,
      discordId: interaction.user.id,
      displayName: displayNameFor(interaction.user),
      url: interaction.fields.getTextInputValue('url'),
      via: 'dm',
    });
    return interaction.editReply(vodSavedReply(out, 'Press Send VOD again'));
  } catch (err) {
    if (!err.status) console.error('VOD form error:', err.message);
    return interaction.editReply(err.status ? err.message : 'Something went wrong saving that VOD. Try again.');
  }
}

// The nights this member owes a VOD for, soonest deadline first, then ones
// they've sent (picking one of those changes the link).
async function autocompleteVodEvent(interaction) {
  if (!vods) return interaction.respond([]).catch(() => {});
  try {
    const focused = interaction.options.getFocused().toLowerCase();
    const rows = await vods.choicesFor(interaction.user.id);
    if (!rows.length) {
      return interaction.respond([{ name: '— no nights need a VOD from you —', value: 'none' }]).catch(() => {});
    }
    const state = { owed: 'still needed', missing: 'past the deadline', sent: 'sent, pick to change the link', late: 'sent late, pick to change the link' };
    const choices = rows
      .map((r) => ({
        name: `${r.title} · ${nightLabel(r.event_date)} · ${state[r.status] || r.status}`.slice(0, 100),
        value: r.id,
      }))
      .filter((c) => c.name.toLowerCase().includes(focused))
      .slice(0, 25);
    await interaction.respond(choices).catch(() => {});
  } catch (err) {
    console.error('vod autocomplete error:', err.message);
    await interaction.respond([]).catch(() => {});
  }
}

async function handleVodCommand(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!vods) return interaction.editReply('VODs are not available right now.');
  const eventId = interaction.options.getString('event');
  if (!eventId || eventId === 'none') return interaction.editReply("You don't owe a VOD for any night right now.");
  try {
    const out = await vods.submit({
      eventId,
      discordId: interaction.user.id,
      displayName: displayNameFor(interaction.user),
      url: interaction.options.getString('link'),
      via: 'command',
    });
    return interaction.editReply(vodSavedReply(out, 'Run /vod again'));
  } catch (err) {
    if (!err.status) console.error('/vod error:', err.message);
    return interaction.editReply(err.status ? err.message : 'Something went wrong saving that VOD. Try again.');
  }
}

// Nights whose VOD DMs are being sent from this process, so a double-pressed
// DM the missing, or one pressed mid-sweep, doesn't DM everyone twice.
const vodDmsInFlight = new Set();

// DMs everyone who still owes a VOD for a night (or just `onlyIds`). Returns
// { count, done } like sendSignupReminder: the route answers with the count,
// the sweep waits for `done`.
async function sendVodDms(eventId, { kind = 'manual', onlyIds = null } = {}) {
  if (!ready || !client || !vods) throw gatewayError(503, "The Discord bot isn't connected right now.");
  const key = String(eventId);
  if (vodDmsInFlight.has(key)) {
    if (kind === 'manual') throw gatewayError(409, 'VOD DMs for this night are already going out.');
    return { count: 0, done: Promise.resolve() };
  }
  vodDmsInFlight.add(key);
  try {
    const { night, members } = await vods.owedBy(eventId, { onlyIds });
    if (!night.required) throw gatewayError(400, `${night.title} doesn't need VODs. Switch it on first.`);
    const content = vodDm(night, kind);
    const done = (async () => {
      for (const m of members) {
        try {
          const user = await client.users.fetch(m.discord_id);
          await user.send({ content, components: vodButtons(night.id), allowedMentions: { parse: [] } });
        } catch (err) {
          // Closed DMs are the usual reason. The page still shows them as owing one.
          console.warn(`VOD DM to ${m.discord_id} failed:`, err.message);
        }
        await new Promise((r) => setTimeout(r, DM_PACING_MS));
      }
    })().finally(() => vodDmsInFlight.delete(key));
    return { count: members.length, done };
  } catch (err) {
    vodDmsInFlight.delete(key);
    throw err;
  }
}

// ── /announce ─────────────────────────────────────────────────────────────
// ── CHECK POLL VOTES ────────────────────────────────────────────────────────
// Who has and hasn't voted in a Discord poll, measured against the member
// role list the site uses everywhere else. A member can appear under several
// answers in a multiple-choice poll. Voters without the member role are still
// listed under what they picked — a vote is a vote — but only members can be
// "not voted".
const POLL_CHECK_COMMAND = 'Check poll votes';
const DISCORD_MESSAGE_LIMIT = 2000;

// Discord hands voters out 100 at a time.
async function fetchAllVoters(answer) {
  const ids = [];
  let after;
  for (let page = 0; page < 50; page++) {
    const batch = await answer.voters.fetch({ after, limit: 100 });
    batch.forEach((u) => { if (!u.bot) ids.push(u.id); });
    if (batch.size < 100) break;
    after = batch.lastKey();
  }
  return ids;
}

// The report as Discord messages, each under the 2000-character limit. Pure,
// so it can be tested: `answers` is [{ text, voterIds }], `roster` the member
// list [{ id, name }], `nameFor(id)` resolves anyone, member or not.
// `writeIns`, for the bot's polls that take them, is [{ id, text }] with the
// text already markdown-escaped; someone who only wrote in has voted.
function pollReport({ question, answers, roster, nameFor, closed = false, writeIns = null }) {
  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });
  const memberIds = new Set(roster.map((m) => String(m.id)));
  const voted = new Set([
    ...answers.flatMap((a) => a.voterIds.map(String)),
    ...(writeIns || []).map((w) => String(w.id)),
  ]);
  const membersVoted = roster.filter((m) => voted.has(String(m.id))).length;
  const notVoted = roster.filter((m) => !voted.has(String(m.id))).map((m) => nameFor(m.id)).sort(byName);

  const lines = [
    `📊 **${question || 'Poll'}**${closed ? ' (closed)' : ''}`,
    `**${membersVoted} of ${roster.length}** members have voted.`,
    '',
  ];
  answers.forEach((a) => {
    const names = a.voterIds.map((id) => nameFor(id) + (memberIds.has(String(id)) ? '' : ' *(not a member)*')).sort(byName);
    lines.push(`**${a.text || 'Option'} (${names.length})**`, names.length ? names.join(', ') : '—', '');
  });
  if (writeIns) {
    // One line each, since every answer is different.
    const entries = writeIns
      .map((w) => ({ name: nameFor(w.id) + (memberIds.has(String(w.id)) ? '' : ' *(not a member)*'), text: w.text }))
      .sort((a, b) => byName(a.name, b.name));
    lines.push(`**✏️ Written in (${entries.length})**`);
    if (entries.length) entries.forEach((e) => lines.push(`${e.name}: “${e.text}”`)); else lines.push('—');
    lines.push('');
  }
  lines.push(`**❌ Haven't voted (${notVoted.length})**`, notVoted.length ? notVoted.join(', ') : 'Everyone has voted 🎉');
  return splitIntoMessages(lines);
}

// Report lines as Discord messages, each under the 2000-character limit:
// split on line breaks, and a line that is itself too long on its commas.
function splitIntoMessages(lines) {
  const pieces = lines.flatMap((line) => {
    if (line.length <= DISCORD_MESSAGE_LIMIT - 10) return [line];
    const parts = [];
    let cur = '';
    line.split(', ').forEach((name) => {
      const next = cur ? `${cur}, ${name}` : name;
      if (next.length > DISCORD_MESSAGE_LIMIT - 10) { parts.push(cur); cur = name; } else cur = next;
    });
    if (cur) parts.push(cur);
    return parts;
  });
  const messages = [];
  let msg = '';
  pieces.forEach((p) => {
    const next = msg ? `${msg}\n${p}` : p;
    if (next.length > DISCORD_MESSAGE_LIMIT) { messages.push(msg); msg = p; } else msg = next;
  });
  if (msg.trim()) messages.push(msg);
  return messages;
}

async function handlePollCheck(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!isAdminMember(interaction)) return interaction.editReply('Officers only.');

  const poll = interaction.targetMessage?.poll;
  if (!poll) return interaction.editReply("That message isn't a poll. Right-click the poll itself and pick Apps → Check poll votes.");

  try {
    const [roster, ids] = await Promise.all([
      listMembers(),
      identities ? identities.load().catch(() => null) : null,
    ]);
    const answers = [];
    for (const answer of poll.answers.values()) {
      answers.push({ text: answer.text, voterIds: await fetchAllVoters(answer) });
    }

    // Names as the site shows them: the alias if there is one, else the
    // member's server name, else whatever Discord calls a non-member.
    const userName = new Map();
    for (const answer of poll.answers.values()) {
      answer.voters?.cache?.forEach((u) => userName.set(u.id, displayNameFor(u)));
    }
    const nameFor = reportNameFor(roster, ids, userName);

    const messages = pollReport({
      question: poll.question?.text, answers, roster, nameFor,
      closed: Boolean(poll.resultsFinalized || (poll.expiresAt && poll.expiresAt.getTime() <= Date.now())),
    });
    await interaction.editReply({ content: messages[0], allowedMentions: { parse: [] } });
    for (const extra of messages.slice(1)) {
      await interaction.followUp({ content: extra, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
  } catch (err) {
    console.error('Poll check error:', err.message);
    await interaction.editReply("Couldn't read that poll's votes. Check the bot can see that channel and read its message history.");
  }
}

// ── POLLS ───────────────────────────────────────────────────────────────────
// The bot's own polls (backend/polls.js), made on the website's Polls page.
// The post shows only how many votes each option has. A vote is a button
// click, confirmed privately to the voter; who voted for what is shown only to
// officers, privately, through the "Who voted" button — the same report as the
// "Check poll votes" command on Discord's own polls.
const escapeMd = (text) => String(text).replace(/([\\*_`~|>])/g, '\\$1');

// Write-ins show only as a count here, like every option: what was written,
// and by whom, is for the officers' "Who voted" button.
function pollEmbed(poll, votes, writeIns = []) {
  const { counts, writeIns: written, voters } = createPolls.tally(poll, votes, writeIns);
  const open = createPolls.isOpen(poll);
  const line = (label, n) => {
    const filled = voters ? Math.round((n / voters) * 10) : 0;
    const share = voters ? ` (${Math.round((n / voters) * 100)}%)` : '';
    return `**${label}**\n${'▰'.repeat(filled)}${'▱'.repeat(10 - filled)}  ${n} vote${n === 1 ? '' : 's'}${share}`;
  };
  const options = poll.options.map((opt, i) => line(`${i + 1}. ${escapeMd(opt)}`, counts[i]));
  if (poll.write_in) options.push(line('✏️ Written in', written));
  const closes = poll.closes_at ? Math.floor(Date.parse(poll.closes_at) / 1000) : null;
  const status = open
    ? (closes ? ` · closes <t:${closes}:R>` : '')
    : ' · **Poll closed**';
  return {
    title: `📊 ${poll.question}`.slice(0, 256),
    description: `${options.join('\n\n')}\n\n${voters} voted${status}`,
    color: open ? 0xc9973a : 0x6b7280,
    footer: {
      text: `${open ? (poll.multi ? 'Pick as many as you like' : 'Pick one') : ''}`
        + `${open && poll.write_in ? ' or write your own' : ''}${open ? ' · ' : ''}`
        + 'Votes are private — only officers can see who voted',
    },
  };
}

// A button per option while open (five to a row), then a row with "Write my
// own" (while open, if the poll takes write-ins) and the officers' "Who
// voted" button, which stays after it closes.
function pollComponents(poll) {
  const rows = [];
  const open = createPolls.isOpen(poll);
  if (open) {
    for (let i = 0; i < poll.options.length; i += 5) {
      rows.push(new ActionRowBuilder().addComponents(poll.options.slice(i, i + 5).map((opt, j) => new ButtonBuilder()
        .setCustomId(`pl:v:${poll.id}:${i + j}`).setLabel(String(opt).slice(0, 80)).setStyle(ButtonStyle.Primary))));
    }
  }
  const last = [];
  if (open && poll.write_in) {
    last.push(new ButtonBuilder()
      .setCustomId(`pl:w:${poll.id}`).setLabel('Write my own').setEmoji('✏️').setStyle(ButtonStyle.Secondary));
  }
  last.push(new ButtonBuilder()
    .setCustomId(`pl:who:${poll.id}`).setLabel('Who voted (officers)').setEmoji('🔒').setStyle(ButtonStyle.Secondary));
  rows.push(new ActionRowBuilder().addComponents(last));
  return rows;
}

// The "Write my own" pop-up, filled with what they wrote last time so they
// can edit it. Saving it empty takes it back. Discord caps a modal title at 45.
function pollWriteInModal(poll, current = '') {
  const input = new TextInputBuilder()
    .setCustomId('answer')
    .setLabel('Your answer (only officers see who wrote it)')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(createPolls.MAX_WRITE_IN)
    .setPlaceholder('Leave empty to take your answer back');
  if (current) input.setValue(current);
  const title = String(poll.question);
  return new ModalBuilder()
    .setCustomId(`pl:wform:${poll.id}`)
    .setTitle(title.length > 45 ? `${title.slice(0, 44)}…` : title)
    .addComponents(new ActionRowBuilder().addComponents(input));
}

async function pollChannel(channelId) {
  const channel = getGuild()?.channels.cache.get(channelId);
  return channel?.isTextBased() ? channel : null;
}

// Posts a new poll and records where. Throws, so the website can say why.
async function postPoll(pollId) {
  if (!ready || !polls) throw new Error('The Discord bot is not connected right now.');
  const poll = await polls.load(pollId);
  const channel = await pollChannel(poll.channel_id);
  if (!channel) throw new Error("That channel wasn't found, or the bot can't see it.");
  const message = await channel.send({ embeds: [pollEmbed(poll, [])], components: pollComponents(poll) });
  await polls.setMessage(poll.id, channel.id, message.id);
  return message.id;
}

async function renderPoll(pollId) {
  if (!ready || !polls) return;
  try {
    const poll = await polls.load(pollId);
    if (!poll.message_id) return;
    const channel = await pollChannel(poll.channel_id);
    if (!channel) return;
    const [votes, writeIns] = await Promise.all([polls.votesFor(pollId), polls.writeInsFor(poll)]);
    await channel.messages.edit(poll.message_id, {
      embeds: [pollEmbed(poll, votes, writeIns)],
      components: pollComponents(poll),
    });
  } catch (err) {
    console.error('Poll render error:', err.message);
  }
}

// Same coalescing as refreshSignupMessage, so a burst of votes is one edit.
function refreshPoll(pollId) {
  const key = `poll:${pollId}`;
  if (!pollId || pendingRenders.has(key)) return;
  pendingRenders.set(key, setTimeout(() => {
    pendingRenders.delete(key);
    renderPoll(pollId);
  }, RENDER_DEBOUNCE_MS));
}

async function deletePollMessage(poll) {
  if (!ready || !poll?.message_id) return;
  try {
    const channel = await pollChannel(poll.channel_id);
    if (channel) await channel.messages.delete(poll.message_id);
  } catch (err) {
    console.error('Poll message delete error:', err.message);
  }
}

async function handlePollButton(interaction) {
  const [, action, id, index] = interaction.customId.split(':');

  // A modal has to be the first response, so this one isn't deferred. The
  // lookup is to refuse a closed poll and fill in their earlier answer.
  if (action === 'w') {
    const privately = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!polls) return privately('Polls are not available right now.');
    try {
      const { poll, answer } = await polls.myWriteIn(id, interaction.user.id);
      if (!createPolls.isOpen(poll)) return privately('This poll is closed.');
      if (!poll.write_in) return privately("This poll doesn't take written answers.");
      return interaction.showModal(pollWriteInModal(poll, answer));
    } catch (err) {
      if (!err.status) console.error('Poll write-in button error:', err.message);
      return privately(err.status ? err.message : 'Something went wrong — try again.');
    }
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!polls) return interaction.editReply('Polls are not available right now.');

  try {
    if (action === 'v') {
      const { poll, choices } = await polls.vote(id, interaction.user.id, displayNameFor(interaction.user), Number(index));
      refreshPoll(id);
      if (!choices.length) return interaction.editReply('Your vote was removed.');
      const picked = choices.map((i) => `**${escapeMd(poll.options[i])}**`).join(', ');
      return interaction.editReply(`🗳️ You voted for ${picked}. Only officers can see it.\n`
        + (poll.multi
          ? '-# Click an option again to take it off, or another to add it.'
          : '-# Click another option to switch, or the same one again to take your vote back.'));
    }

    if (action === 'who') {
      if (!isAdminMember(interaction)) return interaction.editReply('Only officers can see who voted.');
      const [poll, votes, roster, ids] = await Promise.all([
        polls.load(id),
        polls.votesFor(id),
        listMembers(),
        identities ? identities.load().catch(() => null) : null,
      ]);
      const writeIns = await polls.writeInsFor(poll);
      const nameFor = reportNameFor(roster, ids, new Map([...writeIns, ...votes].map((v) => [String(v.discord_id), v.display_name])));
      const answers = poll.options.map((text, i) => ({
        text, voterIds: votes.filter((v) => v.option_index === i).map((v) => String(v.discord_id)),
      }));
      const messages = pollReport({
        question: poll.question, answers, roster, nameFor, closed: !createPolls.isOpen(poll),
        writeIns: poll.write_in ? writeIns.map((w) => ({ id: String(w.discord_id), text: escapeMd(w.answer) })) : null,
      });
      await interaction.editReply({ content: messages[0], allowedMentions: { parse: [] } });
      for (const extra of messages.slice(1)) {
        await interaction.followUp({ content: extra, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      }
      return undefined;
    }
    return interaction.editReply('That button is out of date.');
  } catch (err) {
    if (!err.status) console.error('Poll button error:', err.message);
    return interaction.editReply(err.status ? err.message : 'Something went wrong — try again.');
  }
}

async function handlePollWriteInForm(interaction) {
  const id = interaction.customId.slice('pl:wform:'.length);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!polls) return interaction.editReply('Polls are not available right now.');
  try {
    const { poll, answer } = await polls.writeIn(id, interaction.user.id, displayNameFor(interaction.user),
      interaction.fields.getTextInputValue('answer'));
    refreshPoll(id);
    if (!answer) return interaction.editReply('Your written answer was removed.');
    return interaction.editReply(`✏️ You wrote in **${escapeMd(answer)}**. Only officers can see it.\n`
      + (poll.multi
        ? '-# Click Write my own again to change it, or save it empty to take it back.'
        : '-# This is your vote now, in place of any option you picked. Click an option to switch back.'));
  } catch (err) {
    if (!err.status) console.error('Poll write-in error:', err.message);
    return interaction.editReply(err.status ? err.message : 'Something went wrong — try again.');
  }
}

// Names for an officers' report, as the site shows them: the alias if there
// is one, else the member's server name, else the name they answered under.
function reportNameFor(roster, ids, answeredAs) {
  const rosterName = new Map(roster.map((m) => [String(m.id), m.name]));
  return (who) => {
    const fallback = rosterName.get(String(who)) || answeredAs.get(String(who)) || `<@${who}>`;
    return ids ? ids.displayNameFor(String(who), fallback) || fallback : fallback;
  };
}

// ── QUESTIONNAIRES ──────────────────────────────────────────────────────────
// The bot's questionnaires (backend/questionnaires.js), made on the website's
// Polls page: up to five questions, each picked from a dropdown or typed. The
// post lists the questions and how many have responded; "Fill in" opens a
// Discord form, filled with the member's earlier answers so they can change
// them. Who answered what is shown only to officers, privately, through the
// "Responses" button.
const fitLabel = (text, max = 45) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const questionHint = (q) => {
  if (q.type === 'text') return `typed answer${q.required ? '' : ' · optional'}`;
  if (q.all) return 'pick all';
  return (q.multi ? 'pick any' : 'pick one') + (q.required ? '' : ' · optional');
};

function questionnaireEmbed(questionnaire, respondents) {
  const open = createPolls.isOpen(questionnaire);
  const questions = questionnaire.questions.map((q, i) => {
    const head = `**${i + 1}. ${escapeMd(q.text)}**\n-# ${questionHint(q)}`;
    return q.type === 'choice' ? `${head}: ${fitLabel(q.options.map(escapeMd).join(' · '), 300)}` : head;
  });
  const closes = questionnaire.closes_at ? Math.floor(Date.parse(questionnaire.closes_at) / 1000) : null;
  const status = open ? (closes ? ` · closes <t:${closes}:R>` : '') : ' · **Closed**';
  return {
    title: fitLabel(`📋 ${questionnaire.title}`, 256),
    description: [questionnaire.intro, questions.join('\n\n'), `${respondents} responded${status}`].filter(Boolean).join('\n\n'),
    color: open ? 0xc9973a : 0x6b7280,
    footer: { text: 'Answers are private — only officers can see who said what' },
  };
}

function questionnaireComponents(questionnaire) {
  const buttons = [];
  if (createPolls.isOpen(questionnaire)) {
    buttons.push(new ButtonBuilder()
      .setCustomId(`qn:fill:${questionnaire.id}`).setLabel('Fill in').setEmoji('📝').setStyle(ButtonStyle.Primary));
  }
  buttons.push(new ButtonBuilder()
    .setCustomId(`qn:who:${questionnaire.id}`).setLabel('Responses (officers)').setEmoji('🔒').setStyle(ButtonStyle.Secondary));
  return [new ActionRowBuilder().addComponents(buttons)];
}

// The form: a dropdown or a text box per question. A label shows only 45
// characters, so a longer question is written out in full beneath it.
function questionnaireModal(questionnaire, previous = null) {
  const labels = questionnaire.questions.map((q, i) => {
    const label = new LabelBuilder().setLabel(fitLabel(q.text));
    const hint = questionHint(q);
    label.setDescription(q.text.length > 45 ? q.text : hint.charAt(0).toUpperCase() + hint.slice(1));
    const before = previous?.[i];
    if (q.type === 'text') {
      const input = new TextInputBuilder().setCustomId(`q${i}`).setStyle(TextInputStyle.Paragraph)
        .setRequired(q.required).setMaxLength(createQuestionnaires.LIMITS.answer);
      if (typeof before === 'string' && before) input.setValue(before);
      return label.setTextInputComponent(input);
    }
    // "Must pick all" asks Discord for every choice, so the form won't send
    // until each one is ticked.
    const picked = new Set(Array.isArray(before) ? before : []);
    return label.setStringSelectMenuComponent(new StringSelectMenuBuilder()
      .setCustomId(`q${i}`)
      .setPlaceholder(q.all ? 'Pick all' : q.multi ? 'Pick any' : 'Pick one')
      .setRequired(q.required)
      .setMinValues(q.all ? q.options.length : q.required ? 1 : 0)
      .setMaxValues(q.multi ? q.options.length : 1)
      .addOptions(q.options.map((opt, j) => ({ label: fitLabel(opt, 100), value: String(j), default: picked.has(j) }))));
  });
  return new ModalBuilder()
    .setCustomId(`qn:form:${questionnaire.id}`)
    .setTitle(fitLabel(questionnaire.title))
    .addLabelComponents(...labels);
}

// The submitted form as questionnaires.respond takes it. A question left
// blank may be missing from the submission altogether.
function readQuestionnaireForm(questionnaire, fields) {
  return questionnaire.questions.map((q, i) => {
    try {
      return q.type === 'text' ? fields.getTextInputValue(`q${i}`) : [...fields.getStringSelectValues(`q${i}`)];
    } catch {
      return q.type === 'text' ? '' : [];
    }
  });
}

// The officers' report as Discord messages. Pure, so it can be tested:
// `responses` is [{ discord_id, answers }], `roster` the member list.
function questionnaireReport({ title, questions, responses, roster, nameFor, closed = false }) {
  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });
  const memberIds = new Set(roster.map((m) => String(m.id)));
  const label = (id) => nameFor(id) + (memberIds.has(String(id)) ? '' : ' *(not a member)*');
  const responded = new Set(responses.map((r) => String(r.discord_id)));
  const membersResponded = roster.filter((m) => responded.has(String(m.id))).length;
  const notResponded = roster.filter((m) => !responded.has(String(m.id))).map((m) => nameFor(m.id)).sort(byName);

  const lines = [
    `📋 **${escapeMd(title)}**${closed ? ' (closed)' : ''}`,
    `**${membersResponded} of ${roster.length}** members have responded.`,
    '',
  ];
  questions.forEach((q, i) => {
    lines.push(`**${i + 1}. ${escapeMd(q.text)}**`);
    if (q.type === 'text') {
      const entries = responses
        .filter((r) => typeof r.answers?.[i] === 'string' && r.answers[i])
        .map((r) => ({ name: label(r.discord_id), text: escapeMd(r.answers[i]).replace(/\n+/g, ' / ') }))
        .sort((a, b) => byName(a.name, b.name));
      if (entries.length) entries.forEach((e) => lines.push(`${e.name}: “${e.text}”`)); else lines.push('—');
    } else {
      q.options.forEach((opt, j) => {
        const names = responses
          .filter((r) => Array.isArray(r.answers?.[i]) && r.answers[i].includes(j))
          .map((r) => label(r.discord_id)).sort(byName);
        lines.push(`• **${escapeMd(opt)}** (${names.length}): ${names.length ? names.join(', ') : '—'}`);
      });
    }
    lines.push('');
  });
  lines.push(`**❌ Haven't responded (${notResponded.length})**`,
    notResponded.length ? notResponded.join(', ') : 'Everyone has responded 🎉');
  return splitIntoMessages(lines);
}

// Posts a new questionnaire and records where. Throws, so the website can say why.
async function postQuestionnaire(id) {
  if (!ready || !questionnaires) throw new Error('The Discord bot is not connected right now.');
  const questionnaire = await questionnaires.load(id);
  const channel = await pollChannel(questionnaire.channel_id);
  if (!channel) throw new Error("That channel wasn't found, or the bot can't see it.");
  const message = await channel.send({
    embeds: [questionnaireEmbed(questionnaire, 0)], components: questionnaireComponents(questionnaire),
  });
  await questionnaires.setMessage(questionnaire.id, channel.id, message.id);
  return message.id;
}

async function renderQuestionnaire(id) {
  if (!ready || !questionnaires) return;
  try {
    const questionnaire = await questionnaires.load(id);
    if (!questionnaire.message_id) return;
    const channel = await pollChannel(questionnaire.channel_id);
    if (!channel) return;
    const responses = await questionnaires.responsesFor(id);
    await channel.messages.edit(questionnaire.message_id, {
      embeds: [questionnaireEmbed(questionnaire, responses.length)],
      components: questionnaireComponents(questionnaire),
    });
  } catch (err) {
    console.error('Questionnaire render error:', err.message);
  }
}

function refreshQuestionnaire(id) {
  const key = `questionnaire:${id}`;
  if (!id || pendingRenders.has(key)) return;
  pendingRenders.set(key, setTimeout(() => {
    pendingRenders.delete(key);
    renderQuestionnaire(id);
  }, RENDER_DEBOUNCE_MS));
}

async function deleteQuestionnaireMessage(questionnaire) {
  if (!ready || !questionnaire?.message_id) return;
  try {
    const channel = await pollChannel(questionnaire.channel_id);
    if (channel) await channel.messages.delete(questionnaire.message_id);
  } catch (err) {
    console.error('Questionnaire message delete error:', err.message);
  }
}

async function handleQuestionnaireButton(interaction) {
  const [, action, id] = interaction.customId.split(':');

  // A modal has to be the first response, so this one isn't deferred. The
  // lookup is to refuse a closed one and fill in their earlier answers.
  if (action === 'fill') {
    const privately = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (!questionnaires) return privately('Questionnaires are not available right now.');
    try {
      const { questionnaire, answers } = await questionnaires.myResponse(id, interaction.user.id);
      if (!createPolls.isOpen(questionnaire)) return privately('This questionnaire is closed.');
      return interaction.showModal(questionnaireModal(questionnaire, answers));
    } catch (err) {
      if (!err.status) console.error('Questionnaire button error:', err.message);
      return privately(err.status ? err.message : 'Something went wrong — try again.');
    }
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!questionnaires) return interaction.editReply('Questionnaires are not available right now.');
  if (action !== 'who') return interaction.editReply('That button is out of date.');
  if (!isAdminMember(interaction)) return interaction.editReply('Only officers can see the responses.');

  try {
    const [questionnaire, responses, roster, ids] = await Promise.all([
      questionnaires.load(id),
      questionnaires.responsesFor(id),
      listMembers(),
      identities ? identities.load().catch(() => null) : null,
    ]);
    const nameFor = reportNameFor(roster, ids, new Map(responses.map((r) => [String(r.discord_id), r.display_name])));
    const messages = questionnaireReport({
      title: questionnaire.title, questions: questionnaire.questions, responses, roster, nameFor,
      closed: !createPolls.isOpen(questionnaire),
    });
    await interaction.editReply({ content: messages[0], allowedMentions: { parse: [] } });
    for (const extra of messages.slice(1)) {
      await interaction.followUp({ content: extra, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
    return undefined;
  } catch (err) {
    if (!err.status) console.error('Questionnaire responses error:', err.message);
    return interaction.editReply(err.status ? err.message : 'Something went wrong — try again.');
  }
}

async function handleQuestionnaireForm(interaction) {
  const id = interaction.customId.slice('qn:form:'.length);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!questionnaires) return interaction.editReply('Questionnaires are not available right now.');
  try {
    const questionnaire = await questionnaires.load(id);
    const { removed } = await questionnaires.respond(id, interaction.user.id, displayNameFor(interaction.user),
      readQuestionnaireForm(questionnaire, interaction.fields));
    refreshQuestionnaire(id);
    if (removed) return interaction.editReply('You left everything blank, so your response was removed.');
    return interaction.editReply('📝 Thanks — your answers are saved. Only officers can see them.\n'
      + '-# Click Fill in again to change them.');
  } catch (err) {
    if (!err.status) console.error('Questionnaire form error:', err.message);
    return interaction.editReply(err.status ? err.message : 'Something went wrong — try again.');
  }
}

async function handleAnnounce(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!isAdminMember(interaction)) return interaction.editReply('Officers only.');
  const announceChannel = announceChannelId();
  if (!announceChannel) return interaction.editReply('Announcements are not configured — pick an announce channel in Guild Settings.');

  const timeInput = interaction.options.getString('time');
  const message = interaction.options.getString('message') || 'Get into CTA Comms — {time}';

  const when = parseAnnounceTime(timeInput);
  if (!when) return interaction.editReply(`Couldn't understand "${timeInput}" as a time. Try something like \`9:30pm\` or \`2130\`.`);

  const guild = getGuild();
  const channel = guild?.channels.cache.get(announceChannel);
  if (!channel?.isTextBased()) {
    return interaction.editReply("Announcement channel not found — check the announce channel in Guild Settings and the bot's permissions.");
  }

  const unix = Math.floor(when.getTime() / 1000);
  const timeTag = `<t:${unix}:t>`;
  // {time} lets the officer place the timestamp anywhere in the sentence
  // ("roll call {time} in CTA comms"); with no placeholder it's appended at the end.
  const body = /\{time\}/i.test(message) ? message.replace(/\{time\}/i, timeTag) : `${message} — ${timeTag}`;
  const role = interaction.options.getRole('role');
  const ping = role ? `${role.toString()} ` : '';
  try {
    await channel.send(`${ping}${body}`);
    await interaction.editReply(`Posted ✅ — resolved to <t:${unix}:F>. If that's not what you meant, re-run with an explicit am/pm (e.g. \`9:30pm\`).`);
  } catch (err) {
    console.error('Announce post error:', err.message);
    await interaction.editReply('Something went wrong posting that announcement.');
  }
}

// DMs each attendee a simple confirmation that their attendance was logged.
// Best-effort per member — a member with DMs from server members disabled (or
// who has left the guild) just gets logged and skipped, not surfaced as a
// failure of the save itself, which has already succeeded by the time this runs.
async function notifyAttendance(attendees, title, eventDate) {
  if (!ready || !client) return;
  const dateText = eventDate ? ` on ${discordDate(eventDate)}` : '';
  const text = `✅ Your attendance for **${title}**${dateText} has been recorded. Thanks for showing up!`;
  for (const a of attendees) {
    try {
      const user = await client.users.fetch(a.id);
      await user.send(text);
    } catch (err) {
      console.error(`Attendance DM error for ${a.id}:`, err.message);
    }
  }
}

// ── Event signups ────────────────────────────────────────────────────────────
// Buttons on an announcement post, backed entirely by the database. The uuid in
// each customId is the whole lookup key, which is what lets a button on a post
// from three days ago still work after a deploy — deliberately NOT a
// createMessageComponentCollector(), which lives in memory and would go dead on
// every restart, silently, for every existing post.
//
// Sibling of admin/parties.js's ROLE_EMOJI. Kept local rather than shared because the
// two render for different surfaces (a roster image caption vs. a signup list)
// and neither should have to change when the other's presentation does.
const ROLE_EMOJI = { Tank: '🛡️', DPS: '⚔️', Healer: '💚' };
// A Discord embed field value caps at 1024 characters, and a full guild will
// blow past that — clip well short and point at the "Who's coming?" button.
const FIELD_CHAR_BUDGET = 900;
// One edit per burst of clicks instead of one per click. Long enough to absorb
// a rush when a post goes up, short enough that nobody notices the lag.
const RENDER_DEBOUNCE_MS = 1500;
// Each DM opens a new channel; a guild-wide reminder in a tight loop trips a
// global 429 that costs the whole batch.
const DM_PACING_MS = 250;
const SWEEP_INTERVAL_MS = 60_000;

const pendingRenders = new Map();

const signupUnix = (row) => (row.starts_at
  ? Math.floor(Date.parse(row.starts_at) / 1000)
  : Math.floor(new Date(`${row.event_date}T12:00:00Z`).getTime() / 1000));

// Names as "🛡️ Someone", clipped to fit the field with a pointer to the button
// that shows the untruncated list. `withEmoji` is off for the role columns,
// where the header already says which role these are.
function nameLines(entries, withEmoji = true) {
  if (!entries.length) return '—';
  const lines = [];
  let used = 0;
  for (const e of entries) {
    const line = withEmoji ? `${ROLE_EMOJI[e.pvp_role] || '•'} ${e.display_name}` : e.display_name;
    if (used + line.length + 1 > FIELD_CHAR_BUDGET) {
      lines.push(`…and ${entries.length - lines.length} more`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

// Discord lays out up to three consecutive `inline` fields side by side, which
// is the only column mechanism an embed has. Four groups would wrap Unassigned
// onto its own row — which is fine, and it only appears when someone actually
// has no role on file.
const ROLE_COLUMNS = ['Tank', 'DPS', 'Healer'];
const columnFor = (role) => (ROLE_COLUMNS.includes(role) ? role : 'Unassigned');

// Raw object rather than EmbedBuilder, matching admin/parties.js's rosterEmbed — the
// only other embed in the codebase.
function signupEmbed({ event, going, waitlist }) {
  const unix = signupUnix(event);
  const cap = event.capacity ? `/${event.capacity}` : '';
  const waiting = waitlist.length ? ` · ${waitlist.length} waiting` : '';
  const closed = event.status !== 'open';
  const cancelled = event.status === 'cancelled';
  const earlyClose = createEventSignups.closeEarlyMinutes(event) ? createEventSignups.closesAt(event) : null;

  // Grouped rather than one flat list, so the shape of the raid reads at a
  // glance — "12 going" says nothing about whether it has a tank.
  const byRole = { Tank: [], DPS: [], Healer: [], Unassigned: [] };
  going.forEach((e) => byRole[columnFor(e.pvp_role)].push(e));

  const fields = ROLE_COLUMNS.map((role) => ({
    name: `${ROLE_EMOJI[role]} ${role} (${byRole[role].length})`,
    // Names alone here: the column header already carries the role, so the
    // per-name emoji nameLines() adds would just be the same glyph repeated.
    value: nameLines(byRole[role], false),
    inline: true,
  }));
  if (byRole.Unassigned.length) {
    fields.push({
      name: `• No role set (${byRole.Unassigned.length})`,
      value: nameLines(byRole.Unassigned, false),
      inline: true,
    });
  }
  // Full width, below the roster: rules are read once, the roster on every
  // update. Officer-written, so their own formatting is kept.
  if (event.war_rules) fields.push({ name: '📜 Rules / Limits', value: event.war_rules.slice(0, 1024) });
  if (waitlist.length) {
    // Full width, and keeps its emoji: a waitlist is read in order, not by role.
    fields.push({ name: `⏳ Waitlist (${waitlist.length})`, value: nameLines(waitlist) });
  }

  return {
    title: cancelled ? `🚫 CANCELLED — ${event.title}` : event.title,
    description: `<t:${unix}:F> (<t:${unix}:R>)`
      // Who it's against, when an officer has said. The PATCH that sets it
      // re-renders this post, so it appears without a re-announce.
      + (event.opponent_guild ? `\n⚔️ vs **${event.opponent_guild.replace(/([\\*_`~|>])/g, '\\$1')}**` : '')
      + (event.war_maps ? `\n🗺️ **Maps:** ${event.war_maps.replace(/([\\*_`~|>])/g, '\\$1')}` : '')
      + `\n**${going.length}${cap}** going${waiting}`
      + `\n${ROLE_COLUMNS.map((r) => `${ROLE_EMOJI[r]} ${byRole[r].length}`).join('   ')}`
      + (cancelled ? '\n\n**This event has been cancelled.**' : closed ? '\n\n*Signups are closed.*'
        // An early close is said up front, so nobody plans on signing up late.
        : earlyClose ? `\n\n⏰ Signups close <t:${Math.floor(earlyClose.getTime() / 1000)}:R>.` : ''),
    // Grey for cancelled, so it reads as off even before the title is read.
    color: cancelled ? 0x6b7280 : 0xc9973a,
    fields,
    footer: { text: houseName() },
    timestamp: new Date().toISOString(),
  };
}

function signupButtons(id, closed) {
  if (closed) return []; // Closing strips the buttons rather than disabling them.
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`sg:join:${id}`).setLabel("I'm in").setStyle(ButtonStyle.Success),
    // "Withdraw", not "Can't make it" — the latter reads as declaring absence,
    // which signups never record. This just takes your name back off the list.
    new ButtonBuilder().setCustomId(`sg:leave:${id}`).setLabel('Withdraw').setStyle(ButtonStyle.Secondary),
    // This one does declare absence: it files a real LOA for this event.
    new ButtonBuilder().setCustomId(`sg:loa:${id}`).setLabel('LOA').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`sg:who:${id}`).setLabel("Who's coming?").setStyle(ButtonStyle.Secondary),
  )];
}

// ── Raid runs ────────────────────────────────────────────────────────────────
// A signup with raid_key set (migration 22): fixed slots per role, picked at
// signup, and a bench. The post and its buttons are their own, but announcing,
// re-rendering, LOA, reminders and closing at the start are the War signup
// machinery above and below, which branches on raid_key where it must.
const RAID_ROLES = createEventSignups.RAID_ROLES;
const ROLE_PLURAL = { Tank: 'Tanks', DPS: 'DPS', Healer: 'Healers' };
const BENCH_EMOJI = '🪑';
const hexColor = (hex) => parseInt(String(hex || '').replace('#', ''), 16) || 0x4e5058;

// "🟢 **Normal** · Gates 1–3", one line per mode in the run.
function raidPlanLines(event) {
  const raid = createEventSignups.raidOf(event.raid_key);
  return (event.raid_segments || []).map((seg) => {
    const mode = raid?.modes.find((m) => m.key === seg.mode);
    return `${mode?.emoji || '•'} **${mode?.label || seg.mode}** · ${createEventSignups.gatesText(seg.gates || [])}`;
  });
}

function raidEmbed({ event, going, bench = [] }) {
  const raid = createEventSignups.raidOf(event.raid_key);
  const caps = event.role_caps || raid?.roles || {};
  const unix = signupUnix(event);
  const closed = event.status !== 'open';
  const cancelled = event.status === 'cancelled';
  const hardest = createEventSignups.hardestMode(event);

  const byRole = { Tank: [], DPS: [], Healer: [] };
  going.forEach((e) => byRole[e.role]?.push(e));
  const seats = RAID_ROLES.reduce((n, r) => n + (caps[r] || 0), 0);
  const filled = RAID_ROLES.reduce((n, r) => n + byRole[r].length, 0);

  // One inline column per role, with its empty slots drawn in: a missing
  // healer is what people scan the post for.
  const fields = RAID_ROLES.map((role) => {
    const cap = caps[role] || 0;
    const open = Math.max(0, cap - byRole[role].length);
    const names = byRole[role].length ? nameLines(byRole[role], false).split('\n') : [];
    const lines = [...names, ...Array.from({ length: open }, () => '◻ *open*')];
    return {
      name: `${ROLE_EMOJI[role]} ${ROLE_PLURAL[role]} (${byRole[role].length}/${cap})`,
      value: lines.join('\n') || '—',
      inline: true,
    };
  });
  if (bench.length) {
    // Signup order, which within a role is the order people move up in.
    const parts = [];
    let used = 0;
    for (const e of bench) {
      const part = `${ROLE_EMOJI[e.role] || '•'} ${e.display_name}${e.bench_kind === 'opt_in' ? ' *(opt-in)*' : ''}`;
      if (used + part.length + 3 > FIELD_CHAR_BUDGET) { parts.push(`…and ${bench.length - parts.length} more`); break; }
      parts.push(part);
      used += part.length + 3;
    }
    fields.push({ name: `${BENCH_EMOJI} Bench (${bench.length})`, value: parts.join(' · ') });
  }

  const lead = event.created_by ? `\nLed by <@${event.created_by}>` : '';
  const plan = raidPlanLines(event);
  return {
    title: cancelled ? `🚫 CANCELLED — ⛩️ ${event.title}` : `⛩️ ${event.title}`,
    description: `<t:${unix}:F> (<t:${unix}:R>)${lead}`
      + (plan.length ? `\n\n${plan.join('\n')}` : '')
      + `\n\n**${filled}/${seats}** filled${bench.length ? ` · ${bench.length} on the bench` : ''}`
      + (cancelled ? '\n\n**This run has been cancelled.**'
        : closed ? '\n\n*Signups are closed.*'
          : '\n\nPick your role below. If it\'s full you go on the bench and move up when a slot opens.'),
    color: cancelled ? 0x6b7280 : hexColor(hardest?.color),
    fields,
    footer: { text: houseName() },
    timestamp: new Date().toISOString(),
  };
}

function raidButtons(id, closed) {
  if (closed) return [];
  const role = (r) => new ButtonBuilder().setCustomId(`rd:join:${id}:${r}`)
    .setLabel(r).setEmoji(ROLE_EMOJI[r]).setStyle(ButtonStyle.Secondary);
  return [
    new ActionRowBuilder().addComponents(
      ...RAID_ROLES.map(role),
      new ButtonBuilder().setCustomId(`rd:bench:${id}`).setLabel('Bench').setEmoji(BENCH_EMOJI).setStyle(ButtonStyle.Primary),
      // The War signup's Withdraw: its handler already branches on raid_key.
      // No Who's coming? or LOA — the post lists everyone, and a run is a
      // member's call for a group, not a guild night to file absence for.
      new ButtonBuilder().setCustomId(`sg:leave:${id}`).setLabel('Withdraw').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

// The post for any signup: a raid run's, or the War signup one.
function signupMessage(detail) {
  const closed = detail.event.status !== 'open';
  return detail.event.raid_key
    ? { embeds: [raidEmbed(detail)], components: raidButtons(detail.event.id, closed) }
    : { embeds: [signupEmbed(detail)], components: signupButtons(detail.event.id, closed) };
}

// What a raid join tells the member, privately.
function raidJoinReply(result) {
  const role = `${ROLE_EMOJI[result.role] || ''} **${result.role}**`;
  const moved = result.promoted
    ? `\n**${result.promoted.display_name}** moved up from the bench into your old ${result.promoted.role} slot.`
    : '';
  if (!result.wasNew) {
    if (result.status === 'going') return `You're already in as ${role}.`;
    if (result.benchKind === 'overflow') return `You're already **#${result.position}** on the bench for ${role}.`;
    return `You're already on the bench as ${role}.`;
  }
  if (result.status === 'going') return `You're in as ${role} ✅${moved}`;
  if (result.benchKind === 'overflow') {
    return `**${ROLE_PLURAL[result.role]}** are full, so you're **#${result.position}** on the bench for ${role}.`
      + ` You'll be moved up and DM'd if a slot opens.${moved}`;
  }
  return `You're on the bench as ${role}, available if needed. The raid lead can bring you in.${moved}`;
}

async function handleRaidButton(interaction) {
  const [, action, id, role] = interaction.customId.split(':');
  if (!id) return;

  // "Bench" asks which role first, so the bench always knows what it holds.
  if (action === 'bench') {
    return interaction.reply({
      content: 'Bench as which role?',
      components: [new ActionRowBuilder().addComponents(...RAID_ROLES.map((r) => new ButtonBuilder()
        .setCustomId(`rd:benchas:${id}:${r}`).setLabel(r).setEmoji(ROLE_EMOJI[r]).setStyle(ButtonStyle.Secondary)))],
      flags: MessageFlags.Ephemeral,
    });
  }
  if (action !== 'join' && action !== 'benchas') return;

  // The role picker is itself a private message, so its answer replaces it
  // rather than stacking a second one underneath.
  if (action === 'benchas') await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const answer = (content) => interaction.editReply({ content, components: [] });
  if (!signups) return answer('Signups are not available right now.');

  try {
    const result = await signups.join({
      id, discordId: interaction.user.id, displayName: displayNameFor(interaction.user),
      role, bench: action === 'benchas',
    });
    refreshSignupMessage(id);
    if (result.promoted) notifySignupPromotion(result.promoted, id);
    return answer(raidJoinReply(result));
  } catch (err) {
    return answer(err.message || 'Something went wrong with that signup.');
  }
}


// The LOA button's pop-up: just the reason, since the post already says which
// event and night it's for. Discord caps a modal title at 45 characters.
function signupLoaModal(id, title) {
  const heading = `LOA: ${title || 'this event'}`;
  return new ModalBuilder()
    .setCustomId(`sg:loaform:${id}`)
    .setTitle(heading.length > 45 ? `${heading.slice(0, 44)}…` : heading)
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('reason')
        .setLabel("Reason (officers only see this)")
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(500)
        .setPlaceholder('e.g. Working late'),
    ));
}

// Files the LOA the way the website's Event Calendar does: against the weekly
// event when the signup is one of its nights, against the signup itself when
// it's a one-off. Then takes them off the list. That happens after the LOA has
// saved, so a failure can't leave someone neither signed up nor on LOA.
async function handleSignupLoaForm(interaction) {
  const id = interaction.customId.slice('sg:loaform:'.length);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!loa || !signups) return interaction.editReply('LOA tracking is not configured right now.');

  try {
    const { event } = await signups.detail(id);
    if (event.status === 'cancelled') return interaction.editReply('This event was cancelled, so there\'s nothing to file an LOA for.');

    // As filed: a signed-up member's LOA is hidden by their signup otherwise.
    const already = await loa.unavailableOn({
      date: event.event_date, eventScheduleId: event.event_schedule_id, signupEventId: event.id, ignoreSignups: true,
    }).catch(() => []);
    if (already.some((e) => e.discord_id === interaction.user.id)) {
      // No second LOA. But a signup beats an LOA, so if they're still on the
      // list they'd count as coming — take them off it, which is what pressing
      // LOA means.
      const left = await signups.withdraw({ id, discordId: interaction.user.id }).catch(() => null);
      if (left?.removed) {
        refreshSignupMessage(id);
        if (left.promoted) notifySignupPromotion(left.promoted, id);
        return interaction.editReply('You already have an LOA on file for this one, so you’re off the signup list now.');
      }
      return interaction.editReply('You already have an LOA on file for this one. See it or cancel it with `/loa cancel`.');
    }

    const saved = await loa.submitEvent({
      discordId: interaction.user.id,
      displayName: displayNameFor(interaction.user),
      eventDate: event.event_date,
      eventScheduleId: event.event_schedule_id || null,
      signupEventId: event.event_schedule_id ? null : event.id,
      reason: interaction.fields.getTextInputValue('reason'),
    });

    const left = await signups.withdraw({ id, discordId: interaction.user.id }).catch((err) => {
      console.error(`Signup withdraw after LOA failed for ${interaction.user.id}:`, err.message);
      return null;
    });
    if (left?.removed) {
      refreshSignupMessage(id);
      if (left.promoted) notifySignupPromotion(left.promoted, id);
    }

    await interaction.editReply(`Recorded ✅. LOA submitted for **${event.title}** (<t:${signupUnix(event)}:F>).`
      + (left?.removed ? '\nYour name is off the signup list too.' : ''));
    const messageId = await announceLoaEntry({
      type: 'event', displayName: saved.displayName, eventName: saved.eventName, eventDate: event.event_date,
      startTime: saved.startTime, endTime: saved.endTime,
    });
    if (messageId) await loa.setMessageId(saved.id, messageId);
  } catch (err) {
    await interaction.editReply(err.message || 'Something went wrong submitting that LOA.');
  }
}

async function signupChannel(channelId) {
  const guild = getGuild();
  const channel = guild?.channels.cache.get(channelId || signupChannelId());
  return channel?.isTextBased() ? channel : null;
}

// Which channel an occurrence's signup post goes to. In-House events have their
// own (Guild Settings), so they stay out of the War Games schedule; everything
// else, and In-House with no channel set, goes to the signup channel.
function signupChannelFor(event) {
  // Raid runs (Guild Settings → Raid signups), so they stay out of the War
  // signup channel. Checked first: a raid is a raid whatever its name says.
  if (event?.raid_key) return guildConfig.raidChannelId() || signupChannelId();
  if (createEventSignups.eventTypeOf(event) === 'in_house' && guildConfig.inHouseChannelId()) {
    return guildConfig.inHouseChannelId();
  }
  return signupChannelId();
}

// Posts (or re-posts) the announcement and records where it landed. Called when
// a signup opens, and again by hand if someone deletes the message. Edits and
// deletes later go to the channel recorded here, wherever it was.
async function announceSignup(signupEventId) {
  if (!ready || !signups) return null;
  try {
    const detail = await signups.detail(signupEventId);
    const target = signupChannelFor(detail.event);
    if (!target) return null;
    const channel = await signupChannel(target);
    if (!channel) {
      console.error(`Signup announce error: channel ${target} not found or not text-based.`);
      return null;
    }
    const message = await channel.send(signupMessage(detail));
    await signups.setMessageId(signupEventId, channel.id, message.id);
    return message.id;
  } catch (err) {
    console.error('Signup announce error:', err.message);
    return null;
  }
}

// Re-renders the post from the database. Always reads immediately before
// editing, so whichever call wins the race still writes the newest state.
async function renderSignupMessage(signupEventId) {
  if (!ready || !signups) return;
  try {
    const detail = await signups.detail(signupEventId);
    const { discord_channel_id: channelId, discord_message_id: messageId } = detail.event;
    if (!messageId) return; // Never announced — nothing to keep in sync.
    const channel = await signupChannel(channelId);
    if (!channel) return;
    await channel.messages.edit(messageId, signupMessage(detail));
  } catch (err) {
    // An officer deleting the post by hand is the common case here; the signup
    // itself is unaffected and /announce can put a fresh one up.
    console.error('Signup render error:', err.message);
  }
}

// Coalesces a burst of clicks into one edit. The map is purely an optimisation —
// losing it on restart costs nothing, because the next click schedules afresh
// and the render reads from the database either way.
function refreshSignupMessage(signupEventId) {
  if (!signupEventId || pendingRenders.has(signupEventId)) return;
  pendingRenders.set(signupEventId, setTimeout(() => {
    pendingRenders.delete(signupEventId);
    renderSignupMessage(signupEventId);
  }, RENDER_DEBOUNCE_MS));
}

async function deleteSignupMessage(row) {
  if (!ready || !row?.discord_message_id) return;
  try {
    const channel = await signupChannel(row.discord_channel_id);
    if (channel) await channel.messages.delete(row.discord_message_id);
  } catch (err) {
    console.error('Signup message delete error:', err.message);
  }
}

async function notifySignupPromotion(member, signupEventId) {
  if (!ready || !client || !member?.discord_id) return;
  try {
    const event = await signups.get(signupEventId);
    const user = await client.users.fetch(member.discord_id);
    await user.send(event.raid_key
      ? `✅ You're in for **${event.title}** as ${ROLE_EMOJI[member.role] || ''} **${member.role || 'your role'}**, starting <t:${signupUnix(event)}:R>.`
      : `✅ A slot opened up — you're off the waitlist and in for **${event.title}** (<t:${signupUnix(event)}:R>).`);
  } catch (err) {
    console.error(`Signup promotion DM error for ${member.discord_id}:`, err.message);
  }
}

// What a member is told when the raid lead changes their role.
function raidRoleChangeDm(event, member, byId) {
  const where = member.status === 'going' ? "You're in the roster."
    : member.benchKind === 'overflow' ? "You're on the bench, and will be moved up if a slot opens."
      : "You're on the bench, available if needed.";
  return `🔄 <@${byId}> changed your role for **${event.title}** to ${ROLE_EMOJI[member.role] || ''} **${member.role}**`
    + ` (starts <t:${signupUnix(event)}:R>). ${where}`;
}

async function notifyRaidRoleChange(member, signupEventId, byId) {
  if (!ready || !client || !member?.discord_id) return;
  try {
    const event = await signups.get(signupEventId);
    const user = await client.users.fetch(member.discord_id);
    await user.send({ content: raidRoleChangeDm(event, member, byId), allowedMentions: { parse: [] } });
  } catch (err) {
    console.error(`Raid role change DM error for ${member.discord_id}:`, err.message);
  }
}

// What someone on a raid run is told when the lead moves it.
function raidRescheduledDm(event, entry, byId) {
  const at = signupUnix(event);
  const role = `${ROLE_EMOJI[entry.role] || ''} **${entry.role}**`;
  return `⏰ <@${byId}> moved **${event.title}** to <t:${at}:F> (<t:${at}:R>). `
    + (entry.status === 'going'
      ? `You're still in as ${role}.`
      : `You're still on the bench as ${role}.`)
    + ' If the new time doesn\'t work for you, withdraw on the post or the Raids page.';
}

// DMs everyone on the run except the person who moved it, paced like a
// reminder. Resolves when the last DM has gone; the route doesn't wait.
async function notifyRaidRescheduled(signupEventId, byId) {
  if (!ready || !client || !signups) return { count: 0 };
  const event = await signups.get(signupEventId);
  const { going, bench } = await signups.detail(signupEventId);
  const members = [...going, ...bench].filter((e) => String(e.discord_id) !== String(byId));
  for (const e of members) {
    try {
      const user = await client.users.fetch(e.discord_id);
      await user.send({ content: raidRescheduledDm(event, e, byId), allowedMentions: { parse: [] } });
    } catch (err) {
      console.error(`Raid reschedule DM error for ${e.discord_id}:`, err.message);
    }
    await new Promise((r) => setTimeout(r, DM_PACING_MS));
  }
  return { count: members.length };
}

async function handleSignupButton(interaction) {
  if (!interaction.customId.startsWith('sg:')) return;
  const [, action, id] = interaction.customId.split(':');
  if (!id) return;

  // A modal has to be the interaction's first response, so this one can't be
  // deferred like the rest. The title lookup is for the pop-up heading only.
  if (action === 'loa') {
    if (!loa || !signups) {
      return interaction.reply({ content: 'LOA tracking is not configured right now.', flags: MessageFlags.Ephemeral });
    }
    const title = interaction.message?.embeds?.[0]?.title || '';
    return interaction.showModal(signupLoaModal(id, title));
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (!signups) return interaction.editReply('Signups are not available right now.');

  try {
    if (action === 'who') {
      const { event, going, waitlist } = await signups.detail(id);
      // Grouped the same way the post is, so this reads as the untruncated
      // version of what they just looked at rather than a different view.
      const grouped = { Tank: [], DPS: [], Healer: [], Unassigned: [] };
      going.forEach((e) => grouped[columnFor(e.pvp_role)].push(e.display_name));
      const list = going.length
        ? [...ROLE_COLUMNS, 'Unassigned']
          .filter((r) => grouped[r].length)
          .map((r) => `**${ROLE_EMOJI[r] || '•'} ${r} (${grouped[r].length})**\n${grouped[r].join('\n')}`)
          .join('\n\n')
        : 'Nobody yet.';
      const waiting = waitlist.length
        ? `\n\n**Waitlist (${waitlist.length})**\n${waitlist.map((e, i) => `${i + 1}. ${e.display_name}`).join('\n')}`
        : '';
      // Ephemeral, so the full list can run long without flooding the channel —
      // this is the escape hatch for the clipped embed.
      return interaction.editReply(`**${event.title} — going (${going.length})**\n${list}${waiting}`.slice(0, 1900));
    }

    if (action === 'join') {
      if ((await signups.get(id)).raid_key) return interaction.editReply('Pick a role on the post to join this raid run.');
      const result = await signups.join({
        id, discordId: interaction.user.id, displayName: displayNameFor(interaction.user),
      });
      refreshSignupMessage(id);

      // A member on LOA who signs up anyway is allowed, and the signup wins —
      // they may have filed a range and made an exception for this night. Read
      // as filed so the note can say the LOA is there.
      let note = '';
      if (loa) {
        const { event } = await signups.detail(id);
        const out = await loa.unavailableOn({
          date: event.event_date, eventScheduleId: event.event_schedule_id, signupEventId: event.id, ignoreSignups: true,
        }).catch(() => []);
        if (out.some((e) => e.discord_id === interaction.user.id)) {
          note = '\n\nYou have an LOA on file for that night, but your signup counts: you’re down as coming to this one. The LOA still covers anything else it was for.';
        }
      }

      if (!result.wasNew) {
        return interaction.editReply(result.status === 'waitlist'
          ? `You're already on the waitlist for this one.${note}`
          : `You're already down as going.${note}`);
      }
      if (result.status === 'waitlist') {
        // Deliberately not "going/capacity": the RPC returns counts, not the cap,
        // and after a capacity cut the two disagree — a headcount is always true.
        return interaction.editReply(`This one's full (**${result.going}** going). You're **#${result.waitlist}** on the waitlist — you'll be moved up and DM'd if a slot opens.${note}`);
      }
      return interaction.editReply(`You're in ✅ — **${result.going}** going.${note}`);
    }

    if (action === 'leave') {
      const result = await signups.withdraw({ id, discordId: interaction.user.id });
      if (!result.removed) return interaction.editReply("You weren't signed up for this one.");
      refreshSignupMessage(id);
      if (result.promoted) notifySignupPromotion(result.promoted, id);
      return interaction.editReply(result.promoted
        ? `Withdrawn. **${result.promoted.display_name}** moved up ${result.promoted.role ? 'from the bench' : 'off the waitlist'}.`
        : 'Withdrawn — your name is off the list.');
    }
  } catch (err) {
    return interaction.editReply(err.message || 'Something went wrong with that signup.');
  }
}

// Signups with a reminder currently being DMed from this process. Stops a
// double-clicked "Remind" button, or one pressed while the scheduled send is
// mid-batch, from DMing everyone twice.
const remindersInFlight = new Set();

const gatewayError = (status, message) => Object.assign(new Error(message), { status });

// DMs everyone who hasn't responded and isn't already on LOA.
//
// The scheduled send (manual = false) goes through claimReminder, so it fires
// once per occurrence however many sweeps or instances race for it. The
// officer's "Remind" button (manual = true) skips the claim, because it's a
// deliberate repeat: it used to share the claim, which made it do nothing
// once the scheduled reminder had gone out. It still marks the reminder sent,
// so a scheduled one that hasn't fired yet won't follow it.
//
// Returns { count, done }: count is how many members are being DMed, and done
// settles when the last DM has gone (the route doesn't wait for it, the sweep
// does). count is 0 when nobody needs a reminder or the claim was lost.
async function sendSignupReminder(signupEventId, { manual = false } = {}) {
  if (!ready || !client || !signups) throw gatewayError(503, "The Discord bot isn't connected right now.");
  const key = String(signupEventId);
  if (remindersInFlight.has(key)) {
    if (manual) throw gatewayError(409, 'A reminder for this signup is already going out.');
    return { count: 0, done: Promise.resolve() };
  }
  remindersInFlight.add(key);
  try {
    // The roster comes before the claim: if Discord is down, the scheduled
    // send stays unclaimed and the next sweep tries again, rather than
    // spending its one shot on an empty list.
    const roster = await listMembers();
    if (manual) await signups.markReminderSent(signupEventId);
    else if (!(await signups.claimReminder(signupEventId))) {
      remindersInFlight.delete(key);
      return { count: 0, done: Promise.resolve() };
    }
    // A raid run reminds the people on it that it's starting: it's a member's
    // call for a group, not the guild asking everyone for an answer. Anything
    // else DMs everyone who hasn't answered.
    const event = await signups.get(signupEventId);
    let members;
    if (event.raid_key) {
      const { going, bench } = await signups.detail(signupEventId);
      members = [...going, ...bench].map((e) => ({
        id: e.discord_id,
        text: `⛩️ **${event.title}** starts <t:${signupUnix(event)}:R>. `
          + (e.status === 'going'
            ? `You're in as ${ROLE_EMOJI[e.role] || ''} **${e.role}**.`
            : `You're on the bench as ${ROLE_EMOJI[e.role] || ''} **${e.role}**, so be ready in case a slot opens.`),
      }));
    } else {
      const text = `📋 **${event.title}** starts <t:${signupUnix(event)}:R> and we haven't heard from you.`
        + '\nHit **I\'m in** on the signup post if you\'re coming, or **LOA** there if you\'re not.';
      members = (await signups.nonResponders(signupEventId, roster)).members.map((m) => ({ id: m.id, text }));
    }
    const done = (async () => {
      for (const m of members) {
        try {
          const user = await client.users.fetch(m.id);
          await user.send(m.text);
        } catch (err) {
          console.error(`Signup reminder DM error for ${m.id}:`, err.message);
        }
        await new Promise((r) => setTimeout(r, DM_PACING_MS));
      }
    })().finally(() => remindersInFlight.delete(key));
    return { count: members.length, done };
  } catch (err) {
    remindersInFlight.delete(key);
    throw err;
  }
}

// The only scheduler in the backend. Runs in the web process, so it does nothing
// while that process is asleep — and the `starts_at > now()` guard in
// dueForReminder means a long outage suppresses stale reminders rather than
// sending a burst of them on wake. Two instances would each run a sweep, but the
// claimReminder compare-and-set still makes a duplicate DM impossible.
function startSignupSweep() {
  if (!signups || sweepTimer) return;
  sweepTimer = setInterval(async () => {
    try {
      // Per event, so one failed send doesn't skip the rest of the tick.
      for (const event of await signups.dueForReminder()) {
        try {
          await (await sendSignupReminder(event.id)).done;
        } catch (err) {
          console.error(`Signup reminder error for ${event.id}:`, err.message);
        }
      }
      for (const event of await signups.dueToClose()) {
        await signups.setStatus(event.id, 'closed');
        await renderSignupMessage(event.id); // Immediate, not debounced — nobody is racing this.
      }
    } catch (err) {
      console.error('Signup sweep error:', err.message);
    }
    // Polls with a close time, in their own try so a poll problem can't stop
    // signups closing, or the other way round.
    try {
      for (const poll of polls ? await polls.dueToClose() : []) {
        await polls.close(poll.id);
        await renderPoll(poll.id);
      }
    } catch (err) {
      console.error('Poll sweep error:', err.message);
    }
    try {
      for (const questionnaire of questionnaires ? await questionnaires.dueToClose() : []) {
        await questionnaires.close(questionnaire.id);
        await renderQuestionnaire(questionnaire.id);
      }
    } catch (err) {
      console.error('Questionnaire sweep error:', err.message);
    }
    // VOD DMs: after a night is logged, and before its deadline. Claimed
    // first, so each goes out once however many sweeps or instances race.
    try {
      for (const { night, kind, alsoReminder } of vods ? await vods.pendingDms() : []) {
        try {
          if (!(await vods.claimDm(night.id, kind, { alsoReminder }))) continue;
          await (await sendVodDms(night.id, { kind })).done;
        } catch (err) {
          console.error(`VOD DM error for ${night.id}:`, err.message);
        }
      }
    } catch (err) {
      console.error('VOD sweep error:', err.message);
    }
  }, SWEEP_INTERVAL_MS);
}

// List voice channels the bot can see.
function listVoiceChannels() {
  const guild = getGuild();
  if (!guild) return [];
  return guild.channels.cache
    .filter((ch) => ch.type === 2) // GuildVoice
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((ch) => ({ id: ch.id, name: ch.name, memberCount: ch.members.size }));
}

// List text channels the bot can see, for the channel pickers in Guild
// Settings. Announcement channels (type 5) are included because a guild
// announcing its CTAs in one is entirely normal and the bot can post there the
// same way.
//
// An EMPTY list is ambiguous and the settings route has to say which kind it
// is: the bot being offline, and the bot being online but able to see nothing,
// look identical from here. That distinction is why the page never silently
// blanks a stored channel id it can't find in this list.
function listTextChannels() {
  const guild = getGuild();
  if (!guild) return [];
  return guild.channels.cache
    .filter((ch) => ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement)
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((ch) => ({ id: ch.id, name: ch.name }));
}

// Snap the current members in a voice channel.
function getVoiceMembers(channelId) {
  const guild = getGuild();
  if (!guild) return [];
  const channel = guild.channels.cache.get(channelId);
  if (!channel || channel.type !== 2) return [];
  return channel.members.map((m) => ({
    id: m.user.id,
    name: m.nickname || m.user.globalName || m.user.username,
    avatar: m.user.avatar
      ? `https://cdn.discordapp.com/avatars/${m.user.id}/${m.user.avatar}.png`
      : null,
  }));
}

module.exports = {
  start,
  listVoiceChannels,
  listTextChannels,
  getVoiceMembers,
  announceLoaEntry,
  deleteLoaMessage,
  editLoaMessage,
  notifyLoaCancelled,
  notifyLoaEdited,
  notifyLoaOccurrence,
  notifyAttendance,
  announceSignup,
  refreshSignupMessage,
  deleteSignupMessage,
  notifySignupPromotion,
  notifyRaidRoleChange,
  notifyRaidRescheduled,
  sendSignupReminder,
  notifyLateAttendance,
  sendVodDms,
  postPoll,
  refreshPoll,
  deletePollMessage,
  postQuestionnaire,
  refreshQuestionnaire,
  deleteQuestionnaireMessage,
};

// Exposed for backend/test/eliteButtons.test.js, loaDateChoices.test.js,
// pollReport.test.js and loaTimezones.test.js, and for nothing else. The
// gateway's own `eliteTimers` is set by start(), which opens a websocket and
// logs in — so a test can't reach the board rendering or the button branching
// any other way. Same motivation as gearIlvl exporting parseGearScreenshot for
// its CLI script: a seam for a caller that can't take the normal route.
module.exports.__test = {
  raidRoleChangeDm,
  raidRescheduledDm,
  raidEmbed,
  raidButtons,
  raidJoinReply,
  signupMessage,
  setEliteTimers: (t) => { eliteTimers = t; },
  eliteBoard,
  handleEliteButton,
  pollReport,
  pollEmbed,
  pollComponents,
  pollWriteInModal,
  // questionnaires.test.js
  questionnaireEmbed,
  questionnaireComponents,
  questionnaireModal,
  readQuestionnaireForm,
  questionnaireReport,
  loaDateChoices,
  // inHouseChannel.test.js
  signupChannelFor,
  // loaTimezones.test.js
  resolveTimezoneInput,
  timezoneChoices,
  loaAnnouncement,
  // vods.test.js
  vodDm,
  vodButtons,
  vodModal,
  vodSavedReply,
};
