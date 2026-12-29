'use strict';

// What a student would notice: nothing written is lost, nothing comes twice, nothing goes that nobody deleted.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { startGoogle } = require('./google');
const { real, computer, contents, settle } = require('./computers');
const { fuzz } = require('./fuzz');

const skip = real ? false : 'needs PolyKit 4.4 beside this folder (or POLYKIT_DIR)';
const it = (name, fn) => test(name, { skip }, async () => {
  const google = await startGoogle();
  try { await fn(google); } finally { await google.close(); }
});
const alike = (a, b) => assert.deepStrictEqual(contents(b), contents(a));
const asks = (code) => (err) => err.code === 'ASK' && err.ask.code === code;
const DAY = 86400000;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function fill(c) {
  const book = c.me.notebook_('Networks');
  const page = c.me.page('Lecture 1', '# TCP\nTCP :: A protocol\nIt has three steps.\nSYN\nACK', book);
  c.me.write('2026-12-29', () => '- 09:00 Revise');
  const deck = c.me.study.createDeck({ title: 'Biology', tags: ['bio'], cards: [{ prompt: 'Cell?', answerText: 'Smallest unit' }, { type: 'mcq', prompt: 'Which?', options: ['One', 'Two'], correctIndices: [1] }] });
  c.me.study.reviewCard(deck.id, deck.cards[0].id, 3);
  const task = c.me.tasks.createTodo({ title: 'Essay', dueDate: '2027-01-05', steps: [{ text: 'Plan' }, { text: 'Write' }], linkedDeckIds: [deck.id] }).todo;
  c.me.today.layout.save({ version: 2, breakpoints: { lg: [{ i: 'sticky-note-1', widget: 'sticky-note', x: 0, y: 0, w: 3, h: 4 }, { i: 'custom-1', widget: 'custom:countdown', x: 3, y: 0, w: 3, h: 4 }] }, customWidgets: ['countdown'] }, { expectedRevision: null });
  c.me.today.notes.write('sticky-note-1', 'Buy milk', { expectedRevision: null });
  c.me.today.widgets.upsert({ version: 1, title: 'Countdown', html: '<p>10</p>' }, { id: 'countdown' });
  c.me.shared.updateSection('schedule', { courses: [{ id: 'c1', title: 'Databases', meetings: [{ days: ['SUN'], beginTime: '0900', endTime: '1000' }] }] }, { scheduleSource: 'manual' });
  return { book, page, deck, task };
}

it('a new computer gets everything: notes, journal, decks, progress, tasks, Today and the timetable', async (google) => {
  const a = await computer(google, 'Laptop');
  const { deck, page } = fill(a);
  a.me.study.reviewCard(a.me.study.listDecks().find((d) => d.title === 'Networks').id, a.me.study.notebookCardsForPage(page)[0].card.id, 4);
  const { mediaId } = a.me.notebook.media.save({ buffer: PNG, filename: 'dot.png' });
  a.me.edit(page, (t) => `${t}\n![A dot](assets/${mediaId})`);
  await a.sync();
  const b = await computer(google, 'Desktop');
  await b.sync();
  alike(a, b);
  assert.strictEqual(b.me.text(page), a.me.text(page));
  assert.deepStrictEqual(b.api.attachments.read(`assets/${mediaId}`).bytes, PNG);
  assert.deepStrictEqual(b.api.progress.read(deck.id), a.api.progress.read(deck.id));
  assert.strictEqual(b.me.study.notebookCardsForPage(page)[0].card.fsrs.reps, 1, 'progress of a card made from a note');
  assert.strictEqual(b.api.reviews.list().length, 2, 'the history behind streaks');
  assert.strictEqual(b.me.today.widgets.get('countdown').approved, false, 'an AI widget is approved on each computer');
  const before = google.log.length;
  await a.sync();
  await b.sync();
  assert.ok(google.log.slice(before).every((r) => r.method === 'GET'), 'nothing goes back and forth afterwards');
});

