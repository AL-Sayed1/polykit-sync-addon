'use strict';

// Signing in and everything that can happen to it, as the person meets it: main.js in PolyKit's addon harness where it
// is there, with a stand-in for Google.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startGoogle, browse } = require('./google');
const { real, computer, contents } = require('./computers');
const { createSession } = require('../lib/session');

const skip = real ? false : 'needs PolyKit 4.4 beside this folder (or POLYKIT_DIR)';
const TIMES = { settle: 20, most: 100, poll: 60000, quietPoll: 60000, focus: 0, retry: [50, 80, 100], leave: 2000 };
const open = [];
const it = (name, fn) => test(name, { skip }, async () => {
  const google = await startGoogle();
  try { await fn(google); } finally { for (const s of open.splice(0)) await s.stop(10); await google.close(); }
});
const wait = async (test_, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await test_(); if (v) return v; if (Date.now() > end) throw new Error(`never: ${test_}`); await new Promise((r) => { setTimeout(r, 10); }); } };

/** A PolyKit with the addon in it. */
async function polykit(google, name, { dir, openBrowser = browse, client = {}, older = false } = {}) {
  const c = await computer(google, name, { dir, older });
  const dataDir = path.join(c.dir, 'addon-data', 'polykit-sync');
  const secrets = new Map(dir ? JSON.parse(fs.readFileSync(path.join(c.dir, 'secrets.json'), 'utf8')) : []);
  const settingsFile = path.join(c.dir, 'sync-settings.json');
  const redacted = [];
  const said = [];
  const api = {
    ...c.api,
    dataDir,
    settings: { get: () => { try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { return {}; } }, set: (v) => fs.writeFileSync(settingsFile, JSON.stringify(v)) },
    secrets: { get: (k) => secrets.get(k) || '', set: (k, v) => { if (v) secrets.set(k, v); else secrets.delete(k); fs.writeFileSync(path.join(c.dir, 'secrets.json'), JSON.stringify([...secrets])); } },
    data: { readJson: (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch { return d; } }, writeJson: (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v)); return true; } },
    log: { info: (...a) => said.push(a.join(' ')), warn: (...a) => said.push(a.join(' ')), error: (...a) => said.push(a.join(' ')), redact: (t) => redacted.push(t) },
    addons: { ...c.api.addons, find: async (id) => (id === 'my-game' ? { id, name: 'My Game', version: '1.0.0', logo: '', summary: '' } : null), show: () => true },
  };
  const statuses = [];
  const s = createSession({ api, client: { ...google.client, driveUrl: google.url, ...client }, openBrowser, hostname: name, version: { sync: '0.9.0' }, times: TIMES, onStatus: (st) => statuses.push(st.phase) });
  open.push(s);
  const syncs = async () => { await s.sync(); return s.status(); };
  return { ...c, s, api, secrets, redacted, said, statuses, syncs, settled: () => wait(() => !['connecting', 'syncing', 'leaving', 'deleting'].includes(s.status().phase) && s.status()) };
}

it('connect once in the browser, and both computers have the same', async (google) => {
  const a = await polykit(google, 'Laptop');
  a.me.page('Lecture', 'words');
  assert.deepStrictEqual([a.s.status().connected, a.s.status().phase], [false, '']);
  assert.deepStrictEqual(await a.s.connect(), { success: true });
  assert.strictEqual((await a.settled()).phase, 'ok');
  assert.deepStrictEqual([a.s.status().account, a.s.status().name, a.s.status().syncedAt > 0], [google.email, 'Laptop', true]);
  const b = await polykit(google, 'Desktop');
  await b.s.connect();
  await b.settled();
  await a.syncs();
  assert.deepStrictEqual(b.me.titles(), ['Lecture']);
  assert.deepStrictEqual(a.s.status().computers.map((c) => c.name), ['Desktop']);
  const token = a.secrets.get('refresh');
  assert.ok(a.redacted.includes(token));
  assert.ok(!a.said.join().includes(token) && !fs.readFileSync(path.join(a.dir, 'sync-settings.json'), 'utf8').includes(token));
  // Changes go by themselves after a moment.
  a.me.page('Second', 'x');
  a.s.changed();
  await wait(async () => a.s.status().phase === 'ok' && (await b.syncs(), b.me.titles().length === 2));
  // PolyKit starts again: still connected, nothing asked.
  await a.s.stop();
  const again = await polykit(google, 'Laptop', { dir: a.dir });
  again.s.start();
  assert.strictEqual(again.s.status().connected, true);
  assert.strictEqual((await again.syncs()).phase, 'ok');
});

