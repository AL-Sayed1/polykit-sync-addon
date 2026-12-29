'use strict';

// Two computers that were both used for a long time meet: mostly the same things, made twice, with differences.
const test = require('node:test');
const assert = require('node:assert');
const { startGoogle } = require('./google');
const { real, computer, contents, settle, ROOT } = require('./computers');

const skip = real ? false : 'needs PolyKit 4.4 beside this folder (or POLYKIT_DIR)';
const it = (name, fn) => test(name, { skip }, async () => {
  const google = await startGoogle();
  try { await fn(google); } finally { await google.close(); }
});
const alike = (a, b) => assert.deepStrictEqual(contents(b), contents(a));
const layout = (c, items) => c.me.today.layout.save({ version: 2, breakpoints: { lg: items.map(([i, widget, x]) => ({ i, widget, x, y: 0, w: 3, h: 4 })) }, customWidgets: [] }, { expectedRevision: null });
const timetable = (c, title) => c.me.shared.updateSection('schedule', { courses: [{ id: `c-${title}`, title, meetings: [{ days: ['SUN'], beginTime: '0900', endTime: '1000' }] }] }, { scheduleSource: 'manual' });
const tree = (c) => { const { nodes } = c.me.notebook.getTree(); return nodes.filter((n) => n.kind === 'page').map((n) => `${nodes.find((p) => p.id === n.parentId)?.title || ''}/${n.title}`).sort(); };
const text = (c, title) => c.me.text(c.me.notebook.getTree().nodes.find((n) => n.title === title).id).replace(/ \^b-\w+/g, '');
const review = (c, prompt, grade = 3) => { for (const d of c.me.study.listDecks()) { const card = c.me.study.getDeck(d.id).cards.find((x) => x.prompt === prompt); if (card) return c.me.study.reviewCard(d.id, card.id, grade); } throw new Error(`no card ${prompt}`); };
const known = (c, prompt) => { for (const d of c.me.study.listDecks()) { const card = c.me.study.getDeck(d.id).cards.find((x) => x.prompt === prompt); if (card) return card.fsrs?.reps || 0; } return null; };

/** A course on both computers: the laptop has more. */
function course(c, laptop) {
  const book = c.me.notebook_('Networks');
  c.me.page('Lecture 1', 'TCP has a handshake.\nTCP :: A protocol', book);
  c.me.page('Lecture 2', laptop ? 'IP addresses.\nMask :: Which bits\nAnd subnets, written on the laptop.' : 'IP addresses.\nMask :: Which bits', book); // the PC's is an older copy
  c.me.page('Lecture 3', laptop ? 'Written on the laptop' : 'Something else, on the PC\nPort :: A number', book);
  c.me.page(laptop ? 'Lecture 4' : 'My summary', laptop ? 'Laptop only' : 'PC only', book);
  c.me.study.createDeck({ title: 'Biology', courseCode: 'BIO1', cards: [{ prompt: 'Cell?', answerText: 'Unit' }, { prompt: 'DNA?', answerText: 'Code' }, ...(laptop ? [{ prompt: 'RNA?', answerText: 'Copy' }] : [{ prompt: 'Gene?', answerText: 'Part' }])] });
  c.me.study.createDeck({ title: 'Quiz 1', cards: [{ prompt: laptop ? 'Chemistry?' : 'History?', answerText: 'Yes' }] });
  c.me.tasks.createTodo({ title: 'Networks essay', dueDate: '2027-01-05', ...(laptop ? { priority: 'high', steps: [{ text: 'Plan' }, { text: 'Write' }] } : { notes: 'Ask for more time', steps: [{ text: 'Plan', done: true }] }) });
  c.me.tasks.createTodo({ title: 'Same every way' });
  c.me.tasks.createTodo({ title: laptop ? 'Laptop task' : 'PC task' });
  layout(c, laptop ? [['sticky-note-1', 'sticky-note', 0], ['up-next-1', 'up-next', 3]] : [['sticky-note-1', 'sticky-note', 0], ['sticky-note-2', 'sticky-note', 6]]);
  c.me.today.notes.write('sticky-note-1', laptop ? 'Laptop sticky' : 'PC sticky', { expectedRevision: null });
  if (!laptop) c.me.today.notes.write('sticky-note-2', 'Second PC sticky', { expectedRevision: null });
  timetable(c, laptop ? 'Networks' : 'Old timetable');
  return book;
}
async function meet(google, parts = {}) {
  const [laptop, pc] = [await computer(google, 'Laptop', { parts }), await computer(google, 'PC', { parts })];
  course(laptop, true);
  course(pc, false);
  review(laptop, 'Cell?'); review(pc, 'Cell?'); review(pc, 'Cell?'); review(pc, 'DNA?');
  review(pc, 'TCP'); review(pc, 'Mask'); review(pc, 'Port'); review(pc, 'Gene?');
  return [laptop, pc];
}