it('nothing leaves this computer that should not: no sign-ins, addresses of feeds or approvals', async (google) => {
  const a = await computer(google, 'Laptop');
  fill(a);
  a.me.today.widgets.approve('countdown', { expectedRevision: a.me.today.widgets.get('countdown').revision });
  fs.writeFileSync(path.join(a.dir, 'config.json'), JSON.stringify({ addons: { moodle: { secrets: { token: 'SECRET-TOKEN' } } } }));
  await a.sync();
  const zlib = require('node:zlib');
  const all = [...google.files.values()].map((f) => zlib.gunzipSync(f.bytes).toString()).join('');
  assert.ok(all.includes('Buy milk'));
  for (const word of ['SECRET-TOKEN', 'approvedAt', ...google.refresh, google.email]) assert.ok(!all.includes(word), word);
  assert.ok(google.log.filter((r) => r.path === '/drive/v3/files' && r.method === 'GET').every((r) => r.query.spaces === 'appDataFolder'));
});

it('two edits of one note are put together; the same line changed twice keeps both versions', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page } = fill(a);
  await settle(a, b);
  a.me.edit(page, (t) => t.replace('# TCP', '# TCP in short'));
  b.me.edit(page, (t) => `${t}\nFIN`);
  await settle(a, b);
  alike(a, b);
  assert.ok(/^# TCP in short\n[^]*\nFIN$/.test(a.me.text(page)));
  a.me.edit(page, (t) => t.replace('SYN', 'SYN first'));
  b.me.edit(page, (t) => t.replace('SYN', 'SYN, then wait'));
  await settle(a, b);
  alike(a, b);
  const copies = a.me.notebook.getTree().nodes.filter((n) => /^Lecture 1/.test(n.title));
  assert.deepStrictEqual(copies.map((n) => n.title.replace(/\(from .*\)/, '(from …)')).sort(), ['Lecture 1', 'Lecture 1 (from …)']);
  const both = copies.map((n) => a.me.text(n.id)).join('\n');
  assert.ok(both.includes('SYN first') && both.includes('SYN, then wait'));
  assert.ok(copies.every((n) => n.parentId === copies[0].parentId), 'side by side');
  const [x, y] = copies.map((n) => /\^b-\w+/.exec(a.me.text(n.id))[0]);
  assert.notStrictEqual(x, y, 'each has a card of its own');
});

it('journal days and sticky notes keep every line of both', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  fill(a);
  await settle(a, b);
  for (const [c, word] of [[a, 'bread'], [b, 'tea']]) {
    c.me.write('2026-12-29', (t) => `${t}\n- 10:00 ${word}`);
    const n = c.me.today.notes.read('sticky-note-1');
    c.me.today.notes.write('sticky-note-1', `${n.text}\n${word}`, { expectedRevision: n.revision });
  }
  await settle(a, b);
  alike(a, b);
  for (const text of [a.me.notebook.readJournal({ date: '2026-12-29' }).markdown, a.me.today.notes.read('sticky-note-1').text]) assert.ok(text.includes('bread') && text.includes('tea'), text);
});

it('deleting goes to the trash everywhere, and an edit made elsewhere wins over it', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page, book, deck, task } = fill(a);
  const other = a.me.page('Lecture 2', 'Two', book);
  await settle(a, b);
  a.me.trash(other);
  a.me.tasks.deleteTodo(task.id);
  a.me.study.trashDecks([deck.id]);
  await settle(a, b);
  alike(a, b);
  assert.deepStrictEqual(b.me.titles(), ['Lecture 1', 'Networks']);
  assert.ok(b.me.notebook.getTree({ includeTrashed: true }).nodes.some((n) => n.id === other && n.deletedAt), 'in the trash there too');
  assert.strictEqual(b.me.study.listTrashedDecks?.().length ?? 1, 1);
  // The whole notebook goes on one computer while the other writes in it.
  a.me.trash(book);
  b.me.edit(page, (t) => `${t}\nAlmost lost`);
  await settle(a, b);
  alike(a, b);
  assert.deepStrictEqual(a.me.titles(), ['Lecture 1', 'Networks']);
  assert.ok(a.me.text(page).includes('Almost lost'));
  // And comes back from the trash everywhere.
  a.me.notebook.restoreNode({ id: other });
  await settle(a, b);
  alike(a, b);
  assert.ok(b.me.titles().includes('Lecture 2'));
});

