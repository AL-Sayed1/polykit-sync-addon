'use strict';

// Going back to how PolyKit comes is a change like any other: it stays, and it reaches the other computers.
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
const arrange = (c, ...cards) => c.me.today.layout.save({ version: 2, breakpoints: { lg: cards.map(([i, widget, x, y = 0]) => ({ i, widget, x, y, w: 4, h: 4 })) }, customWidgets: [] }, { expectedRevision: c.me.today.layout.get().revision });
const mine = [['quick-tasks', 'quick-tasks', 0], ['deadlines', 'deadlines', 4], ['timetable', 'timetable', 8]];
/** The cards on Today and where they are, whatever else the page says about itself. */
const page = (c) => Object.fromEntries(c.me.today.layout.get().layout.breakpoints.lg.map(({ i, x, y, w, h }) => [i, [x, y, w, h].join()]).sort());
const usual = (c) => { const { layout } = c.me.today.layout.reset(); return Object.fromEntries(layout.breakpoints.lg.map(({ i, x, y, w, h }) => [i, [x, y, w, h].join()]).sort()); };
/** The window puts the cards of courses on a page nobody arranged, and takes them off again. */
const courses = (c, on = true) => {
  const Grid = require(require('node:path').join(require('./computers').ROOT, 'src/shared/bentoGrid'));
  const { layout, revision } = c.me.today.layout.get();
  c.me.today.layout.save(on ? Grid.addCourseCards(layout) : Grid.dropCourseCards(layout), { expectedRevision: revision });
};
const two = async (google, more = {}) => {
  const a = await computer(google, 'Laptop', { parts: { ...all } });
  const b = await computer(google, 'Desktop', { parts: { ...all }, ...more });
  arrange(a, ...mine);
  await settle(a, b);
  assert.deepStrictEqual(page(b), page(a));
  return [a, b];
};

it('a Today page that was reset stays reset, here and on the other computer', async (google) => {
  const [a, b] = await two(google);
  const reset = usual(a);
  await a.sync();
  assert.deepStrictEqual(page(a), reset, 'not undone here');
  await settle(b, a);
  assert.deepStrictEqual([page(a), page(b)], [reset, reset]);
  a.restart(); b.restart();
  await settle(a, b);
  assert.deepStrictEqual([page(a), page(b)], [reset, reset], 'after a restart');
  const before = google.log.length;
  await settle(a, b);
  assert.ok(google.log.slice(before).every((r) => r.method === 'GET'), 'quiet');
  // Arranged and reset again and again, on either of them.
  arrange(b, ...mine);
  await settle(b, a);
  usual(b);
  await settle(b, a);
  usual(a);
  await settle(a, b);
  assert.deepStrictEqual([page(a), page(b)], [reset, reset]);
  assert.ok(a.me.today.layout.get().isDefault);
});

it('a reset with cards of courses on the page', async (google) => {
  const [a, b] = await two(google);
  usual(a);
  await a.sync();
  await b.sync();
  courses(a);
  const reset = page(a);
  assert.ok(a.me.today.layout.get().isDefault && 'deadlines' in reset);
  await settle(a, b);
  assert.deepStrictEqual([page(a), page(b)], [reset, reset]);
  courses(a, false); // the addon went
  const less = page(a);
  await settle(a, b);
  assert.deepStrictEqual([page(a), page(b)], [less, less]);
});

it('a reset on both at once, offline, and while Today did not sync', async (google) => {
  const [a, b] = await two(google);
  google.fail = () => 'drop';
  const reset = usual(a);
  for (let i = 0; i < 3; i += 1) await a.sync().catch((err) => assert.strictEqual(err.code, 'offline'));
  a.restart();
  google.fail = null;
  usual(b);
  courses(b);
  await settle(a, b);
  assert.deepStrictEqual(page(a), page(b));
  arrange(a, ...mine);
  await settle(a, b);
  for (const c of [a, b]) c.parts.today = false;
  await settle(a, b);
  usual(a); usual(b);
  await settle(a, b);
  for (const c of [a, b]) c.parts.today = true;
  await settle(b, a);
  assert.deepStrictEqual([page(a), page(b)], [reset, reset], 'switched on again');
});

