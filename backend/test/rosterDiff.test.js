// backend/test/rosterDiff.test.js — what a screenshot of a guild's member
// list changes on the Feuds page (frontend/src/rosterDiff.js).
//
// What has to hold: names on file and in the screenshot are kept; new names
// are added; players not in the screenshot are removed; and a name the reader
// got slightly wrong keeps the player it belongs to, rather than removing
// them (and their notes) and adding a stranger.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let diffRoster;
let squash;
before(async () => {
  ({ diffRoster, squash } = await import(pathToFileURL(path.join(__dirname, '..', '..', 'frontend', 'src', 'rosterDiff.js')).href));
});

const roster = (...names) => names.map((name, i) => ({ id: `p${i}`, name }));
const keptNames = (out) => out.kept.map((k) => [k.player.name, k.readAs]);

test('kept, added and removed, ignoring case', () => {
  const out = diffRoster(['alpha', 'Bravo', 'Newcomer'], roster('Alpha', 'Bravo', 'Leaver'));
  assert.deepEqual(keptNames(out), [['Alpha', null], ['Bravo', null]]);
  assert.deepEqual(out.add, ['Newcomer']);
  assert.deepEqual(out.remove.map((p) => p.name), ['Leaver']);
});

test('a misread letter keeps the player, saying what it was read as', () => {
  const out = diffRoster(['KaeI', 'Shadowb1ade', 'Moming'], roster('Kael', 'Shadowblade', 'Morning'));
  assert.deepEqual(keptNames(out), [['Kael', 'KaeI'], ['Shadowblade', 'Shadowb1ade'], ['Morning', 'Moming']]);
  assert.deepEqual([out.add, out.remove], [[], []]);
});

test('one letter off is the same player for a mid-length name, two for a long one', () => {
  assert.deepEqual(keptNames(diffRoster(['Brutux'], roster('Brutus'))), [['Brutus', 'Brutux']]);
  assert.deepEqual(keptNames(diffRoster(['Darkknightz'], roster('Darkknight'))), [['Darkknight', 'Darkknightz']]);
  const far = diffRoster(['Brutaxx'], roster('Brutus'));
  assert.deepEqual([far.add, far.remove.map((p) => p.name)], [['Brutaxx'], ['Brutus']]);
});

test('a short name only matches through look-alike letters, never a different letter', () => {
  assert.deepEqual(keptNames(diffRoster(['Vex'], roster('Vox'))), []);
  assert.deepEqual(keptNames(diffRoster(['V1x'], roster('Vix'))), [['Vix', 'V1x']]);
});

test('a near match never takes a player that matched exactly, and each player is used once', () => {
  // Kaalitn is one letter from Kaalith; Kaalitx is too, but Kaalith is used once.
  const out = diffRoster(['Kaelith', 'Kaalitn', 'Kaalitx'], roster('Kaelith', 'Kaalith'));
  assert.deepEqual(keptNames(out), [['Kaelith', null], ['Kaalith', 'Kaalitn']]);
  assert.deepEqual(out.add, ['Kaalitx']);
});

test('nothing on file: everything is added; nothing read: everything would be removed', () => {
  assert.deepEqual(diffRoster(['A', 'B'], []).add, ['A', 'B']);
  assert.equal(diffRoster([], roster('A', 'B')).remove.length, 2);
});

test('squash drops case, accents and the reader’s look-alike letters', () => {
  assert.equal(squash('Élan_0ne'), 'elanone');
  assert.equal(squash('KaeI'), squash('Kael'));
  assert.equal(squash('rnoon'), squash('moon'));
});