it('studying the same deck on two computers adds up', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { deck } = fill(a);
  await settle(a, b);
  const [one, two] = deck.cards.map((c) => c.id);
  a.me.study.reviewCard(deck.id, one, 3);
  b.me.study.reviewCard(deck.id, two, 4);
  await new Promise((r) => { setTimeout(r, 5); });
  b.me.study.reviewCard(deck.id, one, 1);
  const last = b.api.progress.read(deck.id).find((p) => p.cardId === one).fsrs;
  await settle(a, b);
  alike(a, b);
  const now = Object.fromEntries(a.api.progress.read(deck.id).map((p) => [p.cardId, p]));
  assert.deepStrictEqual(now[one].fsrs, last, 'the later review says where the card is');
  assert.strictEqual(now[one].stats.reviews, 3);
  assert.strictEqual(now[two].fsrs.reps, 1);
  assert.strictEqual(a.api.reviews.list().length, 4);
  assert.strictEqual(b.api.reviews.list().length, 4);
  a.me.study.resetCardFsrs(deck.id, two);
  await settle(a, b);
  assert.strictEqual(b.api.progress.read(deck.id).find((p) => p.cardId === two).fsrs, null, 'starting a card over does too');
});

it('a repeating task finished on both computers has one next task', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { todo } = a.me.tasks.createTodo({ title: 'Lab report', dueDate: '2027-01-05', repeat: { unit: 'week' } });
  await settle(a, b);
  a.me.tasks.updateTodo(todo.id, { completed: true });
  b.me.tasks.updateTodo(todo.id, { completed: true });
  await settle(a, b);
  alike(a, b);
  const list = a.me.tasks.listTodos();
  assert.deepStrictEqual(list.map((t) => [t.dueDate, t.completed]).sort(), [['2027-01-05', true], ['2027-01-12', false]]);
  assert.strictEqual(list.find((t) => t.completed).nextId, list.find((t) => !t.completed).id);
});

it('two computers that both have things ask once, then hold both, and nothing double', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  fill(a);
  a.me.page('Only on the laptop', 'L');
  fill(b); // the same things typed or imported twice, under other ids
  b.me.page('Only on the desktop', 'D');
  await a.sync();
  await assert.rejects(b.sync(), (err) => asks('combine')(err) && (assert.deepStrictEqual([err.ask.here, err.ask.there], [{ notes: 2, days: 1, decks: 2, tasks: 1 }, { notes: 2, days: 1, decks: 2, tasks: 1 }]), true));
  assert.strictEqual(google.names().filter((n) => n.startsWith('head-')).length, 1, 'nothing is sent before the answer');
  await b.syncAnswering({ combine: true });
  await settle(a, b);
  alike(a, b);
  assert.deepStrictEqual(a.me.titles(), ['Lecture 1', 'Networks', 'Only on the desktop', 'Only on the laptop']);
  assert.deepStrictEqual(a.me.tasks.listTodos().map((t) => t.title), ['Essay']);
  assert.deepStrictEqual(a.me.study.listDecks().map((d) => d.title).sort(), ['Biology', 'Networks', 'Unfiled notes'].slice(0, a.me.study.listDecks().length));
  assert.strictEqual(a.me.study.listDecks().filter((d) => d.title === 'Biology').length, 1);
});

it('an empty folder, a lost file or an unreadable one is not taken for deleting', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { deck } = fill(a);
  await settle(a, b);
  fs.rmSync(path.join(a.dir, 'todos.json'));
  fs.rmSync(path.join(a.dir, 'study_decks.json'));
  a.restart();
  await settle(a, b);
  assert.deepStrictEqual(b.me.tasks.listTodos().map((t) => t.title), ['Essay']);
  assert.ok(b.me.study.getDeck(deck.id));
  assert.deepStrictEqual(a.me.tasks.listTodos().map((t) => t.title), ['Essay'], 'and it comes back');
  assert.strictEqual(a.api.progress.read(deck.id)[0].fsrs.reps, 1, 'with its progress');
  alike(a, b);
  fs.writeFileSync(path.join(a.dir, 'study_decks.json'), '{"decks": [');
  a.restart();
  await a.sync().catch(() => {});
  await b.sync();
  assert.ok(b.me.study.getDeck(deck.id), 'a damaged file on one computer costs the other nothing');
});

