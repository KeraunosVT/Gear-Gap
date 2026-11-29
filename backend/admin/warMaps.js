// backend/admin/warMaps.js — saved War Map plans: list, open, save, delete,
// and the map image itself.
// Registered onto the one admin router by ../admin.js; access is gated by
// route prefix in ../permissions.js ('/war-maps' → parties), not by which
// file a route lives in.
//
// Every officer who can open the page shares every saved map. Saves carry the
// updated_at they started from, and one that would overwrite someone else's
// newer save is refused (409) unless the officer chose to overwrite it.
const crypto = require('crypto');
const multer = require('multer');
const { EXT_BY_MIME, cleanShapes, cleanName, cleanSide, isMissingTable } = require('../warMaps');

const BUCKET = 'war-maps';
const LIST_COLUMNS = 'id, name, width, height, created_by_name, created_at, updated_by_name, updated_at';
const ROW_COLUMNS = `${LIST_COLUMNS}, shapes`;
const NEEDS_MIGRATION = 'Saving war maps needs migration 25 to be run first.';

// Saves are multipart even without an image: the drawing list can outgrow
// express.json()'s 100 KB default, and a multipart field takes up to 4 MB.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, fieldSize: 4 * 1024 * 1024, files: 1 },
});

// The `shapes` field, parsed and cleaned; null if it's missing or not a list.
function shapesFrom(body) {
  try {
    return cleanShapes(JSON.parse(body?.shapes ?? 'null'));
  } catch {
    return null;
  }
}

