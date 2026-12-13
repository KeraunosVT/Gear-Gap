// backend/admin/feuds.js — officers put a guild on the Feuds page, rename it
// or take it off, and keep the Meta Item and Party Type dropdown lists. Registered onto the one admin router by ../admin.js; access
// is gated by route prefix in ../permissions.js ('/feuds' → 'attendance'), and
// every write here lands in the audit log.
//
// Everything else on the page — players, classes, notes, parties — is open to
// every member and lives in ../feuds.js.
const { createFeuds, sendError } = require('../feuds');

module.exports = function registerFeuds(router, ctx) {
  const feuds = ctx.supabase ? createFeuds(ctx.supabase) : null;
  const route = (fallback, fn) => async (req, res) => {
    if (!feuds) return res.status(503).json({ error: 'Database not configured.' });
    try {
      await fn(req, res);
    } catch (err) {
      sendError(res, err, fallback);
    }
  };

  // { name, notes? }
  router.post('/feuds', route("Couldn't add that guild.", async (req, res) => {
    const guild = await feuds.addGuild(req.body || {}, req.user);
    res.json({ guild });
  }));

  // { name }
  // The audit entry names the guild as it was: the path only has its id.
  router.patch('/feuds/:id', route("Couldn't rename that guild.", async (req, res) => {
    const before = await feuds.getGuild(req.params.id);
    const guild = await feuds.renameGuild(req.params.id, req.body?.name);
    res.locals.audit = { guild: before.name, renamed_to: guild.name };
    res.json({ guild });
  }));

  // The Meta Item or Party Type list, whole and in order:
  // { items: [{ id?, name }] }. Answers with every dropdown list.
  router.put('/feuds/choices/:kind', route("Couldn't save that list.", async (req, res) => {
    res.json(await feuds.setChoices(req.params.kind, req.body?.items, req.user));
  }));

  // Takes its players, notes and parties with it.
  router.delete('/feuds/:id', route("Couldn't remove that guild.", async (req, res) => {
    const before = await feuds.getGuild(req.params.id);
    await feuds.removeGuild(req.params.id);
    res.locals.audit = { guild: before.name, players: before.players.length, parties: before.parties.length };
    res.json({ ok: true });
  }));
};