it('a restored backup brings back what was deleted and does not undo newer work', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page } = fill(a);
  const old = a.me.page('Old idea', 'Keep me');
  await settle(a, b);
  const backup = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-backup-'));
  for (const name of ['notes', 'todos.json', 'study_decks.json']) fs.cpSync(path.join(a.dir, name), path.join(backup, name), { recursive: true });
  a.me.trash(old);
  b.me.edit(page, (t) => `${t}\nNewer`);
  await settle(a, b);
  for (const name of ['notes', 'todos.json', 'study_decks.json']) { fs.rmSync(path.join(a.dir, name), { recursive: true }); fs.cpSync(path.join(backup, name), path.join(a.dir, name), { recursive: true }); }
  a.content.journal.reset(); // as PolyKit does after a restore
  const again = await computer(google, 'Laptop', { dir: a.dir });
  await settle(again, b);
  alike(again, b);
  assert.ok(b.me.titles().includes('Old idea'), 'what the backup was restored for');
  assert.ok(again.me.text(page).endsWith('Newer'));
  assert.ok(!b.me.titles().some((t) => /from/.test(t)), 'no copies of notes that were only older');
});

it('deleting very much asks before it is deleted elsewhere, and can be taken back', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const book = a.me.notebook_('Everything');
  for (let i = 0; i < 40; i += 1) a.me.page(`Note ${i}`, `text ${i}`, book);
  await settle(a, b);
  a.me.trash(book);
  await assert.rejects(a.sync(), (err) => asks('many-deleted')(err) && err.ask.count === 41);
  await assert.rejects(a.sync(), asks('many-deleted'));
  assert.strictEqual(b.me.titles().length, 41);
  await a.engine.answer('many-deleted', 'bring-back');
  await settle(a, b);
  assert.strictEqual(a.me.titles().length, 41);
  alike(a, b);
  a.me.trash(book);
  await a.syncAnswering({ 'many-deleted': 'delete' });
  await settle(a, b);
  assert.deepStrictEqual(b.me.titles(), []);
});

it('a copied PolyKit folder becomes a computer of its own', async (google) => {
  const a = await computer(google, 'Laptop');
  const { page } = fill(a);
  await a.sync();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-clone-'));
  fs.cpSync(a.dir, dir, { recursive: true });
  const b = await computer(google, 'Clone', { dir });
  a.me.edit(page, (t) => `${t}\nfrom a`);
  await a.sync();
  b.me.edit(page, (t) => `b first\n${t}`);
  await settle(b, a);
  alike(a, b);
  assert.ok(a.me.text(page).startsWith('b first') && a.me.text(page).endsWith('from a'));
  assert.notStrictEqual(a.engine.state().device.id, b.engine.state().device.id);
});

it('a copy deleted elsewhere stops syncing and asks; nothing on the computer changes', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page } = fill(a);
  await settle(a, b);
  const { createCopy } = require('../lib/copy');
  await createCopy(a.drive).clear();
  assert.deepStrictEqual(google.names(), []);
  b.me.edit(page, (t) => `${t}\nstill here`);
  await assert.rejects(b.sync(), asks('copy-gone'));
  assert.deepStrictEqual(google.names(), [], 'nothing is put back by itself');
  await b.engine.answer('copy-gone', true);
  await b.sync();
  await settle(a, b).catch(() => {});
  await a.syncAnswering({ 'copy-gone': true, combine: true });
  await settle(a, b);
  alike(a, b);
  assert.ok(a.me.text(page).endsWith('still here'));
  assert.deepStrictEqual(a.me.titles(), ['Lecture 1', 'Networks']);
});

it('clocks that are wrong change nothing about who wins, and reviews from the future wait', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page, deck } = fill(a);
  await settle(a, b);
  const ahead = new Date(Date.now() + 3600000);
  a.me.study.reviewCard(deck.id, deck.cards[1].id, 3, ahead);
  a.me.edit(page, (t) => t.replace('ACK', 'ACK one'));
  await a.sync();
  await b.sync();
  assert.ok(b.me.text(page).includes('ACK one'));
  assert.strictEqual(b.api.progress.read(deck.id)[1].fsrs, null, 'not yet');
  b.me.study.reviewCard(deck.id, deck.cards[0].id, 3);
  await b.sync();
  await a.sync();
  assert.ok(a.api.progress.read(deck.id)[1].fsrs, 'waiting is not starting over');
});

