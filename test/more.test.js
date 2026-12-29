'use strict';

// What came after 0.9.0: Kip, exam results, documents, pinned work, calendars, settings and files linked to a note.
const test = require('node:test');
const assert = require('node:assert');
const { startGoogle } = require('./google');
const { real, computer, contents, settle } = require('./computers');

const skip = real ? false : 'needs PolyKit 4.4 beside this folder (or POLYKIT_DIR)';
const it = (name, fn) => test(name, { skip }, async () => {
  const google = await startGoogle();
  try { await fn(google); } finally { await google.close(); }
});
const all = { settings: true, addons: true };
const inCopy = (google) => { const zlib = require('node:zlib'); return [...google.files.values()].map((f) => { try { return zlib.gunzipSync(f.bytes).toString(); } catch { return ''; } }).join('\n'); };
const PDF = (text) => Buffer.from(`%PDF-1.4\n${text}`);
const material = (n) => ({ kind: 'remote', provider: 'moodle', name: `Slides ${n}.pdf`, fileurl: `https://moodle.example/file/${n}.pdf` });
const SRC = (m) => { const { sourceIdOf } = require(require('node:path').join(require('./computers').ROOT, 'src/services/notes/sources')); return sourceIdOf(m); };
const mark = (id, more = {}) => ({ id: `h-${id}`, type: 'text', color: 'yellow', rects: [{ p: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.02 }], text: `Text ${id}`, note: '', createdAt: '2027-01-01T10:00:00.000Z', ...more });
async function opened(c, n, highlights, more = {}) {
  const m = material(n);
  const id = SRC(m);
  const file = more.pdf ? (await c.other.documents.addFile(PDF(more.pdf))).name : null;
  await c.other.documents.write(id, { name: m.name, material: m, file, page: 1, pages: 9, openedAt: new Date().toISOString(), highlights, ...more }, { expectedRevision: c.other.documents.read(id)?.revision ?? null });
  return id;
}
const attempt = (id, day, cardId) => ({ id: `exam_${id}`, submittedAt: `2027-01-${day}T10:00:00.000Z`, elapsedSec: 60, flaggedIds: [cardId], items: [{ cardId, origIdx: 0, cardSnapshot: { id: cardId, prompt: 'Q', answerText: 'A' }, userAns: 'A', selfGrade: true, kind: 'correct', userText: 'A', correctText: 'A', weight: 1 }] });