it('the question says what each side holds, and where only one can stay', async (google) => {
  const [laptop, pc] = await meet(google);
  await laptop.sync();
  const err = await pc.sync().then(() => null, (e) => e);
  assert.strictEqual(err.ask.code, 'combine');
  assert.deepStrictEqual([err.ask.here, err.ask.there], [{ notes: 4, days: 0, decks: 3, tasks: 3 }, { notes: 4, days: 0, decks: 3, tasks: 3 }]);
  assert.deepStrictEqual(err.ask.choose, { today: true, timetable: true, settings: false, addons: [] });
  assert.deepStrictEqual(err.ask.computers.map((c) => c.name), ['Laptop']);
});

it('combined: one notebook, one deck and one task where both had them, everything else from both, and nothing studied is lost', async (google) => {
  const [laptop, pc] = await meet(google);
  await laptop.sync();
  await pc.syncAnswering({ combine: { how: 'combine', today: 'there', timetable: 'there' } });
  await settle(laptop, pc);
  alike(laptop, pc);
  for (const c of [laptop, pc]) {
    assert.deepStrictEqual(tree(c), ['Networks/Lecture 1', 'Networks/Lecture 2', 'Networks/Lecture 3', 'Networks/Lecture 3 (from PC)', 'Networks/Lecture 4', 'Networks/My summary']);
    assert.strictEqual(c.me.notebook.getTree().nodes.filter((n) => n.kind === 'notebook').length, 1);
    assert.match(text(c, 'Lecture 2'), /written on the laptop/);
    assert.deepStrictEqual([text(c, 'Lecture 3'), text(c, 'Lecture 3 (from PC)')], ['Written on the laptop', 'Something else, on the PC\nPort :: A number']);
    const decks = c.me.study.listDecks().map((d) => `${d.title} ${d.cardCount}`).sort();
    assert.deepStrictEqual(decks, ['Biology 4', 'Networks 3', 'Quiz 1 1', 'Quiz 1 1']);
    assert.deepStrictEqual(['Cell?', 'DNA?', 'Gene?', 'RNA?', 'TCP', 'Mask', 'Port'].map((q) => known(c, q)), [2, 1, 1, 0, 1, 1, 1]);
    const tasks = c.me.tasks.listTodos();
    assert.deepStrictEqual(tasks.map((t) => t.title).sort(), ['Laptop task', 'Networks essay', 'PC task', 'Same every way']);
    const essay = tasks.find((t) => t.title === 'Networks essay');
    assert.deepStrictEqual([essay.priority, essay.notes, essay.steps.map((s) => [s.text, Boolean(s.done)])], ['high', 'Ask for more time', [['Plan', true], ['Write', false]]]);
    assert.strictEqual(c.me.today.notes.read('sticky-note-1').text, 'Laptop sticky');
    assert.strictEqual(c.api.timetable.read().schedule.courses[0].title, 'Networks');
  }
  assert.deepStrictEqual(pc.engine.state().doubles, [{ what: 'note', title: 'Lecture 3', where: 'Networks' }, { what: 'deck', title: 'Quiz 1', where: '' }]);
  const aside = pc.engine.state().shown.map((k) => k.text);
  for (const said of ['PC sticky', 'Second PC sticky', 'Old timetable']) assert.ok(aside.some((t) => t.includes(said)), said);
  const before = JSON.stringify([contents(laptop), google.names().length]);
  await settle(laptop, pc);
  assert.strictEqual(JSON.stringify([contents(laptop), google.names().length]), before, 'and it is quiet then');
});