it('a sign-in that is cancelled, refused, too late or not for this computer changes nothing', async (google) => {
  const a = await polykit(google, 'Laptop', { openBrowser: async () => {} });
  a.me.page('Lecture', 'words');
  const waiting = a.s.connect();
  await wait(() => a.s.status().phase === 'connecting');
  assert.strictEqual((await a.s.connect()).success, false, 'one at a time');
  a.s.cancel();
  assert.deepStrictEqual(await waiting, { success: false, cancelled: true });
  assert.deepStrictEqual([a.s.status().connected, a.s.status().phase], [false, '']);
  // The person presses Cancel on Google's page.
  google.deny = true;
  const b = await polykit(google, 'Laptop');
  assert.deepStrictEqual(await b.s.connect(), { success: false, cancelled: true });
  google.deny = false;
  // Google Drive was not ticked.
  google.grant = 'openid';
  assert.match((await b.s.connect()).message, /Drive was not allowed/);
  google.grant = 'https://www.googleapis.com/auth/drive.appdata';
  // Somebody else's page calls the address PolyKit waits at.
  const c = await polykit(google, 'Laptop', { openBrowser: async (url) => {
    const back = new URL(url).searchParams.get('redirect_uri');
    for (const q of ['?code=stolen', '?code=stolen&state=wrong', '?error=access_denied', 'favicon.ico']) assert.strictEqual((await fetch(`${back}/${q}`)).status, 404);
    await browse(url);
  } });
  assert.deepStrictEqual(await c.s.connect(), { success: true });
  await c.settled();
  // A copy built without its secret, and no internet.
  const d = await polykit(google, 'Laptop', { client: { secret: '' } });
  assert.match((await d.s.connect()).message, /Get it again/);
  const e = await polykit(google, 'Laptop', { client: { tokenUrl: 'http://127.0.0.1:9/token' } });
  assert.match((await e.s.connect()).message, /can’t reach Google/);
  for (const x of [a, b, d, e]) assert.deepStrictEqual([x.secrets.size, x.s.status().connected, x.me.titles()], [0, false, x === a ? ['Lecture'] : []]);
});

it('access taken back in the Google account: it says so, keeps everything, and goes on after connecting again', async (google) => {
  const a = await polykit(google, 'Laptop');
  a.me.page('One', '1');
  await a.s.connect();
  await a.settled();
  google.signOutEverywhere();
  a.me.page('Two', '2');
  const st = await a.syncs();
  assert.deepStrictEqual([st.phase, st.connected], ['signed-out', true]);
  assert.match(st.message, /Connect again/);
  const asked = google.log.length;
  a.s.changed();
  a.s.look();
  await new Promise((r) => { setTimeout(r, 150); });
  assert.strictEqual(google.log.length, asked, 'it does not keep knocking');
  await a.s.connect();
  assert.strictEqual((await a.settled()).phase, 'ok');
  const b = await polykit(google, 'Desktop');
  await b.s.connect();
  await b.settled();
  assert.deepStrictEqual(b.me.titles(), ['One', 'Two']);
});

