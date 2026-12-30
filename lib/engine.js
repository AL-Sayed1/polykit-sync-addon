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
// show this version yet. An addon's item has at, when it was saved, by Google's clock, and so does Today's page, by its computer's. The rules this rests on:
//   - Clocks are never compared, but for which of two saves of an addon is called the newer one, and for a reset of
//     Today beside a page arranged meanwhile. Version vectors say
//     what came after what; what was changed apart is combined.
//   - Something is deleted elsewhere only when PolyKit's change log says it was deleted here. Missing is not deleted.
//   - Nothing is written here unless the item is still what it was when it was compared.
//   - Content goes up before the head that mentions it.
const { hashOf, sha1, randomId, breathe, same } = require('./util');
const { compare, join, bump, total } = require('./versions');
const { merge, kindOf } = require('./merge');
const { createLocal, isUsual, filesOf, pdfOf, withRest, NotApplied, NOTE_DECK_RE } = require('./local');
const { createPast } = require('./past');
const { PARTS, choices, isOn } = require('./parts');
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
const DOC_MAX = 50 * 1024 * 1024; // a larger PDF stays on its computer; its highlights travel
const DOC_ROUND = 40 * 1024 * 1024; // of PDFs in one round, so notes never wait for them

// Notebooks before the notes in them, decks before their progress, widgets before the layout that shows them.
const ORDER = ['nb', 'deck', 'pg', 'day', 'prog', 'exam', 'log', 'task', 'widget', 'sticky', 'today', 'timetable', 'star', 'cal', 'doc', 'kip', 'set'];
// Kinds that go with something else, or that nobody deletes: they say nothing about how much was deleted.
const ASIDE = ['prog', 'exam', 'log', 'ad', 'doc', 'kip', 'set'];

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
function createEngine({ api, copy, store, addonData = null, deviceName = 'My computer', parts = () => ({}), addons = () => [], accounts = () => [], version = {}, onProgress = () => {}, onStorage = async () => {}, retired = () => '', onRetired = () => {}, log = () => {} }) {
  let state = store.load() || freshState(deviceName);
  // Never closed: PolyKit crashed or the power went. What addons keep in the window is written to the disk only every few
  // seconds, so it may be older now than what the last round saw (see `scan`), until the window has been heard once.
  if (state.open) state.crashed = true;
  state.open = true;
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
  let stamps = new Map(); // the last look at what PolyKit announces no change of (local.look)
  const past = createPast(() => { state.past ||= {}; return state.past; }, (key, h) => { const content = store.value(h); return content === undefined ? undefined : plainOf(key, content); });
  /** Which addons are here, for the other computers to offer; only when the person switched that on. */
  /** The addons here, and which of them the person is signed in to: the others only learn that there is a sign-in. */
  const ownAddons = () => (on.addons ? {
    addons: addons().filter((a) => !on.without.includes(a.id)).map(({ id, name, version: v, repository, on: used }) => {
      const signedIn = accounts().filter((a) => a.addonId === id && a.connected).map((a) => ({ id: a.id, label: a.label }));
      return { id, name, version: v, repository, on: used, ...(signedIn.length ? { accounts: signedIn } : {}) };
    }).sort((a, b) => (a.id < b.id ? -1 : 1)),
  } : {});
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
    const when = new Map(); // key -> when it was last changed here, for what PolyKit says it of
    const touched = new Set(gone); // asked about before, and not answered yet
    for (const r of records) {
      for (const key of keysOf(r)) {
        // Nothing that happens while a part is switched off goes anywhere: switched on again, both sides are combined.
        if (!active(key)) continue;
        touched.add(key);
        when.set(key, Math.max(Date.parse(r.at) || 0, when.get(key) || 0));
        // Clearing the timetable empties it: PolyKit has no other word for that.
        if (key === 'timetable' && !v.timetable().schedule) { gone.add(key); continue; }
        if (r.kind === 'deleted' || r.kind === 'trashed') { if (!['card', 'progress', 'review', 'exam'].includes(r.entity)) gone.add(key); } else gone.delete(key);
      }
    }
    if (full) {
      for (const key of local.keys(v)) if (active(key)) touched.add(key);
      for (const [key, item] of activeItems()) if (live(item)) touched.add(key);
      scannedAt = Date.now();
    }
    const stampsNow = local.look(v, active);
    for (const [key, stamp] of stampsNow) if (full || stamps.get(key) !== stamp || state.items[key]?.w) touched.add(key);
    for (const [key, item] of activeItems()) if (['doc', 'set'].includes(kindOf(key)) && live(item) && stamps.has(key) && !stampsNow.has(key)) touched.add(key);
    stamps = stampsNow;
    // Addons say nothing when they save, so every round looks for files, settings and values that are not what they were.
    if (addonData) tookPlace();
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
    const older = (key) => state.crashed && isAddon(key) && addonKey(key).kind === 'p';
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
      // A reset is something the person did, and PolyKit says so. Without a word its page could not be read, or a backup
      // from before it was arranged is back.
      if (here && isUsual(key, here) && kindOf(key) === 'today' && live(item) && item.l !== hashOf(here) && !when.has(key) && !state.adopt && !state.returned) here = null;
      if (here === null) {
        if (!live(item) || kindOf(key) === 'log') continue;
        // PolyKit let go of a document nobody marked, or of Kip's record. Neither was the person's doing.
        if (['doc', 'kip', 'set'].includes(kindOf(key))) { item.l = null; continue; }
        // The deck is still there, with no results: PolyKit never takes them away.
        if (gone.has(key) && !older(key)) deletions.push(key);
        else if (item.l !== null || !item.w) Object.assign(item, { l: null, w: 1 }); // missing without a word: comes back
        continue;
      }
      gone.delete(key);
      const l = hashOf(here);
      if (item && item.l === l) continue;
      if (!item && ((kindOf(key) === 'prog' && !Object.keys(here.cards).length) || isUsual(key, here))) continue;
      if (restored && live(item) && item.a.includes(l)) { store.put(l, here); Object.assign(item, { l, w: 1 }); continue; }
      if (older(key) && live(item)) {
        // Older than what this computer already had, or newer: whoever knows how to join it can tell without a base.
        const said = await joinAddon(key, { ...item, at: item.at || 0 }, { h: (store.put(l, here), l), v: {}, at: 0 }, 'crash');
        const whole = said && 'value' in said && hashOf(said.value);
        if (whole && whole !== l) {
          store.put(whole, said.value);
          if (whole === item.h) Object.assign(item, { l, w: 1 });
          else state.items[key] = { h: whole, v: bump(item.v, state.device.id, next()), a: uniq([item.h, ...item.a]), b: state.device.id, l, w: 1, ...by(key) };
          changed += 1;
          continue;
        }
      }
      const before = live(item) ? value(item.h) : null;
      const now = withRest(key, here, before, item?.l && !item.w ? value(item.l) : undefined, local.lacks(key));
      const h = hashOf(now);
      if (h !== l) store.put(l, here);
      const less = key === 'kip:earned' && h !== l; // the others know more: that goes in here
      if (live(item) && item.h === h) { item.l = l; if (less) item.w = 1; else delete item.w; continue; }
      store.put(h, now);
      state.items[key] = { h, v: bump(item?.v || {}, state.device.id, next()), a: uniq([item?.h, ...(item?.a || [])]), b: state.device.id, l, ...(less ? { w: 1 } : {}), ...(item?.m && live(item) ? { m: item.m } : {}), ...files(key, now), ...by(key), ...(key === 'today:layout' ? { at: when.get(key) || copy.now() } : {}) };
      changed += 1;
    }

    // Progress goes with its deck; it is not something the person deleted on its own.
    const counted = deletions.filter((key) => !ASIDE.includes(kindOf(key)));
    const total = activeItems().filter(([key, item]) => live(item) && !ASIDE.includes(kindOf(key))).length;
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
  const by = (key) => (isAddon(key) ? { av: here.get(addonKey(key).id)?.version || '0', at: copy.now() } : {});

  const files = (key, item) => {
    if (isAddon(key)) return {};
    const list = [...filesOf(key, item), pdfOf(key, item)].filter(Boolean);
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
      if (local.known('kip:earned')) await api.kip.renew(); // what each of them earns from here on adds up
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

  /**
   * A computer that cannot join takes one of two versions whole, sets the other aside and says that it includes both.
   * For data that is added up that would lose what the other one did, or count something twice later. What a version
   * says was there once before, when it was made: it includes what it did then. Returns what such computers claim, by
   * key: { h, v }, which the outcome has to go past, so that they take it.
   */
  async function honest(versions, heads) {
    const claims = new Map();
    for (const [key, list] of versions) {
      const mine = state.items[key];
      for (const theirs of list.filter((x) => x.picked)) {
        delete theirs.picked;
        if (!theirs.h || !live(mine)) continue;
        const told = heads.flatMap(({ head }) => [head.items[key], ...(Array.isArray(head.past?.[key]) ? head.past[key].map(([h, v]) => ({ h, v })) : [])]);
        const [first] = [mine, ...past.saying(key, theirs.h), ...told].filter((e) => e && e.h === theirs.h && ['before', 'apart'].includes(compare(e.v, theirs.v))).sort((a, b) => total(a.v) - total(b.v));
        if (!first || !(await addsUp(key, mine))) continue;
        claims.set(key, [...(claims.get(key) || []), { h: theirs.h, v: theirs.v }]);
        theirs.v = first.v;
      }
      if (claims.has(key)) versions.set(key, list.filter((x) => !(x.h === mine.h && compare(x.v, mine.v) === 'same') && compare(x.v, mine.v) !== 'before'));
    }
    return claims;
  }
  /** Whether the addon joins this by itself, with a function of its own. */
  async function addsUp(key, item) {
    if (state.adds?.[key]) return true;
    const it = { ...item, at: 0 };
    await joinAddon(key, it, { ...it, v: {} }, 'ask');
    return Boolean(state.adds?.[key]);
  }

  const namesOf = (heads) => new Map([...heads.map(({ head }) => [head.device.id, head.device.name]), [state.device.id, state.device.name]]);

  /** What each item should be, from this computer's versions and everybody else's. */
  async function combine(heads) {
    const names = namesOf(heads);
    const versions = new Map(); // key -> [version, …] that this computer does not include yet
    const unknown = new Set();
    const seen = [];
    const behind = {};
    for (const { head } of heads) {
      for (const [key, given] of Object.entries(head.items)) {
        if (!isAddon(key) && !local.known(key)) { if (live(given)) unknown.add(kindOf(key)); continue; } // from a newer PolyKit Sync
        if (!active(key)) continue;
        if (isAddon(key) && compareVersions(given.av, here.get(addonKey(key).id).version) > 0) {
          // Saved by a newer version of the addon. This one must not read it, nor write over it: it waits for its update.
          if (!state.items[key] || compare(given.v, state.items[key].v) !== 'before') behind[addonKey(key).id] = given.av;
          continue;
        }
        const mine = state.items[key];
        const how = mine ? compare(given.v, mine.v) : 'after';
        if (how === 'before' || (how === 'same' && (given.h || null) === (mine.h || null))) continue;
        // An older PolyKit Sync, or one on an older PolyKit, cannot join: see `honest`.
        const theirs = isAddon(key) && !head.joins ? { ...given, picked: 1 } : given;
        if (isAddon(key)) seen.push([key, theirs]);
        if (!versions.has(key)) versions.set(key, []);
        versions.get(key).push(theirs);
      }
    }
    state.unknown = [...unknown];
    state.behind = behind;
    const claims = await honest(versions, heads);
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
    // For data that is added up: versions both had which this computer never saw.
    const older = [];
    for (const [key, list] of versions) {
      const mine = state.items[key];
      const told = isAddon(key) && heads.flatMap(({ head }) => (Array.isArray(head.past?.[key]) ? head.past[key] : []));
      if (!told?.length) continue;
      const all = [...(mine ? [mine] : []), ...list];
      for (const [i, x] of all.entries()) for (const y of all.slice(i + 1)) {
        if (compare(x.v, y.v) !== 'apart') continue;
        for (const [h, v, at] of past.missing(key, x, y, told)) { older.push([key, { h, v, at }]); need.add(h); }
      }
    }
    const lacking = [...need].filter((h) => value(h) === undefined);
    if (lacking.length) {
      await copy.files();
      onProgress({ what: 'get', done: 0, total: lacking.length });
      for (const [h, content] of await copy.contents(lacking, packsOf(heads))) store.put(h, content);
    }

    for (const [key, item] of older.sort((a, b) => total(a[1].v) - total(b[1].v))) if (value(item.h) !== undefined) past.note(key, item);
    for (const [key, item] of seen) if (item.h && value(item.h) !== undefined) past.note(key, item);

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
        const equal = (cur.h || null) === (theirs.h || null);
        // Both saved the same by themselves. An addon that counts may still have to count both.
        const both = equal && isAddon(key) && cur.h ? await joinAddon(key, cur, theirs, 'both') : null;
        if (equal && !(both && 'value' in both && hashOf(both.value) !== cur.h)) { cur = { ...cur, v: join(cur.v, theirs.v), a: uniq([...(cur.a || []), ...(theirs.a || [])]) }; continue; }
        // Changed apart. Which one leads is settled the same way on every computer: more changes behind it, then by hash.
        const newer = isAddon(key) ? compareVersions(cur.av, theirs.av) : 0; // what a newer version of an addon saved
        const met = cur !== state.items[key] || ancestorOf(cur, theirs).length;
        const want = met ? '' : (givesWay[key] && 'there') || first?.[oneOf(key)] || (startsHere(key, cur) && 'there') || (kindOf(key) === 'set' && 'there') || '';
        const said = both || (isAddon(key) ? await joinAddon(key, cur, theirs, want) : null);
        if (said && 'value' in said) {
          const h = hashOf(said.value);
          store.put(h, said.value);
          const v = join(cur.v, theirs.v);
          // The same history with something else in it: an older PolyKit Sync settled it its own way. This one goes on top.
          const from = how !== 'same' && [cur, theirs].find((x) => x.h === h);
          const more = { a: uniq([cur.h, theirs.h, ...(cur.a || []), ...(theirs.a || [])]), at: Math.max(cur.at || 0, theirs.at || 0), av: newer >= 0 ? cur.av : theirs.av };
          cur = { h, v: from ? v : bump(v, state.device.id, next()), b: from ? from.b : state.device.id, ...more };
          continue;
        }
        if (want === 'there' && isAddon(key)) givesWay[key] = 1;
        const leads = { here: 1, there: -1 }[want] || newer || total(cur.v) - total(theirs.v) || ((cur.h || '') < (theirs.h || '') ? 1 : -1);
        const [a, b] = leads > 0 ? [cur, theirs] : [theirs, cur];
        const base = ancestorOf(a, b).map(value).find((x) => x !== undefined) ?? null;
        const [x, y] = [a, b].map((i) => (i.h ? value(i.h) : null));
        const res = want && x && y && ['today', 'sticky'].includes(kindOf(key))
          ? { value: x, extra: [], kept: kindOf(key) === 'sticky' && y.text.trim() && !x.text.includes(y.text.trim()) ? [{ what: 'sticky note', title: '', text: y.text }] : [] }
          : merge(key, base, x, y, { from: names.get(b.b) || 'another computer', later: a.at && b.at && a.at !== b.at ? (a.at > b.at ? x : y) : null });
        if (first && kindOf(key) === 'pg') for (const e of res.extra) doubles.push({ what: 'note', title: x.title, where: '', copy: e.value.title });
        const h = res.value === null ? null : hashOf(res.value);
        if (h) store.put(h, res.value);
        const v = join(a.v, b.v);
        const from = h === (a.h || null) ? a : h === (b.h || null) ? b : null;
        cur = from
          ? { ...from, v, a: uniq([...(a.a || []), ...(b.a || [])]) }
          : { h, v: bump(v, state.device.id, next()), a: uniq([a.h, b.h, ...(a.a || []), ...(b.a || [])]), b: state.device.id, ...files(key, res.value), ...(kindOf(key) === 'today' && a.at && b.at ? { at: Math.max(a.at, b.at) } : {}), ...(h ? {} : { d: 1, t: today() }) };
        // An addon's data is one thing to us: the other version is kept for the person to switch to.
        // Where both saved something since they were the same, the person is asked which one to go on with.
        if (isAddon(key) && b.h && h !== b.h) keepAddon(key, b, names.get(b.b) || '', { ...(met && a.h && addonKey(key).kind === 'f' ? { ask: 1 } : {}), about: said?.about && (b === said.older ? said.about : [...said.about].reverse()), other: names.get(a.b) || '', otherAt: a.at });
        extras.push(...res.extra);
        for (const k of res.kept) kept.push({ ...k, from: names.get(b.b) || '' });
      }
      if (!ready) continue;
      for (const claim of claims.get(key) || []) {
        if (!cur?.h || cur.h === claim.h || ['after', 'same'].includes(compare(cur.v, claim.v))) continue;
        const { l: _l, m: _m, w: _w, ...item } = cur;
        cur = { ...item, v: bump(join(cur.v, claim.v), state.device.id, next()), b: state.device.id };
      }
      if (cur === state.items[key]) continue; // nothing new after all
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
    if (first?.today) looseStickies(targets); else unseenStickies(targets, heads);
    return targets;
  }

  /**
   * An addon that has just been set up here saved its first settings before it knew of the others: theirs lead then.
   * Only this computer decides that, because nobody else has seen its version yet.
   */
  const startsHere = (key, cur) => isAddon(key) && (cur.v[state.device.id] || 0) > (state.sentCount || 0);

  /** What an addon saved, as its own code would read it, and back. A file that is not JSON cannot be joined. */
  function plainOf(key, content) {
    if (addonKey(key).kind !== 'f') return content.value;
    if (typeof content.text !== 'string') return undefined;
    try {
      return JSON.parse(content.text);
    } catch {
      return undefined;
    }
  }
  const contentOf = (key, plain, like) => (addonKey(key).kind !== 'f' ? { value: plain } : { text: JSON.stringify(plain, null, /^[[{]\n/.test(like.text) ? 2 : undefined) });

  /**
   * Two versions of an addon's data that were changed apart, joined the way the addon says (its join.js), from the last
   * version both had: { value }, or { about } when it does not say how. Null when this PolyKit cannot ask.
   */
  async function joinAddon(key, x, y, want) {
    if (!api.addons.joinData || !x.h || !y.h) return null;
    const { id, kind, name } = addonKey(key);
    const versionOf = (i) => ({ v: i.v, at: i.at || 0, h: i.h, value: plainOf(key, value(i.h)) });
    const [one, other] = [versionOf(x), versionOf(y)];
    if (one.value === undefined || other.value === undefined) return null;
    const order = (a, b) => (a.at || 0) - (b.at || 0) || total(a.v) - total(b.v) || (hashOf(a.value) < hashOf(b.value) ? -1 : 1);
    let last = null;
    const ask = async (base, a, b) => {
      const [older, newer] = [a, b].sort(order);
      try {
        [last] = await api.addons.joinData(id, [{ part: { f: 'files', s: 'settings', p: 'storage' }[kind], name, base: base === undefined ? null : base, older: older.value, newer: newer.value }]);
      } catch (err) {
        log('could not join', id, err.message);
        last = null;
      }
      if (last?.failed) log('could not join', id, last.failed);
      last = last && { ...last, older: older.h === x.h ? x : y };
      return last && 'value' in last ? last.value : undefined;
    };
    const base = await past.base(key, one, other, ask);
    const joined = await ask(base, one, other);
    // The newer one counts, but the one that was only just set up here is not newer in any way that matters.
    if (last?.rule && want) return null;
    if (joined !== undefined && !last?.rule) (state.adds ||= {})[key] = 1;
    return joined === undefined ? last : { value: contentOf(key, joined, value(x.h)), rule: last?.rule };
  }

  function keepAddon(key, version, from, more = {}) {
    const { id } = addonKey(key);
    const entry = { id: sha1(`${key}:${version.h}`).slice(0, 12), day: today(), what: 'addon', key, h: version.h, title: here.get(id)?.name || id, text: '', from, ...(version.at ? { at: version.at } : {}), ...more };
    const same3 = state.kept.filter((k) => k.key === key && k.from === from && k.id !== entry.id).slice(2); // the newest three
    const rest = state.kept.filter((k) => k.id !== entry.id && !same3.includes(k));
    const [addons, other] = [rest.filter((k) => k.what === 'addon').slice(0, KEPT_ADDONS - 1), rest.filter((k) => k.what !== 'addon')];
    state.kept = [entry, ...addons, ...other];
  }

  /**
   * What was set aside of an addon's data before anybody knew how to join it goes in now: by a PolyKit Sync that could
   * not, or by an addon that did not say how. Without a base nothing is added up, so it can be done any number of times.
   */
  async function takeIn(heads, targets) {
    if (!api.addons.joinData) return;
    const known = new Set([...(state.dismissed || []), ...(state.tookIn || [])]);
    const all = new Map([...heads.flatMap(({ head }) => head.kept || []), ...state.kept].filter((k) => k.what === 'addon' && k.key && !k.chosen && !known.has(k.id)).map((k) => [k.id, k]));
    for (const k of all.values()) {
      const item = targets.get(k.key)?.item || state.items[k.key];
      const id = addonKey(k.key)?.id;
      if (!active(k.key) || !live(item) || state.behind?.[id] || state.givesWay?.[k.key] || value(item.h) === undefined) continue;
      if (value(k.h) === undefined) {
        await copy.files();
        for (const [h, content] of await copy.contents([k.h], packsOf(heads))) store.put(h, content);
      }
      if (value(k.h) === undefined) continue; // gone, or on its way up
      const said = await joinAddon(k.key, item, { h: k.h, v: {}, at: k.at || 0 }, '');
      state.tookIn = [...(state.tookIn || []), k.id].slice(-300);
      if (!said || !('value' in said) || said.rule) continue;
      if (hashOf(said.value) !== item.h) ownVersion(targets, k.key, said.value, item);
      state.dismissed = [...new Set([...(state.dismissed || []), k.id])].slice(-500);
      state.dirty = true;
    }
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
    const item = { h, v: bump(from.v, state.device.id, next()), a: uniq([from.h, ...(from.a || [])]), b: state.device.id, ...by(key), ...(h ? files(key, content) : { d: 1, t: today(), ...(from.f ? { f: from.f } : {}) }) };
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
    const nameNow = (kind) => (id) => res.twinOf.get(`${kind}:${id}`)?.slice(kind.length + 1) || id;
    for (const [from, to] of res.twinOf) {
      if (kindOf(from) !== 'deck' || !live(state.items[`exam:${from.slice(5)}`])) continue;
      const [old, twin] = [`exam:${from.slice(5)}`, `exam:${to.slice(5)}`];
      const there = targets.get(twin)?.value || now(twin);
      ownVersion(targets, twin, there ? merge(twin, null, there, now(old)).value : now(old), versionOf(twin));
      ownVersion(targets, old, null, versionOf(old));
    }
    for (const [key, kind] of [['set:study.decks', 'deck'], ['set:notes.favourites', 'pg']]) {
      const content = targets.has(key) ? targets.get(key).value : now(key);
      if (!Array.isArray(content?.value)) continue;
      const next1 = [...new Set(content.value.map((x) => (typeof x === 'string' ? nameNow(kind)(x) : x)))];
      if (!same(next1, content.value)) ownVersion(targets, key, { ...content, value: next1 }, versionOf(key));
    }
    // The same calendar brought in on both.
    const cals = [...targets].filter(([key, t]) => kindOf(key) === 'cal' && t.value && !state.items[key]);
    for (const [key, content] of mine) {
      if (kindOf(key) !== 'cal') continue;
      const twin = cals.findIndex(([, t]) => (content.kind === 'feed' ? t.value.url === content.url : same(t.value.events, content.events) && t.value.name === content.name));
      if (twin >= 0) { cals.splice(twin, 1); ownVersion(targets, key, null, versionOf(key)); }
    }
    for (const k of res.kept) keep({ ...k, from: state.device.name });
    if (res.doubles.length) state.doubles = [...(state.doubles || []), ...res.doubles].slice(0, 200);
  }

  /** "today", "timetable", "settings" or "addons": things only one computer's version of can stay. */
  const oneOf = (key) => (isAddon(key) ? 'addons' : { today: 'today', sticky: 'today', timetable: 'timetable', set: 'settings' }[kindOf(key)]);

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

  /** Text somebody wrote on a sticky note while Today was reset on another computer: its card is gone, so it is set aside. */
  function unseenStickies(targets, heads) {
    const page = targets.get('today:layout') || { item: state.items['today:layout'], value: value(state.items['today:layout']?.h) };
    if (!page.value) return;
    const shown = new Set(Object.values(page.value.breakpoints).flatMap((items) => Object.keys(items)));
    const other = heads.find(({ head }) => head.device.id === page.item.b)?.head;
    for (const key of new Set([...activeItems().map(([k]) => k), ...targets.keys()])) {
      if (kindOf(key) !== 'sticky' || shown.has(key.slice(7))) continue;
      const item = targets.get(key)?.item || state.items[key];
      if (!live(item)) continue;
      // Whoever took the card off had not read this: here, or on the computer the page comes from.
      const unread = other ? targets.has('today:layout') && ['after', 'apart'].includes(compare(item.v, other.items[key]?.v || {})) : page.item.b === state.device.id && targets.has(key);
      if (unread) keep({ what: 'sticky note', title: '', text: value(item.h)?.text || '', from: namesOf(heads).get(item.b) || '' });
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
    const settings = mine.some((key) => kindOf(key) === 'set' && !key.startsWith('set:shortcut.') && !isUsual(key, local.read(key, v)) && differs(key));
    const choose = { today: differs('today:layout'), timetable: differs('timetable'), settings, addons: shared };
    const [hereHas, thereHas] = [counts(mine), counts(known)];
    const some = (c) => Object.values(c).some(Boolean);
    if (!(some(hereHas) && some(thereHas)) && !choose.today && !choose.timetable && !choose.settings) return null;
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
      // The history of reviews, documents, Kip's record and a Today page that the copy has none of stay, and stay here.
      if (['log', 'today', 'doc', 'kip'].includes(kindOf(key))) continue;
      const now = local.view();
      if (!['prog', 'exam'].includes(kindOf(key)) && local.read(key, now)) await local.write(key, null, { expected: state.items[key].l, v: now });
      delete state.items[key];
    }
    scannedAt = 0;
  }

  /* ------------------------------------------------------------ writing it here */

  async function apply(targets, { replace = false } = {}) {
    pdfsLeft = DOC_ROUND;
    // Items this computer agreed on but does not show: they were missing, or an old backup was restored.
    for (const [key, item] of activeItems()) {
      if (kindOf(key) === 'doc' && item.m && !item.w && !targets.has(key) && !(await getPdf(pdfOf(key, value(item.h))))) continue;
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
      if (content && kindOf(key) === 'doc') await getPdf(pdfOf(key, content));
      const v = local.view();
      const from = api.changes.cursor();
      try {
        if (!content && kindOf(key) === 'nb') {
          // Something new was put in it here since: then it stays until the next round has seen that.
          for (const n of v.tree().values()) if (n.parentId === key.slice(3)) throw new NotApplied('not empty');
        }
        const { missing } = await local.write(key, content, { expected: mine ? mine.l ?? null : null, v, replace });
        if (missing.includes('*')) { waiting += 1; return false; }
        const here = local.read(key);
        let l = here ? hashOf(here) : null;
        if (l && l !== item.h) store.put(l, here);
        // Touched by the person while it was being written: the next round has to see that as a change.
        if (touchedMeanwhile(key, from) || (key === 'kip:earned' && l !== item.h)) l = 'changed meanwhile';
        state.items[key] = { ...stripped(item), l, ...(missing.length ? { m: missing } : {}) };
        if (stamps.has(key)) stamps.set(key, ''); // the next look reads it again, also when it is changed right back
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
    later = later.filter((w) => w.value && ['deck', 'prog', 'exam', 'nb', 'pg'].includes(kindOf(w.key)));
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
    for (const { key, item } of changes) (state.given ||= {})[key] = stripped(item);
    save();
    let done;
    try {
      done = await addonData.put(id, changes.map(({ item, ...c }) => ({ ...c, mark: markOf(item) })));
    } catch (err) {
      log('could not hand over', id, err.message);
      done = 'later';
    }
    if (done === 'now') await onStorage();
    let applied = tookPlace();
    for (const { key, item } of changes) {
      if (!state.given[key]) continue;
      const now = readHere(key);
      if ((now ? hashOf(now) : null) !== (item.h || null)) continue;
      state.items[key] = { ...stripped(item), l: item.h || null };
      delete state.givesWay?.[key];
      delete state.given[key];
      if (item.h) looked?.keys.set(key, ''); // the next look reads it again, also when it is changed right back
      applied += 1;
    }
    if (applied < changes.length) state.arriving.push(id);
    return applied;
  }

  const markOf = (item) => item.h || 'gone';
  /**
   * What an addon was given is in place, maybe since PolyKit's start, and it may have saved something on top of it by
   * now. That builds on what it was given, so what the other computers did is in there and must not be added again.
   */
  function tookPlace() {
    let n = 0;
    addonData.placed((key, mark) => {
      const item = state.given?.[key];
      if (!item || markOf(item) !== mark) return;
      const mine = state.items[key];
      const v = join(item.v, mine?.v || {});
      const more = compare(item.v, v) === 'same' ? {} : { v: bump(v, state.device.id, next()), b: state.device.id };
      state.items[key] = { ...item, ...more, l: item.h || null };
      delete state.given[key];
      delete state.givesWay?.[key];
      looked?.keys.set(key, '');
      n += 1;
    });
    if (n) {
      state.arriving = (state.arriving || []).filter((id) => Object.keys(state.given).some((key) => addonKey(key).id === id && state.items[key]?.h !== state.given[key].h));
      state.dirty = true;
      save();
    }
    return n;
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

  let pdfsLeft = 0; // bytes this round may still fetch
  /** Whether a document's PDF is here now. One that is not yet is fetched if there is room for it in this round. */
  async function getPdf(name) {
    if (!name || api.documents.hasFile(name)) return true;
    if (pdfsLeft <= 0) return false;
    if (!copy.hasFile(fileName(name)) && !listed) { await copy.files(); listed = true; }
    onProgress({ what: 'get-docs' });
    const bytes = await copy.readFile(fileName(name));
    if (!bytes || !name.startsWith(sha1(bytes))) return false;
    pdfsLeft -= bytes.length;
    await api.documents.addFile(bytes);
    return true;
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
    const refs = [...new Set(items.filter(([key]) => kindOf(key) !== 'doc').flatMap(([, item]) => item.f || []).concat(items.filter(([key]) => kindOf(key) === 'doc').flatMap(([key, item]) => filesOf(key, value(item.h)))))].filter((ref) => !copy.hasFile(fileName(ref)));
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
    for (const [key] of items) if (state.adds?.[key]) for (const [h] of past.told(key)) if (!there.has(h)) contents.set(h, value(h));
    // A version set aside before it was ever sent: the person may want it back from any computer.
    for (const { h } of state.kept) if (h && !there.has(h) && value(h) !== undefined) contents.set(h, value(h));
    if (contents.size) {
      onProgress({ what: 'send', done: 0, total: contents.size });
      await copy.addContents(contents, (name, hashes) => { state.packs[name] = hashes; });
    }
    await writeHead();
    return true;
  }

  async function writeHead() {
    for (const [key, item] of Object.entries(state.items)) if (isAddon(key) && live(item) && !state.givesWay?.[key]) past.note(key, item);
    const nonce = randomId(12);
    state.trying = nonce;
    save();
    const items = Object.fromEntries(Object.entries(state.items).filter(([key]) => !state.givesWay?.[key]).map(([key, item]) => [key, stripped(item)]));
    const told = Object.fromEntries(Object.keys(state.adds || {}).filter((key) => items[key]).map((key) => [key, past.told(key)]).filter(([, list]) => list.length));
    const head = { format: FORMAT, min: 1, version, ...(api.addons.joinData ? { joins: 1 } : {}), off: (state.off || []).filter((part) => !isAddon(part)), ...ownAddons(), ...(state.left ? { left: true } : {}), device: state.device, at: copy.now(), nonce, items, packs: state.packs, old: state.old, kept: state.kept, ...(Object.keys(told).length ? { past: told } : {}), ...(state.answered?.length ? { answered: state.answered.slice(-100) } : {}) };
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

  /**
   * The PDFs of documents, after everything else and so many bytes a round. A full Drive stops only them: highlights
   * and everything else go on. state.pdfs says how it stands: { waiting, large, full }.
   */
  async function sendPdfs(budget = DOC_ROUND) {
    const names = new Set(activeItems().filter(([key, item]) => kindOf(key) === 'doc' && live(item)).map(([key, item]) => pdfOf(key, value(item.h))).filter(Boolean));
    const up = new Set(state.pdfsUp || []);
    const open = [...names].filter((name) => !up.has(name) && api.documents.hasFile(name));
    const stand = { waiting: 0, large: 0, full: false };
    if (open.length) await copy.files();
    let left = budget;
    for (const [i, name] of open.entries()) {
      if (copy.hasFile(fileName(name))) { up.add(name); continue; }
      if (stand.full || left <= 0) { stand.waiting += 1; continue; }
      const bytes = api.documents.readFile(name);
      if (!bytes) continue;
      if (bytes.length > DOC_MAX) { stand.large += 1; continue; }
      onProgress({ what: 'send-docs', done: i + 1, total: open.length });
      try {
        await copy.addFile(fileName(name), Buffer.from(bytes));
        up.add(name);
        left -= bytes.length;
      } catch (err) {
        if (err.code !== 'full') throw err;
        stand.full = true;
        stand.waiting += 1;
      }
    }
    state.pdfsUp = [...up].filter((name) => names.has(name));
    state.pdfs = stand;
    save();
    return stand.waiting > 0 && !stand.full;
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
    for (const { past: told } of [...heads.map((x) => x.head), { past: Object.fromEntries(Object.keys(state.adds || {}).map((key) => [key, past.told(key)])) }]) for (const list of Object.values(told || {})) for (const [h] of list) current.add(h);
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
    past.prune(state.items, heads.map((x) => x.head.items));
    state.kept = state.kept.filter((k) => day - k.day < DELETED_DAYS);
    for (const [key, item] of Object.entries(state.items)) if (item.d && day - item.t > TOMBSTONE_DAYS) delete state.items[key];
    // Something of this computer's is in no pack any more (one was damaged or lost): it goes up again.
    const held = new Set([...packsOf(heads)].filter(([name]) => copy.hasFile(name) && !remove.includes(name)).flatMap(([, hashes]) => hashes));
    const lacking = activeItems().some(([, item]) => live(item) && !held.has(item.h));
    state.cleaned = day;
    await writeHead(); // the new packs are known before the old ones go
    if (lacking) state.dirty = true;
    for (const name of remove) await copy.removeByName(name);
    store.prune(new Set(Object.values(state.items).flatMap((item) => [item.h, item.a?.[0], item.l]).concat(state.kept.map((k) => k.h), past.hashes())));
  }

  /* ------------------------------------------------------------ a round */

  /** This PolyKit can show the files linked to a note, and the last time it could not: what the others said of them goes in place. */
  function linkedNow() {
    const can = !local.lacks('pg:').length;
    if (can && !state.linked) {
      scannedAt = 0;
      for (const [key, item] of activeItems()) if (['pg', 'day'].includes(kindOf(key)) && live(item) && value(item.h)?.materials && !value(item.l)?.materials) item.w = 1;
    }
    state.linked = can;
  }

  /** Takes up what the person switched on or off since the last round. */
  function choose() {
    on = choices(parts());
    const now = [...Object.keys(on).filter((part) => !on[part]), ...on.without.map((id) => `ad:${id}`)];
    // Parts that came with a newer PolyKit Sync, or that PolyKit could not do before, begin like one that was off.
    const known = state.knows || Object.keys(PARTS).filter((part) => !PARTS[part].asks);
    const before = [...new Set([...(state.off || []), ...(state.items && Object.keys(state.items).length ? Object.keys(PARTS).filter((part) => !known.includes(part)) : [])])];
    state.knows = Object.keys(PARTS);
    linkedNow();
    if (same([...now].sort(), [...before].sort())) return;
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
    const heard = on.addons ? await onStorage() : true;
    if (!state.started && !state.answers.combine && heads.list.length) {
      const ask = firstQuestion(heads.list);
      if (ask) throw new Ask('combine', ask);
    }
    if (heads.list.length) state.started = true;
    const like = state.answers.combine?.how === 'replace' && heads.list.length > 0;
    if (like) giveWay(heads.list);
    const seen = like ? { changed: 1 } : await scan();
    if (heard !== false) delete state.crashed;
    const targets = await combine(heads.list);
    if (like) extraAddonData(targets);
    else if (state.answers.combine || state.adopt) adopt(targets, heads.list);
    await takeIn(heads.list, targets);
    settle(targets);
    delete state.adopt;
    delete state.returned;
    let result = { applied: 0, waiting: 0 };
    const wants = Object.keys(state.wants || {});
    if (wants.length) await getFiles(wants);
    if (targets.size || activeItems().some(([, item]) => item.w || item.m)) {
      if (targets.size) state.ack = true;
      if ([...targets.values()].some(({ item }) => item.b === state.device.id && item.v[state.device.id] > (state.sentCount || 0))) state.dirty = true;
      result = await apply(targets, { replace: like });
    }
    if (like) await clear();
    const count = state.count;
    const sent = await send(heads.list);
    if (sent) state.sentCount = count;
    const more = active('doc:') ? await sendPdfs() : false;
    delete state.answers.combine;
    state.started = true;
    await clean(heads);
    state.syncedAt = Date.now();
    state.computers = heads.list.map(({ head }) => ({ id: head.device.id, name: head.device.name, at: head.at, version: head.version || {}, old: head.format < FORMAT, left: Boolean(head.left), addons: Array.isArray(head.addons) ? head.addons : [] }));
    const kept = new Map([...heads.list.flatMap(({ head }) => head.kept || []), ...state.kept].map((k) => [k.id, k]));
    const known = new Set(state.dismissed || []);
    // A question somebody answered on another computer is answered.
    const answered = new Set([...known, ...(state.answered || []), ...heads.list.flatMap(({ head }) => head.answered || [])]);
    state.shown = [...kept.values()].filter((k) => !known.has(k.id)).map(({ ask, ...k }) => (ask && !answered.has(k.id) ? { ...k, ask } : k)).sort((a, b) => b.day - a.day).slice(0, KEPT_MAX);
    save();
    return { ...result, changed: seen.changed, sent, unreadable, more };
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
          out = { applied: (out?.applied || 0) + res.applied, waiting: res.waiting, unreadable: res.unreadable, more: res.more, changed: (out?.changed || 0) + res.changed };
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
    /** The person is happy with the version in use: the other one stays set aside, and nobody asks again. */
    settled(id) {
      state.answered = [...new Set([...(state.answered || []), id])].slice(-300);
      state.shown = (state.shown || []).map(({ ask, ...k }) => (ask && k.id !== id ? { ...k, ask } : k));
      state.dirty = true;
      save();
    },
    dismiss(id) {
      if ((state.shown || []).some((k) => k.id === id && k.ask)) state.answered = [...new Set([...(state.answered || []), id])].slice(-300);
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
      state.returned = true;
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
      if (was) { const h = hashOf(was); store.put(h, was); keepAddon(k.key, { h, at: copy.now() }, state.device.name, { chosen: 1 }); }
      state.dirty = true;
      const done = await addonData.put(addon, [{ key: k.key, value: content, was }]);
      this.dismiss(id);
      return done;
    },
    /** What an addon has too much of to copy, what waits for its update, and what waits for the window to load. */
    addons: () => ({ left: looked?.left || {}, behind: state.behind || {}, arriving: state.arriving || [] }),
    /** Whether an addon saved something since the last round. A quick look at this computer only. */
    unseen() {
      if (!addonData || !on.addons || !looked) return false;
      const now = addonData.look(usesAddon).keys;
      return now.size !== looked.keys.size || [...now].some(([key, stamp]) => looked.keys.get(key) !== stamp);
    },
    pdfs: () => state.pdfs || { waiting: 0, large: 0, full: false },
    /** PolyKit closes in good order. */
    close() { state.open = false; save(); },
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