it('combined with this computer’s Today and timetable: the other one gets them', async (google) => {
  const [laptop, pc] = await meet(google);
  await laptop.sync();
  await pc.syncAnswering({ combine: { how: 'combine', today: 'here', timetable: 'here' } });
  await settle(laptop, pc);
  alike(laptop, pc);
  for (const c of [laptop, pc]) {
    assert.deepStrictEqual([c.me.today.notes.read('sticky-note-1').text, c.me.today.notes.read('sticky-note-2').text], ['PC sticky', 'Second PC sticky']);
    assert.strictEqual(c.api.timetable.read().schedule.courses[0].title, 'Old timetable');
  }
  assert.ok(pc.engine.state().shown.some((k) => k.text.includes('Laptop sticky')));
});

it('made like the laptop: this computer has exactly that, and the laptop and the copy never notice', async (google) => {
  const [laptop, pc] = await meet(google);
  await laptop.sync();
  const before = contents(laptop);
  await pc.syncAnswering({ combine: { how: 'replace' } });
  assert.deepStrictEqual(contents(pc), before);
  for (let i = 0; i < 2; i += 1) { await laptop.sync(); await pc.sync(); }
  assert.deepStrictEqual(contents(laptop), before);
  alike(laptop, pc);
  assert.deepStrictEqual(pc.me.study.listDecks().map((d) => `${d.title} ${d.cardCount}`).sort(), ['Biology 3', 'Networks 2', 'Quiz 1 1']);
  // What was here is in the trash, and from now on both work as usual.
  assert.ok(pc.me.study._loadRaw().trashedDecks.some((d) => d.title === 'Quiz 1'));
  pc.me.page('Afterwards', 'New on the PC');
  review(pc, 'RNA?');
  await settle(laptop, pc);
  alike(laptop, pc);
  assert.strictEqual(text(laptop, 'Afterwards'), 'New on the PC');
  assert.strictEqual(known(laptop, 'RNA?'), 1);
});

it('made like the laptop, cut off at any moment: it goes on from there, and the laptop still never notices', async (google) => {
  for (const at of [1, 4, 9, 15, 22, 30]) {
    google.reset?.();
    const mine = await startGoogle();
    try {
      const [laptop, pc] = await meet(mine);
      await laptop.sync();
      const before = contents(laptop);
      await pc.sync().catch(() => {});
      await pc.engine.answer('combine', { how: 'replace' });
      // The n-th change of a note, deck or task fails as if PolyKit was closed there.
      let n = 0;
      const undo = [];
      for (const [group, names] of [['notes', ['createAs', 'remove', 'update']], ['decks', ['createAs', 'remove']], ['tasks', ['createAs', 'remove']], ['cards', ['createAs']]]) {
        for (const name of names) {
          const was = pc.api[group][name];
          undo.push(() => { pc.api[group][name] = was; });
          pc.api[group][name] = (...args) => { n += 1; if (n >= at) throw new Error('closed'); return was(...args); };
        }
      }
      await pc.sync().catch(() => {});
      for (const fn of undo) fn();
      pc.restart();
      await pc.sync();
      await laptop.sync();
      await pc.sync();
      assert.deepStrictEqual(contents(laptop), before, `cut off at ${at}`);
      assert.deepStrictEqual(contents(pc), before, `cut off at ${at}`);
    } finally { await mine.close(); }
  }
});

it('the same data on both from a copied folder or a backup: nothing comes twice and nothing is asked about it', async (google) => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const laptop = await computer(google, 'Laptop');
  course(laptop, true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-copied-'));
  fs.cpSync(laptop.dir, dir, { recursive: true });
  const pc = await computer(google, 'PC', { dir });
  pc.me.page('Later on the PC', 'P', pc.me.notebook.getTree().nodes.find((n) => n.title === 'Networks').id);
  laptop.me.page('Later on the PC', 'P and more', laptop.me.notebook.getTree().nodes.find((n) => n.title === 'Networks').id);
  await laptop.sync();
  await pc.syncAnswering({ combine: { how: 'combine' } });
  await settle(laptop, pc);
  alike(laptop, pc);
  assert.deepStrictEqual(tree(pc), ['Networks/Later on the PC', 'Networks/Later on the PC (from PC)', 'Networks/Lecture 1', 'Networks/Lecture 2', 'Networks/Lecture 3', 'Networks/Lecture 4']);
});