it('no internet, a busy Google and a full Drive: it says which, tries again by itself, and nothing is lost', async (google) => {
  const a = await polykit(google, 'Laptop');
  a.me.page('One', '1');
  await a.s.connect();
  await a.settled();
  for (const [broken, phase] of [['drop', 'offline'], [503, 'busy']]) {
    google.fail = () => broken;
    a.me.page(`Written while ${phase}`, 'x');
    const st = await a.syncs();
    assert.strictEqual(st.phase, phase);
    google.fail = null;
    await wait(() => a.s.status().phase === 'ok');
  }
  google.quota = [...google.files.values()].reduce((n, f) => n + f.bytes.length, 0);
  a.me.page('Too much', 'y'.repeat(3000));
  assert.deepStrictEqual([(await a.syncs()).phase, /full/.test(a.s.status().message)], ['full', true]);
  google.quota = Infinity;
  await wait(() => a.s.status().phase === 'ok');
  const b = await polykit(google, 'Desktop');
  await b.s.connect();
  await b.settled();
  assert.deepStrictEqual(contents(b), contents(a));
});

it('whatever goes wrong, no sign-in and no client secret is in the log or in any file but PolyKit’s own store for them', async (google) => {
  const a = await polykit(google, 'Laptop');
  a.me.page('Lecture', 'words');
  await a.s.connect();
  await a.settled();
  const seen = new Set([google.client.secret, a.secrets.get('refresh')]);
  let n = 0;
  google.fail = (req) => { const t = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1]; if (t) seen.add(t); n += 1; return [401, 'drop', 500, 403, 'cut', 400, null][n % 7]; };
  for (let i = 0; i < 8; i += 1) { a.me.page(`Page ${i}`, 'x'); await a.syncs(); }
  google.fail = null;
  google.signOutEverywhere();
  await a.syncs();
  assert.ok(seen.size > 2 && google.client.secret.length > 5);
  const files = fs.readdirSync(a.dir, { recursive: true }).map(String).filter((f) => f !== 'secrets.json' && fs.statSync(path.join(a.dir, f)).isFile());
  assert.ok(files.length > 5);
  const everything = [a.said.join('\n'), JSON.stringify(a.s.status()), ...files.map((f) => fs.readFileSync(path.join(a.dir, f), 'latin1'))].join('\n');
  for (const secret of seen) assert.ok(!everything.includes(secret), 'a secret is where it should not be');
});

it('disconnecting is only for this computer and removes nothing; connecting again brings both together', async (google) => {
  const [a, b] = [await polykit(google, 'Laptop'), await polykit(google, 'Desktop')];
  const gone = a.me.page('Shared', 'both');
  await a.s.connect(); await a.settled();
  await b.s.connect(); await b.settled();
  const files = google.files.size;
  await a.s.disconnect();
  assert.deepStrictEqual([a.s.status().connected, a.secrets.size, a.me.titles(), google.files.size], [false, 0, ['Shared'], files]);
  assert.strictEqual((await b.syncs()).phase, 'ok', 'the other goes on');
  assert.deepStrictEqual(b.s.status().computers, [], 'and no longer lists it');
  a.me.page('On the laptop', '1');
  a.me.trash(gone); // cleaned up here while it was not part of it
  b.me.page('On the desktop', '2');
  await b.syncs();
  await a.s.connect(); await a.settled();
  await a.syncs(); await b.syncs(); await a.syncs();
  for (const c of [a, b]) assert.deepStrictEqual(c.me.titles(), ['On the desktop', 'On the laptop', 'Shared']);
});

