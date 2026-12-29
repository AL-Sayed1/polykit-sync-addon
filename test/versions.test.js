'use strict';

// Computers with different versions of PolyKit and PolyKit Sync. The newer one here is made up: it adds what a later
// version might add, to things that are being changed on the older one at the same time.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startGoogle } = require('./google');
const { real, computer, contents, settle } = require('./computers');
const { createCopy, FORMAT } = require('../lib/copy');
const { hashOf } = require('../lib/util');
const { bump, join } = require('../lib/versions');

const skip = real ? false : 'needs PolyKit 4.4 beside this folder (or POLYKIT_DIR)';
const it = (name, fn) => test(name, { skip }, async () => {
  const google = await startGoogle();
  try { await fn(google); } finally { await google.close(); }
});

/** A computer with a later version: takes the newest of everything, changes it as told, and sends it. */
async function newer(google, helper) {
  const copy = createCopy(helper.drive);
  const me = { id: 'fefefefe', name: 'New laptop' };
  let items = {};
  let packs = {};
  let headId;
  let count = 0;
  const heads = async () => (await copy.heads()).filter((x) => x.head && x.head.device.id !== me.id).map((x) => x.head);
  const all = async () => {
    const list = await heads();
    await copy.files();
    const { compare } = require('../lib/versions');
    for (const h of list) for (const [key, item] of Object.entries(h.items)) if (!items[key] || compare(item.v, items[key].v) === 'after') items[key] = item;
    const known = new Map([...list.flatMap((h) => Object.entries(h.packs)), ...Object.entries(packs)]);
    return copy.contents(Object.values(items).map((i) => i.h).filter(Boolean), known);
  };
  return {
    read: async (key) => (await all()).get(items[key]?.h),
    async change(changes, more = {}) {
      const contentOf = await all();
      const put = new Map();
      for (const [key, change] of Object.entries(changes)) {
        const old = items[key];
        const value = change(old?.h ? structuredClone(contentOf.get(old.h)) : undefined);
        const h = hashOf(value);
        count += 1;
        put.set(h, value);
        items[key] = { h, v: bump(old?.v || {}, me.id, count), a: old ? [old.h, ...(old.a || [])].filter(Boolean) : [], b: me.id };
      }
      await copy.addContents(put, (name, hashes) => { packs[name] = hashes; });
      headId = await copy.writeHead(headId, { format: FORMAT + 1, min: 1, device: me, at: Date.now(), nonce: `n${count}`, items, packs, old: {}, kept: [], future: { anything: 1 }, ...more });
    },
    leaveOnlyMine: async () => { for (const x of await copy.heads()) if (x.head?.device.id !== me.id) await copy.removeHead(x.fileId); },
    join,
  };
}