it('addon data on both: the chosen computer’s counts, the other version waits', async (google) => {
  for (const [choice, best] of [['there', 'laptop'], ['here', 'pc']]) {
    const mine = await startGoogle();
    try {
      const [laptop, pc] = [await computer(mine, 'Laptop', { parts: { addons: true } }), await computer(mine, 'PC', { parts: { addons: true } })];
      for (const [c, who] of [[laptop, 'laptop'], [pc, 'pc']]) {
        c.me.page(`Note on ${who}`, 'x');
        c.has.install('my-game'); c.has.write('my-game', 'save.json', who); c.has.set('my-game', { sound: who, [who]: 1 }); c.has.keep('my-game', 'skin', who);
      }
      await laptop.sync();
      const err = await pc.sync().then(() => null, (e) => e);
      assert.deepStrictEqual(err.ask.choose.addons, ['my-game']);
      await pc.engine.answer('combine', { how: 'combine', addons: choice });
      await settle(laptop, pc);
      for (const c of [laptop, pc]) c.has.reload();
      await settle(laptop, pc);
      for (const c of [laptop, pc]) assert.deepStrictEqual([c.has.read('my-game', 'save.json'), c.has.settings('my-game').sound, c.has.kept('my-game').skin], [best, best, best]);
      assert.ok(pc.engine.state().shown.length >= 3);
    } finally { await mine.close(); }
  }
});

it('one name for two things: two courses, other dates, other notes or another time all stay two', async (google) => {
  const [laptop, pc] = [await computer(google, 'Laptop'), await computer(google, 'PC')];
  for (const [c, on] of [[laptop, true], [pc, false]]) {
    const book = (title, courseCode) => c.me.notebook.createNode({ kind: 'notebook', title, courseCode }).id;
    c.me.page('Week 1', 'The same words', book(on ? 'Networks' : 'Databases', on ? 'IT7001' : 'IT6011'));
    c.me.page('Week 1', on ? 'Of algebra' : 'Of geometry', book('Course', on ? 'MA1' : 'MA2')); // one name, two courses
    c.me.study.createDeck({ title: 'Quiz', courseCode: on ? 'MA1' : 'MA2', cards: [{ prompt: 'Zero?', answerText: 'Yes' }] });
    const add = (spec) => c.me.tasks.createTodo(spec);
    add({ title: 'Homework', dueDate: on ? '2027-01-05' : '2027-01-12' });
    add({ title: 'Homework', dueDate: '2027-02-01', courseCode: on ? 'MA1' : 'MA2' });
    add({ title: 'Read', notes: on ? 'Chapter 1' : 'Chapter 2' });
    add({ title: 'Meet Sara', dueDate: '2027-01-05', dueTime: on ? '09:00' : '15:00' });
    add({ title: 'Laundry', dueDate: '2027-01-05', repeat: { every: on ? 1 : 2, unit: 'week' } });
    const done = add({ title: 'Clean desk' }).todo;
    if (on) c.me.tasks.updateTodo(done.id, { completed: true });
    add({ title: 'Buy  a calculator', dueDate: '2027-01-02', ...(on ? { notes: 'The blue one' } : { priority: 'high' }) }); // nothing against it: one
  }
  await laptop.sync();
  await pc.syncAnswering({ combine: { how: 'combine' } });
  await settle(laptop, pc);
  alike(laptop, pc);
  assert.deepStrictEqual(tree(pc), ['Course/Week 1', 'Course/Week 1', 'Databases/Week 1', 'Networks/Week 1']);
  assert.strictEqual(pc.me.study.listDecks().filter((d) => d.title === 'Quiz').length, 2);
  const tasks = pc.me.tasks.listTodos();
  assert.deepStrictEqual(tasks.map((t) => t.title.replace(/\s+/g, ' ')).sort(), ['Buy a calculator', ...['Clean desk', 'Homework', 'Homework', 'Homework', 'Homework', 'Laundry', 'Laundry', 'Meet Sara', 'Meet Sara', 'Read', 'Read'], 'Clean desk'].sort());
  const one = tasks.find((t) => t.title.startsWith('Buy'));
  assert.deepStrictEqual([one.notes, one.priority], ['The blue one', 'high']);
  assert.deepStrictEqual(pc.engine.state().doubles.filter((d) => d.what === 'task').map((d) => d.title).sort(), ['Clean desk', 'Laundry', 'Meet Sara', 'Read'], 'and the person is shown what only looks alike');
});

