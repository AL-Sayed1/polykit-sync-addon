'use strict';

// The last version two computers both had, for joining what an addon saved on each. Adding up what each side did since
// then is only right if it is exactly that version, so this computer remembers the ones it had: { key: [[hash, vector,
// size, when], …] }, the newest last. Two computers may have joined the same two versions, each by itself; then the last
// version both had is nowhere, but it can be worked out from those two in the same way. And a computer may have gone past
// that version without ever seeing it: so every head tells of the newest ones (`told`), for data that is added up.
const { compare, join } = require('./versions');

const NEWEST = 12; // the others may be reading one of these right now
const MOST = 40;
const BYTES = 8 * 1024 * 1024;
const DEEP = 6;
const TOLD = 8;

/** What both include. */
const meet = (a, b) => Object.fromEntries(Object.keys(a).filter((d) => b[d]).map((d) => [d, Math.min(a[d], b[d])]));
const within = (a, b) => ['same', 'before'].includes(compare(a, b));
/** Those none of the others has gone past. */
const topmost = (list, of = (e) => e[1]) => list.filter((x) => !list.some((y) => y !== x && compare(of(x), of(y)) === 'before'));

/** `valueOf(key, hash)`: what that version of it said, undefined when it is no longer here. */
function createPast(table, valueOf) {
  const of = (key) => table()[key] || [];
  return {
    /** This computer has, or has just seen, this version. */
    note(key, { h, v, at = 0 }) {
      if (!h || of(key).some((e) => e[0] === h && compare(e[1], v) === 'same')) return;
      const content = valueOf(key, h);
      const size = content === undefined ? Infinity : JSON.stringify(content).length;
      if (size < BYTES / 4) table()[key] = [...of(key), [h, v, size, at]];
    },
    /**
     * What the last version that both `x` and `y` ({ v, value, at }) include said, or undefined when nobody knows.
     * `combine(base, a, b)` joins two versions and gives what they say together, or undefined.
     */
    async base(key, x, y, combine, depth = 0) {
      const m = meet(x.v, y.v);
      if (!Object.keys(m).length || depth > DEEP) return undefined;
      const known = [...of(key).map(([h, v, , at]) => ({ h, v, at })), x, y].filter((e) => within(e.v, m));
      const says = (e) => ('value' in e ? e.value : valueOf(key, e.h));
      const exact = known.find((e) => compare(e.v, m) === 'same' && says(e) !== undefined);
      if (exact) return says(exact);
      const top = topmost(known, (e) => e.v).filter((e, i, all) => all.findIndex((o) => compare(o.v, e.v) === 'same') === i).sort((a, b) => (JSON.stringify(Object.entries(a.v).sort()) < JSON.stringify(Object.entries(b.v).sort()) ? -1 : 1));
      if (top.length < 2 || compare(top.reduce((v, e) => join(v, e.v), {}), m) !== 'same') return undefined;
      let sum = null;
      for (const e of top) {
        const next = { v: e.v, value: says(e), at: e.at || 0 };
        if (next.value === undefined) return undefined;
        if (!sum) { sum = next; continue; }
        const value = await combine(await this.base(key, sum, next, combine, depth + 1), sum, next);
        if (value === undefined) return undefined;
        sum = { v: join(sum.v, next.v), value, at: Math.max(sum.at, next.at) };
      }
      return sum.value;
    },
    /** Versions that said exactly this. */
    saying: (key, hash) => of(key).filter((e) => e[0] === hash).map(([h, v, , at]) => ({ h, v, at })),
    /** For the other computers: [[hash, vector, when], …]. */
    told: (key) => of(key).filter((e) => valueOf(key, e[0]) !== undefined).slice(-TOLD).map(([h, v, , at]) => [h, v, at]),
    /** Which of the versions `x` and `y` both include, from what other computers tell, are not known here yet. */
    missing: (key, x, y, told) => {
      const m = meet(x.v, y.v);
      return told.filter(([h, v]) => h && v && within(v, m) && !of(key).some((e) => e[0] === h && compare(e[1], v) === 'same'));
    },
    /** Lets go of versions no other computer can be at any more. `heads`: what each of them holds, { key: { v } }. */
    prune(items, heads) {
      for (const [key, all] of Object.entries(table())) {
        if (!items[key]) { delete table()[key]; continue; }
        const keep = new Set(all.slice(-NEWEST));
        for (const other of [items[key], ...heads.map((h) => h[key])].filter((o) => o?.v)) for (const e of topmost(all.filter(([, v]) => within(v, other.v)))) keep.add(e);
        let list = all.filter((e) => keep.has(e)).slice(-MOST);
        while (list.length > 1 && list.reduce((n, e) => n + (e[2] || 0), 0) > BYTES) list = list.slice(1);
        table()[key] = list;
      }
    },
    hashes: () => Object.values(table()).flat().map(([h]) => h),
  };
}

module.exports = { createPast, meet };