it('deleting the copy empties the folder, takes the access back, and leaves every computer as it is', async (google) => {
  const [a, b] = [await polykit(google, 'Laptop'), await polykit(google, 'Desktop')];
  a.me.page('Shared', 'both');
  await a.s.connect(); await a.settled();
  await b.s.connect(); await b.settled();
  // It breaks in the middle: nothing is claimed, and the other computer does not put its part back.
  let left = 2;
  google.fail = (req) => (req.method === 'DELETE' && (left -= 1) < 0 ? 'drop' : null);
  assert.strictEqual((await a.s.deleteCopy()).success, false);
  assert.strictEqual(a.s.status().connected, true);
  google.fail = null;
  assert.strictEqual((await b.syncs()).ask.code, 'copy-gone');
  assert.deepStrictEqual(await a.s.deleteCopy(), { success: true });
  assert.deepStrictEqual([google.names(), google.refresh.size, a.secrets.size, a.s.status().connected, a.s.status().account], [[], 0, 0, false, '']);
  const st = await b.syncs();
  assert.ok(['signed-out', 'ask'].includes(st.phase));
  for (const c of [a, b]) assert.deepStrictEqual(c.me.titles(), ['Shared']);
  // Connecting is asking for a new copy.
  await b.s.connect();
  assert.strictEqual((await b.settled()).phase, 'ok');
  assert.ok(google.names().length > 0);
});

it('another Google account starts from what is on this computer, not from the old copy', async (google) => {
  const a = await polykit(google, 'Laptop');
  a.me.page('Mine', '1');
  await a.s.connect(); await a.settled();
  const other = await startGoogle({ email: 'someone.else@example.edu' });
  try {
    await a.s.disconnect();
    await a.s.stop();
    const again = await polykit(other, 'Laptop', { dir: a.dir });
    await again.s.connect();
    assert.strictEqual((await again.settled()).phase, 'ok');
    assert.strictEqual(again.s.status().account, 'someone.else@example.edu');
    assert.ok(other.names().some((n) => n.startsWith('head-')));
    assert.deepStrictEqual(again.me.titles(), ['Mine']);
    await again.s.stop();
  } finally { await other.close(); }
});

it('a question stays on screen while PolyKit looks again', async (google) => {
  const a = await polykit(google, 'Laptop');
  a.me.page('One', 'x');
  await a.s.connect();
  await a.settled();
  const b = await polykit(google, 'Desktop');
  b.me.page('Two', 'y');
  await b.s.connect();
  assert.strictEqual((await b.settled()).phase, 'ask');
  b.statuses.length = 0;
  b.me.page('Three', 'z');
  const now = await b.syncs();
  await new Promise((r) => { setTimeout(r, 200); });
  assert.deepStrictEqual([[...new Set(b.statuses)], now.ask.here.notes], [['ask'], 2]);
  await b.s.answer('combine', { how: 'combine' });
  await wait(() => b.s.status().phase === 'ok');
});

it('questions wait for an answer, and disconnecting is one', async (google) => {
  const [a, b, c] = [await polykit(google, 'Laptop'), await polykit(google, 'Desktop'), await polykit(google, 'Library')];
  a.me.page('A', '1');
  b.me.page('B', '2');
  c.me.page('C', '3');
  await a.s.connect(); await a.settled();
  await b.s.connect();
  const st = await b.settled();
  assert.deepStrictEqual([st.phase, { here: st.ask.here, there: st.ask.there }], ['ask', { here: { notes: 1, days: 0, decks: 0, tasks: 0 }, there: { notes: 1, days: 0, decks: 0, tasks: 0 } }]);
  assert.strictEqual((await b.s.answer('many-deleted', 'delete')).success, false, 'not what was asked');
  await b.s.answer('combine', true);
  await b.settled();
  await a.syncs();
  assert.deepStrictEqual(a.me.titles(), ['A', 'B']);
  await c.s.connect();
  await c.settled();
  await c.s.answer('combine', 'cancel');
  assert.deepStrictEqual([c.s.status().connected, c.me.titles()], [false, ['C']]);
});

