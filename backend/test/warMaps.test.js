// backend/test/warMaps.test.js — what a saved War Map may store, and who can
// reach the routes.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  cleanShape, cleanShapes, cleanName, cleanSide, isMissingTable, MAX_SHAPES, MAX_POINTS, MAX_TEXT, MAX_NAME,
} = require('../warMaps');
const { permissionForPath } = require('../permissions');

const pen = (over = {}) => ({ id: 'p1', type: 'pen', color: '#ef4444', width: 9.6, points: [[1, 2], [3, 4]], ...over });

describe('cleanShape', () => {
  test('keeps every shape the page draws, rounded to a tenth', () => {
    assert.deepEqual(cleanShape(pen({ points: [[1.234, 2.25], [3, 4.06]] })),
      { id: 'p1', type: 'pen', color: '#ef4444', width: 9.6, points: [[1.2, 2.3], [3, 4.1]] });
    for (const type of ['arrow', 'rect', 'ellipse']) {
      assert.deepEqual(cleanShape({ id: 'a', type, color: '#3B82F6', width: 6, x1: 0, y1: 0, x2: 10.04, y2: 20 }),
        { id: 'a', type, color: '#3b82f6', width: 6, x1: 0, y1: 0, x2: 10, y2: 20 });
    }
    assert.deepEqual(cleanShape({ id: 't', type: 'text', color: '#ffffff', size: 28, x: 5, y: 6, text: ' Push at 8:05 ' }),
      { id: 't', type: 'text', color: '#ffffff', size: 28, x: 5, y: 6, text: 'Push at 8:05' });
    assert.deepEqual(cleanShape({ id: 'm', type: 'marker', color: '#facc15', r: 27.2, x: 5, y: 6, n: 3 }),
      { id: 'm', type: 'marker', color: '#facc15', r: 27.2, x: 5, y: 6, n: 3 });
  });

  test('drops fields the page never sends', () => {
    const s = cleanShape(pen({ onclick: 'alert(1)', style: 'x' }));
    assert.deepEqual(Object.keys(s).sort(), ['color', 'id', 'points', 'type', 'width']);
  });

  test('refuses what cannot be drawn', () => {
    assert.equal(cleanShape(pen({ type: 'script' })), null, 'unknown type');
    assert.equal(cleanShape(pen({ color: 'red' })), null, 'not a hex colour');
    assert.equal(cleanShape(pen({ color: '#fff' })), null, 'short hex');
    assert.equal(cleanShape(pen({ id: '<b>' })), null, 'odd id');
    assert.equal(cleanShape(pen({ width: 0 })), null, 'no width');
    assert.equal(cleanShape(pen({ points: [[1, 2]] })), null, 'one point is not a line');
    assert.equal(cleanShape(pen({ points: [[1, 2], ['3', 4]] })), null, 'string coordinates are dropped, leaving one point');
    assert.equal(cleanShape({ id: 'a', type: 'arrow', color: '#ffffff', width: 6, x1: 0, y1: 0, x2: Infinity, y2: 0 }), null);
    assert.equal(cleanShape({ id: 't', type: 'text', color: '#ffffff', size: 28, x: 5, y: 6, text: '   ' }), null, 'empty text');
    assert.equal(cleanShape({ id: 'm', type: 'marker', color: '#ffffff', r: 10, x: 5, y: 6, n: 1.5 }), null, 'fractional number');
    assert.equal(cleanShape({ id: 'm', type: 'marker', color: '#ffffff', r: 10, x: 5, y: 6, n: 0 }), null);
    assert.equal(cleanShape(null), null);
    assert.equal(cleanShape('pen'), null);
  });

  test('caps the size of a single shape', () => {
    const long = Array.from({ length: MAX_POINTS + 50 }, (_, i) => [i, i]);
    assert.equal(cleanShape(pen({ points: long })).points.length, MAX_POINTS);
    const text = cleanShape({ id: 't', type: 'text', color: '#ffffff', size: 28, x: 0, y: 0, text: `a\nb${'x'.repeat(MAX_TEXT)}` });
    assert.equal(text.text.length, MAX_TEXT);
    assert.ok(text.text.startsWith('a b'), 'line breaks become spaces');
  });
});

describe('cleanShapes', () => {
  test('a missing list is a broken request, not an empty map', () => {
    assert.equal(cleanShapes(undefined), null);
    assert.equal(cleanShapes('[]'), null);
    assert.equal(cleanShapes({}), null);
    assert.deepEqual(cleanShapes([]), []);
  });

  test('leaves out bad shapes and repeated ids, keeping order', () => {
    const out = cleanShapes([pen({ id: 'a' }), { type: 'nope' }, pen({ id: 'b' }), pen({ id: 'a', width: 99 })]);
    assert.deepEqual(out.map((s) => s.id), ['a', 'b']);
    assert.equal(out[0].width, 9.6, 'the first copy of a repeated id wins');
  });

  test('stops at the shape limit', () => {
    const many = Array.from({ length: MAX_SHAPES + 10 }, (_, i) => pen({ id: `s${i}` }));
    assert.equal(cleanShapes(many).length, MAX_SHAPES);
  });
});

describe('names and sizes', () => {
  test('cleanName trims, single-spaces and caps; empty is null', () => {
    assert.equal(cleanName('  Keep   siege \n'), 'Keep siege');
    assert.equal(cleanName('x'.repeat(MAX_NAME + 5)).length, MAX_NAME);
    assert.equal(cleanName('   '), null);
    assert.equal(cleanName(undefined), null);
  });

  test('cleanSide takes whole pixels from a form field', () => {
    assert.equal(cleanSide('1600'), 1600);
    assert.equal(cleanSide(1000), 1000);
    assert.equal(cleanSide('12.5'), null);
    assert.equal(cleanSide('0'), null);
    assert.equal(cleanSide('999999'), null);
    assert.equal(cleanSide(''), null);
  });

  test('a missing table reads as a migration not run', () => {
    assert.ok(isMissingTable({ code: '42P01' }));
    assert.ok(isMissingTable({ code: 'PGRST205' }));
    assert.ok(!isMissingTable({ code: '23505' }));
    assert.ok(!isMissingTable(null));
  });
});

test('the routes are Parties officers only, apart from the war record maps', () => {
  assert.equal(permissionForPath('/war-maps'), 'parties');
  assert.equal(permissionForPath('/war-maps/abc/image'), 'parties');
  assert.equal(permissionForPath('/maps'), 'match', "the war record's map list keeps its own key");
});