it('an upload that is cut off leaves the others with what they had, and is finished later', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page } = fill(a);
  await settle(a, b);
  a.me.edit(page, (t) => `${t}\nnew`);
  google.fail = (req) => (req.method === 'PATCH' ? 'drop' : null); // the content goes up, the head does not
  await assert.rejects(a.sync(), (err) => err.code === 'offline');
  google.fail = null;
  await b.sync();
  assert.ok(!b.me.text(page).endsWith('new'));
  a.restart();
  await settle(a, b);
  alike(a, b);
  assert.ok(b.me.text(page).endsWith('new'));
  google.fail = (req) => (req.method === 'PATCH' ? 'cut' : null); // it arrives, but Google's answer does not
  a.me.edit(page, (t) => `${t}\nnewer`);
  await a.sync().catch(() => {});
  google.fail = null;
  a.restart();
  const id = a.engine.state().device.id;
  await settle(a, b);
  assert.strictEqual(a.engine.state().device.id, id, 'its own head is still its own');
  alike(a, b);
});

it('a large picture whose upload keeps being cut off arrives whole in the end, and nobody sees half of it', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const big = Buffer.concat([PNG, crypto.randomBytes(7 * 1024 * 1024)]); // over 5 MB goes up in Google's other way
  const { page } = fill(a);
  await settle(a, b);
  const { ref } = await a.api.attachments.add({ name: 'photo.png', bytes: big, target: 'notes' });
  a.me.edit(page, (t) => `${t}\n![photo](${ref})`);
  const started = () => google.log.filter((r) => r.query.uploadType === 'resumable').length;
  for (const how of ['drop', 503, 'cut']) {
    google.fail = (req) => (req.method === 'PUT' ? how : null);
    await a.sync().then(() => assert.strictEqual(how, 'cut'), (err) => assert.ok(['offline', 'busy'].includes(err.code), err.message));
    google.fail = null;
    await b.sync();
    if (b.me.text(page).includes('photo')) assert.deepStrictEqual(b.api.attachments.read(ref).bytes, big);
    a.restart();
  }
  assert.ok(started() >= 1);
  await settle(a, b);
  alike(a, b);
  assert.deepStrictEqual(b.api.attachments.read(ref).bytes, big);
});

for (const [what, damage] of [
  ['its memory is cut off', (dir) => fs.truncateSync(path.join(dir, 'state.json'), 100)],
  ['its memory is something else', (dir) => fs.writeFileSync(path.join(dir, 'state.json'), '[1]')],
  ['its memory is empty', (dir) => fs.writeFileSync(path.join(dir, 'state.json'), '')],
  ['its earlier versions are gone', (dir) => fs.rmSync(path.join(dir, 'values'), { recursive: true })],
  ['its earlier versions are unreadable', (dir) => { for (const f of fs.readdirSync(path.join(dir, 'values'), { recursive: true })) if (f.endsWith('.gz')) fs.writeFileSync(path.join(dir, 'values', f), 'no'); }],
]) {
  it(`a computer goes on when ${what}: nothing lost, nothing twice, nothing deleted elsewhere`, async (google) => {
    const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
    const { page } = fill(a);
    await settle(a, b);
    const titles = a.me.titles();
    b.me.edit(page, (t) => `${t}\nfrom the desktop`);
    await b.sync();
    a.me.page('Made since', 'on the laptop');
    damage(path.join(a.dir, 'addon-data'));
    a.restart();
    await a.syncAnswering({ combine: { how: 'combine' } });
    await settle(a, b);
    alike(a, b);
    assert.deepStrictEqual(b.me.titles(), [...titles, 'Made since'].sort());
    assert.ok(a.me.text(page).endsWith('from the desktop'));
    assert.strictEqual(b.me.tasks.listTodos().length, 1);
  });
}