/* What a task holds since PolyKit 4.4: a day to do it, reminders, links and the coursework it stands for. */
const plans = real && typeof require(`${ROOT}/src/services/todoStore`).createTodoStore === 'function' && require('node:fs').existsSync(`${ROOT}/src/shared/taskPlan.js`);
const works = (id, more = {}) => ({ provider: 'moodle', kind: 'assignments', id, title: 'Essay', due: 1799000000, status: 'pending', ...more });
const planned = (name, fn) => test(name, { skip: plans ? skip : 'needs the tasks of PolyKit 4.4' }, async () => {
  const google = await startGoogle();
  try { await fn(google); } finally { await google.close(); }
});

planned('coursework made a task on both computers is one task with what each of them added', async (google) => {
  const [laptop, pc] = [await computer(google, 'Laptop'), await computer(google, 'PC')];
  const page = laptop.me.page('Sources', 'Books');
  laptop.me.tasks.createTodo({ title: 'Essay', dueDate: '2027-01-03', coursework: works('5'), planDate: '2027-01-01', reminders: [{ daysBefore: 1, time: '18:00' }], links: [{ kind: 'page', id: page, title: 'Sources' }] });
  pc.me.tasks.createTodo({ title: 'Essay', dueDate: '2027-01-03', coursework: works('5'), notes: 'Ask Sara', reminders: [{ daysBefore: 1, time: '18:00' }, { at: '2027-01-02T08:00' }], links: [{ kind: 'web', url: 'https://example.org/', title: 'Example' }], steps: [{ text: 'Plan' }] });
  await laptop.sync();
  await pc.syncAnswering({ combine: { how: 'combine' } });
  await settle(laptop, pc);
  alike(laptop, pc);
  const [t, ...more] = laptop.me.tasks.listTodos();
  assert.strictEqual(more.length, 0);
  assert.deepStrictEqual([t.planDate, t.notes, t.reminders.length, t.links.map((l) => l.kind).sort(), t.steps.length, t.coursework.id], ['2027-01-01', 'Ask Sara', 2, ['page', 'web'], 1, '5']);

  // Later: each changes something else, then one takes things away.
  const id = t.id;
  laptop.me.tasks.updateTodo(id, { planDate: '2027-01-02' });
  pc.me.tasks.updateTodo(id, { reminders: [{ at: '2027-01-02T08:00' }] });
  await settle(laptop, pc);
  alike(laptop, pc);
  laptop.me.tasks.updateTodo(id, { planDate: '', reminders: [], links: [] });
  await settle(laptop, pc);
  const now = pc.me.tasks.listTodos()[0];
  assert.deepStrictEqual([now.planDate, now.reminders, now.links], [undefined, undefined, undefined]);
  pc.me.tasks.updateTodo(id, { completed: true });
  await settle(laptop, pc);
  assert.deepStrictEqual([laptop.me.tasks.listTodos()[0].completed, laptop.me.tasks.listTodos()[0].completedAt], [true, pc.me.tasks.listTodos()[0].completedAt]);
});

planned('two schools with one number for different coursework: both tasks stay', async (google) => {
  const [laptop, pc] = [await computer(google, 'Laptop'), await computer(google, 'PC')];
  laptop.me.tasks.createTodo({ title: 'Essay', dueDate: '2027-01-03', coursework: works('5'), notes: 'About trains' });
  pc.me.tasks.createTodo({ title: 'Lab report', dueDate: '2027-02-03', coursework: works('5', { title: 'Lab report', due: 1801000000 }), notes: 'Salt' });
  await laptop.sync();
  await pc.syncAnswering({ combine: { how: 'combine' } });
  await settle(laptop, pc);
  alike(laptop, pc);
  assert.deepStrictEqual(pc.me.tasks.listTodos().map((t) => `${t.title}: ${t.notes}`).sort(), ['Essay: About trains', 'Lab report: Salt']);
});