it('what a newer version adds survives work on an older one, also on the same things at the same time', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const page = a.me.page('Lecture', '# TCP\nSYN\nACK');
  const deck = a.me.study.createDeck({ title: 'Biology', cards: [{ prompt: 'Cell?', answerText: 'Unit' }, { prompt: 'Two?', answerText: '2' }] });
  const task = a.me.tasks.createTodo({ title: 'Essay', steps: [{ text: 'Plan' }] }).todo;
  a.me.today.layout.save({ version: 2, breakpoints: { lg: [{ i: 'sticky-note-1', widget: 'sticky-note', x: 0, y: 0, w: 3, h: 4 }] }, customWidgets: [] }, { expectedRevision: null });
  a.me.today.notes.write('sticky-note-1', 'Buy milk', { expectedRevision: null });
  await settle(a, b);
  const n = await newer(google, a);
  const [one, two] = deck.cards.map((c) => c.id);
  await n.change({
    [`pg:${page}`]: (v) => ({ ...v, cover: { colour: 'teal' }, markdown: `${v.markdown}\n\n:::holo {#x1}\nA new kind of block\n:::` }),
    [`deck:${deck.id}`]: (v) => ({ ...v, icon: 'leaf', cards: { ...v.cards, [one]: { ...v.cards[one], hints: ['think'] }, card_new: { type: 'hologram', prompt: 'New kind of question', beam: 3 } } }),
    [`task:${task.id}`]: (v) => ({ ...v, energy: 'high', steps: v.steps.map((s) => ({ ...s, minutes: 5 })) }),
    'today:layout': (v) => ({ ...v, breakpoints: { ...v.breakpoints, lg: { ...v.breakpoints.lg, 'holo-1': { widget: 'hologram', x: 4, y: 0, w: 2, h: 2, spin: true } } } }),
    'holo:1': () => ({ shape: 'cube' }),
  });
  // At the same time, on the older ones:
  a.me.edit(page, (t) => t.replace('# TCP', '# TCP in short'));
  a.me.study.editDeck(deck.id, { action: 'update_card', cardId: one, card: { ...a.me.study.getDeck(deck.id).cards[0], prompt: 'What is a cell?' } });
  b.me.study.editDeck(deck.id, { action: 'update_card', cardId: two, card: { ...b.me.study.getDeck(deck.id).cards[1], prompt: 'Two, again?' } });
  b.me.tasks.updateTodo(task.id, { notes: 'from the older one' });
  const moved = b.me.today.layout.get();
  b.me.today.layout.save({ ...moved.layout, breakpoints: { ...moved.layout.breakpoints, lg: moved.layout.breakpoints.lg.map((i) => ({ ...i, h: 6 })) } }, { expectedRevision: moved.revision });
  await settle(a, b);
  // And once more, now that they have seen it.
  a.me.edit(page, (t) => t.replace('SYN', 'SYN first'));
  b.me.study.editDeck(deck.id, { action: 'update_card', cardId: one, card: { ...b.me.study.getDeck(deck.id).cards.find((c) => c.id === one), explanation: 'Because' } });
  a.me.tasks.updateTodo(task.id, { title: 'Essay, done soon' });
  await settle(a, b);
  assert.deepStrictEqual(contents(b), contents(a));

  assert.ok(/^# TCP in short\nSYN first\nACK/.test(a.me.text(page)) && a.me.text(page).includes(':::holo'));
  assert.deepStrictEqual(a.engine.state().unknown, ['holo']);
  const at = async (key) => n.read(key);
  const pg = await at(`pg:${page}`);
  assert.deepStrictEqual(pg.cover, { colour: 'teal' });
  assert.ok(pg.markdown.includes('SYN first') && pg.markdown.includes('A new kind of block'));
  const d = await at(`deck:${deck.id}`);
  assert.deepStrictEqual([d.icon, d.cards[one].hints, d.cards[one].explanation, d.cards[two].prompt, d.cards.card_new], ['leaf', ['think'], 'Because', 'Two, again?', { type: 'hologram', prompt: 'New kind of question', beam: 3 }]);
  const t = await at(`task:${task.id}`);
  assert.deepStrictEqual([t.title, t.notes, t.energy, t.steps[0].minutes], ['Essay, done soon', 'from the older one', 'high', 5]);
  const layout = (await at('today:layout')).breakpoints.lg;
  assert.deepStrictEqual([layout['holo-1']?.spin, layout['sticky-note-1'].h], [true, 6]);
  assert.deepStrictEqual(await at('holo:1'), { shape: 'cube' });
  // Clearing out on the older ones leaves what they do not know.
  google.skew = 40 * 86400000;
  for (const c of [a, b, a]) { c.me.edit(page, (x) => `${x}.`); await c.sync(); }
  assert.deepStrictEqual(await at('holo:1'), { shape: 'cube' });
});

it('a change only newer versions understand stops the older computer, names the other, and touches nothing', async (google) => {
  const [a, b] = [await computer(google, 'Laptop'), await computer(google, 'Desktop')];
  const page = a.me.page('Lecture', 'words');
  await settle(a, b);
  const n = await newer(google, a);
  await n.change({ [`pg:${page}`]: () => ({ blocks: ['a form this version cannot read'] }) }, { min: FORMAT + 1 });
  const files = JSON.stringify([...google.files.values()].map((f) => [f.name, f.modifiedTime]));
  b.me.page('Written meanwhile', 'x');
  for (const c of [a, b]) {
    await assert.rejects(c.sync(), (err) => err.ask?.code === 'update' && err.ask.because === 'New laptop');
    assert.strictEqual(c.me.text(page), 'words');
  }
  assert.strictEqual(JSON.stringify([...google.files.values()].map((f) => [f.name, f.modifiedTime])), files, 'and nothing in the copy either');
  assert.deepStrictEqual(b.me.titles(), ['Lecture', 'Written meanwhile']);
});

it('going back to an older PolyKit Sync does not touch what the newer one remembered, and forward again goes on', async (google) => {
  const a = await computer(google, 'Laptop');
  a.me.page('Lecture', 'words');
  await a.sync();
  const file = path.join(a.dir, 'addon-data', 'state.json');
  const mine = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(mine), format: FORMAT + 1, more: true }));
  const later = fs.readFileSync(file, 'utf8');
  a.restart();
  await assert.rejects(a.sync(), (err) => err.ask?.code === 'update');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), later);
  fs.writeFileSync(file, mine);
  a.restart();
  a.me.page('Next', 'x');
  await a.sync();
  assert.deepStrictEqual(a.me.titles(), ['Lecture', 'Next']);
});
