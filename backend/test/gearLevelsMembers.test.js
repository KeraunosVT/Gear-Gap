// backend/test/gearLevelsMembers.test.js — the admin Gear Levels table shows
// current members only.
//
// Drives the real GET /gear-ilvl handler out of admin/members.js against a fake
// Supabase and a stubbed Discord roster. Someone who left the guild keeps their
// gear_levels / gear_screenshots rows, so the roster is what drops them; and a
// Discord outage must show everyone rather than an empty table.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const DISCORD = require.resolve('../discord');
let roster = async () => [{ id: 'ana' }, { id: 'bo' }];
require.cache[DISCORD] = {
  id: DISCORD,
  loaded: true,
  exports: { listMembers: () => roster() },
};

const registerMembers = require('../admin/members');

const LEVELS = [
  { discord_id: 'ana', display_name: 'Ana', weapon: 70, armor: 70, accessory: 70, average: 70 },
  { discord_id: 'gone', display_name: 'Gone', weapon: 80, armor: 80, accessory: 80, average: 80 },
];
const SHOTS = [
  { discord_id: 'bo', display_name: 'Bo', excluded_count: 0, submitted_at: '2026-12-01T00:00:00Z' }, // screenshot only
  { discord_id: 'left', display_name: 'Left', excluded_count: 0, submitted_at: '2026-12-01T00:00:00Z' },
];

const supabase = {
  from: (name) => ({
    select: async () => ({ data: name === 'gear_levels' ? LEVELS : SHOTS, error: null }),
  }),
};
const identities = { load: async () => ({ displayNameFor: (_id, fallback) => fallback }) };

function handler() {
  const routes = {};
  const router = { get: (p, fn) => { routes[p] = fn; }, put: () => {} };
  registerMembers(router, { supabase, identities });
  return routes['/gear-ilvl'];
}

async function call() {
  let body;
  await handler()({}, { json: (b) => { body = b; }, status: () => ({ json: (b) => { body = b; } }) });
  return body.entries.map((e) => e.discord_id).sort();
}

describe('GET /gear-ilvl', () => {
  test('lists only current members, with a level or a screenshot', async () => {
    roster = async () => [{ id: 'ana' }, { id: 'bo' }];
    assert.deepEqual(await call(), ['ana', 'bo']);
  });

  test('shows everyone when Discord cannot be reached', async () => {
    roster = async () => { throw new Error('discord down'); };
    assert.deepEqual(await call(), ['ana', 'bo', 'gone', 'left']);
  });
});