it('all of it is on the other computer, and then it is quiet', async (google) => {
  const a = await computer(google, 'Laptop', { parts: { ...all } });
  const b = await computer(google, 'Desktop', { parts: { ...all } });
  const page = a.me.page('Lecture', 'TCP :: a protocol');
  await a.other.notes.setMaterials(page, [material(1)]);
  await a.other.decks.createAs('deck_bio', { title: 'Biology', cards: [{ id: 'c1', prompt: 'Cell?', answerText: 'Unit' }] });
  await a.other.exams.write('deck_bio', [attempt('one', '05', 'c1')]);
  await a.other.stars.set('moodle:42@school.1', true);
  await a.other.calendars.write({ id: 'sub_work', kind: 'feed', name: 'Work', color: '#112233', url: 'https://calendar.example/private-abc/basic.ics' });
  await a.other.calendars.write({ id: 'ics_trip', kind: 'file', name: 'Trip', color: '#445566', events: [{ id: 'e1', title: 'Fly', startIso: '2027-02-01T08:00:00Z' }] });
  const doc = await opened(a, 1, [mark('aaaaaa')], { pdf: 'slides one', page: 4 });
  a.me.kip('laptop', 4, { shell: 'mint', at: '2027-01-01T00:00:00Z' });
  a.me.preferences.write({ 'timer.focus': 50, theme: { base: 'dark', look: 'pt:night' }, 'study.decks': ['deck_bio'], 'notes.favourites': [page], shortcuts: { 'study.dailyReview': 'Alt+S' } });
  await settle(a, b);
  assert.deepStrictEqual(contents(b), contents(a));
  const there = b.other.documents.read(doc);
  assert.deepStrictEqual([there.page, there.highlights.length, there.file, b.other.documents.readFile(there.file).toString()], [4, 1, a.other.documents.read(doc).file, PDF('slides one').toString()]);
  assert.deepStrictEqual(b.other.notes.materials(page).map((m) => m.name), ['Slides 1.pdf']);
  assert.deepStrictEqual(b.other.exams.read('deck_bio').map((x) => x.items[0].cardId), ['c1']);
  assert.deepStrictEqual([b.me.companion.shared().earned.sources, b.me.companion.shared().custom.shell], [{ laptop: { focus: 4 } }, 'mint']);
  const { values } = b.me.preferences.read();
  assert.deepStrictEqual([values['timer.focus'], values.theme, values['study.decks'], values.shortcuts['study.dailyReview'].keys], [50, { base: 'dark', look: 'pt:night' }, ['deck_bio'], 'Alt+S']);
  const before = google.log.length;
  await settle(a, b);
  assert.ok(google.log.slice(before).every((r) => r.method === 'GET'), 'quiet');
  // Taken away again.
  await b.other.stars.set('moodle:42@school.1', false);
  await b.other.calendars.remove('ics_trip');
  await b.other.notes.setMaterials(page, []);
  b.me.preferences.write({ 'timer.focus': null, shortcuts: { 'study.dailyReview': null } });
  await b.other.documents.write(doc, { ...b.other.documents.read(doc), highlights: [] }, { expectedRevision: b.other.documents.read(doc).revision });
  await settle(b, a);
  assert.deepStrictEqual([a.other.stars.list(), a.other.calendars.list().map((c) => c.id), a.other.notes.materials(page), a.other.documents.read(doc).highlights], [[], ['sub_work'], [], []]);
  assert.deepStrictEqual([a.me.preferences.read().values['timer.focus'], a.me.preferences.read().values.shortcuts], [null, {}]);
});

it('changed on both: everything either did is there', async (google) => {
  const a = await computer(google, 'Laptop', { parts: { ...all } });
  const b = await computer(google, 'Desktop', { parts: { ...all } });
  const page = a.me.page('Lecture', 'Text');
  await a.other.decks.createAs('deck_bio', { title: 'Biology', cards: [{ id: 'c1', prompt: 'Cell?', answerText: 'Unit' }] });
  const doc = await opened(a, 1, [mark('aaaaaa'), mark('bbbbbb')], { pdf: 'one' });
  a.me.kip('old', 1, { shell: 'mint', place: 'desk', at: '2027-01-01T00:00:00Z', secrets: { x: true } });
  await a.other.calendars.write({ id: 'sub_work', kind: 'feed', name: 'Work', color: '#112233', url: 'https://calendar.example/a.ics' });
  await settle(a, b);
  for (const [c, n] of [[a, 2], [b, 3]]) {
    await c.other.notes.setMaterials(page, [...c.other.notes.materials(page), material(n)]);
    await c.other.stars.set(`moodle:${n}@s.1`, true);
    const d = c.other.documents.read(doc);
    await c.other.documents.write(doc, { ...d, page: n, openedAt: `2027-0${n}-01T00:00:00.000Z`, highlights: n === 2 ? [...d.highlights, mark('cccccc')] : [{ ...d.highlights[0], note: 'Mine' }, mark('dddddd')] }, { expectedRevision: d.revision });
    await c.other.exams.write('deck_bio', [attempt(`x${n}`, `1${n}`, 'c1'), attempt(`y${n}`, `0${n}`, 'c1')]);
  }
  a.me.kip('a', 2, { shell: 'gold', place: 'desk', at: '2027-01-03T00:00:00Z', secrets: { x: true, y: true } });
  b.me.kip('b', 3, { shell: 'red', place: 'sea', at: '2027-01-02T00:00:00Z', secrets: { x: true, z: true } });
  a.me.preferences.write({ 'timer.focus': 50, 'timer.short_break': 7 });
  b.me.preferences.write({ 'timer.focus': 45, 'timer.long_break': 20 });
  await a.other.calendars.write({ ...a.other.calendars.list()[0], name: 'Job' });
  await b.other.calendars.write({ ...b.other.calendars.list()[0], color: '#ffffff' });
  await settle(a, b);
  assert.deepStrictEqual(contents(b), contents(a));
  assert.deepStrictEqual(a.other.notes.materials(page).length, 2);
  assert.deepStrictEqual(a.other.stars.list().sort(), ['moodle:2@s.1', 'moodle:3@s.1']);
  const d = b.other.documents.read(doc);
  assert.deepStrictEqual([d.page, d.highlights.map((h) => h.id + h.note).sort()], [3, ['h-aaaaaaMine', 'h-cccccc', 'h-dddddd']]);
  assert.deepStrictEqual(a.other.exams.read('deck_bio').map((x) => x.id), ['exam_x3', 'exam_x2', 'exam_y3'], 'the newest three');
  const { earned, custom } = a.me.companion.shared();
  assert.deepStrictEqual([earned.sources, custom.shell, custom.place, custom.secrets], [{ a: { focus: 2 }, b: { focus: 3 }, old: { focus: 1 } }, 'gold', 'sea', { x: true, y: true, z: true }]);
  const { values } = a.me.preferences.read();
  assert.ok([50, 45].includes(values['timer.focus']));
  assert.deepStrictEqual([values['timer.short_break'], values['timer.long_break']], [7, 20]);
  assert.deepStrictEqual(a.other.calendars.list().map((c) => [c.name, c.color]), [['Job', '#ffffff']]);
});

