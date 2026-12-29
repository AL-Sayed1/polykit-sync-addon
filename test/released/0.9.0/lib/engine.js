'use strict';

// One round of syncing: see what changed here, see what the other computers have, combine, write it here, send it.
//
// The copy has a format of its own (copy.js), apart from PolyKit's version and the addon's. A newer PolyKit Sync only adds
// to it: new kinds of items and new fields are left alone and carried along by one that does not know them. Only a
// change that cannot be made that way raises `min` in the head, which stops older ones and changes nothing on them.
//
// Every item has a version: { h: hash of what it says, v: version vector, a: earlier hashes, b: the computer that made
// it, d: 1 when deleted (t: the day), f: the files it needs }. On this computer it also has l, the hash of what PolyKit
// shows for it (PolyKit may tidy what it is given), m, parts PolyKit could not take yet, and w when PolyKit does not
// show this version yet. The rules this rests on:
//   - Clocks are never compared. Version vectors say what came after what; what was changed apart is combined.
//   - Something is deleted elsewhere only when PolyKit's change log says it was deleted here. Missing is not deleted.
//   - Nothing is written here unless the item is still what it was when it was compared.
//   - Content goes up before the head that mentions it.
const { hashOf, sha1, randomId, breathe, same } = require('./util');
const { compare, join, bump, total } = require('./versions');
const { merge, kindOf } = require('./merge');
const { createLocal, filesOf, withRest, NotApplied, NOTE_DECK_RE } = require('./local');
const { choices, isOn } = require('./parts');
const { plan } = require('./first');
const { FORMAT } = require('./copy');
const { parse: addonKey, compareVersions } = require('./addonData');

const DAY = 24 * 60 * 60 * 1000;
const ANCESTORS = 16;
const FULL_SCAN_MS = 6 * 60 * 60 * 1000;
const ACK_MS = 10 * 60 * 1000;
const DELETED_DAYS = 30; // how long the copy keeps what was deleted
const OLDER_DAYS = 7; // and earlier versions of what is still there
const TOMBSTONE_DAYS = 400;
const KEPT_MAX = 60;
const KEPT_TEXT = 20000;
const KEPT_ADDONS = 40;
const MANY = 25;
const MAX_PACKS = 60;

// Notebooks before the notes in them, decks before their progress, widgets before the layout that shows them.
const ORDER = ['nb', 'deck', 'pg', 'day', 'prog', 'log', 'task', 'widget', 'sticky', 'today', 'timetable'];

/** The person has to decide before syncing goes on. `code`: combine | many-deleted | copy-gone | update */
class Ask extends Error {
  constructor(code, details = {}) {
    super(code);
    this.code = 'ASK';
    this.ask = { code, ...details };
  }
}

const isAddon = (key) => key.startsWith('ad:');
const uniq = (list) => [...new Set(list.filter(Boolean))].slice(0, ANCESTORS);
const live = (item) => Boolean(item) && !item.d;
const dayOf = (ms) => Math.floor(ms / DAY);

function freshState(name) {
  return { format: FORMAT, device: { id: randomId(4), name }, count: 0, items: {}, packs: {}, old: {}, kept: [], decks: {}, cursor: null, answers: {} };
}

