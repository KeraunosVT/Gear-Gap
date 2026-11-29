// backend/test/warMapRoutes.test.js — saving, opening and deleting War Maps,
// driven over real HTTP against the war-maps router.
//
// What has to hold: a first save stores the image and the cleaned drawings
// together (and leaves no image behind if the row fails); a later save only
// lands on the version it started from, so two officers can't silently
// overwrite each other; and deleting takes the image with it.

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const registerWarMaps = require('../admin/warMaps');

// Just enough of supabase-js for these routes: select/insert/update/delete
// with .eq and .order, awaited directly or via .single() / .maybeSingle(),
// plus storage upload/download/remove. Reads the module's `tables` and
// `bucket` at query time, so each test gets its fresh copy.
function fakeSupabase() {
  return {
    from(name) {
      const filters = [];
      let op = 'select';
      let payload = null;
      let returning = false;
      let columns = null;
      // Only the columns asked for, as PostgREST does: what keeps drawings out
      // of the list and storage paths out of every reply.
      const pick = (rows) => (rows && columns ? rows.map((r) => Object.fromEntries(columns.map((c) => [c, r[c]]))) : rows);
      const run = () => {
        const out = runRaw();
        return { ...out, data: pick(out.data) };
      };
      const runRaw = () => {
        if (failInsert && op === 'insert') return { data: null, error: { code: '23505', message: 'boom' } };
        const hit = (r) => filters.every((f) => f(r));
        if (op === 'insert') {
          const row = { updated_at: '2026-11-28T10:00:00.000000+00:00', ...payload };
          tables[name].push(row);
          return { data: [row], error: null };
        }
        if (op === 'update') {
          const changed = [];
          tables[name] = tables[name].map((r) => {
            if (!hit(r)) return r;
            const next = { ...r, ...payload };
            changed.push(next);
            return next;
          });
          return { data: returning ? changed : null, error: null };
        }
        if (op === 'delete') { tables[name] = tables[name].filter((r) => !hit(r)); return { data: null, error: null }; }
        return { data: tables[name].filter(hit), error: null };
      };
      const q = {
        select(cols) {
          returning = true;
          if (cols && cols !== '*') columns = cols.split(',').map((c) => c.trim());
          return q;
        },
        insert(p) { op = 'insert'; payload = p; return q; },
        update(p) { op = 'update'; payload = p; return q; },
        delete() { op = 'delete'; return q; },
        eq(col, val) { filters.push((r) => r[col] === val); return q; },
        order() { return q; },
        single() {
          const { data, error } = run();
          return Promise.resolve(error ? { data: null, error } : { data: data?.[0] || null, error: data?.[0] ? null : { message: 'none' } });
        },
        maybeSingle() { const { data } = run(); return Promise.resolve({ data: data?.[0] || null, error: null }); },
        then(resolve, reject) { try { resolve(run()); } catch (err) { reject(err); } },
      };
      return q;
    },
    storage: {
      from() {
        return {
          async upload(path, buffer, { contentType }) { bucket[path] = { buffer, contentType }; return { error: null }; },
          async download(path) {
            const f = bucket[path];
            return f ? { data: new Blob([f.buffer], { type: f.contentType }), error: null } : { data: null, error: { message: 'Object not found' } };
          },
          async remove(paths) { paths.forEach((p) => delete bucket[p]); return { error: null }; },
        };
      },
    },
  };
}

let tables;
let bucket;
let failInsert;
let server;
let base;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: '111', username: req.get('x-user') || 'Keeper' }; next(); });
  const router = express.Router();
  registerWarMaps(router, { supabase: fakeSupabase() });
  app.use(router);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

beforeEach(() => {
  failInsert = false;
  bucket = { 'm1.png': { buffer: Buffer.from('PNGDATA'), contentType: 'image/png' } };
  tables = {
    war_maps: [{
      id: 'm1', name: 'Keep siege', storage_path: 'm1.png', width: 1600, height: 1000, shapes: [],
      created_by_name: 'Keeper', updated_by_name: 'Keeper', updated_at: '2026-11-27T09:00:00.000000+00:00',
    }],
  };
});

const pen = { id: 'p1', type: 'pen', color: '#ef4444', width: 9.6, points: [[1.26, 2], [3, 4]] };

function form(fields, image) {
  const fd = new FormData();
  Object.entries(fields).forEach(([k, v]) => fd.append(k, typeof v === 'string' ? v : JSON.stringify(v)));
  if (image) fd.append('image', new Blob([image.bytes], { type: image.type }), image.name || 'map.png');
  return fd;
}
const send = (method, path, body, user) => fetch(`${base}${path}`, { method, body, headers: user ? { 'x-user': user } : undefined });

