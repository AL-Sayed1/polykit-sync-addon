'use strict';

// Combining two versions of one item that were changed apart. `a` is the one PolyKit Sync goes with where both changed
// the same thing (the engine picks it the same way on every computer), `b` the other, `base` the version both started
// from, or null when there is none. The same three versions always give the same result, so computers end up alike.
// Nothing is dropped: what `b` said is merged, kept as a copy, or put in `kept` for the person to look at.
const { same, sha1, hashOf } = require('./util');
const { merge3, mergeBoth, common } = require('./text');

/** What this version knows of each kind. Other fields come from a newer PolyKit Sync: they are carried along untouched. */
const FIELDS = {
  nb: ['title', 'parentId', 'order', 'courseCode'],
  pg: ['title', 'parentId', 'order', 'courseCode', 'tags', 'markdown', 'materials'],
  day: ['markdown', 'materials'],
  deck: ['title', 'courseCode', 'tags', 'priority', 'description', 'createdAt', 'cards'],
  prog: ['cards'],
  log: ['entries'],
  task: ['title', 'notes', 'dueDate', 'dueTime', 'courseCode', 'priority', 'isExam', 'completed', 'linkedDecks', 'steps', 'repeat', 'seriesId', 'nextId', 'createdAt', 'planDate', 'reminders', 'links', 'coursework', 'completedAt', 'reminded'],
  today: ['version', 'breakpoints', 'reset'],
  sticky: ['text'],
  widget: ['package'],
  timetable: ['schedule'],
  exam: ['attempts'],
  star: ['pinned'],
  cal: ['kind', 'name', 'color', 'enabled', 'events', 'url'],
  doc: ['name', 'material', 'file', 'page', 'pages', 'openedAt', 'highlights'],
  kip: ['table', 'look'],
  set: ['value', 'both', 'mac', 'other'],
};
const EXAMS_KEPT = 3; // PolyKit keeps so many attempts of a deck
const others = (fields, ...objects) => [...new Set(objects.flatMap((o) => Object.keys(o || {})))].filter((f) => !fields.includes(f)).map((f) => [f]);

/**
 * Whether a Today page is PolyKit's own arrangement, as it is after a reset. `reset` is the hash of the cards it was said
 * of: an older PolyKit Sync carries it along when somebody arranges the page there, and then it no longer counts.
 */
const isReset = (page) => Boolean(page?.reset) && page.reset === hashOf(page.breakpoints);