it('settings stay at home until they are switched on, and what belongs to one computer always does', async (google) => {
  const a = await computer(google, 'Laptop');
  a.me.preferences.write({ 'timer.focus': 50, theme: { base: 'dark', look: '' } });
  a.me.configStore.saveConfig({ autostart: true, mcp: { enabled: true, token: 'MCP-SECRET', write: true }, offline_vault: { folder: '/home/me/VAULT' }, ai: { key: 'AI-SECRET' } });
  a.me.page('Hello', 'text');
  await a.sync();
  assert.ok(!/set:/.test(inCopy(google)));
  a.parts.settings = true;
  await a.sync();
  const copy = inCopy(google);
  assert.ok(/set:timer\.focus/.test(copy) && /"value":50/.test(copy));
  assert.ok(!/SECRET|VAULT|autostart|mcp/i.test(copy));
  // The other one had its own: what is in the copy counts, and what it never changed says nothing.
  const b = await computer(google, 'Desktop', { parts: { settings: true } });
  b.me.preferences.write({ 'timer.focus': 30, 'timer.cycles': 3 });
  await b.syncAnswering({ combine: { how: 'combine', settings: 'there' } });
  await settle(a, b);
  assert.deepStrictEqual([a, b].map((c) => [c.me.preferences.read().values['timer.focus'], c.me.preferences.read().values['timer.cycles'], c.me.preferences.read().values.theme?.base]), [[50, 3, 'dark'], [50, 3, 'dark']]);
  assert.equal(b.me.configStore.loadConfig().autostart, false);
});

it('a shortcut that only works on one system stays right on both', async (google) => {
  const a = await computer(google, 'PC', { parts: { settings: true } });
  const b = await computer(google, 'Laptop', { parts: { settings: true } });
  const keys = (c) => c.me.preferences.read().values.shortcuts['study.dailyReview']?.keys;
  a.me.preferences.write({ shortcuts: { 'study.dailyReview': 'Alt+S' } });
  await settle(a, b);
  assert.equal(keys(b), 'Alt+S');
  const { shortcutWith, keysFor, SYSTEM } = require('../lib/local');
  const other = SYSTEM === 'mac' ? 'other' : 'mac';
  assert.deepStrictEqual(shortcutWith({ keys: 'Meta+S', everywhere: false }, { both: 'Alt+S' }), { both: 'Alt+S', [SYSTEM]: 'Meta+S' });
  assert.deepStrictEqual(shortcutWith({ keys: 'Alt+S', everywhere: true }, { both: 'Alt+S', [other]: 'Alt+X' }), { both: 'Alt+S', [other]: 'Alt+X' });
  assert.deepStrictEqual(shortcutWith({ keys: 'Alt+Q', everywhere: true }, { both: 'Alt+S', [other]: 'Alt+X' }), { both: 'Alt+Q', [other]: 'Alt+X' });
  assert.deepStrictEqual([keysFor({ both: 'a', [SYSTEM]: null }), keysFor({ [other]: 'x' })], [null, undefined]);
});

