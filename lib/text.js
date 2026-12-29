'use strict';

// Combining two edits of the same text, line by line, against the text both started from.

/** Longest common lines of a and b as pairs of indexes (Myers' O(ND) algorithm, so near-equal texts are quick). */
function matches(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  const pairs = [];
  for (let i = 0; i < start; i += 1) pairs.push([i, i]);
  for (const [x, y] of middle(a.slice(start, endA), b.slice(start, endB))) pairs.push([x + start, y + start]);
  for (let i = endA; i < a.length; i += 1) pairs.push([i, endB + (i - endA)]);
  return pairs;
}

const MAX_STEPS = 1000; // past this the two texts have little in common; the rest counts as changed

function middle(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return [];
  const max = Math.min(n + m, MAX_STEPS);
  const v = new Map([[1, 0]]);
  const trace = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? v.get(k + 1) ?? 0 : (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v.set(k, x);
      if (x >= n && y >= m) return walkBack(trace, a, b, d);
    }
  }
  return [];
}

function walkBack(trace, a, b, steps) {
  const pairs = [];
  let x = a.length;
  let y = b.length;
  for (let d = steps; d >= 0; d -= 1) {
    const v = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && (v.get(k - 1) ?? -1) < (v.get(k + 1) ?? -1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : v.get(prevK) ?? 0;
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY && x > 0 && y > 0) {
      x -= 1;
      y -= 1;
      pairs.push([x, y]);
    }
    x = prevX;
    y = prevY;
  }
  return pairs.reverse();
}

const lines = (text) => (text === '' ? [] : text.split('\n'));

/**
 * The parts of a three-way merge: [{ lines }] where one side (or neither) changed, [{ a, b, base }] where both did.
 */
function parts(baseLines, aLines, bLines) {
  const toA = new Map(matches(baseLines, aLines));
  const toB = new Map(matches(baseLines, bLines));
  const out = [];
  let i = 0;
  let ia = 0;
  let ib = 0;
  const push = (from, to, aTo, bTo) => {
    const base = baseLines.slice(from, to);
    const a = aLines.slice(ia, aTo);
    const b = bLines.slice(ib, bTo);
    const eq = (x, y) => x.length === y.length && x.every((line, n) => line === y[n]);
    if (eq(a, b)) { if (a.length) out.push({ lines: a }); }
    else if (eq(a, base)) { if (b.length) out.push({ lines: b }); }
    else if (eq(b, base)) { if (a.length) out.push({ lines: a }); }
    else out.push({ a, b, base });
  };
  while (i < baseLines.length) {
    if (toA.get(i) === ia && toB.get(i) === ib) {
      out.push({ lines: [baseLines[i]] });
      i += 1; ia += 1; ib += 1;
      continue;
    }
    // The next line both sides still have ends this changed part.
    let next = i;
    while (next < baseLines.length && !(toA.has(next) && toB.has(next) && toA.get(next) >= ia && toB.get(next) >= ib)) next += 1;
    const aTo = next < baseLines.length ? toA.get(next) : aLines.length;
    const bTo = next < baseLines.length ? toB.get(next) : bLines.length;
    push(i, next, aTo, bTo);
    i = next; ia = aTo; ib = bTo;
  }
  push(i, i, aLines.length, bLines.length);
  return out;
}

/** { text, clean }: `clean` is false when both changed the same lines; `text` then has a's lines there. */
function merge3(base, a, b) {
  const list = parts(lines(base), lines(a), lines(b));
  return { clean: list.every((p) => p.lines), text: list.flatMap((p) => p.lines || p.a).join('\n') };
}

/** Both sides' lines, never leaving one out: for journal days and sticky notes, which are lists of small things. */
function mergeBoth(base, a, b) {
  const list = parts(lines(base), lines(a), lines(b));
  return list.flatMap((p) => {
    if (p.lines) return p.lines;
    const have = new Set(p.a.map((line) => line.trim()));
    return [...p.a, ...p.b.filter((line) => line.trim() && !have.has(line.trim()))];
  }).join('\n');
}

/** What a and b have in common, as the text both could have started from. */
function common(a, b) {
  const list = lines(a);
  return matches(list, lines(b)).map(([i]) => list[i]).join('\n');
}

module.exports = { merge3, mergeBoth, common, matches };