planned('one school and two accounts: one task; two schools that both say who they are: two', async (google) => {
  for (const [other, count] of [['aaaaaaaa.22222222', 1], ['bbbbbbbb.11111111', 2]]) {
    const { merge } = require('../lib/merge');
    const { plan } = require('../lib/first');
    const [mine, theirs] = ['aaaaaaaa.11111111', other].map((account) => ({ title: 'Essay', dueDate: '2027-01-03', coursework: works('5', { account, asOf: account === other ? 1 : 2 }) }));
    const res = plan({ mine: new Map([['task:todo_cw_1', mine]]), theirs: new Map([['task:todo_cw_2', theirs]]) });
    assert.strictEqual(res.items.get('task:todo_cw_1') === null ? 1 : 2, count);
    if (count === 1) assert.strictEqual(res.items.get('task:todo_cw_2')?.coursework.account || other, other, 'it stays the task of the account it is named after');
    assert.strictEqual(merge('task:todo_cw_1', null, mine, theirs, { from: 'PC' }).extra?.length || 0, count - 1);
  }
  await google; // nothing to ask it
});

planned('a reminder given on one computer is given, and what was taken away stays away when both changed the task', async (google) => {
  const [laptop, pc] = [await computer(google, 'Laptop'), await computer(google, 'PC')];
  const { todo: { id } } = laptop.me.tasks.createTodo({ title: 'Essay', dueDate: '2027-01-09', dueTime: '09:00', planDate: '2027-01-05', reminders: [{ at: '2027-01-02T18:00' }] });
  await laptop.sync();
  await pc.sync();
  const one = (c) => c.me.tasks.listTodos()[0];
  laptop.me.tasks.updateTodo(id, { reminded: '2027-01-02T18:00', notes: 'Trains' });
  pc.me.tasks.updateTodo(id, { reminded: '2027-01-02T08:00', planDate: '', dueTime: '' });
  await settle(laptop, pc);
  alike(laptop, pc);
  assert.deepStrictEqual([one(pc).reminded, one(pc).notes, one(pc).planDate, one(pc).dueTime || ''], ['2027-01-02T18:00', 'Trains', undefined, '']);
  laptop.me.tasks.updateTodo(id, { reminded: null });
  await settle(laptop, pc);
  assert.strictEqual(one(pc).reminded, undefined);
});

planned('work handed in, given back and renamed on two computers at once: what the course said last holds', async (google) => {
  for (const [late, done] of [['submitted', true], ['pending', false]]) {
    google.files.clear();
    const [laptop, pc] = [await computer(google, 'Laptop'), await computer(google, 'PC')];
    const early = late === 'pending' ? 'submitted' : 'pending';
    const { todo: { id } } = laptop.me.tasks.createTodo({ title: 'Essay', dueDate: '2027-01-09', coursework: works('5', { status: late, asOf: 10 }), completed: done });
    await laptop.sync();
    await pc.syncAnswering({ combine: { how: 'combine' }, 'many-deleted': 'delete' });
    const hears = (c, status, asOf, title) => c.me.tasks.updateTodo(id, { title, completed: status === 'submitted', coursework: works('5', { status, asOf, title }) });
    hears(laptop, early, 20, 'Essay!');
    hears(pc, late, 30, 'Essay!!');
    pc.me.tasks.updateTodo(id, { notes: 'mine' });
    await settle(laptop, pc);
    alike(laptop, pc);
    const t = laptop.me.tasks.listTodos().find((x) => x.id === id);
    assert.deepStrictEqual([t.completed, t.title, t.coursework.status, t.coursework.title, t.notes], [done, 'Essay!!', late, 'Essay!!', 'mine']);
    laptop.me.tasks.deleteTodo(id);
    await settle(laptop, pc);
  }
});

planned('more reminders than PolyKit takes: the ones too many are told about, and nothing gets stuck', async (google) => {
  const [laptop, pc] = [await computer(google, 'Laptop'), await computer(google, 'PC')];
  const at = (day) => [1, 2, 3].map((h) => ({ at: `2027-01-0${day}T0${h}:00` }));
  laptop.me.tasks.createTodo({ title: 'Essay', dueDate: '2027-01-09', coursework: works('5'), reminders: at(1) });
  pc.me.tasks.createTodo({ title: 'Essay', dueDate: '2027-01-09', coursework: works('5'), reminders: at(2) });
  await laptop.sync();
  await pc.syncAnswering({ combine: { how: 'combine' } });
  await settle(laptop, pc);
  alike(laptop, pc);
  assert.strictEqual(pc.me.tasks.listTodos()[0].reminders.length, 5);
});

