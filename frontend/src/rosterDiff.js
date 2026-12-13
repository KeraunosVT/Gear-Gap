// frontend/src/rosterDiff.js — what a screenshot of a guild's member list
// changes on the Feuds page.
//
// The names read off the screenshots are the guild's members now. Compared
// with the players on file, each one is kept (on file and still there), added
// (new) or removed (on file, not in the screenshots: they've left).
//
// The reader sometimes gets a letter wrong — an l read as I, an O as 0, an rn
// as m. Taken literally, that looks like one player leaving and a stranger
// joining, and the player's notes and ticks would go with them. So a name
// that is off by a letter or two from a player on file who wasn't otherwise
// matched counts as that player, and is kept, with what it was read as shown.
//
// Pure, so it's tested directly (backend/test/rosterDiff.test.js).

// A name reduced to what a misread can't change: no case, no accents, the
// letters the reader mixes up made the same, nothing but letters and digits.
export function squash(name) {
  return String(name ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/rn/g, 'm')
    .replace(/[1i|!]/g, 'l')
    .replace(/0/g, 'o')
    .replace(/5/g, 's')
    .replace(/[^a-z0-9]/g, '');
}

// Edits (insert, delete, swap a letter) to turn one string into the other.
function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// How far apart two names may be and still be the same player: none for a
// short name (only the look-alike letters above), one letter up to 8, two
// beyond. Short names are too easily another real player's.
const allowed = (len) => (len <= 4 ? 0 : len <= 8 ? 1 : 2);

/**
 * @param {string[]} readNames  Names read off the screenshots, each once.
 * @param {{ id: string, name: string }[]} players  The players on file.
 * @returns {{ add: string[], remove: object[], kept: { player: object, readAs: string|null }[] }}
 *   `readAs` is set when a player was matched by a near name rather than the
 *   same one.
 */
export function diffRoster(readNames, players) {
  const byName = new Map(players.map((p) => [p.name.toLowerCase(), p]));
  const matched = new Set();
  const kept = [];
  const unmatched = [];
  readNames.forEach((n) => {
    const p = byName.get(String(n).toLowerCase());
    if (p && !matched.has(p.id)) {
      matched.add(p.id);
      kept.push({ player: p, readAs: null });
    } else if (!p) {
      unmatched.push(n);
    }
  });

  // Near matches between what's left on each side, closest first, each name
  // and each player used once.
  const left = players.filter((p) => !matched.has(p.id));
  const pairs = [];
  unmatched.forEach((n, i) => {
    const a = squash(n);
    left.forEach((p) => {
      const b = squash(p.name);
      if (!a || !b) return;
      const d = a === b ? 0 : distance(a, b);
      if (d <= allowed(Math.min(a.length, b.length))) pairs.push({ i, p, d });
    });
  });
  pairs.sort((x, y) => x.d - y.d);
  const usedReads = new Set();
  pairs.forEach(({ i, p }) => {
    if (usedReads.has(i) || matched.has(p.id)) return;
    usedReads.add(i);
    matched.add(p.id);
    kept.push({ player: p, readAs: unmatched[i] });
  });

  return {
    add: unmatched.filter((_, i) => !usedReads.has(i)),
    remove: players.filter((p) => !matched.has(p.id)),
    kept,
  };
}