describe('first save', () => {
  test('stores the image and the cleaned drawings, and leaves storage_path out of the reply', async () => {
    const res = await send('POST', '/war-maps', form(
      { name: '  Bridge push ', width: '1920', height: '1080', shapes: [pen, { type: 'junk' }] },
      { bytes: 'IMG', type: 'image/webp' },
    ));
    assert.equal(res.status, 200);
    const { map } = await res.json();
    assert.equal(map.name, 'Bridge push');
    assert.equal(map.storage_path, undefined);
    const row = tables.war_maps.find((r) => r.id === map.id);
    assert.equal(row.storage_path, `${map.id}.webp`);
    assert.deepEqual(row.shapes, [{ ...pen, points: [[1.3, 2], [3, 4]] }]);
    assert.equal(row.created_by_name, 'Keeper');
    assert.ok(bucket[`${map.id}.webp`], 'image stored');
  });

  test('refuses a missing image, an unsupported type, no name, a bad size or no drawing list', async () => {
    const img = { bytes: 'IMG', type: 'image/png' };
    const ok = { name: 'x', width: '10', height: '10', shapes: [] };
    assert.equal((await send('POST', '/war-maps', form(ok))).status, 400);
    assert.equal((await send('POST', '/war-maps', form(ok, { bytes: 'GIF', type: 'image/gif' }))).status, 400);
    assert.equal((await send('POST', '/war-maps', form({ ...ok, name: '  ' }, img))).status, 400);
    assert.equal((await send('POST', '/war-maps', form({ ...ok, width: '0' }, img))).status, 400);
    assert.equal((await send('POST', '/war-maps', form({ name: 'x', width: '10', height: '10', shapes: 'not json' }, img))).status, 400);
    assert.equal(tables.war_maps.length, 1);
    assert.deepEqual(Object.keys(bucket), ['m1.png'], 'nothing uploaded for a refused save');
  });

  test('removes the uploaded image when the row fails', async () => {
    failInsert = true;
    const res = await send('POST', '/war-maps', form({ name: 'x', width: '10', height: '10', shapes: [] }, { bytes: 'IMG', type: 'image/png' }));
    assert.equal(res.status, 500);
    assert.deepEqual(Object.keys(bucket), ['m1.png']);
  });
});

describe('saving over a map', () => {
  test('lands when it starts from the current version', async () => {
    const res = await send('PUT', '/war-maps/m1', form({
      name: 'Keep siege v2', shapes: [pen], base_updated_at: '2026-11-27T09:00:00.000000+00:00',
    }), 'Second');
    assert.equal(res.status, 200);
    const row = tables.war_maps[0];
    assert.equal(row.name, 'Keep siege v2');
    assert.equal(row.shapes.length, 1);
    assert.equal(row.updated_by_name, 'Second');
    assert.notEqual(row.updated_at, '2026-11-27T09:00:00.000000+00:00');
  });

  test('is refused when someone saved in between, naming them', async () => {
    tables.war_maps[0].updated_at = '2026-11-28T08:00:00.000000+00:00';
    tables.war_maps[0].updated_by_name = 'Other';
    const res = await send('PUT', '/war-maps/m1', form({ shapes: [pen], base_updated_at: '2026-11-27T09:00:00.000000+00:00' }));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).updated_by_name, 'Other');
    assert.deepEqual(tables.war_maps[0].shapes, [], 'their version is untouched');
  });

  test('without a starting version it is refused too, unless forced', async () => {
    assert.equal((await send('PUT', '/war-maps/m1', form({ shapes: [pen] }))).status, 409);
    assert.equal((await send('PUT', '/war-maps/m1', form({ shapes: [pen], force: '1' }))).status, 200);
    assert.equal(tables.war_maps[0].shapes.length, 1);
  });

  test('a missing drawing list never wipes the map', async () => {
    tables.war_maps[0].shapes = [pen];
    assert.equal((await send('PUT', '/war-maps/m1', form({ force: '1' }))).status, 400);
    assert.equal(tables.war_maps[0].shapes.length, 1);
  });

  test('a deleted map is a 404', async () => {
    assert.equal((await send('PUT', '/war-maps/gone', form({ shapes: [], force: '1' }))).status, 404);
  });
});

describe('opening and deleting', () => {
  test('the list leaves out drawings and storage paths', async () => {
    const { maps } = await (await fetch(`${base}/war-maps`)).json();
    assert.equal(maps.length, 1);
    assert.equal(maps[0].shapes, undefined);
    assert.equal(maps[0].storage_path, undefined);
  });

  test('the image comes through the route with its type', async () => {
    const res = await fetch(`${base}/war-maps/m1/image`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), 'PNGDATA');
    assert.equal((await fetch(`${base}/war-maps/nope/image`)).status, 404);
  });

  test('delete takes the row and its image', async () => {
    assert.equal((await send('DELETE', '/war-maps/m1')).status, 200);
    assert.equal(tables.war_maps.length, 0);
    assert.deepEqual(bucket, {});
    assert.equal((await send('DELETE', '/war-maps/m1')).status, 200, 'deleting twice is fine');
  });
});