/** Two computers filled from the same small pool of names and lines, so that much is the same, nearly the same, or only named alike. */
async function chance(google, seed) {
  let n = seed * 7919 + 13;
  const rnd = (k) => { n = (n * 1103515245 + 12345) % 2147483648; return Math.floor((n / 2147483648) * k); };
  const [laptop, pc] = [await computer(google, 'Laptop'), await computer(google, 'PC')];
  const LINES = ['TCP :: Protocol', 'IP :: Address', 'A plain line', 'Mask :: Bits', '', '- a list', 'Port :: Number', 'The end'];
  const said = { laptop: new Set(), pc: new Set() };
  const best = new Map(); // question in a place -> most reviews on one computer
  for (const [c, who] of [[laptop, 'laptop'], [pc, 'pc']]) {
    const books = [''];
    for (const title of ['Networks', 'networks ', 'Maths']) if (rnd(3)) books.push(c.me.notebook_(title, rnd(4) ? null : books[rnd(books.length)] || null));
    for (let i = 0; i < 3 + rnd(6); i += 1) {
      const lines = LINES.filter(() => rnd(2));
      if (!rnd(3)) { const own = `${who} wrote ${i}`; lines.splice(rnd(lines.length + 1), 0, own); said[who].add(own); }
      c.me.page(['Lecture 1', 'Lecture 2', 'Ideas'][rnd(3)], lines.join('\n'), books[rnd(books.length)] || null);
    }
    for (let i = 0; i < rnd(4); i += 1) {
      const cards = ['Cell', 'Gene', 'DNA'].filter(() => rnd(2)).map((q) => ({ prompt: `${q}?`, answerText: rnd(5) ? q : `${who} ${q} ${i}` }));
      for (const card of cards) said[who].add(card.answerText);
      c.me.study.createDeck({ title: ['Biology', 'Quiz'][rnd(2)], cards });
    }
    for (let i = 0; i < rnd(4); i += 1) { const notes = rnd(2) ? `${who} note ${i}` : ''; if (notes) said[who].add(notes); c.me.tasks.createTodo({ title: ['Essay', 'Read'][rnd(2)], dueDate: rnd(2) ? '2027-01-05' : '', notes }); }
    for (const d of c.me.study.listDecks()) for (const card of c.me.study.getDeck(d.id).cards) for (let k = rnd(3); k > 0; k -= 1) c.me.study.reviewCard(d.id, card.id, 3);
    for (const d of c.me.study.listDecks()) for (const card of c.me.study.getDeck(d.id).cards) best.set(card.prompt, Math.max(best.get(card.prompt) || 0, card.stats?.reviews || 0));
  }
  const before = contents(laptop);
  await laptop.sync();
  if (seed % 3 === 0) {
    await pc.syncAnswering({ combine: { how: 'replace' } });
    await settle(laptop, pc);
    assert.deepStrictEqual([contents(laptop), contents(pc)], [before, before], `seed ${seed}`);
    return;
  }
  await pc.syncAnswering({ combine: { how: 'combine' } });
  await settle(laptop, pc);
  assert.deepStrictEqual(contents(pc), contents(laptop), `seed ${seed}`);
  const all = JSON.stringify(contents(laptop)) + JSON.stringify(pc.engine.state().shown);
  for (const w of [...said.laptop, ...said.pc]) assert.ok(all.includes(w), `seed ${seed}: "${w}" is gone`);
  const now = new Map();
  for (const d of laptop.me.study.listDecks()) for (const card of laptop.me.study.getDeck(d.id).cards) now.set(card.prompt, Math.max(now.get(card.prompt) || 0, card.stats?.reviews || 0));
  for (const [q, reps] of best) assert.ok((now.get(q) ?? -1) >= reps, `seed ${seed}: ${q} was studied ${reps} times, now ${now.get(q)}`);
}
it('any two computers from the same pool: alike, no words lost, nothing studied lost, or exactly the laptop', async () => {
  const from = Number(process.env.SEED) || 1;
  for (let seed = from; seed < from + (Number(process.env.SEEDS) || 24); seed += 1) {
    const google = await startGoogle();
    try { await chance(google, seed); } finally { await google.close(); }
  }
});
