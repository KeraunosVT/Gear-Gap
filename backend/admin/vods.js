// backend/admin/vods.js — officers: which nights need VODs, the settings that
// decide it, and the review of each night. Registered onto the one admin
// router by ../admin.js; access is gated by route prefix in ../permissions.js
// ('/vods' → 'attendance'), and every write here lands in the audit log.
//
// What members send, and the rules for it, live in ../vods.js.
const { createVods, routeWith, CATEGORY_KEYS } = require('../vods');

module.exports = function registerVods(router, ctx) {
  const { supabase, gateway, identities, loa } = ctx;
  const vods = supabase ? createVods(supabase, { identities, loa }) : null;
  const route = routeWith(vods);

  router.get('/vods', route("Couldn't load the VOD nights.", async (req, res) => {
    res.json({ ...(await vods.listNights()), category_keys: [...CATEGORY_KEYS] });
  }));

  // { categories?, due_hours? }
  router.put('/vods/settings', route("Couldn't save the VOD settings.", async (req, res) => {
    res.json({ settings: await vods.saveSettings(req.body, req.user) });
  }));

  router.get('/vods/nights/:id', route("Couldn't load that night.", async (req, res) => {
    res.json(await vods.review(req.params.id));
  }));

  // { required: true | false | null } — null goes back to the event-type rule.
  router.put('/vods/nights/:id/required', route("Couldn't change that night.", async (req, res) => {
    const value = req.body?.required === undefined ? undefined : req.body.required;
    res.json({ night: await vods.setRequired(req.params.id, value, req.user) });
  }));

  // { hours }
  router.post('/vods/nights/:id/extend', route("Couldn't move the deadline.", async (req, res) => {
    res.json({ night: await vods.extendDeadline(req.params.id, req.body?.hours, req.user) });
  }));

  // { discord_id? } — one member, or everyone who still owes one. Answers with
  // how many are being DMed; the DMs themselves go out after the response.
  // The only way the bot DMs about VODs: nothing is sent automatically.
  router.post('/vods/nights/:id/remind', route("Couldn't send the reminders.", async (req, res) => {
    if (!gateway?.sendVodDms) return res.status(503).json({ error: "The Discord bot isn't connected right now." });
    const onlyIds = req.body?.discord_id ? [String(req.body.discord_id)] : null;
    const { count } = await gateway.sendVodDms(req.params.id, { onlyIds });
    res.json({ count });
  }));
};