it('large PDFs come after everything else, a bit at a time, and a full Drive stops only them', async (google) => {
  const a = await computer(google, 'Laptop');
  const b = await computer(google, 'Desktop');
  const big = 'x'.repeat(30 * 1024 * 1024);
  const docs = [];
  for (const n of [1, 2, 3]) docs.push(await opened(a, n, [mark('aaaaaa')], { pdf: `${n}${big}` }));
  a.me.page('Hello', 'text');
  const files = () => [...google.files.values()].filter((f) => /\.pdf$/.test(f.name)).length;
  await a.engine.sync();
  const names = [...google.files.values()].map((f) => f.name);
  assert.ok(names.findIndex((n) => /^head-/.test(n)) < names.findIndex((n) => /pdf$/.test(n)), names.join());
  await settle(a);
  assert.deepStrictEqual([files(), a.engine.pdfs()], [3, { waiting: 0, large: 0, full: false }]);
  await b.sync();
  assert.ok(docs.every((id) => b.other.documents.read(id).highlights.length === 1), 'highlights are there first');
  for (let i = 0; i < 4; i += 1) await b.sync();
  assert.ok(docs.every((id) => b.other.documents.read(id).file && b.other.documents.hasFile(b.other.documents.read(id).file)));
  const last = await opened(a, 4, [mark('bbbbbb')], { pdf: `four${require('node:crypto').randomBytes(300 * 1024).toString('hex')}` });
  const { quota } = google;
  google.quota = [...google.files.values()].reduce((n, f) => n + f.bytes.length, 0) + 100 * 1024;
  a.me.page('After', 'text');
  await a.sync();
  await b.sync();
  assert.deepStrictEqual([a.engine.pdfs().full, b.me.titles().includes('After'), b.other.documents.read(last).highlights.length, b.other.documents.read(last).file], [true, true, 1, null]);
  google.quota = quota;
  await a.sync();
  await b.sync();
  assert.ok(b.other.documents.read(last).file);
});

it('0.9.0 goes on beside it, and loses nothing it does not know', async (google) => {
  const a = await computer(google, 'Laptop', { released: '0.9.0', parts: { addons: true }, older: true });
  const b = await computer(google, 'Desktop', { parts: { ...all } });
  const c = await computer(google, 'Tablet', { parts: { ...all } });
  const page = b.me.page('Lecture', 'One');
  await b.other.notes.setMaterials(page, [material(1)]);
  await b.other.stars.set('moodle:1@s.1', true);
  b.me.preferences.write({ 'timer.focus': 50 });
  const doc = await opened(b, 1, [mark('aaaaaa')], { pdf: 'one' });
  await settle(a, b);
  a.me.edit(page, (t) => `${t}\nTwo`);
  a.me.page('From the old one', 'x');
  await settle(a, b);
  await settle(a, b, c);
  assert.deepStrictEqual(b.me.text(page), 'One\nTwo');
  assert.deepStrictEqual(contents(c), contents(b));
  assert.deepStrictEqual([c.other.notes.materials(page).length, c.other.stars.list(), c.other.documents.read(doc).highlights.length], [1, ['moodle:1@s.1'], 1]);
  assert.deepStrictEqual(contents(a, { also: (k) => /^(nb|day|task|deck):/.test(k) }), contents(b, { also: (k) => /^(nb|day|task|deck):/.test(k) }));
  assert.deepStrictEqual(a.me.titles(), b.me.titles());
});