it('a reset wins over a card that was moved elsewhere meanwhile, as a whole', async (google) => {
  const [a, b] = await two(google);
  arrange(b, ['quick-tasks', 'quick-tasks', 0, 9], ...mine.slice(1));
  await b.sync();
  await new Promise((r) => { setTimeout(r, 20); });
  const reset = usual(a);
  await settle(a, b);
  assert.deepStrictEqual([page(a), page(b)], [reset, reset]);
});

it('a page arranged after a reset elsewhere stays, also when that reset arrives last', async (google) => {
  const [a, b] = await two(google);
  usual(a);
  await new Promise((r) => { setTimeout(r, 20); });
  arrange(b, ['quick-tasks', 'quick-tasks', 0, 9], ...mine.slice(1));
  const arranged = page(b);
  await b.sync();
  await settle(a, b);
  assert.deepStrictEqual([page(a), page(b)], [arranged, arranged]);
});

it('with 0.10.0 on the other computer', async (google) => {
  const [a, b] = await two(google, { released: '0.10.0' });
  const reset = usual(a);
  await settle(a, b);
  assert.deepStrictEqual([page(a), page(b)], [reset, reset]);
  arrange(b, ...mine);
  await settle(b, a);
  assert.deepStrictEqual(page(a), page(b));
  assert.ok(!('kip-companion' in page(a)));
  usual(a);
  arrange(b, ['quick-tasks', 'quick-tasks', 0, 9], ...mine.slice(1));
  await b.sync();
  await settle(a, b);
  assert.deepStrictEqual(page(a), page(b));
});

it('a reset while the computer was disconnected', async (google) => {
  const [a, b] = await two(google);
  await a.engine.leave();
  const reset = usual(a);
  a.engine.rejoin();
  await settle(a, b);
  assert.deepStrictEqual([page(a), page(b)], [reset, reset]);
});

it('a page nobody arranged says nothing: the one somebody arranged comes in', async (google) => {
  const a = await computer(google, 'Laptop', { parts: { ...all } });
  const b = await computer(google, 'Desktop', { parts: { ...all } });
  for (const c of [a, b]) c.me.today.layout.begin({ newPerson: true });
  await settle(a, b);
  arrange(b, ...mine);
  await settle(b, a);
  assert.deepStrictEqual(page(a), page(b));
  assert.ok(!('kip-companion' in page(a)));
  // Its file is gone, which is nobody's reset.
  require('node:fs').rmSync(a.me.today.layout.file);
  a.restart();
  await settle(a, b);
  assert.ok(!('kip-companion' in page(a)) && !('kip-companion' in page(b)));
});

it('a timetable that was cleared, and settings, shortcuts and a sidebar put back to usual', async (google) => {
  const [a, b] = await two(google);
  const schedule = { courses: [{ id: 'c1', subject: 'IT', courseNumber: '6011', title: 'Security', meetings: [{ days: ['SUN'], beginTime: '0900', endTime: '1000' }] }] };
  a.me.shared.writeTyped(schedule);
  a.me.preferences.write({ theme: { base: 'dark', look: '' }, 'timer.focus': 50, 'sidebar.pages': { order: ['notes'], hidden: [] }, shortcuts: { 'study.dailyReview': 'Alt+S' } });
  await settle(a, b);
  assert.strictEqual(b.me.shared.readTyped().schedule.courses.length, 1);
  assert.strictEqual(b.me.preferences.read().values.theme.base, 'dark');
  a.me.shared.writeTyped(null);
  a.me.preferences.write({ theme: null, 'timer.focus': null, 'sidebar.pages': null, shortcuts: { 'study.dailyReview': null } });
  a.restart();
  await settle(a, b);
  for (const c of [a, b]) {
    const { values } = c.me.preferences.read();
    assert.deepStrictEqual([c.me.shared.readTyped().schedule, values.theme, values['timer.focus'], values['sidebar.pages'], Object.values(values.shortcuts).filter((s) => s.keys)], [null, null, null, null, []]);
  }
  assert.deepStrictEqual(contents(b), contents(a));
});
