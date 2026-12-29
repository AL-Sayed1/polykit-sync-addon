'use strict';

// Two computers played apart: an addon that says how its data is joined (join.js) keeps what both did.
const test = require('node:test');
const assert = require('node:assert');
const { startGoogle } = require('./google');
const { real, computer, settle } = require('./computers');

const skip = real ? false : 'needs PolyKit 4.4 beside this folder (or POLYKIT_DIR)';
const it = (name, fn) => test(name, { skip }, async () => {
  const google = await startGoogle();
  try { await fn(google); } finally { await google.close(); }
});
/** Points add up from the last version both had, names are a set, and `last` is whatever came last. */
const JOIN = `
const points = ({ base, older, newer }) => ({ n: base ? older.n + newer.n - base.n : Math.max(older.n, newer.n), names: [...new Set([...older.names, ...newer.names])].sort(), last: newer.last });
exports.files = { 'save.json': points };
exports.storage = { points, 'look*': 'newer', '*': 'keys' };
exports.about = { files: { 'big.json': (s) => 'level ' + s.level } };
`;
const G = 'my-game';
async function machines(google, names, { join = JOIN, ...more } = {}) {
  const out = [];
  for (const name of names) {
    const c = await computer(google, name, { parts: { addons: true }, ...more });
    c.has.install(G, '1.0.0', { name: 'My Game' });
    if (join) c.has.joins(G, join);
    c.save = () => JSON.parse(c.has.read(G, 'save.json') || '{"n":0,"names":[],"last":""}');
    c.play = (n, name2 = '') => { const s = c.save(); c.has.write(G, 'save.json', JSON.stringify({ n: s.n + n, names: [...new Set([...s.names, ...(name2 ? [name2] : [])])].sort(), last: name2 || s.last })); };
    out.push(c);
  }
  return out;
}
const kept = (c) => (c.engine.state().shown || []).filter((k) => k.key);

it('both played: everything either did is there, once', async (google) => {
  const [a, b] = await machines(google, ['Laptop', 'Desktop']);
  a.play(10, 'Ada');
  await settle(a, b);
  assert.strictEqual(b.save().n, 10);
  a.play(3, 'Bo');
  b.play(4, 'Cy');
  await settle(a, b);
  assert.deepStrictEqual([a.save().n, b.save()], [17, a.save()]);
  assert.deepStrictEqual(a.save().names, ['Ada', 'Bo', 'Cy']);
  assert.deepStrictEqual([kept(a), kept(b)], [[], []], 'nothing is set aside and nobody is asked');
  // One is offline for a week, the other plays on.
  for (let i = 0; i < 5; i += 1) { a.play(1); await a.sync(); }
  b.play(100, 'Di');
  await settle(b, a);
  assert.deepStrictEqual([a.save().n, b.save().n], [122, 122]);
});

it('three computers in any order, random: no point is lost or counted twice', async (google) => {
  let seed = Number(process.env.JOIN_SEED || 7);
  const r = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let run = 0; run < Number(process.env.JOIN_RUNS || 6); run += 1) {
    google.files.clear();
    const all = await machines(google, ['A', 'B', 'C']);
    all[0].play(1);
    await settle(...all);
    let sum = 1;
    for (let i = 0; i < 45; i += 1) {
      const c = all[Math.floor(r() * 3)];
      const what = r();
      if (what < 0.5) { const n = 1 + Math.floor(r() * 9); c.play(n, `x${i}`); sum += n; }
      else if (what < 0.55) c.restart();
      else await c.sync();
    }
    await settle(...all);
    assert.deepStrictEqual(all.map((c) => c.save().n), [sum, sum, sum], `run ${run}`);
    assert.deepStrictEqual(all.flatMap(kept), []);
  }
});

it('page storage is joined key by key, also while it waits for the window', async (google) => {
  const [a, b] = await machines(google, ['Laptop', 'Desktop']);
  a.has.keep(G, 'points', { n: 5, names: [], last: '' });
  a.has.keep(G, 'prefs', { sound: true });
  await settle(a, b);
  b.has.reload();
  a.has.keep(G, 'points', { n: 6, names: [], last: '' });
  a.has.keep(G, 'prefs', { sound: true, size: 2 });
  b.has.keep(G, 'points', { n: 8, names: [], last: '' });
  b.has.keep(G, 'prefs', { sound: false });
  await settle(a, b);
  a.has.reload(); b.has.reload();
  await settle(a, b);
  for (const c of [a, b]) assert.deepStrictEqual([c.has.kept(G).points.n, c.has.kept(G).prefs], [9, { sound: false, size: 2 }]);
});

it('a crash that takes the window’s storage a few seconds back costs nobody anything', async (google) => {
  const [a, b] = await machines(google, ['Laptop', 'Desktop']);
  const points = (c, n) => c.has.keep(G, 'points', { n, names: [], last: '' });
  points(a, 5);
  await settle(a, b);
  b.has.reload();
  await settle(b, a);
  const early = b.has.storage();
  points(a, 20);
  a.has.keep(G, 'extra', { n: 1, names: [], last: '' });
  await settle(a, b);
  b.has.reload();
  points(b, 25);
  await settle(b, a);
  b.crash(early);
  await settle(b);
  b.has.reload();
  await settle(b, a);
  a.has.reload();
  await settle(a, b);
  for (const c of [a, b]) assert.deepStrictEqual([c.has.kept(G).points.n, c.has.kept(G).extra?.n], [25, 1], c.name);
  // Further than the last round saw: that counts, once.
  points(b, 31);
  b.crash();
  await settle(b, a);
  a.has.reload();
  await settle(a, b);
  assert.deepStrictEqual([a, b].map((c) => c.has.kept(G).points.n), [31, 31]);
});

