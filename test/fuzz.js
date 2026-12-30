'use strict';

// Several computers, random work on each, the internet failing at random, PolyKit closed in the middle of things.
// In the end every computer must hold the same, and nothing anybody wrote may be gone unless somebody removed it.
const assert = require('node:assert');
const crypto = require('node:crypto');
const { startGoogle } = require('./google');
const { computer, contents, settle, ROOT } = require('./computers');
const { canonical } = require('../lib/util');

function random(seed) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (n) => Math.floor(next() * n);
  return { next, int, of: (list) => list[int(list.length)], chance: (p) => next() < p };
}

const WORD = /w\d+x/g;

/** A game that says how two computers' progress goes together. Its points only add up from the last version both had. */
const JOIN = `const points = ({ base, older, newer }) => ({ n: base ? older.n + newer.n - base.n : Math.max(older.n, newer.n), names: [...new Set([...older.names, ...newer.names])].sort() });
exports.files = { 'save.json': points }; exports.storage = { best: ({ older, newer }) => Math.max(older, newer) };`;
const PDF = (n) => Buffer.from(`%PDF-1.4 document ${n}`);

/** `released`: the last computer runs this version of PolyKit Sync. 0.9.0 comes with the PolyKit of its day, and knows less. */
async function fuzz(seed, { steps = 60, count = 3, trouble = true, released = '', log = () => {} } = {}) {
  const early = released === '0.9.0';
  const r = random(seed);
  // Ids too, so a seed gives the same story every time.
  const ids = random(seed + 7919);
  const { randomBytes, randomUUID } = crypto;
  const mathRandom = Math.random;
  crypto.randomBytes = (n, cb) => { const b = Buffer.from(Array.from({ length: n }, () => ids.int(256))); return cb ? cb(null, b) : b; };
  crypto.randomUUID = () => { const h = crypto.randomBytes(16).toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20)}`; };
  Math.random = ids.next;
  const google = await startGoogle();
  const computers = [];
  const removed = new Set(); // words somebody saw and removed
  let words = 0;
  const madeBy = new Map();
  let doing = '';
  const word = () => { words += 1; madeBy.set(`w${words}x`, doing); return `w${words}x`; };
  const gone = (text) => { for (const w of String(text).match(WORD) || []) removed.add(w); };
  try {
    for (let i = 0; i < count; i += 1) computers.push(await computer(google, ['Laptop', 'Desktop', 'Library'][i], released && i === count - 1 ? { parts: { addons: true, ...(early ? {} : { settings: true }) }, released, older: early } : { parts: { addons: true, settings: true } }));
    for (const c of computers) { c.has.install('my-game'); c.has.are(r.of(['stops', 'page'])); c.has.install('my-join'); if (!c.old) c.has.joins('my-join', JOIN); c.focus = 0; }
    computers[0].has.write('my-join', 'save.json', '{"n":0,"names":[]}');
    await settle(...computers);
    for (const c of computers) c.has.reload();
    await settle(...computers);
    let points = 0;
    let best = 0;
    const now = computers.filter((c) => !c.old);

    const pages = (c) => c.me.notebook.getTree().nodes.filter((n) => n.kind === 'page').map((n) => n.id);
    const books = (c) => c.me.notebook.getTree().nodes.filter((n) => n.kind === 'notebook').map((n) => n.id);
    const decks = (c) => c.me.study.listDecks().map((d) => d.id);
    const tasks = (c) => c.me.tasks.listTodos();
    const editLines = (text) => {
      const lines = text ? text.split('\n') : [];
      const at = r.int(lines.length + 1);
      const how = r.int(4);
      if (how === 0 && lines.length > 1) gone(lines.splice(Math.min(at, lines.length - 1), 1)[0]);
      else if (how === 1 && lines.length) { const i = Math.min(at, lines.length - 1); gone(lines[i]); lines[i] = `changed ${word()}`; } else if (how === 2) lines.splice(at, 0, `${word()} :: answer ${word()}`);
      else lines.splice(at, 0, `line ${word()}`);
      return lines.join('\n');
    };
    const everythingIn = (c, ids) => ids.map((id) => { const n = c.me.notebook.getTree().nodes.find((x) => x.id === id); return `${n.title} ${n.kind === 'page' ? c.me.text(id) : ''}`; }).join(' ');
    const work = {
      page: (c) => c.me.page(`Note ${word()}`, `start ${word()}`, r.chance(0.6) && books(c).length ? r.of(books(c)) : null),
      book: (c) => { if (books(c).length < 6) c.me.notebook_(`Book ${word()}`, null); },
      edit: (c) => pages(c).length && c.me.edit(r.of(pages(c)), editLines),
      edit2: (c) => pages(c).length && c.me.edit(r.of(pages(c)), editLines),
      rename: (c) => { const id = pages(c).length && r.of(pages(c)); if (id) { gone(c.me.notebook.context({ id }).node.title); c.me.notebook.renameNode({ id, title: `Renamed ${word()}` }); } },
      move: (c) => { if (pages(c).length && books(c).length) { const id = r.of(pages(c)); c.me.notebook.moveNode({ id, parentId: r.chance(0.3) ? null : r.of(books(c)) }); c.me.cardSync.syncSubtree(id); } },
      nest: (c) => { if (books(c).length > 1) try { const id = r.of(books(c)); c.me.notebook.moveNode({ id, parentId: r.of(books(c)) }); c.me.cardSync.syncSubtree(id); } catch { /* into itself */ } },
      trashPage: (c) => { if (pages(c).length && r.chance(0.5)) { const id = r.of(pages(c)); gone(everythingIn(c, [id])); c.me.trash(id); } },
      trashBook: (c) => { if (books(c).length && r.chance(0.3)) { const id = r.of(books(c)); const tree = c.me.notebook.getTree().nodes; const under = (n) => { for (let p = n; p; p = tree.find((x) => x.id === p.parentId)) if (p.id === id) return true; return false; }; gone(everythingIn(c, tree.filter(under).map((n) => n.id))); c.me.trash(id); } },
      day: (c) => c.me.write(`2026-12-${10 + r.int(3)}`, (t) => `${t}${t ? '\n' : ''}- ${word()}`),
      dayEdit: (c) => { const days = c.me.notebook.listJournals(); if (days.length) c.me.write(r.of(days), editLines); },
      deck: (c) => c.me.study.createDeck({ title: `Deck ${word()}`, cards: [{ prompt: `q ${word()}`, answerText: word() }] }),
      card: (c) => { const d = decks(c); if (d.length) c.me.study.editDeck(r.of(d), { action: 'add_cards', cards: [{ prompt: `q ${word()}`, answerText: word() }] }); },
      cardEdit: (c) => { const d = decks(c).map((id) => c.me.study.getDeck(id)).filter((x) => x.cards.some((k) => k.source?.kind !== 'notebook')); if (!d.length) return; const deck = r.of(d); const k = r.of(deck.cards.filter((x) => x.source?.kind !== 'notebook')); gone(k.prompt); c.me.study.editDeck(deck.id, { action: 'update_card', cardId: k.id, card: { ...k, prompt: `edited ${word()}` } }); },
      cardGone: (c) => { const d = decks(c).map((id) => c.me.study.getDeck(id)).filter((x) => x.cards.some((k) => k.source?.kind !== 'notebook')); if (!d.length || r.chance(0.5)) return; const deck = r.of(d); const k = r.of(deck.cards.filter((x) => x.source?.kind !== 'notebook')); gone(`${k.prompt} ${k.answerText}`); c.me.study.editDeck(deck.id, { action: 'remove_cards', cardIds: [k.id] }); },
      deckGone: (c) => { const d = decks(c); if (!d.length || r.chance(0.7)) return; const deck = c.me.study.getDeck(r.of(d)); if (deck.cards.some((k) => k.source?.kind === 'notebook') || deck.notebookKey || c.me.notebook.getTree({ includeTrashed: true }).nodes.some((n) => n.deckId === deck.id)) return; gone(JSON.stringify([deck.title, deck.cards])); c.me.study.trashDecks([deck.id]); },
      review: (c) => { const all = decks(c).flatMap((id) => c.me.study.getDeck(id).cards.map((k) => [id, k.id])); if (all.length) { const [deckId, cardId] = r.of(all); c.me.study.reviewCard(deckId, cardId, 1 + r.int(4)); } },
      task: (c) => c.me.tasks.createTodo({ title: `Task ${word()}`, notes: word(), dueDate: '2027-01-05', ...(r.chance(0.4) ? { repeat: { unit: 'week' } } : {}) }),
      taskEdit: (c) => { if (tasks(c).length) { const t = r.of(tasks(c)); gone(t.notes); c.me.tasks.updateTodo(t.id, { notes: word() }); } },
      taskDone: (c) => { if (tasks(c).length) { const t = r.of(tasks(c)); c.me.tasks.updateTodo(t.id, { completed: !t.completed }); } },
      taskPlan: (c) => {
        if (!tasks(c).length) return;
        const t = r.of(tasks(c));
        const day = `2027-01-0${1 + Math.floor(r.of([0, 1, 2, 3]))}`;
        c.me.tasks.updateTodo(t.id, r.of([{ planDate: day }, { planDate: '' }, { reminders: [{ at: `${day}T08:00` }] }, { reminders: [] }, { reminders: [...(t.reminders || []), { daysBefore: 1, time: '18:00' }].slice(0, 5) }, { links: [{ kind: 'web', url: `https://example.org/${day}` }] }, { links: [] }]));
      },
      taskWork: (c) => { const id = r.of(['1', '2']); c.me.tasks.createTodo({ title: `Work ${id}`, dueDate: '2027-01-06', coursework: { provider: 'moodle', kind: 'assignments', id, title: `Work ${id}`, due: 1799000000, status: 'pending' }, planDate: '2027-01-02' }); },
      taskGone: (c) => { if (tasks(c).length && r.chance(0.4)) { const t = r.of(tasks(c)); gone(`${t.title} ${t.notes}`); c.me.tasks.deleteTodo(t.id); } },
      sticky: (c) => { const id = `sticky-note-${1 + r.int(2)}`; const { layout, revision } = c.me.today.layout.get(); if (!layout.breakpoints.lg.some((i) => i.i === id)) c.me.today.layout.save({ ...layout, breakpoints: { ...layout.breakpoints, lg: [...layout.breakpoints.lg, { i: id, widget: 'sticky-note', x: 0, y: 200, w: 3, h: 4 }] } }, { expectedRevision: revision }); const n = c.me.today.notes.read(id); c.me.today.notes.write(id, `${n.text}${n.text ? '\n' : ''}${word()}`, { expectedRevision: n.revision }); },
      arrange: (c) => { const { layout, revision } = c.me.today.layout.get(); if (!layout.breakpoints.lg.length) return; const lg = layout.breakpoints.lg.map((i) => ({ ...i })); r.of(lg).y = r.int(100); c.me.today.layout.save({ ...layout, breakpoints: { ...layout.breakpoints, lg } }, { expectedRevision: revision }); },
    };
    // What an addon saves is one thing: a version that is passed over is listed, so its words count as kept.
    work.addonFile = (c) => { const f = `f${r.int(3)}.txt`; const old = c.has.read('my-game', f); if (old && r.chance(0.2)) { gone(old); c.has.drop('my-game', f); } else c.has.write('my-game', f, `${old || ''} ${word()}`); };
    work.addonSetting = (c) => c.has.set('my-game', { [`s${r.int(2)}`]: r.int(100) });
    work.addonKeeps = (c) => c.has.keep('my-game', `k${r.int(2)}`, r.chance(0.2) ? null : r.int(100));
    work.addonAgain = (c) => { if (r.chance(0.15)) { gone([0, 1, 2].map((n) => c.has.read('my-game', `f${n}.txt`)).join(' ')); c.has.remove('my-game'); } else c.has.install('my-game'); };
    work.windowLoads = (c) => c.has.reload();
    const save = (c) => JSON.parse(c.has.read('my-join', 'save.json') || '{"n":0,"names":[]}');
    const more = {
      plays: (c) => { const n = 1 + r.int(9); points += n; const s = save(c); c.has.write('my-join', 'save.json', JSON.stringify({ n: s.n + n, names: [...s.names, word()].sort() })); },
      scores: (c) => { best += 1; c.has.keep('my-join', 'best', best); c.page = c.has.storage(); },
      kip: (c) => { c.focus += 1 + r.int(3); c.me.kip(c.name, c.focus, r.chance(0.3) ? { shell: r.of(['mint', 'gold', 'red']), at: new Date(Date.UTC(2027, 0, 1, 0, i_())).toISOString() } : null); },
      star: (c) => c.other.stars.set(`moodle:${r.int(4)}@s.1`, r.chance(0.6)),
      calendar: (c) => { const list = c.other.calendars.list(); const cal = list.length && r.of(list); if (cal && r.chance(0.2)) return c.other.calendars.remove(cal.id); return c.other.calendars.write(cal ? { ...cal, name: `Cal ${i_()}` } : { id: `sub_${c.name[0].toLowerCase()}${r.int(3)}`, kind: 'feed', name: `Cal ${i_()}`, color: '#112233', url: `https://calendar.example/${r.int(3)}.ics` }); },
      exam: async (c) => { const d = decks(c).filter((id) => c.me.study.getDeck(id).cards.length); if (!d.length) return; const id = r.of(d); const card = c.me.study.getDeck(id).cards[0]; const old = c.other.exams.read(id) || []; await c.other.exams.write(id, [{ id: `exam_${i_()}_${c.name}`, submittedAt: new Date(Date.UTC(2027, 0, 1, 0, i_())).toISOString(), elapsedSec: 9, flaggedIds: [], items: [{ cardId: card.id, origIdx: 0, cardSnapshot: { id: card.id, prompt: card.prompt, answerText: card.answerText }, userAns: 'A', selfGrade: true, kind: 'correct', userText: 'A', correctText: 'A', weight: 1 }] }, ...old].slice(0, 3)); },
      reads: async (c) => {
        const n = r.int(3);
        const material = { kind: 'remote', provider: 'moodle', name: `Slides ${n}.pdf`, fileurl: `https://moodle.example/file/${n}.pdf` };
        const id = require('node:path') && c.sourceId(material);
        const old = c.other.documents.read(id);
        const file = old?.file || (await c.other.documents.addFile(PDF(n))).name;
        const marks = [...(old?.highlights || [])];
        if (marks.length && r.chance(0.2)) gone(marks.splice(r.int(marks.length), 1)[0].note);
        else marks.push({ id: `h-${String(i_()).padStart(6, '0')}${c.name[1]}`, type: 'text', color: 'yellow', rects: [{ p: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.02 }], text: 'T', note: word(), createdAt: '2027-01-01T10:00:00.000Z' });
        await c.other.documents.write(id, { name: material.name, material, file, pages: 9, ...old, page: 1 + r.int(9), openedAt: new Date(Date.UTC(2027, 0, 1, 0, i_())).toISOString(), highlights: marks }, { expectedRevision: old?.revision ?? null });
      },
      links: async (c) => { const p = pages(c); if (!p.length) return; const id = r.of(p); const n = r.int(3); const list = c.other.notes.materials(id); await c.other.notes.setMaterials(id, list.length && r.chance(0.3) ? list.slice(1) : [...list.filter((m) => !m.fileurl?.endsWith(`/${n}.pdf`)), { kind: 'remote', provider: 'moodle', name: `Slides ${n}.pdf`, fileurl: `https://moodle.example/file/${n}.pdf` }]); },
      prefers: (c) => c.me.preferences.write(r.of([{ 'timer.focus': r.of([25, 45, 50, null]) }, { theme: { base: r.of(['dark', 'light']), look: '' } }, { shortcuts: { 'study.dailyReview': r.of(['Alt+S', 'Alt+X', null]) } }, { 'study.decks': decks(c).slice(0, 2) }, { 'notes.favourites': pages(c).slice(0, 2) }])),
    };
    // 0.10.0 undid these; what somebody does on a computer with a later version counts there too.
    more.reset = (c) => { if (c.released || r.chance(0.4)) return; for (const { i, widget } of c.me.today.layout.get().layout.breakpoints.lg) if (widget === 'sticky-note') gone(c.me.today.notes.read(i).text); c.me.today.layout.reset(); };
    more.courses = (c) => { const Grid = require(`${ROOT}/src/shared/bentoGrid`); const { layout, revision } = c.me.today.layout.get(); c.me.today.layout.save(r.chance(0.5) ? Grid.addCourseCards(layout) : Grid.dropCourseCards(layout), { expectedRevision: revision }); };
    more.classes = (c) => { const n = r.int(4); if (!n && c.released) return; const s = c.me.shared.readTyped().schedule; c.me.shared.writeTyped(n ? { courses: [...(s?.courses || []).filter((x) => x.id !== `c${n}`), { id: `c${n}`, subject: 'IT', courseNumber: `${n}00${r.int(3)}`, title: 'Class', meetings: [{ days: ['SUN'], beginTime: '0900', endTime: '1000' }] }] } : null); };
    let step_ = 0;
    const i_ = () => step_;
    for (const [name, fn] of Object.entries(more)) work[name] = (c) => (c.old && !['plays'].includes(name) ? null : fn(c));
    const names = Object.keys(work);
    let step = 0;
    const say = (c, what) => log(step, c.name, what);
    const tryOut = async (c) => {
      try {
        await c.syncAnswering({ combine: true, 'many-deleted': 'delete' });
        say(c, 'synced');
      } catch (err) {
        if (!['offline', 'busy', 'signed-out'].includes(err.code)) throw err;
        say(c, `sync stopped: ${err.code}`);
      }
    };
    for (let i = 0; i < steps; i += 1) {
      step = i;
      step_ = i;
      const c = r.of(computers);
      if (r.chance(0.3)) {
        const kind = trouble && r.chance(0.4) ? r.of(['drop', 'cut', 500, 'half', 429]) : null;
        let after = r.int(8);
        google.fail = kind ? () => { after -= 1; return after < 0 && r.chance(0.7) ? kind : null; } : null;
        await tryOut(c);
        google.fail = null;
        if (r.chance(0.2)) { c.restart(); say(c, 'restarted'); } else if (r.chance(0.1)) { c.crash(c.old || r.chance(0.5) ? null : c.page); say(c, 'crashed'); }
      } else {
        const what = r.of(names);
        say(c, what);
        doing = `step ${i}, ${c.name}, ${what}`;
        await work[what](c);
      }
    }
    for (const c of computers) c.has.install('my-game');
    for (const c of computers) await tryOut(c);
    for (let i = 0; i < 6; i += 1) {
      await settle(...computers);
      for (const c of computers) c.has.reload();
    }
    await settle(...computers);
    const whole = computers.map((c) => contents(c));
    // What the released version knows; the rest is compared between the others.
    const known = (x) => Object.fromEntries(Object.entries(x).filter(([key]) => /^(nb|pg|day|deck|prog|task|today|sticky|widget|timetable)/.test(key)).map(([key, { materials: _m, ...v }]) => [key, v]));
    if (early) assert.deepStrictEqual(whole[1], whole[0]);
    const all = whole.map((x) => (early ? known(x) : x));
    const differences = [];
    for (let i = 1; i < all.length; i += 1) {
      for (const key of new Set([...Object.keys(all[0]), ...Object.keys(all[i])])) {
        const [x, y] = [all[0][key], all[i][key]].map((v) => canonical(v ?? null));
        if (x !== y) differences.push(`${key}\n  ${computers[0].name}: ${x}\n  ${computers[i].name}: ${y}`);
      }
    }
    if (differences.length) throw new Error(`the computers differ: ${differences.join('\n')}`);
    // An earlier version puts a reset page together card by card. The text of a sticky note without a card is still kept, only not set aside.
    const loose = released ? Object.entries(computers[0].engine.state().items).filter(([key, x]) => key.startsWith('sticky:') && x.h).map(([, x]) => computers[0].engine.valueOf(x.h)) : [];
    const everywhere = JSON.stringify([whole[0], loose]) + JSON.stringify(computers.map((c) => c.engine.state().shown || []));
    const saved = (c) => canonical([0, 1, 2].map((n) => c.has.read('my-game', `f${n}.txt`)).concat([c.has.settings('my-game'), c.has.kept('my-game'), save(c), ...(c.old ? [] : [])]));
    for (const c of computers) if (saved(c) !== saved(computers[0])) throw new Error(`the addon's data differs:\n${computers.map((x) => `${x.name}: ${saved(x)}`).join('\n')}`);
    // Every point once, and what Kip earned on each computer is known on all of them.
    if (!early) for (const c of now) assert.deepStrictEqual([save(c).n, c.has.kept('my-join').best || 0], [points, best], `points on ${c.name}`);
    else for (const c of now) assert.ok(save(c).n <= points && c.has.kept('my-join').best === (best || undefined), `points on ${c.name}: ${save(c).n} of ${points}, best ${c.has.kept('my-join').best} of ${best}`);
    for (const c of now) assert.deepStrictEqual(Object.fromEntries(Object.entries(c.me.companion.shared().earned.sources || {}).map(([k, v]) => [k, v.focus || 0]).filter(([, n]) => n)), Object.fromEntries(now.filter((x) => x.focus).map((x) => [x.name, x.focus]).sort()), 'Kip');
    const heldAside = [];
    for (const c of computers) for (const k of c.engine.state().shown || []) if (k.h) heldAside.push(JSON.stringify(c.engine.valueOf(k.h) ?? null));
    const lost = [];
    for (let i = 1; i <= words; i += 1) if (!removed.has(`w${i}x`) && ![everywhere, saved(computers[0]), ...heldAside].some((t) => t.includes(`w${i}x`))) lost.push(`w${i}x`);
    if (lost.length) log('kept', computers.map((c) => c.engine.state().shown?.length), 'tasks', JSON.stringify(computers[0].me.tasks.listTodos()).slice(0, 3000));
    if (lost.length) throw new Error(`written and gone: ${lost.map((w) => `${w} (${madeBy.get(w)})`).join(', ')}`);
    for (const c of computers) assert.deepStrictEqual(Object.values(c.engine.state().items).filter((x) => x.w), [], 'nothing waits');
    return { items: Object.keys(all[0]).length, requests: google.log.length };
  } finally {
    Object.assign(crypto, { randomBytes, randomUUID });
    Math.random = mathRandom;
    await google.close();
  }
}

module.exports = { fuzz };

if (require.main === module) {
  (async () => {
    const from = Number(process.argv[2] || 1);
    const to = Number(process.argv[3] || from);
    let failed = 0;
    for (let seed = from; seed <= to; seed += 1) {
      try {
        const res = await fuzz(seed, { steps: Number(process.argv[4] || 60), released: process.env.RELEASED || '', log: from === to ? (...a) => console.log(...a) : undefined });
        if (from === to) console.log(res);
      } catch (err) {
        failed += 1;
        console.log(`seed ${seed}: ${String(err.stack || err).split('\n').slice(0, from === to ? 60 : 4).join('\n')}`);
        if (failed >= 5) break;
      }
    }
    console.log(`${from}-${to}: ${failed} failed`);
  })();
}
