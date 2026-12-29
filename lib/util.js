'use strict';

const crypto = require('node:crypto');

/** JSON with sorted keys, so the same content always gives the same text. Undefined values are left out. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v === undefined ? null : v)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');
/** The name of a version: 80 bits of the hash of what it says. */
const hashOf = (value) => sha1(canonical(value)).slice(0, 20);
const same = (a, b) => a === b || canonical(a) === canonical(b);
const randomId = (bytes = 4) => crypto.randomBytes(bytes).toString('hex');
/** Lets PolyKit's window and other work go on between two pieces of a long job. */
let since = 0;
const breathe = () => (performance.now() - since < 8 ? undefined : new Promise((resolve) => { setImmediate(() => { since = performance.now(); resolve(); }); }));

module.exports = { canonical, hashOf, sha1, same, randomId, breathe };