it('switches: what is off goes nowhere and deletes nothing, and on again both sides come together', async (google) => {
  const [a, b] = [await polykit(google, 'Laptop'), await polykit(google, 'Desktop')];
  const page = a.me.page('Note', 'TCP :: A protocol');
  const task = a.me.tasks.createTodo({ title: 'Essay' }).todo;
  const deck = a.me.study.createDeck({ title: 'Biology', cards: [{ prompt: 'Cell?', answerText: 'Unit' }] });
  await a.s.connect(); await a.settled();
  await b.s.connect(); await b.settled();
  const both = async () => { for (const c of [a, b, a]) await c.syncs(); };
  a.s.setPart('tasks', false);
  a.s.setPart('notes', false);
  a.me.tasks.deleteTodo(task.id);
  a.me.tasks.createTodo({ title: 'Only here for now' });
  a.me.edit(page, (t) => `${t}\nnot yet`);
  b.me.tasks.updateTodo(task.id, { notes: 'changed there' });
  b.me.page('Another', 'x');
  a.me.study.reviewCard(deck.id, deck.cards[0].id, 3);
  await both();
  assert.deepStrictEqual(b.me.tasks.listTodos().map((t) => t.title), ['Essay'], 'nothing deleted there');
  assert.ok(!b.me.text(page).includes('not yet'));
  assert.deepStrictEqual(a.me.titles(), ['Note']);
  assert.strictEqual(b.api.progress.read(deck.id)[0].fsrs.reps, 1, 'flashcards go on');
  a.s.setPart('tasks', true);
  a.s.setPart('notes', true);
  await both();
  assert.deepStrictEqual(contents(b), contents(a));
  for (const c of [a, b]) {
    assert.deepStrictEqual(c.me.tasks.listTodos().map((t) => t.title).sort(), ['Essay', 'Only here for now']);
    assert.deepStrictEqual(c.me.titles(), ['Another', 'Note']);
    assert.ok(c.me.text(page).endsWith('not yet'));
  }
  // Notes without flashcards: the questions in a note come with it, how well they are known does not.
  b.s.setPart('cards', false);
  const card = a.me.study.notebookCardsForPage(page)[0];
  a.me.study.reviewCard(a.me.study.listDecks().find((d) => d.title === 'Unfiled notes').id, card.card.id, 4);
  await both();
  assert.strictEqual(b.me.study.notebookCardsForPage(page)[0].card.fsrs?.reps || 0, 0);
  b.s.setPart('cards', true);
  await both();
  assert.strictEqual(b.me.study.notebookCardsForPage(page)[0].card.fsrs.reps, 1);
  assert.strictEqual(b.api.reviews.list().length, 2);
  assert.strictEqual(a.s.setPart('nonsense', true).success, false);
});

it('the other computers’ addons are offered, and only the person gets them', async (google) => {
  const [a, b] = [await polykit(google, 'Laptop'), await polykit(google, 'Desktop')];
  a.has.install('my-game', '1.0.0', { name: 'My Game', repository: 'https://example.org/addons.json' });
  a.has.install('from-file', '1.0.0', { name: 'From a file', repository: '' });
  a.has.install('too-new', '1.0.0', { name: 'Too New' });
  a.has.install('off-there', '1.0.0', { on: false });
  a.s.setPart('addons', true);
  await a.s.connect(); await a.settled();
  await b.s.connect(); await b.settled();
  assert.deepStrictEqual((await b.s.offered()).map((o) => [o.name, o.state, o.on]), [['From a file', 'file', ['Laptop']], ['My Game', 'ready', ['Laptop']], ['Too New', 'none', ['Laptop']]]);
  assert.deepStrictEqual([(await b.s.showAddon('my-game')).success, (await b.s.showAddon('from-file')).success, (await b.s.showAddon('never-heard')).success], [true, false, false]);
  b.s.hideOffer('too-new');
  b.has.install('my-game');
  assert.deepStrictEqual((await b.s.offered()).map((o) => o.id), ['from-file']);
  // An addon that is off or gone there never changes what is here.
  a.has.remove('my-game');
  await a.syncs(); await b.syncs();
  assert.ok(b.has && b.api.addons.installed().some((x) => x.id === 'my-game' && x.on));
});

