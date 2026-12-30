'use strict';

// What PolyKit Sync remembers on this computer, in its own data folder: which version of each item it last agreed on
// with the others (state.json) and what those versions said (values/), so two edits can be compared with what both
// started from, also without internet. No sign-in is kept here.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

function createStore(dir) {
  const stateFile = path.join(dir, 'state.json');
  const valuesDir = path.join(dir, 'values');
  const memo = new Map();
  const file = (hash) => path.join(valuesDir, hash.slice(0, 2), `${hash.slice(2)}.gz`);

  function replace(target, bytes) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        fs.renameSync(tmp, target);
        return;
      } catch (err) {
        // Windows: a virus scanner may hold the file for a moment.
        if (attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) { fs.rmSync(tmp, { force: true }); throw err; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * attempt);
      }
    }
  }

  return {
    load() {
      try {
        const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        return state?.device?.id && state.items && Number.isFinite(state.count) ? state : null;
      } catch {
        return null; // the first time, or damaged: then it starts over by comparing everything, and nothing is removed
      }
    },
    save(state) { replace(stateFile, JSON.stringify(state)); },
    value(hash) {
      if (!hash) return null;
      if (memo.has(hash)) return memo.get(hash);
      try {
        return JSON.parse(zlib.gunzipSync(fs.readFileSync(file(hash))).toString('utf8'));
      } catch {
        return undefined;
      }
    },
    put(hash, value) {
      if (fs.existsSync(file(hash))) return;
      fs.mkdirSync(path.dirname(file(hash)), { recursive: true });
      const tmp = `${file(hash)}.tmp`;
      fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(value)), { mode: 0o600 });
      fs.renameSync(tmp, file(hash));
    },
    /** Forgets every version that is not in `keep`. */
    prune(keep) {
      for (const part of readdir(valuesDir)) {
        for (const name of readdir(path.join(valuesDir, part))) {
          if (!keep.has(part + name.replace(/\.gz(\.tmp)?$/, ''))) fs.rmSync(path.join(valuesDir, part, name), { force: true });
        }
      }
    },
    clear() { fs.rmSync(stateFile, { force: true }); fs.rmSync(valuesDir, { recursive: true, force: true }); },
    memo,
  };
}

function readdir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

module.exports = { createStore };