it('without a way to join, the newer one counts, the other waits 30 days, and it is asked once', async (google) => {
  const [a, b] = await machines(google, ['Laptop', 'Desktop']);
  a.has.write(G, 'big.json', '{"level":1}');
  await settle(a, b);
  a.has.write(G, 'big.json', '{"level":5}');
  await a.sync();
  await new Promise((r) => { setTimeout(r, 20); });
  b.has.write(G, 'big.json', '{"level":2}');
  await settle(b, a);
  assert.deepStrictEqual([a, b].map((c) => c.has.read(G, 'big.json')), ['{"level":2}', '{"level":2}']);
  for (const c of [a, b]) {
    const [k, ...more] = kept(c);
    assert.deepStrictEqual([more.length, Boolean(k.ask), k.about, k.from, k.other], [0, true, ['level 5', 'level 2'], 'Laptop', 'Desktop'], c.name);
    assert.ok(k.at && k.otherAt && k.at <= k.otherAt);
  }
  // Answered on one, it is answered on both; the other version can still be had.
  const [k] = kept(a);
  await a.engine.useKept(k.id);
  await settle(a, b);
  assert.deepStrictEqual([a, b].map((c) => c.has.read(G, 'big.json')), ['{"level":5}', '{"level":5}']);
  assert.deepStrictEqual([a, b].map((c) => kept(c).filter((x) => x.ask).length), [0, 0]);
  assert.ok(kept(b).some((x) => x.h !== k.h), 'the one not picked is still there');
});

it('happy with the one in use: nobody asks again', async (google) => {
  const [a, b] = await machines(google, ['Laptop', 'Desktop']);
  a.has.write(G, 'big.json', '{"level":1}');
  await settle(a, b);
  a.has.write(G, 'big.json', '{"level":5}');
  b.has.write(G, 'big.json', '{"level":2}');
  await settle(a, b);
  const [k] = kept(b);
  b.engine.settled(k.id);
  assert.ok(!kept(b)[0].ask);
  await settle(b, a);
  assert.deepStrictEqual([a, b].map((c) => [kept(c).length, kept(c).filter((x) => x.ask).length]), [[1, 0], [1, 0]]);
});

it('a join that fails, hangs or answers nonsense never costs anything', async (google) => {
  for (const bad of ['exports.files = { "save.json": () => { throw new Error("no"); } };', 'exports.files = { "save.json": () => { for (;;); } };', 'exports.files = { "save.json": () => () => 1 };', 'syntax error here(']) {
    google.files.clear();
    const [a, b] = await machines(google, ['Laptop', 'Desktop'], { join: bad });
    a.play(1); await settle(a, b);
    a.play(2, 'Ada'); b.play(3, 'Bo');
    await settle(a, b);
    assert.deepStrictEqual(a.save(), b.save(), bad);
    assert.ok([3, 4].includes(a.save().n));
    assert.strictEqual(kept(a).length, 1);
  }
});

it('played on both before they were connected: the best of both, and nothing twice', async (google) => {
  const [a, b] = await machines(google, ['Laptop', 'Desktop']);
  a.play(50, 'Ada');
  b.play(8, 'Bo');
  await a.sync();
  await b.syncAnswering({ combine: { how: 'combine', addons: 'there' } });
  await settle(a, b);
  assert.deepStrictEqual([a.save().n, a.save().names, b.save()], [50, ['Ada', 'Bo'], a.save()]);
  a.play(1); b.play(1);
  await settle(a, b);
  assert.deepStrictEqual([a.save().n, b.save().n], [52, 52]);
});

it('what 0.9.0 set aside goes in once somebody knows how, and with 0.9.0 beside it nothing counts twice', async (google) => {
  const [a] = await machines(google, ['Laptop'], { released: '0.9.0', older: true, join: null });
  const [o] = await machines(google, ['Old'], { released: '0.9.0', older: true, join: null });
  a.play(10, 'Ada');
  await settle(a, o);
  a.play(5, 'Bo'); o.play(7, 'Cy');
  await settle(a, o);
  assert.ok([15, 17].includes(a.save().n));
  assert.strictEqual(a.save().names.length, 2);
  // A new computer that can join comes in beside them.
  const [b] = await machines(google, ['New']);
  await settle(b, a, o);
  assert.deepStrictEqual([a, b, o].map((c) => [c.save().n, c.save().names]), Array(3).fill([17, ['Ada', 'Bo', 'Cy']]));
  // They go on beside each other: never more than was played, and what is newest is never lost.
  let most = 17;
  for (let i = 0; i < 8; i += 1) {
    for (const c of [a, b, o]) if ((i + c.name.length) % 2) { c.play(1, `${c.name}${i}`); most += 1; }
    for (const c of [o, b, a]) await c.sync();
  }
  await settle(a, b, o);
  assert.deepStrictEqual([b.save(), o.save()], [a.save(), a.save()]);
  assert.ok(a.save().n <= most && a.save().n >= 17, `${a.save().n} of ${most}`);
  const all = new Set([...a.save().names, ...[a, b, o].flatMap((c) => kept(c).flatMap((k) => JSON.parse(c.engine.valueOf(k.h)?.text || '{}').names || []))]);
  assert.deepStrictEqual([all.size, a.save().names.length >= 13], [3 + 12, true], 'every name is there, or set aside where it was made');
});