it('somebody who was connected before hears of what is new first, and it starts when they want it', async (google) => {
  const a = await polykit(google, 'Laptop');
  await a.s.connect();
  await a.settled();
  assert.deepStrictEqual([a.s.status().news, a.s.status().parts.kip, a.s.status().parts.settings], [[], true, false], 'whoever connects now sees every switch');
  // As 0.9.0 left it.
  a.api.settings.set({ connected: true, account: google.email, parts: { cards: false } });
  assert.deepStrictEqual(a.s.status().news, ['exams', 'reader', 'starred', 'calendars', 'kip']);
  assert.deepStrictEqual(['kip', 'starred', 'notes', 'cards'].map((p) => a.s.status().parts[p]), [false, false, true, false]);
  await a.other.stars.set('moodle:1@s.1', true);
  await a.syncs();
  const inCopy = () => { const zlib = require('node:zlib'); return [...google.files.values()].map((f) => { try { return zlib.gunzipSync(f.bytes).toString(); } catch { return ''; } }).join(); };
  assert.ok(!inCopy().includes('star:'));
  a.s.answerNews(true);
  assert.deepStrictEqual([a.s.status().news, a.s.status().parts.kip, a.s.status().parts.cards], [[], true, false]);
  await a.syncs();
  assert.ok(inCopy().includes('star:moodle:1@s.1'));
  const b = await polykit(google, 'Desktop');
  b.api.settings.set({ connected: true, account: google.email });
  b.s.setPart('starred', true); // decided by hand
  b.s.answerNews(false);
  assert.deepStrictEqual([b.s.status().news, b.s.status().parts.kip, b.s.status().parts.starred, b.s.status().parts.notes], [[], false, true, true]);
});

it('one switch for several things, and all addons at once; what was off stays off until then', async (google) => {
  const a = await polykit(google, 'Laptop');
  for (const id of ['my-game', 'my-theme']) a.has.install(id);
  // As 0.10.0 left it: connected, and some of it switched off.
  a.api.settings.set({ connected: true, account: google.email, agreed: ['exams', 'reader', 'starred', 'calendars', 'kip', 'settings'], parts: { exams: false, calendars: false, addons: true, without: ['my-game', 'gone-game'] } });
  const now = () => a.s.status();
  assert.deepStrictEqual([now().parts.exams, now().parts.calendars, now().parts.notes, now().parts.settings, now().news], [false, false, true, false, []]);
  assert.deepStrictEqual(now().addons.map((x) => [x.id, x.on]), [['my-game', false], ['my-theme', true]]);
  a.s.setPart(['notes', 'cards', 'exams', 'reader', 'nonsense'], true);
  assert.deepStrictEqual([now().parts.exams, now().parts.calendars, 'nonsense' in now().parts], [true, false, false]);
  a.s.setPart(['notes', 'cards', 'exams', 'reader'], false);
  assert.deepStrictEqual(['notes', 'cards', 'exams', 'reader', 'tasks'].map((p) => now().parts[p]), [false, false, false, false, true]);
  a.s.allAddons();
  a.has.install('later');
  assert.deepStrictEqual([now().parts.addons, now().addons.every((x) => x.on), now().addons.length], [true, true, 3]);
  await a.syncs();
});

