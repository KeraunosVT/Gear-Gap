// backend/admin/scouting.js — post an enemy guild's scouting report to Discord.
// Registered onto the one admin router by ../admin.js; access is gated by
// route prefix in ../permissions.js, not by which file a route lives in.
//
// These are the buttons: Post to Discord on the Feuds page, and Post scouting
// on a signup card. Both open the same window, which fetches the report's
// contents (/scouting/sheet), draws it as a picture, shows it, and sends the
// picture to /scouting/post. Nothing posts a report automatically.
const guildConfig = require('../guildConfig');
const { scoutingSheet, postScouting } = require('../scouting');
const { NEEDS_MIGRATION, isMissingTable } = require('../feuds');
const { upload } = require('./helpers');

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

module.exports = function registerScouting(router, ctx) {
  const { supabase, gateway, signups } = ctx;

  // Which guild, and which event if any, a request is about: { guild_id },
  // { guild } by name, or { signup_id }, which takes the guild from the
  // signup's opponent and adds the event line. The same for both routes.
  async function target(q) {
    const { guild, guild_id: guildId, signup_id: signupId } = q || {};
    let event = null;
    let enemy = guild;
    if (signupId) {
      if (!signups) throw Object.assign(new Error('Database not configured.'), { status: 503 });
      const row = await signups.get(signupId);
      enemy = guild || row.opponent_guild;
      if (!guildId && !enemy) throw Object.assign(new Error('Set an opponent on this signup first.'), { status: 400 });
      event = { title: row.title, startsAt: row.starts_at };
    }
    return { guildId: guildId || null, enemy, event };
  }

  function fail(res, err, fallback) {
    if (isMissingTable(err)) return res.status(503).json({ error: NEEDS_MIGRATION });
    const discordMsg = err.response?.data?.message;
    return res.status(err.status || (discordMsg ? 502 : 500)).json({
      error: discordMsg ? `Discord refused the post: ${discordMsg}` : err.message || fallback,
    });
  }

  // The channel picker. Starts on the Scouting channel from Guild Settings,
  // else the calendar's — a button press is an explicit choice, so it is fine
  // for it to default somewhere.
  router.get('/scouting/channels', (req, res) => {
    res.json({
      channels: gateway.listTextChannels(),
      default_channel_id: guildConfig.scoutingChannelId() || guildConfig.calendarChannelId(),
      scouting_channel_id: guildConfig.scoutingChannelId(),
    });
  });

  // What the picture shows (scouting.js buildScoutingSheet), for the window to
  // draw. ?guild_id=, ?guild= or ?signup_id=.
  router.get('/scouting/sheet', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    try {
      const { guildId, enemy, event } = await target(req.query);
      const { guild, sheet } = await scoutingSheet(supabase, { guildId, enemy });
      res.json({ enemy: guild.name, event, sheet });
    } catch (err) {
      fail(res, err, "Couldn't load the report.");
    }
  });

  // Multipart: `image` (the picture the window drew), channel_id, note? and
  // the same guild_id / guild / signup_id as /scouting/sheet.
  router.post('/scouting/post', upload.single('image'), async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    try {
      const channelId = req.body?.channel_id || guildConfig.scoutingChannelId();
      if (!channelId) return res.status(400).json({ error: 'Pick a channel to post to.' });
      if (!req.file) return res.status(400).json({ error: 'The report picture is missing. Reopen the window and try again.' });
      if (!IMAGE_TYPES.has(req.file.mimetype)) return res.status(415).json({ error: 'The report picture must be a PNG, JPEG or WebP image.' });

      const { guildId, enemy, event } = await target(req.body);
      const result = await postScouting(supabase, {
        guildId, enemy, channelId, event, note: req.body?.note,
        image: { buffer: req.file.buffer, mimeType: req.file.mimetype },
      });
      res.json({ ok: true, enemy: result.enemy });
    } catch (err) {
      fail(res, err, 'Failed to post.');
    }
  });
};
