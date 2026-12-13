// backend/test/fakeFeudsDb.js — an in-memory stand-in for supabase-js over
// the Feuds tables (migrations/26_feuds.sql, 30's feud_choices), plus any other table a test
// seeds. Not a test file itself: `npm test` only runs *.test.js.
//
// It keeps the parts of the schema the Feuds rules lean on, because those are
// where a mistake would pass a looser fake:
//   - case-insensitive unique names (23505), per table as the migration has them;
//   - foreign keys (23503) and on-delete cascades: guild → players, parties;
//     player or party → party members;
//   - PostgREST's column picking, and .range() paging for fetchAll.
// Timestamps are compared as strings in .eq(), which is stricter than Postgres;
// the notes save copes with either.
const crypto = require('crypto');

const UNIQUE = {
  feud_guilds: (r) => String(r.name).toLowerCase(),
  feud_players: (r) => `${r.guild_id}|${String(r.name).toLowerCase()}`,
  feud_parties: (r) => `${r.guild_id}|${String(r.name).toLowerCase()}`,
  feud_party_members: (r) => `${r.party_id}|${r.player_id}`,
  feud_choices: (r) => `${r.kind}|${String(r.name).toLowerCase()}`,
};
const FOREIGN = {
  feud_players: [['guild_id', 'feud_guilds']],
  feud_parties: [['guild_id', 'feud_guilds']],
  feud_party_members: [['party_id', 'feud_parties'], ['player_id', 'feud_players']],
};
const CHILDREN = {
  feud_guilds: [['feud_players', 'guild_id'], ['feud_parties', 'guild_id']],
  feud_players: [['feud_party_members', 'player_id']],
  feud_parties: [['feud_party_members', 'party_id']],
};
const HAS_ID = new Set(['feud_guilds', 'feud_players', 'feud_parties', 'feud_choices']);

function createFakeDb(seed = {}, { missing = [] } = {}) {
  const tables = {
    feud_guilds: [], feud_players: [], feud_parties: [], feud_party_members: [], feud_choices: [],
    ...structuredClone(seed),
  };
  missing.forEach((t) => delete tables[t]);

  function removeWhere(name, pred) {
    const gone = tables[name].filter(pred);
    tables[name] = tables[name].filter((r) => !pred(r));
    for (const [child, col] of CHILDREN[name] || []) {
      const ids = new Set(gone.map((g) => g.id));
      if (tables[child]) removeWhere(child, (r) => ids.has(r[col]));
    }
  }

  const uniqueClash = (name, rows, except = new Set()) => {
    const key = UNIQUE[name];
    if (!key) return false;
    const seen = new Set(tables[name].filter((r) => !except.has(r)).map(key));
    for (const r of rows) {
      const k = key(r);
      if (seen.has(k)) return true;
      seen.add(k);
    }
    return false;
  };
  const fkBroken = (name, rows) => (FOREIGN[name] || [])
    .some(([col, parent]) => rows.some((r) => !tables[parent].some((p) => p.id === r[col])));

  const db = {
    tables,
    from(name) {
      let op = 'select';
      let payload = null;
      let columns = null;
      let returning = false;
      let range = null;
      const filters = [];
      const pick = (rows) => rows.map((r) => (columns ? Object.fromEntries(columns.map((c) => [c, r[c] ?? null])) : { ...r }));

      const run = () => {
        if (!tables[name]) return { data: null, error: { code: '42P01', message: `relation "${name}" does not exist` } };
        const hit = (r) => filters.every((f) => f(r));
        if (op === 'insert') {
          const now = new Date().toISOString();
          const rows = (Array.isArray(payload) ? payload : [payload]).map((p) => ({
            ...(HAS_ID.has(name) ? { id: crypto.randomUUID(), created_at: now } : {}),
            ...p,
          }));
          if (fkBroken(name, rows)) return { data: null, error: { code: '23503', message: 'foreign key' } };
          if (uniqueClash(name, rows)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
          tables[name].push(...rows);
          return { data: returning ? pick(rows) : null, error: null };
        }
        if (op === 'update') {
          const targets = tables[name].filter(hit);
          const next = targets.map((r) => ({ ...r, ...payload }));
          if (uniqueClash(name, next, new Set(targets))) return { data: null, error: { code: '23505', message: 'duplicate key' } };
          targets.forEach((r, i) => Object.assign(r, next[i]));
          return { data: returning ? pick(targets) : null, error: null };
        }
        if (op === 'delete') {
          removeWhere(name, hit);
          return { data: null, error: null };
        }
        let rows = tables[name].filter(hit);
        if (range) rows = rows.slice(range[0], range[1] + 1);
        return { data: pick(rows), error: null };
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
        eq(col, v) { filters.push((r) => String(r[col]) === String(v)); return q; },
        neq(col, v) { filters.push((r) => String(r[col]) !== String(v)); return q; },
        is(col, v) { filters.push((r) => (r[col] ?? null) === v); return q; },
        not(col, opName, v) { filters.push((r) => (r[col] ?? null) !== v); return q; },
        contains(col, list) { filters.push((r) => Array.isArray(r[col]) && list.every((v) => r[col].includes(v))); return q; },
        in(col, list) { const set = new Set(list.map(String)); filters.push((r) => set.has(String(r[col]))); return q; },
        gt(col, v) { filters.push((r) => r[col] != null && Date.parse(r[col]) > Date.parse(v)); return q; },
        lte(col, v) { filters.push((r) => r[col] != null && Date.parse(r[col]) <= Date.parse(v)); return q; },
        order() { return q; },
        range(a, b) { range = [a, b]; return q; },
        single() {
          const out = run();
          if (out.error) return Promise.resolve({ data: null, error: out.error });
          const row = (out.data || [])[0];
          return Promise.resolve(row ? { data: row, error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } });
        },
        maybeSingle() {
          const out = run();
          return Promise.resolve(out.error ? { data: null, error: out.error } : { data: (out.data || [])[0] || null, error: null });
        },
        then(resolve, reject) {
          try { resolve(run()); } catch (err) { reject(err); }
        },
      };
      return q;
    },
  };
  return db;
}

module.exports = { createFakeDb };