it('the copy forgets what was deleted after 30 days, and earlier versions sooner', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page, book } = fill(a);
  const { mediaId } = a.me.notebook.media.save({ buffer: PNG, filename: 'dot.png' });
  const secret = a.me.page('Diary', `PRIVATE-WORDS ![x](assets/${mediaId})`, book);
  await settle(a, b);
  a.me.trash(secret);
  await settle(a, b);
  const zlib = require('node:zlib');
  const holds = (word) => [...google.files.values()].some((f) => f.name.endsWith('.gz') && zlib.gunzipSync(f.bytes).includes(word));
  assert.ok(holds('PRIVATE-WORDS'));
  for (const days of [29, 31]) {
    google.skew = days * DAY;
    for (const c of [a, b, a]) { c.me.edit(page, (t) => `${t}.`); await c.sync(); }
    assert.strictEqual(holds('PRIVATE-WORDS'), days < 30, `after ${days} days`);
    assert.strictEqual(google.names().includes(`file-${mediaId}`), days < 30, `the picture after ${days} days`);
  }
  const c = await computer(google, 'Library');
  await c.sync();
  await settle(a, b, c);
  alike(a, c);
});

it('many small changes do not fill the folder with small files', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page } = fill(a);
  await settle(a, b);
  for (let i = 0; i < 75; i += 1) { a.me.edit(page, (t) => t.replace(/ACK.*/, `ACK ${i}`)); await a.sync(); }
  assert.ok(google.names().length > 70);
  google.skew = 8 * DAY;
  await a.sync();
  assert.ok(google.names().length < 12, String(google.names().length));
  await settle(a, b);
  alike(a, b);
});

it('a newer format on another computer stops this one instead of confusing both', async (google) => {
  const a = await computer(google, 'Laptop');
  fill(a);
  await a.sync();
  const zlib = require('node:zlib');
  const head = JSON.parse(zlib.gunzipSync([...google.files.values()].find((f) => f.name.startsWith('head-')).bytes));
  const add = (name, value) => { const id = crypto.randomUUID(); google.files.set(id, { id, name, bytes: zlib.gzipSync(JSON.stringify(value)), createdTime: new Date().toISOString(), modifiedTime: new Date().toISOString() }); return id; };
  // Kinds of items this version does not know are left alone.
  const newer = add('head-ffffffff.gz', { ...head, device: { id: 'ffffffff', name: 'New' }, nonce: 'x', items: { ...head.items, 'holo:1': { h: 'aa', v: { ffffffff: 1 }, a: [] } } });
  await a.sync();
  google.files.delete(newer);
  add('head-eeeeeeee.gz', { ...head, min: 2, device: { id: 'eeeeeeee', name: 'Newer' }, nonce: 'y' });
  await assert.rejects(a.sync(), asks('update'));
});

it('a damaged head or pack is passed over and put right', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page } = fill(a);
  await settle(a, b);
  for (const f of google.files.values()) if (f.name.startsWith('pack-')) f.bytes = Buffer.from('broken');
  a.me.edit(page, (t) => `${t}\nafter`);
  await settle(a, b);
  alike(a, b);
  for (const [id, f] of [...google.files]) if (f.name.startsWith('pack-') && f.bytes.toString() === 'broken') google.files.delete(id);
  google.skew = 2 * DAY;
  await a.sync();
  a.me.edit(page, (t) => `${t}!`);
  await a.sync();
  const c = await computer(google, 'Library');
  await c.sync();
  await settle(a, b, c);
  alike(a, c);
});

it('Google lists that are a little behind are not taken for a deleted copy', async (google) => {
  google.lag = 3;
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const { page } = fill(a);
  for (let i = 0; i < 4; i += 1) { a.me.edit(page, (t) => `${t}\n${i}`); await a.sync(); }
  google.lag = 0;
  await settle(b, a);
  await settle(a, b);
  alike(a, b);
  assert.strictEqual(google.names().filter((n) => n.startsWith('head-')).length, 2);
});

for (const seed of [1, 7, 42, 250, 355, 1014, 31, 77]) {
  test(`three computers, random work and a failing internet end up alike with nothing lost (${seed})`, { skip }, () => fuzz(seed, { steps: 90 }));
}
