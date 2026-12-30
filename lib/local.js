'use strict';

// What PolyKit holds on this computer, as the items PolyKit Sync keeps alike, and writing an item back. Everything
// goes through PolyKit's own content API, so its locks, checks, trash and note history all apply.
//
//   nb:<id>  notebook        pg:<id>  note            day:<date>      journal day
//   deck:<deck> deck, cards  prog:<deck> progress     task:<id> task  log:<computer>:<month> review history
//   today:layout             sticky:<card> its text   widget:<id>     timetable
//   exam:<deck> attempts     star:<assignment>        cal:<id>        doc:<id> highlights and place in a document
//   kip:earned, kip:look     set:<name>               set:shortcut.<action>
//
// The last three lines need functions a PolyKit may lack (parts.js, `needs`); then those items are not known here.
// <deck> is the deck's id, or the notebook it is made from ("nb_…", "journal", "unfiled"): each computer makes that
// deck by itself, under an id of its own.
const { canonical, hashOf, sha1, same, breathe } = require('./util');
const { kindOf, isMap, isReset, joinTables, FIELDS } = require('./merge');
const { has, PARTS } = require('./parts');

const PDF_RE = /^[a-f0-9]{40}\.pdf$/;
const DAY = 24 * 60 * 60 * 1000;
const DOC_DAYS = 30; // PolyKit lets go of a document nobody marked this long after it was last read
const SYSTEM = process.platform === 'darwin' ? 'mac' : 'other';
const PICTURE_RE = /^[a-f0-9]{16,40}\.(?:png|jpe?g|gif|webp|svg)$/i;
const ASSET_RE = /assets\/([a-f0-9]{40}\.[a-z0-9]{1,8})/g;
const NOTE_DECK_RE = /^(?:nb_[a-f0-9]{16}|journal|unfiled)$/;
const LOG_CHUNK = 400;
const CARD_OWN = new Set(['rev', 'updatedAt', 'ext', 'stats', 'fsrs', 'createdAt']);

const code = (err, wanted) => err?.code === wanted;
const drop = (object, isEmpty) => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined && !isEmpty?.(v)));
const isNoteCard = (card) => card.source?.kind === 'notebook' && Boolean(card.source.blockId);
const isQuestion = (card) => isNoteCard(card) && card.source.blockKind === 'question';
/** Without the fields nobody filled in: PolyKit writes some of them as "" and leaves others out. */
const filled = (v) => {
  if (Array.isArray(v)) return v.map(filled);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== '' && x !== null && x !== undefined).map(([k, x]) => [k, filled(x)]));
};
/** The deck PolyKit makes for a notebook's cards (study/notebookSync.js). */
const madeFromNotes = (deck) => deck.description === 'Cards from your notebooks' && deck.tags?.length === 1 && deck.tags[0] === 'notes';
/** A card made from a note has another id on every computer; the anchor in the note is the same everywhere. */
const cardKey = (card) => (isNoteCard(card) && !isQuestion(card) ? `^${card.source.blockId}` : card.id);

