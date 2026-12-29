'use strict';

// Which version came after which, without looking at any clock. A version vector counts, for each computer, how many
// changes of that computer it includes: { "<device>": <count> }. One version follows another when it includes all of
// its changes; when neither includes the other, both were changed apart and have to be combined.

/** 'same' | 'after' (a includes b and more) | 'before' | 'apart' */
function compare(a = {}, b = {}) {
  let more = false;
  let less = false;
  for (const device of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[device] || 0;
    const y = b[device] || 0;
    if (x > y) more = true;
    else if (x < y) less = true;
  }
  if (more && less) return 'apart';
  return more ? 'after' : less ? 'before' : 'same';
}

function join(a = {}, b = {}) {
  const out = { ...a };
  for (const [device, count] of Object.entries(b)) out[device] = Math.max(out[device] || 0, count);
  return out;
}

const bump = (vector, device, count) => ({ ...vector, [device]: count });
const total = (vector = {}) => Object.values(vector).reduce((sum, n) => sum + n, 0);

module.exports = { compare, join, bump, total };
