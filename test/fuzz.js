'use strict';

// Several computers, random work on each, the internet failing at random, PolyKit closed in the middle of things.
// In the end every computer must hold the same, and nothing anybody wrote may be gone unless somebody removed it.
const assert = require('node:assert');
const { startGoogle } = require('./google');
const { computer, contents, settle } = require('./computers');
const { canonical } = require('../lib/util');

function random(seed) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (n) => Math.floor(next() * n);
  return { next, int, of: (list) => list[int(list.length)], chance: (p) => next() < p };
}

const WORD = /w\d+x/g;

async function fuzz(seed, { steps = 60, count = 3, trouble = true, log = () => {} } = {}) {
  const r = random(seed);
  const google = await startGoogle();
  const computers = [];
  const removed = new Set(); // words somebody saw and removed
  let words = 0;
  const madeBy = new Map();
  let doing = '';
  const word = () => { words += 1; madeBy.set(`w${words}x`, doing); return `w${words}x`; };
  const gone = (text) => { for (const w of String(text).match(WORD) || []) removed.add(w); };
  try {
    for (let i = 0; i < count; i += 1) computers.push(await computer(google, ['Laptop', 'Desktop', 'Library'][i], { parts: { addons: true } }));
    for (const c of computers) { c.has.install('my-game'); c.has.are(r.of(['stops', 'page'])); }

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
      const c = r.of(computers);
      if (r.chance(0.3)) {
        const kind = trouble && r.chance(0.4) ? r.of(['drop', 'cut', 500, 'half', 429]) : null;
        let after = r.int(8);
        google.fail = kind ? () => { after -= 1; return after < 0 && r.chance(0.7) ? kind : null; } : null;
        await tryOut(c);
        google.fail = null;
        if (r.chance(0.2)) { c.restart(); say(c, 'restarted'); }
      } else {
        const what = r.of(names);
        say(c, what);
        doing = `step ${i}, ${c.name}, ${what}`;
        work[what](c);
      }
    }
    for (const c of computers) c.has.install('my-game');
    for (const c of computers) await tryOut(c);
    for (let i = 0; i < 6; i += 1) {
      await settle(...computers);
      for (const c of computers) c.has.reload();
    }
    await settle(...computers);
    const all = computers.map(contents);
    const differences = [];
    for (let i = 1; i < all.length; i += 1) {
      for (const key of new Set([...Object.keys(all[0]), ...Object.keys(all[i])])) {
        const [x, y] = [all[0][key], all[i][key]].map((v) => canonical(v ?? null));
        if (x !== y) differences.push(`${key}\n  ${computers[0].name}: ${x}\n  ${computers[i].name}: ${y}`);
      }
    }
    if (differences.length) throw new Error(`the computers differ: ${differences.join('\n')}`);
    const everywhere = JSON.stringify(all[0]) + JSON.stringify(computers.map((c) => c.engine.state().shown || []));
    const saved = (c) => canonical([0, 1, 2].map((n) => c.has.read('my-game', `f${n}.txt`)).concat([c.has.settings('my-game'), c.has.kept('my-game')]));
    for (const c of computers) if (saved(c) !== saved(computers[0])) throw new Error(`the addon's data differs:\n${computers.map((x) => `${x.name}: ${saved(x)}`).join('\n')}`);
    const heldAside = [];
    for (const c of computers) for (const k of c.engine.state().shown || []) if (k.h) heldAside.push(JSON.stringify(c.engine.valueOf(k.h) ?? null));
    const lost = [];
    for (let i = 1; i <= words; i += 1) if (!removed.has(`w${i}x`) && ![everywhere, saved(computers[0]), ...heldAside].some((t) => t.includes(`w${i}x`))) lost.push(`w${i}x`);
    if (lost.length) log('kept', computers.map((c) => c.engine.state().shown?.length), 'tasks', JSON.stringify(computers[0].me.tasks.listTodos()).slice(0, 3000));
    if (lost.length) throw new Error(`written and gone: ${lost.map((w) => `${w} (${madeBy.get(w)})`).join(', ')}`);
    for (const c of computers) assert.deepStrictEqual(Object.values(c.engine.state().items).filter((x) => x.w), [], 'nothing waits');
    return { items: Object.keys(all[0]).length, requests: google.log.length };
  } finally {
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
        const res = await fuzz(seed, { steps: Number(process.argv[4] || 60), log: from === to ? (...a) => console.log(...a) : undefined });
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