/** The files an item needs, as PolyKit refers to them. */
function filesOf(key, value) {
  const refs = new Set();
  const kind = kindOf(key);
  if (!value) return [];
  if (kind === 'pg' || kind === 'day') for (const m of value.markdown.matchAll(ASSET_RE)) refs.add(`assets/${m[1]}`);
  if (kind === 'pg' || kind === 'day') for (const m of value.materials || []) if (m.kind === 'attachment') refs.add(m.ref);
  if (kind === 'doc' && value.material?.kind === 'attachment') refs.add(value.material.ref);
  if (kind === 'task') for (const l of value.links || []) if (l.kind === 'attachment') refs.add(l.ref);
  if (kind === 'deck' || kind === 'exam') {
    const walk = (v) => {
      if (typeof v === 'string') { if (PICTURE_RE.test(v)) refs.add(v); } else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(value.cards || value.attempts);
  }
  return [...refs];
}

/** The PDF a document is read from. It travels after everything else (engine.js). */
const pdfOf = (key, value) => (kindOf(key) === 'doc' && PDF_RE.test(value?.file) ? value.file : '');

/** An item could not be written now (somebody changed it in the meantime, or PolyKit refused it). */
class NotApplied extends Error {}

/** `decks`: { "<deck id here>": "<its name in the copy>" } for decks made from notes, remembered from one round to the next. */
function createLocal(api, { device, now = Date.now, decks: remembered = () => ({}) }) {
  /** Decks that came from no note. A deck is one of the journal or of loose notes from its first day, or never. */
  const ownDecks = new Set();

  /* ------------------------------------------------------------ one look at everything */

  /** Reads lists at most once, so one pass over the items sees one state of PolyKit. */
  function view() {
    const memo = new Map();
    const once = (name, fn) => {
      if (!memo.has(name)) memo.set(name, fn());
      return memo.get(name);
    };
    const v = {
      tree: () => once('tree', () => new Map(api.notes.tree().map((n) => [n.id, n]))),
      days: () => once('days', () => api.notes.journalDays()),
      tasks: () => once('tasks', () => new Map(api.tasks.list().map((t) => [t.id, t]))),
      deck: (id) => once(`deck:${id}`, () => api.decks.read(id)),
      progress: (id) => once(`prog:${id}`, () => api.progress.read(id)),
      today: () => once('today', () => api.today.read()),
      widgets: () => once('widgets', () => new Map(api.today.widgets().map((w) => [w.id, w]))),
      timetable: () => once('timetable', () => api.timetable.read()),
      /** Both ways between a deck's id here and its name in the copy. */
      names: () => once('names', () => {
        const toName = new Map();
        const toId = new Map();
        const hollow = new Set();
        const notebooks = new Map([...v.tree().values()].filter((n) => n.kind === 'notebook' && n.deckId).map((n) => [n.deckId, n.id]));
        for (const { id } of api.study.decks()) {
          let name = notebooks.get(id);
          if (!name) name = remembered()[id]; // its notebook may be in the trash
          if (!name && !ownDecks.has(id)) {
            const deck = v.deck(id);
            name = deck?.notebookKey;
            if (deck && !name && madeFromNotes(deck)) {
              // Its notebook was trashed before the first sync. With nothing in it there is nothing to say about it.
              name = deck.cards.find(isNoteCard)?.source.notebookId;
              if (!name) { hollow.add(id); continue; }
            } else if (deck && !name) ownDecks.add(id);
          }
          if (!name || !NOTE_DECK_RE.test(name) || toId.has(name)) name = id;
          toName.set(id, name);
          toId.set(name, id);
        }
        for (const [id, name] of toName) if (name !== id) remembered()[id] = name;
        return { toName, toId, hollow };
      }),
      stars: () => once('stars', () => new Set(api.stars.list())),
      calendars: () => once('calendars', () => new Map(api.calendars.list().map((c) => [c.id, c]))),
      docs: () => once('docs', () => new Map(api.documents.list().map((d) => [d.id, d]))),
      kip: () => once('kip', () => api.kip.read()),
      prefs: () => once('prefs', () => api.preferences.read()),
      logs: () => once('logs', () => ownLogs(v)),
      forget: (...names) => { for (const name of names) memo.delete(name); },
    };
    return v;
  }

  function ownLogs(v) {
    const months = new Map();
    const keys = new Map(); // deck id -> card id -> key
    for (const entry of api.reviews.list({ limit: 10000 })) {
      if (entry.source) continue; // brought here by an addon: another computer's history is that computer's to send
      if (!keys.has(entry.deckId)) keys.set(entry.deckId, new Map((v.deck(entry.deckId)?.cards || []).map((c) => [c.id, cardKey(c)])));
      const card = keys.get(entry.deckId).get(entry.cardId) || entry.cardId;
      const at = new Date(entry.reviewedAt || entry.review || 0);
      if (Number.isNaN(at.getTime()) || !entry.rating) continue;
      const month = at.toISOString().slice(0, 7);
      if (!months.has(month)) months.set(month, []);
      months.get(month).push(drop({ d: v.names().toName.get(entry.deckId) || entry.deckId, c: card, r: Number(entry.rating), t: at.toISOString(), n: entry.wasNew ? 1 : undefined, cc: entry.courseCode || undefined }));
    }
    for (const list of months.values()) list.sort((a, b) => (canonical([a.t, a.c]) < canonical([b.t, b.c]) ? -1 : 1));
    return months;
  }

  const can = Object.fromEntries(Object.values(PARTS).filter((p) => p.needs).flatMap((p) => p.kinds.map((kind) => [kind, has(api, p.needs)])));
  const materials = has(api, 'notes.setMaterials');
  const docStays = (d) => d.highlights > 0 || Date.parse(d.openedAt) > now() - DOC_DAYS * DAY;

  /** Things PolyKit announces no change of, or not every one: key -> a stamp that changes when what it says does. */
  function look(v, wanted) {
    const out = new Map();
    const add = (key, stamp) => { if (wanted(key)) out.set(key, stamp()); };
    if (can.kip) for (const key of ['kip:earned', 'kip:look']) if (read(key, v)) add(key, () => hashOf(read(key, v)));
    if (can.doc) for (const d of v.docs().values()) if (docStays(d)) add(`doc:${d.id}`, () => `${d.revision}:${d.openedAt}:${Date.parse(d.openedAt) > now() - DAY ? api.documents.read(d.id)?.page : ''}`);
    // Until PolyKit's window was open once, nobody knows how its pages are set up.
    if (can.set && v.prefs().ready) {
      const { shortcuts = {}, ...values } = v.prefs().values;
      for (const [name, value] of Object.entries(values)) add(`set:${name}`, () => hashOf({ value }));
      for (const [id, keys_] of Object.entries(shortcuts)) add(`set:shortcut.${id}`, () => hashOf(keys_));
    }
    return out;
  }

  function keys(v) {
    const out = [...look(v, () => true).keys()];
    if (can.star) for (const pin of v.stars()) out.push(`star:${pin}`);
    if (can.cal) for (const id of v.calendars().keys()) out.push(`cal:${id}`);
    if (can.exam) for (const [name, id] of v.names().toId) if (api.exams.read(id).length) out.push(`exam:${name}`);
    for (const n of v.tree().values()) out.push(`${n.kind === 'notebook' ? 'nb' : 'pg'}:${n.id}`);
    for (const day of v.days()) out.push(`day:${day}`);
    for (const name of v.names().toId.keys()) out.push(`deck:${name}`, `prog:${name}`);
    for (const id of v.tasks().keys()) out.push(`task:${id}`);
    for (const month of v.logs().keys()) out.push(`log:${device()}:${month}`);
    const { layout, isDefault } = v.today();
    if (!isDefault) out.push('today:layout');
    for (const item of layout.breakpoints.lg || []) if (item.widget === 'sticky-note' && api.today.readNote(item.i).revision !== null) out.push(`sticky:${item.i}`);
    for (const id of v.widgets().keys()) out.push(`widget:${id}`);
    if (v.timetable().schedule) out.push('timetable');
    return out;
  }

  /** The files linked to a note. */
  const linked = (id) => { const list = materials ? api.notes.materials(id) : []; return list.length ? { materials: list } : {}; };
  /** A card in an exam's results goes by the name the deck's progress uses. */
  const attemptWith = (attempt, names) => {
    const nameOf = (card) => names.get(card) || card;
    return {
      ...attempt,
      flaggedIds: (attempt.flaggedIds || []).map(nameOf),
      items: (attempt.items || []).map((item) => ({ ...item, cardId: nameOf(item.cardId), ...(item.cardSnapshot ? { cardSnapshot: { ...item.cardSnapshot, ...(item.cardSnapshot.id ? { id: nameOf(item.cardSnapshot.id) } : {}) } } : {}) })),
    };
  };

  const READERS = {
    nb(id, v) {
      const n = v.tree().get(id);
      return n && n.kind === 'notebook' ? drop({ title: n.title, parentId: n.parentId, order: n.order, courseCode: n.courseCode }, (x) => x === null) : null;
    },
    pg(id, v) {
      const n = v.tree().get(id);
      if (!n || n.kind !== 'page') return null;
      const page = api.notes.read(id);
      return { ...drop({ title: n.title, parentId: n.parentId, order: n.order, courseCode: n.courseCode }, (x) => x === null), tags: [...page.tags].sort(), markdown: page.markdown, ...linked(id) };
    },
    day(date, v) {
      return v.days().includes(date) ? { markdown: api.notes.readJournal(date).markdown, ...linked(date) } : null;
    },
    deck(name, v) {
      const id = v.names().toId.get(name);
      const deck = id && v.deck(id);
      if (!deck) return null;
      const cards = {};
      for (const card of deck.cards) if (!isNoteCard(card) || isQuestion(card)) cards[card.id] = drop(Object.fromEntries(Object.entries(card).filter(([k]) => !CARD_OWN.has(k) && k !== 'id')));
      return drop({ title: deck.title, courseCode: deck.courseCode, tags: [...(deck.tags || [])].sort(), priority: deck.priority, description: deck.description || '', createdAt: NOTE_DECK_RE.test(name) ? undefined : deck.createdAt, cards });
    },
    prog(name, v) {
      const id = v.names().toId.get(name);
      const deck = id && v.deck(id);
      if (!deck) return null;
      const byId = new Map(deck.cards.map((c) => [c.id, cardKey(c)]));
      const cards = {};
      for (const { cardId, fsrs, stats } of v.progress(id)) if ((fsrs || stats.reviews) && byId.has(cardId)) cards[byId.get(cardId)] = { fsrs, stats };
      return { cards };
    },
    task(id, v) {
      const t = v.tasks().get(id);
      if (!t) return null;
      const { toName } = v.names();
      return drop({
        title: t.title, notes: t.notes || '', dueDate: t.dueDate || '', dueTime: t.dueTime || '', courseCode: t.courseCode || '', priority: t.priority || 'normal',
        isExam: Boolean(t.isExam), completed: Boolean(t.completed), linkedDecks: (t.linkedDeckIds || []).map((d) => toName.get(d) || d).sort(),
        steps: (t.steps || []).map(({ id: step, text, done }) => ({ id: step, text, done: Boolean(done) })),
        repeat: t.repeat || undefined, seriesId: t.seriesId || undefined, nextId: t.nextId || undefined, createdAt: t.createdAt,
        planDate: t.planDate || undefined, reminders: t.reminders?.length ? t.reminders : undefined, links: t.links?.length ? t.links : undefined,
        coursework: t.coursework || undefined, completedAt: t.completedAt || undefined, reminded: t.reminded || undefined,
      });
    },
    exam(name, v) {
      const id = v.names().toId.get(name);
      const list = id ? api.exams.read(id) : [];
      if (!list.length) return null;
      const byId = new Map(v.deck(id).cards.map((c) => [c.id, cardKey(c)]));
      return { attempts: Object.fromEntries(list.map(({ id: attempt, ...rest }) => [attempt, attemptWith(rest, byId)])) };
    },
    star: (pin, v) => (v.stars().has(pin) ? { pinned: 1 } : null),
    cal(id, v) {
      const { id: _id, ...rest } = v.calendars().get(id) || {};
      return rest.kind ? drop(rest) : null;
    },
    doc(id, v) {
      const d = v.docs().get(id);
      if (!d || !docStays(d)) return null;
      const { name, material, file, page, pages, openedAt, highlights } = api.documents.read(id);
      return drop({ name, material, file, page, pages, openedAt, highlights }, (x) => x === null);
    },
    kip(what, v) {
      const { earned, look: looks } = v.kip();
      return what === 'earned' ? earned && { table: earned } : looks && { look: looks };
    },
    /** `shown`, not what is shared: withRest() says what that means for the other systems. */
    set(name, v) {
      const { ready, values } = v.prefs();
      if (!ready) return null;
      if (!name.startsWith('shortcut.')) {
        if (!(name in values)) return null;
        const value = values[name] ?? null;
        return { value: name === 'study.decks' && value ? value.map((d) => v.names().toName.get(d) || d).sort() : value };
      }
      const { keys: chosen = null, everywhere = true } = values.shortcuts?.[name.slice(9)] || {};
      return { keys: chosen, everywhere };
    },
    log(rest, v) {
      const [owner, month] = [rest.slice(0, rest.lastIndexOf(':')), rest.slice(rest.lastIndexOf(':') + 1)];
      return owner === device() && v.logs().has(month) ? { entries: v.logs().get(month) } : null;
    },
    today(_, v) {
      const { layout, revision, isDefault } = v.today();
      if (revision === null) return null; // nothing was ever saved
      const breakpoints = Object.fromEntries(Object.entries(layout.breakpoints).map(([bp, items]) => [bp, Object.fromEntries(items.map(({ i, ...item }) => [i, drop(item)]))]));
      return { version: layout.version, breakpoints, ...(isDefault ? { reset: hashOf(breakpoints) } : {}) };
    },
    sticky(id) {
      const { text, revision } = api.today.readNote(id);
      return revision === null ? null : { text };
    },
    widget(id, v) {
      const w = v.widgets().get(id);
      return w ? { package: w.package } : null;
    },
    timetable(_, v) {
      const { schedule } = v.timetable();
      if (!schedule) return null;
      const { cachedAt: _at, source: _source, ...rest } = schedule;
      return { schedule: filled(rest) };
    },
  };

  const restOf = (key) => key.slice(kindOf(key).length + 1);
  /** The item as it is here, or null. */
  const read = (key, v = view()) => READERS[kindOf(key)]?.(restOf(key), v) ?? null;

  /** Which items a change record of PolyKit's is about. */
  function keysOf(record, v) {
    if (record.entity === 'star') return [`star:${record.id}`];
    if (record.entity === 'calendar') return [`cal:${record.id}`];
    if (record.entity === 'document') return [`doc:${record.id}`];
    if (record.entity === 'kip') return [`kip:${record.id}`];
    const { toName, hollow } = v.names();
    const deck = (id) => toName.get(id) || id;
    if (hollow.has(record.entity === 'deck' ? record.id : record.deckId)) return [];
    switch (record.entity) {
      case 'notebook': return [`nb:${record.id}`];
      case 'page': return [`pg:${record.id}`];
      case 'journal': return [`day:${record.id}`];
      case 'deck': return [`deck:${deck(record.id)}`, `prog:${deck(record.id)}`, `exam:${deck(record.id)}`];
      case 'exam': return [`exam:${deck(record.deckId)}`];
      case 'card': return [`deck:${deck(record.deckId)}`, `prog:${deck(record.deckId)}`, `exam:${deck(record.deckId)}`]; // results read differently once a card is gone
      case 'progress': return [`deck:${deck(record.deckId)}`, `prog:${deck(record.deckId)}`];
      case 'review': return [`prog:${deck(record.deckId)}`, `log:${device()}:${String(record.at).slice(0, 7)}`];
      case 'task': return [`task:${record.id}`];
      case 'timetable': return ['timetable'];
      case 'today': return [record.type === 'layout' ? 'today:layout' : `${record.type === 'note' ? 'sticky' : 'widget'}:${record.id}`];
      default: return [];
    }
  }

  /* ------------------------------------------------------------ writing */

  async function retry(fn) {
    try {
      return await fn();
    } catch (err) {
      if (code(err, 'REVISION_CONFLICT')) throw new NotApplied('changed meanwhile');
      throw err;
    }
  }

  /** Takes a note out of the trash and nothing else: what was trashed along with it stays away. */
  async function restoreNote(id) {
    const before = new Set(api.notes.tree().map((n) => n.id));
    await api.notes.restore(id);
    const after = new Map(api.notes.tree().map((n) => [n.id, n]));
    const under = (n) => {
      for (let p = n.parentId; p; p = after.get(p)?.parentId) if (p === id) return true;
      return false;
    };
    for (const n of after.values()) {
      if (!before.has(n.id) && n.id !== id && under(n) && api.notes.tree().some((x) => x.id === n.id)) await api.notes.remove(n.id);
    }
  }

  async function writeNode(id, value, v, kind) {
    const parentId = value.parentId && v.tree().has(value.parentId) ? value.parentId : null;
    if (!v.tree().has(id)) {
      try {
        await api.notes.createAs(id, { kind, title: value.title, parentId, courseCode: value.courseCode || undefined, order: value.order, markdown: value.markdown });
      } catch (err) {
        if (!code(err, 'ID_TAKEN') || !err.trashed) throw err;
        await restoreNote(id);
      }
      v.forget('tree', 'names');
      const deck = kind === 'notebook' && !v.tree().get(id)?.deckId && Object.keys(remembered()).find((d) => remembered()[d] === id);
      if (deck && api.decks.read(deck)) {
        await api.notes.place(id, { deckId: deck });
        v.forget('tree', 'names');
      }
    }
    const n = v.tree().get(id);
    if (!n) throw new NotApplied('not there');
    const change = {};
    if (n.title !== value.title) change.title = value.title;
    if ((n.parentId || null) !== parentId) change.parentId = parentId;
    if (kind === 'page' && !same([...api.notes.read(id).tags].sort(), value.tags || [])) change.tags = value.tags || [];
    if (Object.keys(change).length) {
      await api.notes.update(id, change);
      v.forget('tree', 'names');
    }
    const place = {};
    if (value.order && v.tree().get(id).order !== value.order) place.order = value.order;
    if ((v.tree().get(id).courseCode || null) !== (value.courseCode || null)) place.courseCode = value.courseCode || null;
    if (Object.keys(place).length) {
      await api.notes.place(id, place);
      v.forget('tree', 'names');
    }
    if (kind === 'page') {
      const page = api.notes.read(id);
      if (page.markdown !== value.markdown) await retry(() => api.notes.write(id, { markdown: value.markdown, expectedRevision: page.revision }));
    }
    if (kind === 'page') await writeLinked(id, value);
    // The notebook it belongs in is not here yet.
    return { missing: parentId === (value.parentId || null) ? [] : ['parentId'] };
  }

  async function writeLinked(id, value) {
    const list = value?.materials || [];
    if (materials && !same(api.notes.materials(id), list)) await api.notes.setMaterials(id, list);
  }

  const removeNode = async (id, v) => {
    if (v.tree().has(id)) await api.notes.remove(id);
    v.forget('tree', 'names');
    return {};
  };

  const cardInput = (id, card) => ({ ...card, id });

  const WRITERS = {
    nb: (id, value, v) => (value ? writeNode(id, value, v, 'notebook') : removeNode(id, v)),
    pg: (id, value, v) => (value ? writeNode(id, value, v, 'page') : removeNode(id, v)),
    async day(date, value) {
      const here = api.notes.readJournal(date);
      const markdown = value ? value.markdown : '';
      if (here.markdown !== markdown || here.revision === null) await retry(() => api.notes.writeJournal(date, { markdown, expectedRevision: here.revision }));
      await writeLinked(date, value);
      return {};
    },

    async deck(name, value, v) {
      let id = v.names().toId.get(name);
      if (!value) {
        if (id) await api.decks.remove(id);
        v.forget('names', `deck:${id}`, `prog:${id}`);
        return {};
      }
      if (!id) {
        const loose = name === 'journal' || name === 'unfiled';
        const notebook = NOTE_DECK_RE.test(name) && !loose;
        id = notebook || loose ? `deck_${sha1(name).slice(0, 12)}` : name;
        const { cards, ...meta } = value;
        try {
          await api.decks.createAs(id, { ...meta, ...(loose ? { notebookKey: name } : {}), cards: Object.entries(cards).map(([cardId, card]) => cardInput(cardId, card)) });
        } catch (err) {
          if (!code(err, 'ID_TAKEN')) throw err;
          if (!err.trashed) throw new NotApplied('made meanwhile');
          await api.decks.restore(id);
        }
        if (notebook) remembered()[id] = name;
        if (notebook && v.tree().has(name)) await api.notes.place(name, { deckId: id });
        v.forget('tree', 'names', `deck:${id}`);
      }
      const deck = api.decks.read(id);
      if (!deck) throw new NotApplied('not there');
      const meta = {};
      for (const f of ['title', 'courseCode', 'priority', 'description']) if (value[f] !== undefined && value[f] !== (deck[f] || '')) meta[f] = value[f];
      if (!same([...(deck.tags || [])].sort(), value.tags || [])) meta.tags = value.tags || [];
      if (Object.keys(meta).length) await retry(() => api.decks.update(id, meta, { expectedRevision: deck.rev }));
      const here = new Map(deck.cards.map((c) => [c.id, c]));
      const missing = [];
      for (const [cardId, card] of Object.entries(value.cards)) {
        const old = here.get(cardId);
        await breathe(); // each change saves PolyKit's decks file
        try {
          if (!old) await api.cards.createAs(id, cardId, cardInput(cardId, card));
          else {
            const now = Object.fromEntries(Object.entries(old).filter(([k]) => !CARD_OWN.has(k) && k !== 'id'));
            if (same(now, card)) continue;
            const gone = Object.fromEntries(Object.keys(now).filter((k) => !(k in card)).map((k) => [k, undefined]));
            await retry(() => api.cards.update(id, cardId, { ...gone, ...card }, { expectedRevision: old.rev }));
          }
        } catch (err) {
          if (err instanceof NotApplied) throw err;
          missing.push(cardId); // a kind of question this PolyKit or its addons do not know yet
        }
      }
      for (const card of deck.cards) {
        // A question inside a note goes when the note does.
        if (!isNoteCard(card) && !(card.id in value.cards)) await api.cards.remove(id, card.id);
      }
      v.forget(`deck:${id}`, `prog:${id}`, 'names');
      return { missing };
    },

    async prog(name, value, v) {
      const id = v.names().toId.get(name);
      if (!id) return { missing: value ? ['*'] : [] };
      const cards = value?.cards || {};
      const deck = v.deck(id);
      const byKey = new Map(deck.cards.map((c) => [cardKey(c), c.id]));
      const here = new Map(api.progress.read(id).map((p) => [p.cardId, p]));
      const missing = Object.keys(cards).filter((key) => !byKey.has(key));
      const entries = [];
      for (const [key, cardId] of byKey) {
        const want = cards[key] || { fsrs: null, stats: { reviews: 0, easyCount: 0, lastReviewedAt: null } };
        const { fsrs, stats } = here.get(cardId);
        if (same({ fsrs, stats }, want)) continue;
        // Reviewed on a computer whose clock is ahead: PolyKit takes it once this one's clock gets there.
        if (want.fsrs && Date.parse(want.fsrs.last_review) > now()) missing.push(key);
        else entries.push({ key, entry: { cardId, ...want } });
      }
      try {
        if (entries.length) await api.progress.write(id, entries.map((e) => e.entry));
      } catch {
        for (const { key, entry } of entries) {
          try { await api.progress.write(id, [entry]); } catch { missing.push(key); }
        }
      }
      v.forget(`prog:${id}`);
      return { missing };
    },

    async task(id, value, v) {
      const old = api.tasks.read(id);
      v.forget('tasks');
      if (!value) {
        if (old) await api.tasks.remove(id);
        return {};
      }
      const { toId } = v.names();
      const { linkedDecks = [], ...rest } = value;
      const spec = { ...rest, linkedDeckIds: linkedDecks.map((d) => toId.get(d) || d) };
      if (!old) await api.tasks.createAs(id, spec);
      else await retry(() => api.tasks.update(id, { ...spec, createdAt: undefined, repeat: value.repeat || null, seriesId: value.seriesId || null, nextId: value.nextId || null, planDate: value.planDate || null, reminders: value.reminders || null, links: value.links || null, coursework: value.coursework || null, reminded: value.reminded || null }, { expectedRevision: old.rev }));
      return {};
    },

    async exam(name, value, v) {
      const id = v.names().toId.get(name);
      if (!id) return { missing: value ? ['*'] : [] };
      const byKey = new Map(v.deck(id).cards.map((c) => [cardKey(c), c.id]));
      await api.exams.write(id, Object.entries(value?.attempts || {}).map(([attempt, rest]) => ({ id: attempt, ...attemptWith(rest, byKey) })));
      v.forget(`deck:${id}`);
      return {};
    },
    async star(pin, value, v) {
      await api.stars.set(pin, Boolean(value));
      v.forget('stars');
      return {};
    },
    async cal(id, value, v) {
      if (value) await api.calendars.write({ id, ...value });
      else await api.calendars.remove(id);
      v.forget('calendars');
      return {};
    },
    async doc(id, value, v) {
      if (!value || !docStays({ highlights: value.highlights.length, openedAt: value.openedAt })) return {}; // PolyKit lets go of it by itself
      const file = pdfOf(`doc:${id}`, value);
      const lacks = file && !api.documents.hasFile(file);
      const { revision } = api.documents.read(id) || { revision: null };
      await retry(() => api.documents.write(id, { ...value, file: lacks ? undefined : value.file ?? null }, { expectedRevision: revision }));
      v.forget('docs');
      return { missing: lacks ? ['file'] : [] };
    },
    async kip(what, value, v, { replace }) {
      if (value) await api.kip.write(what === 'earned' ? { earned: value.table } : { look: value.look }, { replace });
      v.forget('kip');
      return {};
    },
    async set(name, value, v) {
      v.forget('prefs');
      if (!name.startsWith('shortcut.')) {
        const what = value?.value ?? null;
        try {
          await api.preferences.write({ [name]: name === 'study.decks' && what ? what.map((d) => v.names().toId.get(d) || d) : what });
        } catch (err) {
          if (!/There is no preference/.test(err.message)) throw err;
          return { missing: ['value'] }; // a newer PolyKit has it
        }
        return {};
      }
      const chosen = value ? keysFor(value) : null;
      if (chosen !== undefined) await api.preferences.write({ shortcuts: { [name.slice(9)]: chosen } });
      return {};
    },

    async log(rest, value, v) {
      if (!value || rest.startsWith(`${device()}:`)) return {};
      const have = new Set(api.reviews.list({ limit: 10000 }).map((e) => `${e.deckId} ${e.cardId} ${new Date(e.reviewedAt || 0).toISOString()}`));
      const decks = new Map();
      const cardsOf = (name) => {
        const id = v.names().toId.get(name);
        if (!decks.has(name)) decks.set(name, { id, byKey: new Map((id ? v.deck(id).cards : []).map((c) => [cardKey(c), c.id])) });
        return decks.get(name);
      };
      const add = [];
      for (const e of value.entries) {
        const { id, byKey } = cardsOf(e.d);
        const cardId = byKey.get(e.c);
        // History of a card that is gone, or from a clock ahead of this one, has no place here.
        if (!cardId || have.has(`${id} ${cardId} ${e.t}`) || Date.parse(e.t) > now()) continue;
        add.push({ deckId: id, cardId, rating: e.r, reviewedAt: e.t, wasNew: Boolean(e.n), courseCode: e.cc });
      }
      for (let i = 0; i < add.length; i += LOG_CHUNK) {
        await api.reviews.append(add.slice(i, i + LOG_CHUNK));
        await breathe();
      }
      return {};
    },

    async today(_, value) {
      if (!value) return {};
      const { layout, revision } = api.today.read();
      const breakpoints = Object.fromEntries(Object.entries(value.breakpoints).map(([bp, items]) => [bp, Object.entries(items).map(([i, item]) => ({ i, ...item })).sort((a, b) => a.y - b.y || a.x - b.x || (a.i < b.i ? -1 : 1))]));
      await retry(() => api.today.write({ version: value.version, breakpoints, customWidgets: layout.customWidgets || [] }, { expectedRevision: revision }));
      return {};
    },
    async sticky(id, value) {
      const { text, revision } = api.today.readNote(id);
      if (!value) await api.today.removeNote(id);
      else if (revision === null || text !== value.text) await retry(() => api.today.writeNote(id, value.text, { expectedRevision: revision }));
      return {};
    },
    async widget(id, value, v) {
      const old = v.widgets().get(id);
      v.forget('widgets');
      if (!value) { if (old) await api.today.removeWidget(id); } else if (!old || !same(old.package, value.package)) await retry(() => api.today.writeWidget(id, value.package, { expectedRevision: old?.revision ?? null }));
      return {};
    },
    async timetable(_, value, v) {
      v.forget('timetable');
      const { revision } = api.timetable.read();
      await retry(() => api.timetable.write(value?.schedule || null, { expectedRevision: revision }));
      return {};
    },
  };

  /**
   * Makes the item here say `value` (null removes it), unless it is not what it was when the two versions were compared
   * (`expected`, a hash or null). Returns { missing }: parts that could not be written yet, tried again later.
   */
  async function write(key, value, { expected, v = view(), replace = false }) {
    const here = read(key, v);
    // A deck nobody has studied has no progress to protect, nor one where all that is known is in the new version too.
    const nothing = !here || (kindOf(key) === 'prog' && expected === null && Object.entries(here.cards).every(([id, c]) => value && same(value.cards[id], c))) || (expected === null && isUsual(key, here));
    // What Kip earned is added to what is here, whatever that is by now.
    if (key !== 'kip:earned' && (nothing ? null : hashOf(here)) !== expected) throw new NotApplied('changed meanwhile');
    const { missing = [] } = await WRITERS[kindOf(key)](restOf(key), value, v, { replace });
    return { missing };
  }

  return { view, keys, read, look, keysOf, write, known: (key) => Boolean(READERS[kindOf(key)]) && can[kindOf(key)] !== false, lacks: (key) => (!materials && ['pg', 'day'].includes(kindOf(key)) ? ['materials'] : []) };
}

/** A setting nobody changed, or PolyKit's own Today page: there is nothing to say about it until somebody changes it. */
const isUsual = (key, here) => (kindOf(key) === 'today' ? isReset(here) : kindOf(key) === 'set' && Boolean(here) && (key.startsWith('set:shortcut.') ? here.keys : here.value) === null);
/** The keys of a shortcut on this system; undefined when only another system has any. */
const keysFor = (value) => (value?.[SYSTEM] !== undefined ? value[SYSTEM] : value?.both);
/** What was chosen here (`here`: { keys, everywhere }) in the shared version, beside what the other system has. */
function shortcutWith(here, saved) {
  if (saved && same(keysFor(saved) ?? null, here.keys)) return saved;
  const { [SYSTEM]: _mine, ...rest } = saved || {};
  return here.everywhere || here.keys === null ? { ...rest, both: here.keys } : { ...rest, [SYSTEM]: here.keys };
}

/**
 * What an item says now that the person changed it here. PolyKit does not show everything the shared version (`saved`)
 * says: it tidies some of it, cannot take some yet, and knows nothing of what a newer PolyKit Sync added. So only what
 * is different from what it showed before (`shown`) counts as changed, and the rest stays as it was.
 */
function withRest(key, now, saved, shown, lacks = []) {
  if (now && key.startsWith('set:shortcut.')) return shortcutWith(now, saved);
  // What was earned stays earned, also when an older backup was restored here.
  if (now && key === 'kip:earned') return { ...saved, table: joinTables(saved?.table, now.table) };
  if (!now || !saved) return now;
  if (kindOf(key) === 'exam') {
    // Results stay as they were handed in. A card that left the deck since has only this computer's own name left, so
    // the results go on saying what they said while it had one for everybody.
    const nameless = (a) => ({ ...a, flaggedIds: (a.flaggedIds || []).length, items: (a.items || []).map(({ cardId: _id, cardSnapshot, ...i }) => ({ ...i, ...(cardSnapshot ? { cardSnapshot: { ...cardSnapshot, id: undefined } } : {}) })) });
    now = { ...now, attempts: Object.fromEntries(Object.entries(now.attempts).map(([id, a]) => [id, saved.attempts?.[id] && same(nameless(saved.attempts[id]), nameless(a)) ? saved.attempts[id] : a])) };
  }
  let out = now;
  if (key === 'today:layout') { const { reset: _reset, ...rest } = saved; saved = rest; }
  if (shown === undefined || shown === null) {
    // Not known what it showed: at least what this version has never heard of stays.
    for (const [field, value] of Object.entries(saved)) if (!(field in out) && (!FIELDS[kindOf(key)].includes(field) || lacks.includes(field))) out = { ...out, [field]: value };
  } else if (!same(saved, shown)) out = carry(saved, shown, now);
  // History only grows: PolyKit lets go of the oldest, the copy does not.
  if (kindOf(key) === 'log') {
    const have = new Set(now.entries.map((e) => `${e.c} ${e.t}`));
    out = { ...out, entries: [...now.entries, ...saved.entries.filter((e) => !have.has(`${e.c} ${e.t}`))].sort((a, b) => (canonical([a.t, a.c]) < canonical([b.t, b.c]) ? -1 : 1)) };
  }
  return out;
}

const SETS = new Set(['tags', 'linkedDecks']);
const byId = (list) => (Array.isArray(list) && list.length && list.every((x) => isMap(x) && x.id !== undefined) ? Object.fromEntries(list.map((x) => [x.id, x])) : null);

function carry(saved, shown, now, field = '') {
  if (now !== undefined && same(now, shown)) return saved;
  if (saved === undefined || shown === undefined || now === undefined) return now === undefined && shown === undefined ? saved : now;
  if (isMap(saved) && isMap(shown) && isMap(now)) {
    const out = {};
    for (const k of new Set([...Object.keys(saved), ...Object.keys(now)])) {
      const value = carry(saved[k], shown[k], now[k], k);
      if (value !== undefined) out[k] = value;
    }
    return out;
  }
  if (SETS.has(field) && [saved, shown, now].every(Array.isArray)) return [...new Set([...now, ...saved.filter((x) => !shown.includes(x))])].sort();
  const [s, w, n] = [byId(saved), byId(shown), byId(now)];
  if (s && n && (w || !shown.length)) {
    const merged = carry(s, w || {}, n);
    return [...now.map((x) => x.id), ...saved.map((x) => x.id)].filter((id, i, all) => id in merged && all.indexOf(id) === i).map((id) => merged[id]);
  }
  return now;
}

module.exports = { createLocal, shortcutWith, keysFor, isUsual, pdfOf, SYSTEM, filesOf, withRest, NotApplied, cardKey, NOTE_DECK_RE };