/** `parts` says what the person chose to sync: { notes, cards, tasks, today, addons } (parts.js). */
function createEngine({ api, copy, store, addonData = null, deviceName = 'My computer', parts = () => ({}), addons = () => [], version = {}, onProgress = () => {}, onStorage = async () => {}, retired = () => '', onRetired = () => {}, log = () => {} }) {
  let state = store.load() || freshState(deviceName);
  let scannedAt = 0;
  const local = createLocal(api, { device: () => state.device.id, decks: () => state.decks });
  const save = () => { if (!(state.format > FORMAT)) store.save(state); };
  let on = choices(parts());
  /** Whether this version knows the item and the person wants it synced. Everything else is left as it is, everywhere. */
  const active = (key) => (isAddon(key) ? usesAddon(addonKey(key)?.id) : local.known(key) && isOn(on, key));
  /** An addon that is switched on for syncing and installed here. One that is not keeps what the others know of it. */
  const usesAddon = (id) => Boolean(addonData && on.addons && !on.without.includes(id) && here.has(id));
  let here = new Map();
  let looked = null; // the last look at what addons hold: { keys, left, readable }
  /** Which addons are here, for the other computers to offer; only when the person switched that on. */
  const ownAddons = () => (on.addons ? { addons: addons().map(({ id, name, version: v, repository, on: used }) => ({ id, name, version: v, repository, on: used })).filter((a) => !on.without.includes(a.id)).sort((a, b) => (a.id < b.id ? -1 : 1)) } : {});
  let unreadable = 0;
  const activeItems = () => Object.entries(state.items).filter(([key]) => active(key));
  const next = () => { state.count += 1; return state.count; };
  const value = (hash) => store.value(hash);
  const today = () => dayOf(copy.now());

  /* ------------------------------------------------------------ what changed here */

  async function scan() {
    let restored = false;
    let records = [];
    const gone = new Set(state.gone || []);
    let v = local.view();
    try {
      for (let more = Boolean(state.cursor); more;) {
        const page = api.changes.since(state.cursor, { limit: 2000 });
        records.push(...page.changes);
        state.cursor = page.cursor;
        more = page.more;
      }
    } catch (err) {
      if (err.code !== 'CURSOR_EXPIRED') throw err;
      // A backup was restored, or PolyKit was closed for long. Nothing counts as deleted then: what is missing here
      // comes back, and an older version of something is brought up to date instead of replacing the newer one.
      restored = Object.keys(state.items).length > 0;
      state.cursor = null;
      records = [];
      gone.clear();
    }
    const full = restored || !state.cursor || Date.now() - scannedAt > FULL_SCAN_MS;
    if (!state.cursor) state.cursor = api.changes.cursor();

    const keysOf = (r) => {
      const names = v.names().toName;
      const deckId = r.entity === 'deck' ? r.id : r.deckId;
      const keys = local.keysOf(r, v);
      // A deck that is gone: what it was called in the copy is only remembered here.
      return deckId && !names.has(deckId) && state.decks[deckId] ? keys.map((k) => (k.endsWith(`:${deckId}`) ? `${kindOf(k)}:${state.decks[deckId]}` : k)) : keys;
    };
    const touched = new Set(gone); // asked about before, and not answered yet
    for (const r of records) {
      for (const key of keysOf(r)) {
        // Nothing that happens while a part is switched off goes anywhere: switched on again, both sides are combined.
        if (!active(key)) continue;
        touched.add(key);
        if (r.kind === 'deleted' || r.kind === 'trashed') { if (!['card', 'progress', 'review'].includes(r.entity)) gone.add(key); } else gone.delete(key);
      }
    }
    if (full) {
      for (const key of local.keys(v)) if (active(key)) touched.add(key);
      for (const [key, item] of activeItems()) if (live(item)) touched.add(key);
      scannedAt = Date.now();
    }
    // Addons say nothing when they save, so every round looks for files, settings and values that are not what they were.
    const before = looked;
    looked = addonData && on.addons ? addonData.look(usesAddon) : null;
    for (const [key, stamp] of looked?.keys || []) if (full || before?.keys.get(key) !== stamp || state.items[key]?.w) touched.add(key);
    for (const [key, item] of activeItems()) {
      if (!isAddon(key) || !live(item) || !looked || looked.keys.has(key)) continue;
      const { id } = addonKey(key);
      if (!looked.readable.has(id) || looked.left[id]?.includes(addonKey(key).name)) { touched.delete(key); continue; }
      touched.add(key);
      // Removed by the addon, unless all of it is gone: then the addon itself was removed and is back, or its folder was
      // cleared, and it gets everything again.
      if ([...looked.keys.keys()].some((other) => other.startsWith(`ad:${id}/`))) gone.add(key); else gone.delete(key);
    }
    let changed = 0;
    if (full) unreadable = 0;
    const deletions = [];
    let n = 0;
    for (const key of touched) {
      await breathe();
      if ((n += 1) % 20 === 0 && full) onProgress({ what: 'look', done: n, total: touched.size });
      const item = state.items[key];
      let here;
      try {
        here = readHere(key, v);
      } catch (err) {
        unreadable += 1;
        log('could not read', kindOf(key), err.message);
        continue; // unreadable is not changed, and not deleted
      }
      if (here === null) {
        if (!live(item) || kindOf(key) === 'log') continue;
        if (gone.has(key)) deletions.push(key);
        else if (item.l !== null || !item.w) Object.assign(item, { l: null, w: 1 }); // missing without a word: comes back
        continue;
      }
      gone.delete(key);
      const l = hashOf(here);
      if (item && item.l === l) continue;
      if (!item && kindOf(key) === 'prog' && !Object.keys(here.cards).length) continue;
      if (restored && live(item) && item.a.includes(l)) { store.put(l, here); Object.assign(item, { l, w: 1 }); continue; }
      const before = live(item) ? value(item.h) : null;
      const now = withRest(key, here, before, item?.l && !item.w ? value(item.l) : undefined);
      const h = hashOf(now);
      if (h !== l) store.put(l, here);
      if (live(item) && item.h === h) { item.l = l; delete item.w; continue; }
      store.put(h, now);
      state.items[key] = { h, v: bump(item?.v || {}, state.device.id, next()), a: uniq([item?.h, ...(item?.a || [])]), b: state.device.id, l, ...(item?.m && live(item) ? { m: item.m } : {}), ...files(key, now), ...by(key) };
      changed += 1;
    }

    // Progress goes with its deck; it is not something the person deleted on its own.
    const counted = deletions.filter((key) => !['prog', 'ad'].includes(kindOf(key)));
    const total = activeItems().filter(([key, item]) => live(item) && !['prog', 'log', 'ad'].includes(kindOf(key))).length;
    if (counted.length >= MANY && counted.length > total * 0.2 && state.answers.delete !== true) {
      state.gone = [...gone];
      save();
      throw new Ask('many-deleted', { count: counted.length });
    }
    for (const key of deletions) {
      const item = state.items[key];
      state.items[key] = { h: null, d: 1, t: today(), v: bump(item.v, state.device.id, next()), a: uniq([item.h, ...item.a]), b: state.device.id, l: null, ...(item.f ? { f: item.f } : {}), ...by(key) };
      gone.delete(key);
      changed += 1;
    }
    delete state.gone;
    delete state.answers.delete;
    if (changed) state.dirty = true;
    save();
    return { changed, full };
  }

  const readHere = (key, v) => (isAddon(key) ? addonData.read(key) : local.read(key, v));
  /** Which version of the addon saved it. */
  const by = (key) => (isAddon(key) ? { av: here.get(addonKey(key).id)?.version || '0' } : {});

  const files = (key, item) => {
    if (isAddon(key)) return {};
    const list = filesOf(key, item);
    return list.length ? { f: list } : {};
  };

  /* ------------------------------------------------------------ what the others have */

  /** The other computers' heads. Settles whose this computer's own head is, and stops when the copy is gone. */
  async function others() {
    const list = await copy.heads();
    if (!list) throw new Ask('copy-gone');
    const readable = list.filter((x) => x.head);
    // This computer is the one that has to be updated; the others go on without it.
    const newer = readable.find(({ head }) => (head.min || 1) > FORMAT);
    if (newer || state.format > FORMAT) throw new Ask('update', { because: newer?.head.device.name || '' });
    const own = readable.filter((x) => x.head.device.id === state.device.id);
    const mine = own.find((x) => [state.nonce, state.trying].includes(x.head.nonce));
    if (own.length && !mine) {
      // Another PolyKit goes by this computer's name (a copied folder, a restored backup): from here on it is a new one.
      log('another computer uses this id; taking a new one');
      // Or it was this one, before the person went back to what it had.
      if (retired() === state.device.id) { for (const x of own) await copy.removeHead(x.fileId); onRetired(); }
      state.device.id = randomId(4);
      delete state.nonce;
      delete state.trying;
      delete state.headId;
      state.dirty = true;
      scannedAt = 0; // its own history goes under the new name
      save();
      return others();
    }
    if (mine) {
      state.headId = mine.fileId;
      for (const x of own) if (x !== mine) await copy.removeHead(x.fileId);
    } else if (state.headId && await copy.headThere(state.headId)) {
      log('the list is a little behind'); // Google shows new files in lists after a moment
    } else {
      if (state.nonce && !readable.length && !state.answers.restart) throw new Ask('copy-gone');
      delete state.headId;
      if (state.nonce) state.dirty = true;
    }
    return { list: readable.filter((x) => x.head.device.id !== state.device.id).sort((a, b) => (a.head.device.id < b.head.device.id ? -1 : 1)), damaged: list.length - readable.length };
  }

  const packsOf = (heads) => new Map([...heads.flatMap(({ head }) => Object.entries(head.packs || {})), ...Object.entries(state.packs)]);
  const ancestorOf = (x, y) => {
    const chain = new Set([y.h, ...(y.a || [])].filter(Boolean));
    return [x.h, ...(x.a || [])].filter((h) => h && chain.has(h));
  };

  /** What each item should be, from this computer's versions and everybody else's. */
  async function combine(heads) {
    const names = new Map(heads.map(({ head }) => [head.device.id, head.device.name]));
    names.set(state.device.id, state.device.name);
    const versions = new Map(); // key -> [version, …] that this computer does not include yet
    const unknown = new Set();
    const behind = {};
    for (const { head } of heads) {
      for (const [key, theirs] of Object.entries(head.items)) {
        if (!isAddon(key) && !local.known(key)) { if (live(theirs)) unknown.add(kindOf(key)); continue; } // from a newer PolyKit Sync
        if (!active(key)) continue;
        if (isAddon(key) && compareVersions(theirs.av, here.get(addonKey(key).id).version) > 0) {
          // Saved by a newer version of the addon. This one must not read it, nor write over it: it waits for its update.
          if (!state.items[key] || compare(theirs.v, state.items[key].v) !== 'before') behind[addonKey(key).id] = theirs.av;
          continue;
        }
        const mine = state.items[key];
        const how = mine ? compare(theirs.v, mine.v) : 'after';
        if (how === 'before' || (how === 'same' && (theirs.h || null) === (mine.h || null))) continue;
        if (!versions.has(key)) versions.set(key, []);
        versions.get(key).push(theirs);
      }
    }
    state.unknown = [...unknown];
    state.behind = behind;
    // One that another computer has already gone past says nothing new, and its content may be cleared by now.
    for (const [key, list] of versions) versions.set(key, list.filter((x) => !list.some((y) => y !== x && compare(x.v, y.v) === 'before')));
    // Everything that has to be read out of the copy, in one go.
    const need = new Set();
    for (const [key, list] of versions) {
      const mine = state.items[key];
      for (const theirs of list) {
        if (theirs.h) need.add(theirs.h);
        for (const other of [mine, ...list]) if (other && other !== theirs) for (const h of ancestorOf(other, theirs).slice(0, 3)) need.add(h);
      }
    }
    const lacking = [...need].filter((h) => value(h) === undefined);
    if (lacking.length) {
      await copy.files();
      onProgress({ what: 'get', done: 0, total: lacking.length });
      for (const [h, content] of await copy.contents(lacking, packsOf(heads))) store.put(h, content);
    }

    const targets = new Map(); // key -> { item, value }
    const kept = [];
    const doubles = [];
    const first = state.answers.combine; // the first time: what the person chose
    // An addon may take its data only later. Until then this computer's own version of it is not sent, or the others
    // would decide about it by themselves.
    const givesWay = {};
    for (const key of Object.keys(state.givesWay || {})) if (versions.has(key)) givesWay[key] = 1;
    state.givesWay = givesWay;
    for (const [key, list] of versions) {
      await breathe();
      let cur = state.items[key];
      let extras = [];
      let ready = true;
      for (const theirs of list) {
        if (theirs.h && value(theirs.h) === undefined) { ready = false; break; } // still on its way up
        const how = cur ? compare(cur.v, theirs.v) : 'before';
        if (how === 'after') continue;
        if (how === 'before') { cur = theirs; extras = []; continue; }
        if ((cur.h || null) === (theirs.h || null)) { cur = { ...cur, v: join(cur.v, theirs.v), a: uniq([...(cur.a || []), ...(theirs.a || [])]) }; continue; }
        // Changed apart. Which one leads is settled the same way on every computer: more changes behind it, then by hash.
        const newer = isAddon(key) ? compareVersions(cur.av, theirs.av) : 0; // what a newer version of an addon saved
        const met = cur !== state.items[key] || ancestorOf(cur, theirs).length;
        const want = met ? '' : (givesWay[key] && 'there') || first?.[oneOf(key)] || (startsHere(key, cur) && 'there') || '';
        if (want === 'there' && isAddon(key)) givesWay[key] = 1;
        const leads = { here: 1, there: -1 }[want] || newer || total(cur.v) - total(theirs.v) || ((cur.h || '') < (theirs.h || '') ? 1 : -1);
        const [a, b] = leads > 0 ? [cur, theirs] : [theirs, cur];
        const base = ancestorOf(a, b).map(value).find((x) => x !== undefined) ?? null;
        const [x, y] = [a, b].map((i) => (i.h ? value(i.h) : null));
        const res = want && x && y && ['today', 'sticky'].includes(kindOf(key))
          ? { value: x, extra: [], kept: kindOf(key) === 'sticky' && y.text.trim() && !x.text.includes(y.text.trim()) ? [{ what: 'sticky note', title: '', text: y.text }] : [] }
          : merge(key, base, x, y, { from: names.get(b.b) || 'another computer' });
        if (first && kindOf(key) === 'pg') for (const e of res.extra) doubles.push({ what: 'note', title: x.title, where: '', copy: e.value.title });
        const h = res.value === null ? null : hashOf(res.value);
        if (h) store.put(h, res.value);
        const v = join(a.v, b.v);
        const from = h === (a.h || null) ? a : h === (b.h || null) ? b : null;
        cur = from
          ? { ...from, v, a: uniq([...(a.a || []), ...(b.a || [])]) }
          : { h, v: bump(v, state.device.id, next()), a: uniq([a.h, b.h, ...(a.a || []), ...(b.a || [])]), b: state.device.id, ...files(key, res.value), ...(h ? {} : { d: 1, t: today() }) };
        // An addon's data is one thing to us: the other version is kept for the person to switch to.
        if (isAddon(key) && b.h && h !== b.h) keepAddon(key, b, names.get(b.b) || '');
        extras.push(...res.extra);
        for (const k of res.kept) kept.push({ ...k, from: names.get(b.b) || '' });
      }
      if (!ready) continue;
      const { l: _l, m: _m, w: _w, ...item } = cur;
      targets.set(key, { item, value: item.h ? value(item.h) : null });
      for (const extra of extras) {
        const h = hashOf(extra.value);
        store.put(h, extra.value);
        if (!state.items[extra.key] && !versions.has(extra.key) && !targets.has(extra.key)) {
          targets.set(extra.key, { item: { h, v: { [state.device.id]: next() }, a: [], b: state.device.id, ...files(extra.key, extra.value) }, value: extra.value });
        }
      }
    }
    for (const k of kept) keep(k);
    if (doubles.length) state.doubles = [...(state.doubles || []), ...doubles].slice(0, 200);
    if (first?.today) looseStickies(targets);
    return targets;
  }

  /**
   * An addon that has just been set up here saved its first settings before it knew of the others: theirs lead then.
   * Only this computer decides that, because nobody else has seen its version yet.
   */
  const startsHere = (key, cur) => isAddon(key) && (cur.v[state.device.id] || 0) > (state.sentCount || 0);

  function keepAddon(key, version, from) {
    const { id } = addonKey(key);
    const entry = { id: sha1(`${key}:${version.h}`).slice(0, 12), day: today(), what: 'addon', key, h: version.h, title: here.get(id)?.name || id, text: '', from };
    const same3 = state.kept.filter((k) => k.key === key && k.from === from && k.id !== entry.id).slice(2); // the newest three
    const rest = state.kept.filter((k) => k.id !== entry.id && !same3.includes(k));
    const [addons, other] = [rest.filter((k) => k.what === 'addon').slice(0, KEPT_ADDONS - 1), rest.filter((k) => k.what !== 'addon')];
    state.kept = [entry, ...addons, ...other];
  }

  function keep({ what, title, text, from }) {
    const entry = { what, title: title.slice(0, 200), text: text.slice(0, KEPT_TEXT), from };
    const id = sha1(JSON.stringify([what, entry.title, entry.text])).slice(0, 12);
    if (state.kept.some((k) => k.id === id)) return;
    const own = state.kept.filter((k) => k.what !== 'addon');
    state.kept = [{ id, day: today(), ...entry }, ...own.slice(0, KEPT_MAX - 1), ...state.kept.filter((k) => k.what === 'addon')];
  }

  /** This computer's own next version of an item, null for deleting it. */
  function ownVersion(targets, key, content, from = { v: {}, a: [] }) {
    const h = content ? hashOf(content) : null;
    if (h) store.put(h, content);
    const item = { h, v: bump(from.v, state.device.id, next()), a: uniq([from.h, ...(from.a || [])]), b: state.device.id, ...(h ? files(key, content) : { d: 1, t: today(), ...(from.f ? { f: from.f } : {}) }) };
    targets.set(key, { item, value: content });
  }

  /** What only shows once everything is combined: notebooks someone still needs, loops, and repeating tasks done twice. */
  function settle(targets) {
    const v = local.view();
    const own = (key, content, from) => ownVersion(targets, key, content, from);
    const versionOf = (key) => targets.get(key)?.item || state.items[key];

    // Notebooks: where every live notebook and note is once this round is done.
    const parents = new Map();
    for (const n of v.tree().values()) parents.set(n.id, n.parentId || null);
    for (const [key, { value: content }] of targets) {
      if (kindOf(key) !== 'nb' && kindOf(key) !== 'pg') continue;
      const id = key.slice(3);
      if (content) parents.set(id, content.parentId || null);
      else parents.delete(id);
    }
    for (let again = true; again;) {
      again = false;
      for (const parentId of new Set(parents.values())) {
        if (!parentId || parents.has(parentId)) continue;
        const key = `nb:${parentId}`;
        const item = versionOf(key);
        if (!item?.d) continue; // not known yet: its note waits at the top level until it comes
        const last = item.a.map(value).find((x) => x && x.title !== undefined);
        own(key, last || { title: 'Notebook', order: 'V' }, item);
        parents.set(parentId, (last && last.parentId) || null);
        again = true;
      }
    }
    for (const start of [...parents.keys()].sort()) {
      const seen = new Set();
      let id = start;
      while (id && !seen.has(id)) { seen.add(id); id = parents.get(id); }
      if (!id || id !== start) continue;
      // Each was moved into the other on different computers: the first of them goes to the top level.
      const key = `nb:${start}`;
      const from = versionOf(key);
      const content = { ...(targets.get(key)?.value || value(from.h)) };
      delete content.parentId;
      own(key, content, from);
      parents.set(start, null);
    }

    // A repeating task finished on two computers made its next one twice.
    if ([...targets.keys()].some((key) => kindOf(key) === 'task')) {
      const tasks = new Map();
      for (const id of v.tasks().keys()) tasks.set(`task:${id}`, local.read(`task:${id}`, v));
      for (const [key, { value: content }] of targets) if (kindOf(key) === 'task') { if (content) tasks.set(key, content); else tasks.delete(key); }
      const twins = new Map();
      const says = ({ createdAt: _c, nextId: _n, seriesId: _s, ...rest }) => ({ ...rest, steps: (rest.steps || []).map((s) => [s.text, s.done]) });
      // Finished for the first time on both, each computer began a series of its own; the finished task says which one
      // counts, and the other has nothing but its next task.
      const real = new Set([...tasks.values()].filter((t) => t.completed && t.seriesId).map((t) => t.seriesId));
      const order = ([x, a], [y, b]) => real.has(b.seriesId) - real.has(a.seriesId) || (x < y ? -1 : 1);
      for (const [key, t] of [...tasks].sort(order)) {
        if (!t.seriesId || t.completed) continue;
        const slot = hashOf(says(t));
        const first = twins.get(slot);
        if (!first) { twins.set(slot, key); continue; }
        if ((tasks.get(first).seriesId !== t.seriesId && real.has(t.seriesId)) || !versionOf(key)) continue;
        own(key, null, versionOf(key));
        const [gone, stays] = [key.slice(5), first.slice(5)];
        for (const [done, task] of tasks) if (task.nextId === gone && versionOf(done)) { tasks.set(done, { ...task, nextId: stays }); own(done, tasks.get(done), versionOf(done)); }
      }
    }
  }

  /* ------------------------------------------------------------ the first time */

  const COUNTED = { pg: 'notes', day: 'days', deck: 'decks', task: 'tasks' };
  function counts(keys) {
    const out = { notes: 0, days: 0, decks: 0, tasks: 0 };
    for (const key of keys) if (COUNTED[kindOf(key)]) out[COUNTED[kindOf(key)]] += 1;
    return out;
  }

  const liveThere = (heads) => new Set(heads.flatMap(({ head }) => Object.entries(head.items).filter(([key, item]) => live(item) && active(key)).map(([key]) => key)));

  /** The same notebook, deck or task made on both computers becomes one (first.js decides, `apply` writes). */
  function adopt(targets, heads) {
    const known = liveThere(heads);
    const mine = new Map();
    const both = new Set();
    for (const [key, item] of activeItems()) {
      if (!live(item) || isAddon(key)) continue;
      if (known.has(key)) both.add(key); else if (!targets.has(key)) mine.set(key, value(item.h));
    }
    const theirs = new Map([...targets].filter(([key, t]) => t.value && !state.items[key] && !isAddon(key)).map(([key, t]) => [key, t.value]));
    const now = (key) => (live(state.items[key]) ? value(state.items[key].h) : undefined);
    const res = plan({ mine, theirs, both, now, then: (key) => (targets.has(key) ? targets.get(key).value : now(key)), from: state.device.name });
    const versionOf = (key) => targets.get(key)?.item || state.items[key];
    for (const [key, content] of res.items) {
      ownVersion(targets, key, content, versionOf(key));
      const prog = `prog:${key.slice(5)}`;
      if (!content && kindOf(key) === 'deck' && state.items[prog]) ownVersion(targets, prog, null, versionOf(prog));
    }
    for (const [key, cards] of res.progress) {
      const cardsHere = Object.fromEntries(Object.entries(cards).filter(([, c]) => c));
      const old = targets.get(key)?.value || (state.items[key]?.h && value(state.items[key].h)) || { cards: {} };
      const merged = merge(key, null, { ...old, cards: Object.fromEntries(Object.entries(old.cards).filter(([id]) => cards[id] !== null)) }, { cards: cardsHere }).value;
      if (!same(merged, old)) ownVersion(targets, key, merged, versionOf(key));
    }
    for (const k of res.kept) keep({ ...k, from: state.device.name });
    if (res.doubles.length) state.doubles = [...(state.doubles || []), ...res.doubles].slice(0, 200);
  }

  /** "today", "timetable" or "addons": things only one computer's version of can stay. */
  const oneOf = (key) => (isAddon(key) ? 'addons' : { today: 'today', sticky: 'today', timetable: 'timetable' }[kindOf(key)]);

  /** A sticky note belongs to a card on Today. Where the other computer's Today was chosen, texts without a card are set aside. */
  function looseStickies(targets) {
    const layout = targets.get('today:layout')?.value;
    if (!layout) return;
    const shown = new Set(Object.values(layout.breakpoints).flatMap((items) => Object.keys(items)));
    const all = new Set([...activeItems().map(([key]) => key), ...targets.keys()].filter((key) => kindOf(key) === 'sticky'));
    for (const key of all) {
      const item = targets.get(key)?.item || state.items[key];
      if (!live(item) || shown.has(key.slice(7))) continue;
      keep({ what: 'sticky note', title: '', text: value(item.h)?.text || '', from: item.b === state.device.id ? state.device.name : '' });
      ownVersion(targets, key, null, item);
    }
  }

  /** What the first sync has to ask: what each side holds, and where only one version can stay. */
  function firstQuestion(heads) {
    const v = local.view();
    const mine = local.keys(v).filter(active);
    const known = liveThere(heads);
    const differs = (key) => {
      if (!mine.includes(key) || !known.has(key)) return false;
      const h = hashOf(local.read(key, v));
      return heads.some(({ head }) => live(head.items[key]) && head.items[key].h !== h);
    };
    const mineOf = new Set(on.addons && addonData ? [...addonData.look(usesAddon).keys.keys()].map((key) => addonKey(key).id) : []);
    const theirsOf = new Set([...known].filter(isAddon).map((key) => addonKey(key).id));
    const shared = [...mineOf].filter((id) => theirsOf.has(id)).map((id) => here.get(id)?.name || id).sort();
    const choose = { today: differs('today:layout'), timetable: differs('timetable'), addons: shared };
    const [hereHas, thereHas] = [counts(mine), counts(known)];
    const some = (c) => Object.values(c).some(Boolean);
    if (!(some(hereHas) && some(thereHas)) && !choose.today && !choose.timetable) return null;
    const computers = heads.map(({ head }) => ({ name: head.device.name, at: head.at })).sort((a, b) => (a.at < b.at ? 1 : -1));
    const addonsThere = [...new Set(heads.flatMap(({ head }) => (head.addons || []).map((a) => a.name)))].sort();
    return { here: hereHas, there: thereHas, choose, computers, addonsThere };
  }

  /**
   * The person wants this computer to be like the copy. Everything here is taken as "not ours to send": it makes room
   * for what the copy has, and `clear` removes the rest. Nothing of it reaches the other computers.
   */
  function giveWay(heads) {
    const v = local.view();
    const known = liveThere(heads);
    const seed = (key, now) => { state.items[key] = { h: null, d: 1, t: today(), v: {}, a: [], b: state.device.id, l: hashOf(now) }; };
    state.items = {};
    state.cursor = api.changes.cursor();
    for (const key of local.keys(v)) { const now = active(key) && local.read(key, v); if (now) seed(key, now); }
    if (!on.addons || !addonData) return;
    looked = addonData.look(usesAddon);
    const theirs = new Set([...known].filter(isAddon).map((key) => addonKey(key).id));
    for (const key of looked.keys.keys()) { const now = theirs.has(addonKey(key).id) && readHere(key); if (now) seed(key, now); }
  }
  function extraAddonData(targets) {
    for (const [key, item] of activeItems()) if (isAddon(key) && !targets.has(key) && !item.h && item.l) ownVersion(targets, key, null, { v: {}, a: [item.l] });
  }
  /** After what the copy has is in place: what only this computer had goes to PolyKit's trash. */
  async function clear() {
    const v = local.view();
    const depth = (key) => { let n = 0; for (let p = v.tree().get(key.slice(3))?.parentId; p && n < 40; p = v.tree().get(p)?.parentId) n += 1; return n; };
    const rank = (key) => (kindOf(key) === 'nb' ? 100 - depth(key) : ORDER.indexOf(kindOf(key)));
    const extra = activeItems().filter(([key, item]) => !item.h && item.l && !Object.keys(item.v).length && !isAddon(key)).map(([key]) => key);
    for (const key of extra.sort((a, b) => rank(a) - rank(b))) {
      await breathe();
      // The history of reviews and a Today page that the copy has none of stay, and stay here.
      if (['log', 'today'].includes(kindOf(key))) continue;
      const now = local.view();
      if (kindOf(key) !== 'prog' && local.read(key, now)) await local.write(key, null, { expected: state.items[key].l, v: now });
      delete state.items[key];
    }
    scannedAt = 0;
  }

  /* ------------------------------------------------------------ writing it here */

  async function apply(targets) {
    // Items this computer agreed on but does not show: they were missing, or an old backup was restored.
    for (const [key, item] of activeItems()) {
      if ((item.w || item.m) && !targets.has(key)) targets.set(key, { item, value: item.h ? value(item.h) : null, again: true });
    }
    const work = [];
    const forAddons = new Map(); // addon -> its new data, handed over in one go
    for (const [key, target] of targets) {
      const mine = state.items[key];
      if (target.value === undefined) continue;
      // Already what it says here: only its history grows.
      if (!target.again && mine && !mine.w && (mine.h || null) === (target.item.h || null)) {
        state.items[key] = { ...target.item, l: mine.l, ...(mine.m ? { m: mine.m } : {}) };
        continue;
      }
      if (isAddon(key)) {
        const { id } = addonKey(key);
        forAddons.set(id, [...(forAddons.get(id) || []), { key, ...target }]);
      } else work.push({ key, ...target });
    }
    const depth = (key, seen = new Set()) => {
      const parent = targets.get(key)?.value?.parentId;
      return parent && !seen.has(key) ? 1 + depth(`nb:${parent}`, seen.add(key)) : 0;
    };
    const rank = (w) => {
      const at = ORDER.indexOf(kindOf(w.key));
      // A note is read against every deck there is, so decks of their own come after the notes.
      if (w.value && kindOf(w.key) === 'deck' && !NOTE_DECK_RE.test(w.key.slice(5))) return ORDER.indexOf('day') + 0.5;
      if (w.value) return at + (kindOf(w.key) === 'nb' ? Math.min(depth(w.key), 90) / 100 : 0);
      // Deletions after everything moved out of the way; notes before their notebooks, the innermost first.
      return 100 + (kindOf(w.key) === 'nb' ? 50 - Math.min(depthHere(w.key.slice(3)), 40) : at);
    };
    const tree = local.view().tree();
    const depthHere = (id) => { let n = 0; for (let p = tree.get(id)?.parentId; p && n < 40; p = tree.get(p)?.parentId) n += 1; return n; };
    work.sort((x, y) => rank(x) - rank(y) || (x.key < y.key ? -1 : 1));

    // PolyKit keeps a copy of everything before an addon's first change of the day. Let it finish that first, so nothing
    // moves between looking at an item and writing it.
    if (work.length) await api.reviews.append([]);
    let applied = 0;
    let waiting = 0;
    const run = async ({ key, item, value: content, again }) => {
      await breathe();
      const mine = state.items[key];
      if (content) await getFiles(filesOf(key, content));
      const v = local.view();
      const from = api.changes.cursor();
      try {
        if (!content && kindOf(key) === 'nb') {
          // Something new was put in it here since: then it stays until the next round has seen that.
          for (const n of v.tree().values()) if (n.parentId === key.slice(3)) throw new NotApplied('not empty');
        }
        const { missing } = await local.write(key, content, { expected: mine ? mine.l ?? null : null, v });
        if (missing.includes('*')) { waiting += 1; return false; }
        const here = local.read(key);
        let l = here ? hashOf(here) : null;
        if (l && l !== item.h) store.put(l, here);
        // Touched by the person while it was being written: the next round has to see that as a change.
        if (touchedMeanwhile(key, from)) l = 'changed meanwhile';
        state.items[key] = { ...stripped(item), l, ...(missing.length ? { m: missing } : {}) };
        if (!again) applied += 1;
        return true;
      } catch (err) {
        waiting += 1;
        if (!(err instanceof NotApplied)) log('could not write', kindOf(key), err.message);
        return false;
      }
    };
    let done = 0;
    let later = [];
    for (const w of work) {
      if (!(await run(w))) later.push(w);
      done += 1;
      if (done % 25 === 0) { save(); onProgress({ what: 'write', done, total: work.length }); }
    }
    // The decks of the journal and of loose notes exist once their notes are here.
    waiting -= later.length;
    later = later.filter((w) => w.value && ['deck', 'prog', 'nb', 'pg'].includes(kindOf(w.key)));
    for (const w of later) await run(w);
    save();
    state.arriving = [];
    for (const [id, list] of forAddons) applied += await applyAddon(id, list);
    save();
    return { applied, waiting };
  }

  /** Gives an addon what the others saved. What does not go in place now stays undecided and is combined again next time. */
  async function applyAddon(id, list) {
    const changes = [];
    for (const { key, item, value: content } of list) {
      const mine = state.items[key];
      let was;
      try {
        was = readHere(key);
      } catch {
        continue;
      }
      if ((was ? hashOf(was) : null) !== (mine ? mine.l ?? null : null)) continue; // changed since it was compared
      if (same(was, content)) state.items[key] = { ...stripped(item), l: item.h || null };
      else changes.push({ key, item, value: content, was });
    }
    if (!changes.length) return 0;
    let done;
    try {
      done = await addonData.put(id, changes);
    } catch (err) {
      log('could not hand over', id, err.message);
      done = 'later';
    }
    if (done === 'now') await onStorage();
    let applied = 0;
    for (const { key, item } of changes) {
      const now = readHere(key);
      if ((now ? hashOf(now) : null) !== (item.h || null)) continue;
      state.items[key] = { ...stripped(item), l: item.h || null };
      delete state.givesWay?.[key];
      if (item.h) looked?.keys.set(key, ''); // the next look reads it again, also when it is changed right back
      applied += 1;
    }
    if (applied < changes.length) state.arriving.push(id);
    return applied;
  }

  const stripped = ({ l: _l, m: _m, w: _w, ...item }) => item;
  function touchedMeanwhile(key, from) {
    try {
      const v = local.view();
      return api.changes.since(from, { limit: 5000 }).changes.some((r) => r.origin !== `addon:${api.id}` && r.origin !== 'notes-sync' && local.keysOf(r, v).includes(key));
    } catch {
      return true;
    }
  }

  const fileName = (ref) => `file-${ref.replace('assets/', '')}`;
  const hasLocal = (ref) => { try { return Boolean(api.attachments.read(ref)); } catch { return false; } };

  /** Pictures and documents first, so a note never shows a hole. One that cannot be had is tried again every round. */
  let listed = false; // once a round is enough
  async function getFiles(refs) {
    for (const ref of refs) {
      if (hasLocal(ref)) continue;
      const name = fileName(ref);
      if (!copy.hasFile(name) && !listed) { await copy.files(); listed = true; }
      try {
        const bytes = await copy.readFile(name);
        if (!bytes || !name.startsWith(`file-${sha1(bytes).slice(0, 16)}`)) throw new Error('not there');
        await api.attachments.add({ name: name.slice(5), bytes, target: ref.startsWith('assets/') ? 'notes' : 'deck' });
        delete state.wants?.[ref];
      } catch (err) {
        if (['offline', 'busy', 'signed-out'].includes(err.code)) throw err;
        state.wants = { ...state.wants, [ref]: 1 };
      }
    }
  }

  /* ------------------------------------------------------------ sending */

  async function send(heads, { force = false } = {}) {
    const ackDue = state.ack && Date.now() - (state.sentAt || 0) > ACK_MS;
    if (!force && !state.dirty && state.headId && !ackDue && state.told === hashOf(ownAddons())) return false;
    await copy.files();
    const there = new Set();
    for (const [name, hashes] of packsOf(heads)) if (copy.hasFile(name)) for (const h of hashes) there.add(h);
    for (const name of Object.keys(state.packs)) if (!copy.hasFile(name)) delete state.packs[name];

    // What is switched off here is not sent again: another computer may have deleted it for good.
    const items = activeItems().filter(([key, item]) => live(item) && !state.givesWay?.[key]);
    const refs = [...new Set(items.flatMap(([, item]) => item.f || []))].filter((ref) => !copy.hasFile(fileName(ref)));
    let done = 0;
    for (const ref of refs) {
      onProgress({ what: 'send-files', done: (done += 1), total: refs.length });
      const file = hasLocal(ref) && api.attachments.read(ref);
      if (file && !copy.hasFile(fileName(ref))) await copy.addFile(fileName(ref), Buffer.from(file.bytes));
    }
    const contents = new Map();
    for (const [key, item] of items) {
      if (there.has(item.h) || contents.has(item.h)) continue;
      const content = value(item.h);
      if (content !== undefined) contents.set(item.h, content);
      else log('no content for', kindOf(key));
    }
    if (contents.size) {
      onProgress({ what: 'send', done: 0, total: contents.size });
      await copy.addContents(contents, (name, hashes) => { state.packs[name] = hashes; });
    }
    await writeHead();
    return true;
  }

  async function writeHead() {
    const nonce = randomId(12);
    state.trying = nonce;
    save();
    const items = Object.fromEntries(Object.entries(state.items).filter(([key]) => !state.givesWay?.[key]).map(([key, item]) => [key, stripped(item)]));
    const head = { format: FORMAT, min: 1, version, off: (state.off || []).filter((part) => !isAddon(part)), ...ownAddons(), ...(state.left ? { left: true } : {}), device: state.device, at: copy.now(), nonce, items, packs: state.packs, old: state.old, kept: state.kept };
    try {
      state.headId = await copy.writeHead(state.headId, head);
    } catch (err) {
      if (err.code !== 'gone') throw err;
      delete state.headId; // deleted since this round began: the next one finds out what happened
      throw new Ask('again');
    }
    Object.assign(state, { nonce, sentAt: Date.now(), dirty: false, ack: false, told: hashOf(ownAddons()) });
    delete state.trying;
    delete state.answers.restart;
    save();
  }

  /* ------------------------------------------------------------ clearing out the copy */

  /** Once a day: lets go of what was deleted 30 days ago, of older versions, and of spare files. */
  async function clean({ list: heads, damaged }) {
    const day = today();
    if (damaged || state.cleaned === day) return;
    const files = await copy.files();
    const all = [...heads.map((x) => x.head), { items: state.items, packs: state.packs, old: state.old }];
    const current = new Set();
    const deleted = new Map(); // what a deleted item said, and its files -> the day it was deleted
    const newest = new Map(); // key -> the versions nobody has gone past: a computer that was away counts for nothing here
    for (const { items } of all) {
      for (const [key, item] of Object.entries(items)) {
        const list = newest.get(key) || [];
        if (list.some((x) => compare(item.v, x.v) === 'before')) continue;
        newest.set(key, [...list.filter((x) => compare(x.v, item.v) !== 'before'), item]);
      }
    }
    for (const item of [...newest.values()].flat()) {
      if (live(item)) { current.add(item.h); for (const ref of item.f || []) current.add(fileName(ref)); } else {
        for (const name of [...(item.a || []), ...(item.f || []).map(fileName)]) if (Number.isFinite(item.t)) deleted.set(name, Math.min(item.t, deleted.get(name) ?? Infinity));
      }
    }
    // A version of an addon's data that was set aside can be brought back for as long as it is listed.
    for (const { kept } of [...heads.map((x) => x.head), state]) for (const k of kept || []) if (k.h && day - k.day < DELETED_DAYS) current.add(k.h);
    // Addons may save the same file over and over: what they replaced goes sooner.
    const brief = new Set(all.flatMap(({ items }) => Object.entries(items).filter(([key]) => isAddon(key)).flatMap(([, item]) => item.a || [])));
    const old = {};
    const expired = (name) => {
      if (current.has(name)) return false;
      const since = Math.min(day, deleted.get(name) ?? day, ...all.map((h) => h.old?.[name]).filter(Number.isFinite));
      old[name] = since;
      return day - since >= (deleted.has(name) || name.startsWith('file-') ? DELETED_DAYS : brief.has(name) ? 1 : OLDER_DAYS);
    };
    const packs = packsOf(heads);
    const remove = [];
    const rewrite = [];
    for (const [name, file] of files) {
      if (name.startsWith('file-')) { if (expired(name)) remove.push(name); } else if (name.startsWith('pack-')) {
        const hashes = packs.get(name);
        // Sent without the head that would mention it: whoever sent it sends it again.
        if (!hashes) { if (copy.now() - Date.parse(file.createdTime) > 2 * DAY) remove.push(name); continue; }
        const dead = hashes.filter(expired);
        if (dead.length === hashes.length) remove.push(name);
        else if (dead.length) rewrite.push(name);
      }
    }
    if (files.size - heads.length > MAX_PACKS) {
      const small = [...files.values()].filter((f) => f.name.startsWith('pack-') && packs.has(f.name) && Number(f.size) < 1024 * 1024 && !remove.includes(f.name) && !rewrite.includes(f.name));
      if (small.length > MAX_PACKS) rewrite.push(...small.map((f) => f.name));
    }
    if (rewrite.length) {
      const stay = [...new Set(rewrite.flatMap((name) => packs.get(name)))].filter((h) => !expired(h));
      const contents = await copy.contents(stay, new Map(rewrite.map((name) => [name, packs.get(name)])));
      if (contents.size === stay.length) {
        await copy.addContents(contents, (name, hashes) => { state.packs[name] = hashes; });
        remove.push(...rewrite);
      }
    }
    for (const name of remove) { delete state.packs[name]; delete old[name]; }
    state.old = old;
    state.kept = state.kept.filter((k) => day - k.day < DELETED_DAYS);
    for (const [key, item] of Object.entries(state.items)) if (item.d && day - item.t > TOMBSTONE_DAYS) delete state.items[key];
    // Something of this computer's is in no pack any more (one was damaged or lost): it goes up again.
    const held = new Set([...packsOf(heads)].filter(([name]) => copy.hasFile(name) && !remove.includes(name)).flatMap(([, hashes]) => hashes));
    const lacking = activeItems().some(([, item]) => live(item) && !held.has(item.h));
    state.cleaned = day;
    await writeHead(); // the new packs are known before the old ones go
    if (lacking) state.dirty = true;
    for (const name of remove) await copy.removeByName(name);
    store.prune(new Set(Object.values(state.items).flatMap((item) => [item.h, item.a?.[0], item.l]).concat(state.kept.map((k) => k.h))));
  }

  /* ------------------------------------------------------------ a round */

  /** Takes up what the person switched on or off since the last round. */
  function choose() {
    on = choices(parts());
    const now = [...Object.keys(on).filter((part) => !on[part]), ...on.without.map((id) => `ad:${id}`)];
    const before = state.off || [];
    if (same(now, before)) return;
    const started = before.filter((part) => !now.includes(part));
    if (started.length) {
      scannedAt = 0;
      state.adopt = true;
      // Reviews of cards that were not here until now.
      for (const [key, item] of activeItems()) if (kindOf(key) === 'log' && live(item) && item.b !== state.device.id) Object.assign(item, { l: null, w: 1 });
    }
    if (state.gone) state.gone = state.gone.filter(active);
    state.off = now;
    state.dirty = true;
  }

  async function round() {
    const heads = await others();
    listed = false;
    here = addonData ? addonData.installed() : here;
    choose();
    if (on.addons) await onStorage();
    if (!state.started && !state.answers.combine && heads.list.length) {
      const ask = firstQuestion(heads.list);
      if (ask) throw new Ask('combine', ask);
    }
    if (heads.list.length) state.started = true;
    const like = state.answers.combine?.how === 'replace' && heads.list.length > 0;
    if (like) giveWay(heads.list);
    const seen = like ? { changed: 1 } : await scan();
    const targets = await combine(heads.list);
    if (like) extraAddonData(targets);
    else if (state.answers.combine || state.adopt) adopt(targets, heads.list);
    settle(targets);
    delete state.adopt;
    let result = { applied: 0, waiting: 0 };
    const wants = Object.keys(state.wants || {});
    if (wants.length) await getFiles(wants);
    if (targets.size || activeItems().some(([, item]) => item.w || item.m)) {
      if (targets.size) state.ack = true;
      if ([...targets.values()].some(({ item }) => item.b === state.device.id && item.v[state.device.id] > (state.sentCount || 0))) state.dirty = true;
      result = await apply(targets);
    }
    if (like) await clear();
    const count = state.count;
    const sent = await send(heads.list);
    if (sent) state.sentCount = count;
    delete state.answers.combine;
    state.started = true;
    await clean(heads);
    state.syncedAt = Date.now();
    state.computers = heads.list.map(({ head }) => ({ id: head.device.id, name: head.device.name, at: head.at, version: head.version || {}, old: head.format < FORMAT, left: Boolean(head.left), addons: Array.isArray(head.addons) ? head.addons : [] }));
    const kept = new Map([...heads.list.flatMap(({ head }) => head.kept || []), ...state.kept].map((k) => [k.id, k]));
    const known = new Set(state.dismissed || []);
    state.shown = [...kept.values()].filter((k) => !known.has(k.id)).sort((a, b) => b.day - a.day).slice(0, KEPT_MAX);
    save();
    return { ...result, changed: seen.changed, sent, unreadable };
  }

  return {
    state: () => state,
    valueOf: value,
    /** One whole round. What came in may have made more to send, so it goes again until there is nothing left. */
    async sync() {
      let out = null;
      for (let n = 0; n < 3; n += 1) {
        try {
          const res = await round();
          out = { applied: (out?.applied || 0) + res.applied, waiting: res.waiting, unreadable: res.unreadable, changed: (out?.changed || 0) + res.changed };
          if (!res.applied && !res.changed) break;
        } catch (err) {
          if (err.code === 'ASK' && err.ask.code === 'again') continue;
          throw err;
        }
      }
      return out;
    },
    /** The person's answer to an Ask. */
    async answer(code, choice) {
      // { how: 'combine' | 'replace', today, timetable, addons: 'here' | 'there' }
      if (code === 'combine') state.answers.combine = choice && typeof choice === 'object' ? choice : { how: 'combine' };
      if (code === 'many-deleted' && choice === 'delete') state.answers.delete = true;
      if (code === 'many-deleted' && choice === 'bring-back') {
        for (const key of state.gone || []) if (live(state.items[key]) && active(key)) Object.assign(state.items[key], { l: null, w: 1 });
        delete state.gone;
      }
      if (code === 'copy-gone') {
        await copy.removeMarkers();
        copy.forget();
        state = { ...freshState(state.device.name), answers: { restart: true } };
        scannedAt = 0;
      }
      save();
    },
    rename(name) {
      const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!clean || clean === state.device.name) return;
      state.device.name = clean;
      state.dirty = true;
      save();
    },
    dismiss(id) {
      state.dismissed = [...new Set([...(state.dismissed || []), id])].slice(-500);
      state.shown = (state.shown || []).filter((k) => k.id !== id);
      save();
    },
    seenDoubles() {
      delete state.doubles;
      save();
    },
    /** The person disconnects this computer: the others see that it no longer takes part. What it sent stays theirs. */
    async leave() {
      state.left = true;
      if (state.headId) await writeHead();
      save();
    },
    /** Connected again with the same account. What went missing here meanwhile was not deleted for the others. */
    rejoin() {
      delete state.left;
      delete state.gone;
      state.cursor = null;
      state.dirty = true;
      scannedAt = 0;
      save();
    },
    /** The version of an addon's data that was set aside takes the place of the one in use, here and everywhere. */
    async useKept(id) {
      const k = [...(state.shown || []), ...state.kept].find((x) => x.id === id && x.key);
      if (!k || !active(k.key)) return false;
      let content = value(k.h);
      if (content === undefined) {
        const heads = await others();
        await copy.files();
        content = (await copy.contents([k.h], packsOf(heads.list))).get(k.h);
      }
      if (!content) return false;
      const { id: addon } = addonKey(k.key);
      const was = readHere(k.key);
      if (was) { const h = hashOf(was); store.put(h, was); keepAddon(k.key, { h }, state.device.name); }
      state.dirty = true;
      const done = await addonData.put(addon, [{ key: k.key, value: content, was }]);
      this.dismiss(id);
      return done;
    },
    /** What an addon has too much of to copy, what waits for its update, and what waits for the window to load. */
    addons: () => ({ left: looked?.left || {}, behind: state.behind || {}, arriving: state.arriving || [] }),
    /** Starts over on this computer; nothing in PolyKit or in the copy changes. */
    reset() {
      store.clear();
      state = freshState(state.device.name);
      scannedAt = 0;
      copy.forget();
    },
  };
}

module.exports = { createEngine, Ask };