const isMap = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** One value both have: the side that changed it, or a's; `lost(b's)` when both did. */
function pick(base, a, b, lost = null) {
  if (same(a, b)) return a;
  if (base !== undefined && same(a, base)) return b;
  if (base !== undefined && same(b, base)) return a;
  lost?.(b);
  return a;
}

/** Fields that only make sense together are picked together. `groups`: [[field, …], …] */
function pickFields(base, a, b, groups, lost) {
  const out = {};
  for (const group of groups) {
    const of = (v) => (v ? Object.fromEntries(group.filter((f) => v[f] !== undefined).map((f) => [f, v[f]])) : undefined);
    Object.assign(out, pick(base ? of(base) : undefined, of(a), of(b), lost && ((value) => lost(group, value))));
  }
  return out;
}

/** `a` with those groups picked: a field the picked side took away is gone. */
function withPicked(base, a, b, groups, lost) {
  const rest = Object.fromEntries(Object.entries(a).filter(([f]) => !groups.some((group) => group.includes(f))));
  return { ...rest, ...pickFields(base, a, b, groups, lost) };
}

/** Things by id: added on either side stay, removed on one side go unless the other changed them. */
function mergeMap(base, a = {}, b = {}, mergeItem) {
  const out = {};
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const [o, x, y] = [base?.[id], a[id], b[id]];
    if (x !== undefined && y !== undefined) out[id] = same(x, y) ? x : o !== undefined && same(x, o) ? y : o !== undefined && same(y, o) ? x : mergeItem(o ?? null, x, y, id);
    else {
      const only = x !== undefined ? x : y;
      if (o === undefined || !same(only, o)) out[id] = only;
    }
  }
  return out;
}

function mergeSet(base, a = [], b = []) {
  const had = new Set(base || []);
  const out = a.filter((v) => b.includes(v) || !had.has(v));
  return [...out, ...b.filter((v) => !a.includes(v) && !had.has(v))];
}

/** Card lines keep their study history by the anchor at their end; a copy of a note needs anchors of its own. */
function withOwnAnchors(markdown, seed) {
  return markdown.split('\n')
    .filter((line) => !/^\s*<!--[ \t]*pk:q[ \t]+id=/.test(line))
    .map((line) => line.replace(/\^b-([0-9a-z]{6,12})(?=\s*$)/, (_, id) => `^b-${sha1(seed + id).slice(0, 10)}`))
    .join('\n');
}

const plain = (text) => String(text || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const workOf = (t) => (t.coursework ? `${t.coursework.provider}:${t.coursework.kind}:${t.coursework.id}` : '');
/** Which school it is at, or '' when its addon does not say: an account is written as "<school>.<person>". */
const schoolOf = (t) => String(t.coursework?.account || '').split('.')[0];
/** Two schools number their coursework alike. Where a school is not known, another name and another date tell them apart. */
const otherWork = (a, b) => Boolean(a.coursework && b.coursework) && (workOf(a) !== workOf(b) || (schoolOf(a) && schoolOf(b) && schoolOf(a) !== schoolOf(b)) || (plain(a.coursework.title) !== plain(b.coursework.title) && a.coursework.due !== b.coursework.due));
const linkKey = (l) => (l.kind === 'page' ? `page:${l.id}` : l.kind === 'web' ? `web:${l.url}` : l.kind === 'remote' ? `remote:${l.provider}:${l.fileurl}` : `${l.kind}:${l.ref}`);
const reminderKey = (r) => (r.at ? r.at : `${r.daysBefore} ${r.time}`);

/** The note as `b` left it, beside the merged one. The id comes from what it says, so every computer makes the same copy. */
function copyOfPage(key, value, from) {
  const id = `pg_${sha1(`copy:${key}:${value.markdown}`).slice(0, 16)}`;
  return {
    key: `pg:${id}`,
    value: { ...value, title: `${value.title} (from ${from})`.slice(0, 200), order: `${value.order || 'V'}V`, markdown: withOwnAnchors(value.markdown, id) },
  };
}

const CARD_ALONE = [['prompt', 'promptHtml'], ['explanation'], ['promptImage', 'promptImageAlt'], ['answerImage', 'answerImageAlt'], ['weight']];
const cardText = (card) => [card.prompt, card.answerText, card.explanation].filter(Boolean).join('\n');

function mergeCard(base, a, b, keep) {
  const alone = new Set(CARD_ALONE.flat());
  // What the answer is made of (options, right ones, blanks, zones, …) is one thing.
  const rest = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => !alone.has(f));
  let lost = false;
  const out = pickFields(base, a, b, [...CARD_ALONE, rest], () => { lost = true; });
  if (lost) keep('card', b.prompt, cardText(b));
  return out;
}

const count = (n) => (Number.isFinite(n) ? n : 0);
/** Both studied the card apart: the later review says where it is now, and the counts add up. */
function mergeProgress(base, a, b) {
  const last = (p) => p.fsrs?.last_review || '';
  const [later, other] = last(b) > last(a) || (last(a) === last(b) && count(b.fsrs?.reps) > count(a.fsrs?.reps)) ? [b, a] : [a, b];
  const add = (f) => (base ? Math.max(0, count(a.stats?.[f]) + count(b.stats?.[f]) - count(base.stats?.[f])) : Math.max(count(a.stats?.[f]), count(b.stats?.[f])));
  const at = [a, b].map((p) => p.stats?.lastReviewedAt || '').sort().pop() || null;
  return { ...later, fsrs: later.fsrs ?? other.fsrs ?? null, stats: { ...later.stats, reviews: add('reviews'), easyCount: add('easyCount'), lastReviewedAt: at } };
}

/** The files linked to a note, by what they are. */
const materialKey = (m) => (m.kind === 'remote' ? `remote:${m.provider}:${m.fileurl}` : `attachment:${m.ref}`);
function mergeMaterials(base, a, b) {
  const map = (list) => Object.fromEntries((list || []).map((m) => [materialKey(m), m]));
  const all = mergeMap(base && map(base.materials), map(a.materials), map(b.materials), (_o, x) => x);
  return [...new Set([...(a.materials || []), ...(b.materials || [])].map(materialKey))].filter((k) => all[k]).map((k) => all[k]).slice(0, 50);
}
const withMaterials = (value, base, a, b) => {
  const { materials: _m, ...rest } = value;
  const list = mergeMaterials(base, a, b);
  return list.length ? { ...rest, materials: list } : rest;
};

/** Without what says nothing, so two tables that count the same are the same. */
function tidyTable(value) {
  if (Array.isArray(value)) return [...new Set(value)].sort();
  if (!isMap(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, tidyTable(v)])
    .filter(([, v]) => v !== undefined && v !== null && v !== 0 && (typeof v !== 'object' || Object.keys(v).length)).sort(([x], [y]) => (x < y ? -1 : 1)));
}
/** What Kip earned on two computers (PolyKit's shared/kipXp.js, joinTables): the higher number of each, and all names of both. */
function joinTables(a, b) {
  if (a === undefined || a === null) return tidyTable(b);
  if (b === undefined || b === null) return tidyTable(a);
  if (Array.isArray(a) && Array.isArray(b)) return tidyTable([...a, ...b]);
  if (typeof a === 'number' && typeof b === 'number') return Math.max(a, b);
  if (typeof a === 'string' && typeof b === 'string') return a < b ? a : b;
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b)) return tidyTable(a);
  return tidyTable(Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, joinTables(a[k], b[k])])));
}
const union = (x, y) => (Array.isArray(x) || Array.isArray(y) ? [...new Set([...(x || []), ...(y || [])])].sort() : { ...y, ...x });
/** How Kip looks: what one side changed counts, and where both did, what was picked last. What he has seen stays seen. */
function mergeLook(base, a, b) {
  const [last, other] = String(b.at || '') > String(a.at || '') ? [b, a] : [a, b];
  const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => !['at', 'secrets', 'seen', 'away', 'art'].includes(f)).map((f) => [f]);
  const look = pickFields(base, last, other, [...fields, ['away', 'art']]);
  for (const f of ['secrets', 'seen']) if (a[f] || b[f]) look[f] = union(a[f], b[f]);
  if (last.at) look.at = last.at;
  return look;
}

const MERGERS = {
  nb(base, a, b, { keep }) {
    return { value: withPicked(base, a, b, [['title'], ['parentId'], ['order'], ['courseCode']], (group, v) => { if (group[0] === 'title') keep('notebook', a.title, v.title); }) };
  },

  pg(base, a, b, { key, from, keep }) {
    const value = withPicked(base, a, b, [['title'], ['parentId'], ['order'], ['courseCode']], (group, v) => { if (group[0] === 'title') keep('note', a.title, v.title); });
    value.tags = mergeSet(base?.tags, a.tags, b.tags);
    const text = merge3(base ? base.markdown : common(a.markdown, b.markdown), a.markdown, b.markdown);
    value.markdown = text.text;
    return { value: withMaterials(value, base, a, b), extra: text.clean ? [] : [copyOfPage(key, b, from)] };
  },

  day(base, a, b) {
    return { value: withMaterials({ ...a, markdown: mergeBoth(base ? base.markdown : common(a.markdown, b.markdown), a.markdown, b.markdown) }, base, a, b) };
  },

  deck(base, a, b, { keep }) {
    const value = withPicked(base, a, b, [['title'], ['courseCode'], ['priority'], ['description']], (group, v) => { if (['title', 'description'].includes(group[0]) && v[group[0]]) keep('deck', a.title, v[group[0]]); });
    value.tags = mergeSet(base?.tags, a.tags, b.tags);
    value.cards = mergeMap(base?.cards, a.cards, b.cards, (o, x, y) => mergeCard(o, x, y, keep));
    return { value };
  },

  prog(base, a, b) {
    return { value: { ...a, cards: mergeMap(base?.cards, a.cards, b.cards, mergeProgress) } };
  },

  task(base, a, b, { key, keep }) {
    if (!base && otherWork(a, b)) {
      const { coursework, ...own } = b;
      return { value: a, extra: [{ key: `task:todo_${sha1(`copy:${key}:${coursework.title}:${coursework.due}`).slice(0, 12)}`, value: own }] };
    }
    // Both made it on their own: what only one of them says counts.
    const said = (f, empty) => { if (!base && (a[f] || empty) === empty && b[f] && b[f] !== empty) a = { ...a, [f]: b[f] }; };
    for (const f of ['notes', 'courseCode', 'planDate', 'coursework']) said(f, '');
    said('priority', 'normal');
    said('isExam', false);
    if (!base && a.dueDate === b.dueDate) said('dueTime', '');
    // Both heard from the course since, as the same person: the one that heard last knows what it says now, and what it did because of that
    // (another name or date, done, or open again) goes along. A tick by hand still counts, as long as they heard the same.
    const heard = (t) => t.coursework?.asOf || 0;
    const both = a.coursework && b.coursework && a.coursework.account === b.coursework.account && !same(a.coursework, b.coursework) && !(base && (same(a.coursework, base.coursework) || same(b.coursework, base.coursework)));
    const [last, before] = both && heard(b) > heard(a) ? [b, a] : [a, b];
    const news = both && last.coursework.status !== before.coursework.status;
    const named = both && a.title === a.coursework.title && b.title === b.coursework.title;
    if (named) { a = { ...a, title: last.title }; b = { ...b, title: last.title }; }
    const DONE = ['completed', 'completedAt', 'repeat', 'seriesId', 'nextId'];
    const [first, second] = b.completed && !a.completed ? [b, a] : [a, b]; // done on one computer is done
    const value = withPicked(base, a, b, [['title'], ['notes'], ['courseCode'], ['priority'], ['isExam'], ['planDate']], (group, v) => {
      if (['title', 'notes'].includes(group[0]) && v[group[0]]) keep('task', a.title, v[group[0]]);
    });
    for (const f of ['coursework', 'dueDate', 'dueTime', ...DONE]) delete value[f];
    Object.assign(value, pickFields(base, last, before, [['coursework'], ['dueDate', 'dueTime']]), news ? pickFields(null, last, before, [DONE]) : pickFields(base, first, second, [DONE]));
    // A reminder one computer gave is given.
    const reminded = [a.reminded, b.reminded].filter(Boolean).sort().pop();
    if (reminded) value.reminded = reminded;
    value.linkedDecks = mergeSet(base?.linkedDecks, a.linkedDecks, b.linkedDecks);
    const byId = (steps) => Object.fromEntries((steps || []).map((s) => [s.id, s]));
    const steps = mergeMap(base && byId(base.steps), byId(a.steps), byId(b.steps), (o, x, y) => pickFields(o, x, y, others([], x, y)));
    const order = [...new Set([...(a.steps || []), ...(b.steps || [])].map((s) => s.id))];
    value.steps = order.filter((id) => steps[id]).map((id) => steps[id]);
    if (value.repeat && !value.dueDate) delete value.repeat;
    // PolyKit takes so many of each; one more is told about instead of lost.
    for (const [f, keyOf, most, says] of [['reminders', reminderKey, 5, (r) => `Reminder: ${reminderKey(r)}`], ['links', linkKey, 20, (l) => l.title || l.name || l.url || '']]) {
      const map = (list) => Object.fromEntries((list || []).map((x) => [keyOf(x), x]));
      const all = mergeMap(base && map(base[f]), map(a[f]), map(b[f]), (_o, x) => x);
      const list = [...new Set([...(a[f] || []), ...(b[f] || [])].map(keyOf))].filter((k) => all[k]).map((k) => all[k]);
      for (const x of list.slice(most)) keep('task', a.title, says(x));
      if (list.length) value[f] = list.slice(0, most); else delete value[f];
    }
    return { value };
  },

  sticky(base, a, b, { keep }) {
    const text = mergeBoth(base ? base.text : common(a.text, b.text), a.text, b.text);
    if (Buffer.byteLength(text) <= 20 * 1024) return { value: { ...a, text } };
    keep('sticky note', '', b.text);
    return { value: a };
  },

  widget(base, a, b, { key }) {
    // Two different programs: both stay, the second one under a name of its own.
    const id = key.slice('widget:'.length);
    return { value: a, extra: [{ key: `widget:${id.slice(0, 40)}-${sha1(b.package.html || '').slice(0, 6)}`, value: b }] };
  },

  today(base, a, b, { later }) {
    // Going back to PolyKit's own page is about the whole page: it is not put together card by card with a page that
    // somebody arranged meanwhile. What was done last stays, and the reset where nobody knows.
    if (isReset(a) !== isReset(b)) {
      const [reset, arranged] = isReset(a) ? [a, b] : [b, a];
      return { value: later && later === arranged ? arranged : reset };
    }
    const breakpoints = {};
    for (const bp of new Set([...Object.keys(a.breakpoints), ...Object.keys(b.breakpoints)])) {
      breakpoints[bp] = mergeMap(base?.breakpoints?.[bp], a.breakpoints[bp], b.breakpoints[bp], (o, x, y) => pickFields(o, x, y, [['x', 'y', 'w', 'h'], ...others(['x', 'y', 'w', 'h'], x, y)]));
    }
    const { reset: _reset, ...rest } = a;
    const h = hashOf(breakpoints);
    return { value: { ...rest, breakpoints, ...([a.reset, b.reset].includes(h) ? { reset: h } : {}) } };
  },

  exam(base, a, b) {
    // One attempt never changes; PolyKit lets go of all but the newest ones.
    const all = Object.entries({ ...b.attempts, ...a.attempts }).sort(([i, x], [j, y]) => (x.submittedAt === y.submittedAt ? (i < j ? -1 : 1) : x.submittedAt < y.submittedAt ? 1 : -1));
    return { value: { ...a, attempts: Object.fromEntries(all.slice(0, EXAMS_KEPT)) } };
  },

  star: (base, a) => ({ value: a }),

  cal(base, a, b, { key }) {
    if (!base && (a.kind !== b.kind || (a.kind === 'feed' && a.url !== b.url))) {
      // The first calendar of an older PolyKit has one id everywhere, whatever it is.
      const id = `${b.kind === 'feed' ? 'sub' : 'ics'}_${sha1(`copy:${key}:${b.url || b.name}`).slice(0, 12)}`;
      return { value: a, extra: [{ key: `cal:${id}`, value: b }] };
    }
    return { value: withPicked(base, a, b, [['name'], ['color'], ['enabled'], ['events'], ['url']]) };
  },

  doc(base, a, b) {
    const last = String(b.openedAt || '') > String(a.openedAt || '') ? b : a;
    const map = (v) => Object.fromEntries((v?.highlights || []).map((h) => [h.id, h]));
    const marks = mergeMap(base && map(base), map(a), map(b), (o, x, y) => pickFields(o, x, y, [['color'], ['note'], ...others(['color', 'note'], x, y)]));
    const order = [...new Set([...a.highlights, ...b.highlights].map((h) => h.id))];
    const value = withPicked(base, a, b, [['name'], ['material'], ['file', 'pages']]);
    return { value: { ...value, page: last.page, ...(last.openedAt ? { openedAt: last.openedAt } : {}), highlights: order.filter((id) => marks[id]).map((id) => marks[id]) } };
  },

  kip(base, a, b) {
    if (a.table || b.table) return { value: { ...a, table: joinTables(a.table, b.table) } };
    return { value: { ...a, look: mergeLook(base?.look, a.look || {}, b.look || {}) } };
  },

  /** One of PolyKit's settings: the side that changed it. A shortcut may be another one on Mac and elsewhere. */
  set(base, a, b, { key }) {
    if (!key.startsWith('set:shortcut.')) return { value: 'value' in a || 'value' in b ? { ...a, value: pick(base ? base.value ?? null : undefined, a.value ?? null, b.value ?? null) } : a };
    return { value: withPicked(base, a, b, [['both'], ['mac'], ['other']]) };
  },

  timetable(base, a, b, { keep }) {
    if (!base || !a.schedule || !b.schedule) {
      const value = pick(base?.schedule, a.schedule, b.schedule, (lost) => { if (lost) keep('timetable', '', timetableText(lost)); });
      return { value: { ...a, schedule: value } };
    }
    const byId = (s) => Object.fromEntries((s?.courses || []).map((c) => [c.id, c]));
    const courses = mergeMap(byId(base.schedule), byId(a.schedule), byId(b.schedule), (o, x, y) => pick(o ?? undefined, x, y, (lost) => keep('timetable', x.title || '', timetableText({ courses: [lost] }))));
    const fields = [...new Set([...Object.keys(a.schedule), ...Object.keys(b.schedule)])].filter((f) => f !== 'courses').map((f) => [f]);
    const order = [...new Set([...a.schedule.courses, ...b.schedule.courses].map((c) => c.id))];
    return { value: { ...a, schedule: { ...pickFields(base.schedule || {}, a.schedule, b.schedule, fields), courses: order.filter((id) => courses[id]).map((id) => courses[id]) } } };
  },
};

function timetableText(schedule) {
  return (schedule?.courses || []).map((c) => [
    [c.subject, c.courseNumber].filter(Boolean).join(' '), c.title,
    ...(c.meetings || []).map((m) => `${(m.days || []).join(' ')} ${m.beginTime}-${m.endTime} ${m.room || ''}`.trim()),
  ].filter(Boolean).join(' · ')).join('\n');
}

const kindOf = (key) => {
  const at = key.indexOf(':');
  return at < 0 ? key : key.slice(0, at);
};

/**
 * { value, extra: [{ key, value }], kept: [{ what, title, text }] }. `value` null is a deletion.
 * An edit beats a deletion, so nobody's work goes because it was removed elsewhere before it was seen.
 * `later` is the one of the two that was made last, where that is known.
 */
function merge(key, base, a, b, { from = 'another computer', later = null } = {}) {
  const kind = kindOf(key);
  const kept = [];
  const keep = (what, title, text) => { if (String(text || '').trim()) kept.push({ what, title: String(title || ''), text: String(text) }); };
  if (a === null || b === null) {
    const edited = a ?? b;
    // A sticky note's card is gone from Today, so its text would come back where nobody sees it.
    if (kind === 'sticky' && edited) {
      if (!same(edited, base)) keep('sticky note', '', edited.text);
      return { value: null, extra: [], kept };
    }
    return { value: edited, extra: [], kept };
  }
  if (same(a, b)) return { value: a, extra: [], kept };
  const run = MERGERS[kind];
  if (!run) return { value: a, extra: [], kept };
  const { value, extra = [] } = run(base, a, b, { key, from, keep, later });
  const unknown = others(FIELDS[kind], a, b);
  for (const [field] of unknown) delete value[field];
  return { value: { ...value, ...pickFields(base, a, b, unknown) }, extra, kept };
}

module.exports = { merge, isReset, joinTables, mergeMap, otherWork, workOf, kindOf, withOwnAnchors, isMap, FIELDS };