it('a game that opens gets what is newest, and what was done goes out right after it closes', async (google) => {
  const a = await polykit(google, 'Laptop');
  const b = await polykit(google, 'Desktop');
  for (const c of [a, b]) {
    c.has.install('my-game', '1.0.0', { name: 'My Game' });
    c.s.setPart('addons', true);
    await c.s.connect();
    await c.settled();
  }
  a.has.write('my-game', 'save.json', '{"level":3}');
  a.s.used({ id: 'my-game', open: false });
  await wait(() => a.s.status().unsent === false && google.files.size >= 3);
  await a.settled();
  await new Promise((r) => { setTimeout(r, 3100); }); // the last round is a while ago
  await b.s.wanted('my-game');
  assert.strictEqual(b.has.read('my-game', 'save.json'), '{"level":3}');
  // Not one that is left out, and never for long without the internet.
  b.s.setAddon('my-game', false);
  await b.settled();
  const n = google.log.length;
  b.s.used({ id: 'my-game', open: false });
  await b.s.wanted('my-game');
  assert.strictEqual(google.log.length, n);
  // A game that was played until PolyKit closed: nobody told, and it is sent all the same.
  a.has.write('my-game', 'save.json', '{"level":4}');
  await a.s.stop();
  b.s.setAddon('my-game', true);
  await b.syncs();
  assert.strictEqual(b.has.read('my-game', 'save.json'), '{"level":4}');
});

it('which accounts are left to sign in, and nothing of the sign-in', async (google) => {
  const a = await polykit(google, 'Laptop');
  const b = await polykit(google, 'Desktop');
  for (const c of [a, b]) {
    c.has.install('moodle', '1.2.1', { name: 'Moodle' });
    c.s.setPart('addons', true);
    await c.s.connect();
    await c.settled();
    c.s.gotAccounts([{ key: 'moodle:site', addonId: 'moodle', id: 'site', label: 'Moodle', connected: c === a, token: 'SECRET' }, { key: 'canvas:site', addonId: 'canvas', id: 'site', label: 'Canvas', connected: c === a }]);
  }
  await a.syncs();
  await b.syncs();
  assert.deepStrictEqual(b.s.status().signIns, [{ key: 'moodle:site', label: 'Moodle', on: ['Laptop'] }], 'only for an addon that is here');
  assert.deepStrictEqual(a.s.status().signIns, []);
  const zlib = require('node:zlib');
  assert.ok(![...google.files.values()].some((f) => { try { return zlib.gunzipSync(f.bytes).toString().includes('SECRET'); } catch { return false; } }));
  b.s.gotAccounts([{ key: 'moodle:site', addonId: 'moodle', id: 'site', label: 'Moodle', connected: true }]);
  assert.deepStrictEqual(b.s.status().signIns, []);
});

it('on an earlier PolyKit 4.4.0 everything that worked goes on, and it says what is missing', async (google) => {
  const a = await polykit(google, 'Laptop', { older: true });
  a.me.page('Lecture', 'words');
  await a.s.connect();
  await a.settled();
  const s = a.s.status();
  assert.deepStrictEqual([s.phase, s.can, s.joins, s.news], ['ok', ['notes', 'cards', 'tasks', 'today', 'addons'], false, []]);
  const b = await polykit(google, 'Desktop');
  await b.s.connect();
  await b.settled();
  assert.deepStrictEqual(b.me.titles(), ['Lecture']);
});

it('what they saved comes along when the person gets them, and not without that', async (google) => {
  const a = await polykit(google, 'Laptop');
  a.has.install('my-game', '1.0.0', { name: 'My Game' });
  a.has.write('my-game', 'save.json', '3');
  a.s.setPart('addons', true);
  await a.s.connect();
  await a.settled();
  const b = await polykit(google, 'Desktop');
  await b.s.connect();
  await b.settled();
  // Installed by itself: the Addons switch is off, and stays off.
  b.has.install('my-game', '1.0.0');
  await b.s.wanted('my-game', { first: true });
  assert.deepStrictEqual([b.has.read('my-game', 'save.json'), b.s.status().parts.addons], [null, false]);
  b.s.getting(true);
  assert.strictEqual(b.s.status().parts.addons, false, 'choosing is not getting');
  await b.s.wanted('my-game', { first: true });
  assert.deepStrictEqual([b.has.read('my-game', 'save.json'), b.s.status().parts.addons], ['3', true]);
  b.s.getting(false);
});
