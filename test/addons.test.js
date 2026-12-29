'use strict';

// What addons save, whoever made them: none of them has heard of syncing.
const test = require('node:test');
const assert = require('node:assert');
const { startGoogle } = require('./google');
const { real, computer, settle } = require('./computers');

const skip = real ? false : 'needs PolyKit 4.4 beside this folder (or POLYKIT_DIR)';
const it = (name, fn) => test(name, { skip }, async () => {
  const google = await startGoogle();
  try { await fn(google); } finally { await google.close(); }
});
const all = { addons: true };
const two = async (google) => {
  const [a, b] = [await computer(google, 'Laptop', { parts: { ...all } }), await computer(google, 'Desktop', { parts: { ...all } })];
  for (const c of [a, b]) c.has.install('my-game', '1.0.0', { name: 'My Game', repository: 'https://example.org/addons.json' });
  return [a, b];
};
const inCopy = (google) => { const zlib = require('node:zlib'); return [...google.files.values()].map((f) => { try { return zlib.gunzipSync(f.bytes).toString(); } catch { return ''; } }).join('\n'); };

it('everything an addon saved is on the other computer: files, settings and page storage, but no sign-in', async (google) => {
  const [a, b] = await two(google);
  a.has.write('my-game', 'save.json', '{"level":3}');
  a.has.write('my-game', 'maps/ice/one.bin', Buffer.from([0, 255, 1, 254]));
  a.has.write('my-game', 'maps/empty.txt', '');
  a.has.set('my-game', { sound: false, names: ['Ali'], secrets: { token: 'enc:SECRET' } });
  a.has.keep('my-game', 'best', { score: 10 });
  b.has.set('my-game', { secrets: { token: 'enc:OTHER' } });
  await settle(a, b);
  b.has.reload(); // page storage goes in with the window
  await settle(b, a);
  assert.strictEqual(b.has.read('my-game', 'save.json'), '{"level":3}');
  assert.strictEqual(b.has.read('my-game', 'maps/ice/one.bin'), a.has.read('my-game', 'maps/ice/one.bin'));
  assert.strictEqual(b.has.read('my-game', 'maps/empty.txt'), '');
  assert.deepStrictEqual(b.has.settings('my-game'), { sound: false, names: ['Ali'], secrets: { token: 'enc:OTHER' } });
  assert.deepStrictEqual(b.has.kept('my-game'), { best: { score: 10 } });
  assert.ok(!inCopy(google).includes('SECRET') && !inCopy(google).includes('OTHER'));
  // Changed and removed later.
  b.has.write('my-game', 'save.json', '{"level":4}');
  b.has.drop('my-game', 'maps/ice/one.bin');
  b.has.keep('my-game', 'best', null);
  await settle(b, a);
  a.has.reload();
  await settle(a, b);
  assert.deepStrictEqual([a.has.read('my-game', 'save.json'), a.has.read('my-game', 'maps/ice/one.bin'), a.has.kept('my-game')], ['{"level":4}', null, {}]);
  const before = google.log.length;
  await settle(a, b);
  assert.ok(google.log.slice(before).every((r) => r.method === 'GET'), 'and then it is quiet');
});

it('nothing of addons goes anywhere until it is switched on, and one can be left out', async (google) => {
  const a = await computer(google, 'Laptop');
  for (const id of ['my-game', 'my-school']) { a.has.install(id); a.has.write(id, 'save.txt', `${id} data`); }
  await a.sync();
  assert.ok(!/my-game|my-school/.test(inCopy(google)));
  a.parts.addons = true;
  a.parts.without = ['my-school'];
  await a.sync();
  assert.ok(/my-game data/.test(inCopy(google)));
  assert.ok(!/my-school/.test(inCopy(google)), 'not even its name');
});

