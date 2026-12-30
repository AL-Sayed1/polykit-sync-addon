'use strict';

// The first time two computers meet, each has been used on its own: the same course notebook, deck or task was made on
// both, under different ids. This plans how they become one. It only looks and decides; the engine writes.
//
//   { items: Map(key -> what it becomes, null when its twin takes its place),
//     doubles: [{ what, title, where }] what looks like the same thing and is not, for the person to look at,
//     progress: Map("prog:<deck>" -> { card: what is known of it here }), kept: [{ what, title, text }] text without a place }
const { sha1, hashOf, same } = require('./util');
const { merge, kindOf, otherWork, workOf } = require('./merge');
const { matches } = require('./text');

const ANCHOR = /[ \t]*\^b-([0-9a-z]{6,12})(?=[ \t]*$)/;
const QUESTION = /(<!--[ \t]*pk:q[ \t]+id=)([^\s>]+)/g;
const NOTE_DECK = /^deck:(?:nb_|journal$|unfiled$)/;
const word = (text) => String(text || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const course = (code) => (word(code) === 'general' ? '' : word(code));
/** Each side says something, and not the same. */
const differ = (a, b) => Boolean(a && b) && !same(a, b);
const otherCourse = (a, b) => differ(course(a.courseCode), course(b.courseCode));
const cardSays = ({ source: _s, ...card }) => hashOf(card);

/**
 * Whether two tasks with one title and one due date are the same one. Anything they say differently (other notes, another
 * time, another piece of coursework, another rhythm) leaves both, and so does one that is done without a date to tell
 * last week's from this week's.
 */
const sameTask = (a, b) => !differ(word(a.notes), word(b.notes)) && !differ(a.dueTime, b.dueTime) && !differ(a.repeat, b.repeat) && !otherWork(a, b)
  && (a.dueDate || workOf(a) || a.completed === b.completed);

/**
 * `mine` and `theirs`: Map(key -> value) of what only this computer has, and what only the copy has. `both`: keys that are the same
 * item on both. `now(key)` and `then(key)` read any item, here and in the copy.
 */
function plan({ mine, theirs, both = new Set(), now = (key) => mine.get(key), then = (key) => theirs.get(key), from = 'this computer' }) {
  const items = new Map();
  const doubles = [];
  const kept = [];
  const progress = new Map(); // "prog:<their deck>" -> { key of their card: what is known here, or null for a card that goes }
  const twinOf = new Map(); // my key -> theirs, also given back

  const cardsOf = (side) => new Map([...side].filter(([key]) => kindOf(key) === 'deck').flatMap(([, d]) => Object.entries(d.cards)));
  const cards = { mine: cardsOf(mine), theirs: cardsOf(theirs) };
  /** The lines of a note, with a question named by what it asks and without the anchors of its cards. */
  const linesOf = (page, side) => page.markdown.split('\n').map((line) => line
    .replace(ANCHOR, '').replace(QUESTION, (_, start, id) => start + (cards[side].has(id) ? cardSays(cards[side].get(id)) : id)).trimEnd());

  const study = (fromDeck, fromKey, toDeck, toKey) => {
    const known = now(`prog:${fromDeck}`)?.cards[fromKey];
    if (!known) return;
    const to = `prog:${toDeck}`;
    if (!progress.has(to)) progress.set(to, {});
    progress.get(to)[toKey] = known;
    if (fromDeck === toDeck && fromKey !== toKey) progress.get(to)[fromKey] = null; // that card goes with its note
  };

  /* notes */

  const inside = (side) => {
    const children = new Map();
    for (const [key, c] of side) {
      if (kindOf(key) !== 'nb' && kindOf(key) !== 'pg') continue;
      const parent = c.parentId || '';
      children.set(parent, [...(children.get(parent) || []), key]);
    }
    return children;
  };
  const [here, there] = [inside(mine), inside(theirs)];
  /** Whose deck the cards of a note are in: that of the outermost notebook around it. */
  const deckOf = (parentId, read) => {
    let id = parentId;
    for (let i = 0; i < 50; i += 1) { const up = id && read(`nb:${id}`)?.parentId; if (!up) break; id = up; }
    return id || 'unfiled';
  };
  /** The cards of my note go along to the deck of its new place, with what is known of them. */
  function cardsMove(key, to) {
    if (kindOf(key) === 'nb') { for (const child of here.get(key.slice(3)) || []) cardsMove(child, to); return; }
    const c = mine.get(key);
    const at = deckOf(c.parentId, now);
    if (at === to) return;
    for (const line of c.markdown.split('\n')) {
      const ids = [ANCHOR.exec(line)?.[1]].filter(Boolean).map((id) => `^b-${id}`).concat([...line.matchAll(QUESTION)].map((q) => q[2]));
      for (const id of ids) study(at, id, to, id);
    }
  }

  /** Mine is all in theirs, or the other way round, or neither. */
  function compareNotes(m, t) {
    const [a, b] = [linesOf(m, 'mine'), linesOf(t, 'theirs')];
    const pairs = matches(a, b);
    const full = (list, side) => { const had = new Set(pairs.map((p) => p[side])); return list.every((line, i) => had.has(i) || !line.trim()); };
    // A question belongs to one note, so a line of mine with one cannot move into theirs.
    const inTheirs = full(a, 0);
    const had = new Set(pairs.map(([i]) => i));
    return { pairs, inTheirs, inMine: full(b, 1) && (inTheirs || a.every((line, i) => had.has(i) || !line.includes('pk:q'))) };
  }

  function pageBecomes(key, twin, { pairs, inTheirs }, parents) {
    const [m, t] = [mine.get(key), theirs.get(twin)];
    const [at, to] = [deckOf(parents[0], now), deckOf(parents[1], then)];
    const [a, b] = [m.markdown.split('\n'), t.markdown.split('\n')];
    for (const [i, j] of pairs) {
      const [x, y] = [ANCHOR.exec(a[i]), ANCHOR.exec(b[j])];
      if (x && y) study(at, `^b-${x[1]}`, to, `^b-${y[1]}`);
      const [p, q] = [a[i], b[j]].map((line) => [...line.matchAll(QUESTION)].map((q1) => q1[2]));
      p.forEach((id, n) => q[n] && study(at, id, to, q[n]));
    }
    const tags = [...new Set([...(t.tags || []), ...(m.tags || [])])].sort();
    if (!inTheirs) {
      // Mine says everything theirs does and more. Lines both have stay theirs, and the others get anchors of their own,
      // because for a moment both notes are here.
      const theirLine = new Map(pairs);
      const own = (line) => line.replace(ANCHOR, (_, id) => {
        const fresh = sha1(`${twin}:${id}`).slice(0, 10);
        study(at, `^b-${id}`, to, `^b-${fresh}`);
        return ` ^b-${fresh}`;
      });
      items.set(twin, { ...t, tags, markdown: a.map((line, i) => (theirLine.has(i) ? b[theirLine.get(i)] : own(line))).join('\n') });
    } else if (!same(tags, t.tags || [])) items.set(twin, { ...t, tags });
    items.set(key, null);
    twinOf.set(key, twin);
  }

  function walk(myParent, theirParent) {
    const free = new Set(there.get(theirParent) || []);
    const children = here.get(myParent) || [];
    const title = (key, side) => word(side.get(key).title);
    const options = (key) => [...free].filter((other) => kindOf(other) === kindOf(key) && title(other, theirs) === title(key, mine) && !otherCourse(theirs.get(other), mine.get(key)));
    const stays = (key, change = {}) => {
      if (myParent !== theirParent) cardsMove(key, deckOf(theirParent, then));
      if (myParent !== theirParent || Object.keys(change).length) items.set(key, { ...mine.get(key), ...change, parentId: theirParent || undefined });
    };
    for (const key of children) {
      const twins = options(key);
      if (kindOf(key) === 'nb') {
        if (!twins.length) { stays(key); continue; }
        // A course notebook made on both. What is inside goes together, and the notebook of mine is empty then.
        const [twin] = twins;
        free.delete(twin);
        twinOf.set(key, twin);
        walk(key.slice(3), twin.slice(3));
        items.set(key, null);
        continue;
      }
      const seen = twins.map((twin) => [twin, compareNotes(mine.get(key), theirs.get(twin))]);
      const match = seen.find(([, c]) => c.inTheirs && c.inMine) || seen.find(([, c]) => c.inTheirs || c.inMine);
      if (match) {
        free.delete(match[0]);
        pageBecomes(key, match[0], match[1], [myParent, theirParent]);
      } else if (twins.length) {
        const where = theirParent ? theirs.get(`nb:${theirParent}`)?.title || '' : '';
        doubles.push({ what: 'note', title: mine.get(key).title, where });
        stays(key, { title: `${mine.get(key).title} (from ${from})`.slice(0, 200) });
      } else stays(key);
    }
  }
  walk('', '');
  for (const key of both) if (kindOf(key) === 'nb') walk(key.slice(3), key.slice(3));

  /* decks */

  function deckBecomes(key, twin) {
    const m = mine.get(key);
    const t = theirs.get(twin) || { ...m, cards: {} };
    const fromNotes = NOTE_DECK.test(twin);
    const says = new Map(Object.entries(t.cards).map(([id, c]) => [cardSays(c), id]));
    const all = { ...t.cards };
    for (const [id, card] of Object.entries(m.cards)) {
      if (card.source?.kind === 'notebook' && fromNotes) continue; // goes along with its note
      let other = says.get(cardSays(card));
      if (!other) { other = `card_${sha1(`${twin}:${id}`).slice(0, 16)}`; const { source: _s, ...own } = card; all[other] = own; }
      study(key.slice(5), id, twin.slice(5), other);
    }
    const tags = [...new Set([...(t.tags || []), ...(m.tags || [])])].sort();
    if (Object.keys(all).length !== Object.keys(t.cards).length || !same(tags, t.tags || [])) items.set(twin, { ...t, tags, cards: all });
    items.set(key, null);
    twinOf.set(key, twin);
  }
  for (const [key, twin] of [...twinOf]) if (kindOf(key) === 'nb' && mine.has(`deck:${key.slice(3)}`)) deckBecomes(`deck:${key.slice(3)}`, `deck:${twin.slice(3)}`);

  const plainDecks = (side) => [...side].filter(([key]) => kindOf(key) === 'deck' && !NOTE_DECK.test(key));
  const freeDecks = new Set(plainDecks(theirs).map(([key]) => key));
  for (const [key, m] of plainDecks(mine)) {
    const own = new Set(Object.values(m.cards).map(cardSays));
    const twins = [...freeDecks].filter((other) => word(theirs.get(other).title) === word(m.title) && !otherCourse(theirs.get(other), m))
      .map((other) => [other, Object.values(theirs.get(other).cards).filter((c) => own.has(cardSays(c))).length]).sort((x, y) => y[1] - x[1]);
    if (!twins.length) continue;
    const [twin, shared] = twins[0];
    // The same name can be chance ("Quiz 1"); the same name and a card in common is the same deck.
    if (!shared) { if (own.size) doubles.push({ what: 'deck', title: m.title, where: m.courseCode && m.courseCode !== 'GENERAL' ? m.courseCode : '' }); continue; }
    freeDecks.delete(twin);
    deckBecomes(key, twin);
  }

  /* tasks */

  const nameNow = (deck) => twinOf.get(`deck:${deck}`)?.slice(5) || (twinOf.get(`nb:${deck}`) || '').slice(3) || deck;
  const freeTasks = new Set([...theirs.keys()].filter((key) => kindOf(key) === 'task'));
  for (const [key, was] of mine) {
    if (kindOf(key) !== 'task') continue;
    const m = { ...was, linkedDecks: (was.linkedDecks || []).map(nameNow) };
    if (was.links) m.links = was.links.map((l) => (l.kind === 'page' ? { ...l, id: twinOf.get(`pg:${l.id}`)?.slice(3) || l.id } : l));
    const alike = [...freeTasks].filter((other) => { const t = theirs.get(other); return word(t.title) === word(m.title) && (t.dueDate || '') === (m.dueDate || '') && !otherCourse(t, m); });
    const twin = alike.find((other) => sameTask(m, theirs.get(other)));
    if (!twin) {
      if (alike.length) doubles.push({ what: 'task', title: m.title, where: m.courseCode || '' });
      if (!same(m, was)) items.set(key, m);
      continue;
    }
    freeTasks.delete(twin);
    const t = theirs.get(twin);
    const stepIds = new Map((t.steps || []).map((s) => [word(s.text), s.id]));
    const steps = (m.steps || []).map((s) => ({ ...s, id: stepIds.get(word(s.text)) || s.id }));
    const done = new Map(steps.map((s) => [s.id, s.done]));
    const both1 = { ...t, steps: (t.steps || []).map((s) => ({ ...s, done: s.done || Boolean(done.get(s.id)) })) };
    const res = merge(twin, null, both1, { ...m, steps: steps.map((s) => ({ ...s, done: s.done || Boolean((t.steps || []).find((x) => x.id === s.id)?.done) })), createdAt: t.createdAt, title: t.title });
    kept.push(...res.kept);
    if (!same(res.value, t)) items.set(twin, res.value);
    items.set(key, null);
    twinOf.set(key, twin);
  }

  return { items, doubles, kept, progress, twinOf };
}

module.exports = { plan };