it('the update of one that is connected keeps everything and starts with what is new', async (google) => {
  const fs = require('node:fs');
  const old = await computer(google, 'Laptop', { released: '0.9.0', older: true, parts: { addons: true } });
  const page = old.me.page('Lecture', 'One');
  await old.sync();
  const id = old.engine.state().device.id;
  // PolyKit and Sync are both new now, over the same folder and the same sign-in.
  const a = await computer(google, 'Laptop', { dir: old.dir, token: [...google.refresh][0], parts: { ...all } });
  await a.other.stars.set('moodle:1@s.1', true);
  await a.other.notes.setMaterials(page, [material(1)]);
  a.me.kip('x', 1);
  await a.sync();
  assert.deepStrictEqual([a.engine.state().device.id, a.me.titles()], [id, ['Lecture']]);
  const b = await computer(google, 'Desktop', { parts: { ...all } });
  await settle(b, a);
  assert.deepStrictEqual(contents(b), contents(a));
  assert.deepStrictEqual([b.other.stars.list().length, b.other.notes.materials(page).length, fs.existsSync(old.dir)], [1, 1, true]);
});

it('the same calendar and the same deck brought in on both become one', async (google) => {
  const a = await computer(google, 'Laptop', { parts: { ...all } });
  const b = await computer(google, 'Desktop', { parts: { ...all } });
  for (const [c, n] of [[a, 1], [b, 2]]) {
    await c.other.calendars.write({ id: `sub_${n}`, kind: 'feed', name: `Work ${n}`, color: '#112233', url: 'https://calendar.example/same.ics' });
    await c.other.calendars.write({ id: 'sub_default_feed', kind: 'feed', name: 'Outlook', color: '#112233', url: `https://calendar.example/${n}.ics` });
    await c.other.decks.createAs(`deck_${n}`, { title: 'Biology', cards: [{ id: `c${n}`, prompt: 'Cell?', answerText: 'Unit' }] });
    await c.other.exams.write(`deck_${n}`, [attempt(`x${n}`, `0${n}`, `c${n}`)]);
    c.me.preferences.write({ 'study.decks': [`deck_${n}`] });
  }
  await a.sync();
  await b.syncAnswering({ combine: { how: 'combine', settings: 'here' } });
  await settle(a, b);
  assert.deepStrictEqual(contents(b), contents(a));
  assert.deepStrictEqual(a.other.calendars.list().map((c) => c.url).sort(), ['https://calendar.example/1.ics', 'https://calendar.example/2.ics', 'https://calendar.example/same.ics']);
  assert.deepStrictEqual(a.other.exams.read('deck_1').map((x) => x.id), ['exam_x2', 'exam_x1']);
  assert.deepStrictEqual([a, b].map((c) => c.me.preferences.read().values['study.decks']), [['deck_1'], ['deck_1']]);
});

it('made like the other: what is new goes along', async (google) => {
  const a = await computer(google, 'Laptop', { parts: { ...all } });
  const b = await computer(google, 'Desktop', { parts: { ...all } });
  a.me.page('Mine', 'x');
  await a.other.stars.set('moodle:1@s.1', true);
  a.me.kip('a', 1, { shell: 'mint', at: '2027-01-01' });
  a.me.preferences.write({ 'timer.focus': 50 });
  b.me.page('Theirs', 'y');
  await b.other.stars.set('moodle:2@s.1', true);
  await b.other.calendars.write({ id: 'sub_x', kind: 'feed', name: 'X', color: '#112233', url: 'https://calendar.example/x.ics' });
  b.me.kip('b', 400, { shell: 'red', at: '2027-01-02' });
  b.me.preferences.write({ 'timer.focus': 30, 'timer.cycles': 3, shortcuts: { 'study.dailyReview': 'Alt+S' } });
  await a.sync();
  await b.syncAnswering({ combine: { how: 'replace' } });
  assert.deepStrictEqual(contents(b), contents(a));
  assert.deepStrictEqual([b.other.stars.list(), b.other.calendars.list(), b.me.companion.shared().earned.sources, b.me.companion.shared().custom.shell], [['moodle:1@s.1'], [], { a: { focus: 1 } }, 'mint']);
  await settle(a, b);
  assert.deepStrictEqual([a.me.titles(), a.other.stars.list(), a.me.preferences.read().values['timer.cycles']], [['Mine'], ['moodle:1@s.1'], null]);
});