it('removing an addon on one computer takes nothing from the other, and getting it again brings its data back', async (google) => {
  const [a, b] = await two(google);
  a.has.write('my-game', 'save.json', '1');
  a.has.set('my-game', { sound: false });
  await settle(a, b);
  a.has.remove('my-game');
  await settle(a, b);
  assert.strictEqual(b.has.read('my-game', 'save.json'), '1');
  b.has.write('my-game', 'save.json', '2');
  await settle(a, b);
  a.has.install('my-game');
  await settle(a, b);
  assert.strictEqual(a.has.read('my-game', 'save.json'), '2');
  assert.deepStrictEqual(a.has.settings('my-game'), { sound: false });
  // Removed and installed again before a round could see it.
  a.has.remove('my-game');
  a.has.install('my-game');
  await settle(a, b);
  assert.deepStrictEqual([a.has.read('my-game', 'save.json'), b.has.read('my-game', 'save.json')], ['2', '2']);
  // A computer that never had it does not lose it for the others either.
  const c = await computer(google, 'Library', { parts: { ...all } });
  await settle(a, b, c);
  assert.strictEqual(b.has.read('my-game', 'save.json'), '2');
  c.has.install('my-game');
  await c.sync();
  assert.strictEqual(c.has.read('my-game', 'save.json'), '2');
});

it('played on both without internet: one save is used everywhere, the other can be switched to', async (google) => {
  const [a, b] = await two(google);
  a.has.write('my-game', 'save.json', 'start');
  await settle(a, b);
  a.has.write('my-game', 'save.json', 'laptop save');
  b.has.write('my-game', 'save.json', 'desktop save');
  await settle(a, b);
  const used = a.has.read('my-game', 'save.json');
  assert.strictEqual(b.has.read('my-game', 'save.json'), used);
  const other = used === 'laptop save' ? 'desktop save' : 'laptop save';
  const kept = b.engine.state().shown.filter((k) => k.what === 'addon');
  assert.deepStrictEqual(kept.map((k) => [k.title, k.from]), [['My Game', used === 'laptop save' ? 'Desktop' : 'Laptop']]);
  google.skew = 20 * 86400000; // still there after weeks of clearing out
  await a.sync();
  await b.sync();
  a.restart();
  await a.sync();
  assert.strictEqual(await a.engine.useKept(kept[0].id), 'now');
  await settle(a, b);
  assert.deepStrictEqual([a.has.read('my-game', 'save.json'), b.has.read('my-game', 'save.json')], [other, other]);
  assert.ok(b.engine.state().shown.some((k) => k.key), 'and it can be switched back');
});

it('an addon just set up here does not put its first settings over what the others have', async (google) => {
  for (let i = 0; i < 6; i += 1) {
    const g = i ? await startGoogle() : google;
    const a = await computer(g, 'Laptop', { parts: { ...all } });
    a.has.install('my-game');
    a.has.write('my-game', 'save.json', `level ${i}`);
    a.has.set('my-game', { sound: false });
    await a.sync();
    const b = await computer(g, 'Desktop', { parts: { ...all } });
    b.has.install('my-game');
    b.has.write('my-game', 'save.json', 'level 0 (new game)');
    b.has.set('my-game', { sound: true });
    await settle(b, a);
    for (const c of [a, b]) assert.deepStrictEqual([c.has.read('my-game', 'save.json'), c.has.settings('my-game').sound], [`level ${i}`, false]);
    if (i) await g.close();
  }
});