module.exports = function registerWarMaps(router, ctx) {
  const { supabase } = ctx;

  const fail = (res, err, fallback) => {
    if (isMissingTable(err) || /bucket not found/i.test(err?.message || '')) {
      return res.status(503).json({ error: NEEDS_MIGRATION });
    }
    console.error('war maps:', err?.code, err?.message);
    return res.status(500).json({ error: fallback });
  };

  router.get('/war-maps', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { data, error } = await supabase.from('war_maps').select(LIST_COLUMNS).order('updated_at', { ascending: false });
    if (error) return fail(res, error, "Couldn't load the saved maps.");
    res.json({ maps: data || [] });
  });

  router.get('/war-maps/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { data, error } = await supabase.from('war_maps').select(ROW_COLUMNS).eq('id', req.params.id).maybeSingle();
    if (error) return fail(res, error, "Couldn't open that map.");
    if (!data) return res.status(404).json({ error: 'That map has been deleted.' });
    res.json({ map: data });
  });

  // Streamed through here rather than a signed URL, so the page loads it from
  // its own origin: no storage link to leak or expire, and the export canvas
  // isn't tainted by a cross-origin image. A map's image never changes after
  // it's saved (a new image is a new map), so the browser may keep it.
  router.get('/war-maps/:id/image', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { data: row, error } = await supabase.from('war_maps').select('storage_path').eq('id', req.params.id).maybeSingle();
    if (error) return fail(res, error, "Couldn't load that map's image.");
    if (!row) return res.status(404).json({ error: 'That map has been deleted.' });
    const { data: file, error: dlErr } = await supabase.storage.from(BUCKET).download(row.storage_path);
    if (dlErr || !file) return fail(res, dlErr, "Couldn't load that map's image.");
    const ext = row.storage_path.split('.').pop();
    const type = file.type || Object.keys(EXT_BY_MIME).find((m) => EXT_BY_MIME[m] === ext) || 'application/octet-stream';
    res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=31536000, immutable' });
    res.send(Buffer.from(await file.arrayBuffer()));
  });

  // multipart: image, name, width, height, shapes (JSON). The image goes up
  // first; if the row then fails it's removed, so no file is left unowned.
  router.post('/war-maps', upload.single('image'), async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const f = req.file;
    if (!f) return res.status(400).json({ error: 'Add a map image first.' });
    const ext = EXT_BY_MIME[f.mimetype];
    if (!ext) return res.status(400).json({ error: 'Save the map as a PNG, JPG or WebP image.' });
    const name = cleanName(req.body.name);
    const width = cleanSide(req.body.width);
    const height = cleanSide(req.body.height);
    const shapes = shapesFrom(req.body);
    if (!name) return res.status(400).json({ error: 'Give the map a name.' });
    if (!width || !height) return res.status(400).json({ error: "That map image's size didn't come through. Add it again." });
    if (!shapes) return res.status(400).json({ error: "The drawings didn't come through. Try saving again." });

    const id = crypto.randomUUID();
    const storagePath = `${id}.${ext}`;
    const { error: upErr } = await supabase.storage.from(BUCKET).upload(storagePath, f.buffer, { contentType: f.mimetype });
    if (upErr) return fail(res, upErr, "Couldn't store the map image. Nothing was saved.");

    const who = { id: req.user?.id || null, name: req.user?.username || null };
    const { data, error } = await supabase.from('war_maps').insert({
      id, name, storage_path: storagePath, width, height, shapes,
      created_by: who.id, created_by_name: who.name, updated_by: who.id, updated_by_name: who.name,
    }).select(ROW_COLUMNS).single();
    if (error) {
      await supabase.storage.from(BUCKET).remove([storagePath]).catch(() => {});
      return fail(res, error, "Couldn't save the map.");
    }
    res.json({ map: data });
  });

  // multipart: shapes (JSON), name?, base_updated_at, force?. The update only
  // lands where updated_at still equals what the page last loaded, so two
  // officers saving at once can't both win; the second gets a 409 naming who
  // got there first, and can choose to overwrite with force=1.
  router.put('/war-maps/:id', upload.none(), async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const shapes = shapesFrom(req.body);
    if (!shapes) return res.status(400).json({ error: "The drawings didn't come through. Try saving again." });
    const patch = { shapes, updated_by: req.user?.id || null, updated_by_name: req.user?.username || null, updated_at: new Date().toISOString() };
    if (req.body.name !== undefined) {
      const name = cleanName(req.body.name);
      if (!name) return res.status(400).json({ error: 'Give the map a name.' });
      patch.name = name;
    }

    const { data: current, error: getErr } = await supabase.from('war_maps')
      .select('updated_at, updated_by_name').eq('id', req.params.id).maybeSingle();
    if (getErr) return fail(res, getErr, "Couldn't save the map.");
    if (!current) return res.status(404).json({ error: 'That map has been deleted, so there is nothing to save over.' });

    const force = req.body.force === '1' || req.body.force === 'true';
    const base = req.body.base_updated_at;
    if (!force && (!base || Date.parse(base) !== Date.parse(current.updated_at))) {
      return res.status(409).json({ error: 'conflict', updated_by_name: current.updated_by_name, updated_at: current.updated_at });
    }

    // Conditional on the version just read, so a save landing in between
    // still turns into a 409 rather than being overwritten.
    const { data, error } = await supabase.from('war_maps').update(patch)
      .eq('id', req.params.id).eq('updated_at', current.updated_at).select(ROW_COLUMNS);
    if (error) return fail(res, error, "Couldn't save the map.");
    if (!data || data.length === 0) {
      const { data: now } = await supabase.from('war_maps').select('updated_at, updated_by_name').eq('id', req.params.id).maybeSingle();
      if (!now) return res.status(404).json({ error: 'That map has been deleted, so there is nothing to save over.' });
      return res.status(409).json({ error: 'conflict', updated_by_name: now.updated_by_name, updated_at: now.updated_at });
    }
    res.json({ map: data[0] });
  });

  // Row first, then the file: a leftover file is untidy, a row whose image
  // is gone is a map that can't open.
  router.delete('/war-maps/:id', async (req, res) => {
    if (!supabase) return res.status(503).json({ error: 'Database not configured.' });
    const { data: row, error } = await supabase.from('war_maps').select('storage_path').eq('id', req.params.id).maybeSingle();
    if (error) return fail(res, error, "Couldn't delete the map.");
    if (!row) return res.json({ ok: true });
    const { error: delErr } = await supabase.from('war_maps').delete().eq('id', req.params.id);
    if (delErr) return fail(res, delErr, "Couldn't delete the map.");
    await supabase.storage.from(BUCKET).remove([row.storage_path]).catch(() => {});
    res.json({ ok: true });
  });
};