it('an older version of an addon neither reads nor overwrites what a newer one saved', async (google) => {
  const [a, b] = await two(google);
  a.has.write('my-game', 'save.json', 'v1 data');
  await settle(a, b);
  a.has.install('my-game', '2.0.0');
  a.has.write('my-game', 'save.json', 'v2 data');
  await settle(a, b);
  assert.strictEqual(b.has.read('my-game', 'save.json'), 'v1 data');
  assert.deepStrictEqual(b.engine.addons().behind, { 'my-game': '2.0.0' });
  b.has.write('my-game', 'save.json', 'v1 data, changed');
  await settle(b, a);
  await settle(a, b);
  assert.strictEqual(a.has.read('my-game', 'save.json'), 'v2 data', 'the older one does not win');
  assert.strictEqual(b.has.read('my-game', 'save.json'), 'v1 data, changed', 'and goes on with its own until it is updated');
  b.has.install('my-game', '2.0.0');
  await settle(b, a);
  assert.deepStrictEqual([a.has.read('my-game', 'save.json'), b.has.read('my-game', 'save.json')], ['v2 data', 'v2 data']);
  assert.ok([...a.engine.state().shown].some((k) => k.key?.endsWith('save.json')), 'what the older one saved meanwhile is kept');
  assert.deepStrictEqual(b.engine.addons().behind, {});
});

it('data for an addon with code in the window goes in when the window loads, and never over newer work', async (google) => {
  const [a, b] = await two(google);
  b.has.are('page');
  a.has.write('my-game', 'save.json', 'one');
  a.has.keep('my-game', 'best', 1);
  await a.sync();
  await b.sync();
  assert.deepStrictEqual([b.has.read('my-game', 'save.json'), b.has.kept('my-game')], [null, {}]);
  assert.deepStrictEqual(b.engine.addons().arriving, ['my-game']);
  await b.sync();
  b.has.reload();
  await settle(b, a);
  assert.deepStrictEqual([b.has.read('my-game', 'save.json'), b.has.kept('my-game'), b.engine.addons().arriving], ['one', { best: 1 }, []]);
  // Something arrives, and the person goes on playing with what is here.
  a.has.write('my-game', 'save.json', 'two');
  await a.sync();
  await b.sync();
  b.has.write('my-game', 'save.json', 'played here');
  b.has.reload();
  assert.strictEqual(b.has.read('my-game', 'save.json'), 'played here');
  await settle(b, a);
  b.has.reload();
  await settle(b, a);
  assert.strictEqual(a.has.read('my-game', 'save.json'), b.has.read('my-game', 'save.json'));
  const said = [a.has.read('my-game', 'save.json'), ...await Promise.all(a.engine.state().shown.filter((k) => k.key).map(async (k) => k.from))];
  assert.strictEqual(said.length, 2, 'the other one is kept');
  // One that is busy is asked again.
  b.has.are('busy');
  a.has.write('my-game', 'save.json', 'three');
  await a.sync();
  await b.sync();
  assert.notStrictEqual(b.has.read('my-game', 'save.json'), 'three');
  b.has.are('stops');
  await settle(b, a);
  assert.strictEqual(b.has.read('my-game', 'save.json'), 'three');
});

it('files that are too large stay, are named, and are not taken for removed', async (google) => {
  const [a, b] = await two(google);
  a.has.write('my-game', 'film.bin', Buffer.alloc(1000, 1));
  a.has.write('my-game', 'save.json', '1');
  await settle(a, b);
  a.has.write('my-game', 'film.bin', Buffer.alloc(21 * 1024 * 1024, 2));
  await settle(a, b);
  assert.deepStrictEqual(a.engine.addons().left, { 'my-game': ['film.bin'] });
  assert.strictEqual(b.has.read('my-game', 'film.bin').length, 1000);
});

it('an addon that saves the same file over and over does not fill the folder', async (google) => {
  const [a, b] = await two(google);
  for (let day = 0; day < 6; day += 1) {
    google.skew = day * 86400000;
    for (let i = 0; i < 10; i += 1) { a.has.write('my-game', 'cache.json', JSON.stringify({ day, i, list: Array.from({ length: 2000 }, (_, n) => `${day}-${i}-${n}`) })); await a.sync(); }
    await b.sync();
  }
  const size = [...google.files.values()].reduce((n, f) => n + f.bytes.length, 0);
  assert.ok(google.files.size < 30 && size < 400 * 1024, `${google.files.size} files, ${size} bytes`);
});
