'use strict';

// What addons save, copied the same way for every addon, wherever it came from: its data folder, its settings and its
// storage in PolyKit's window. Saved sign-ins are not among them: PolyKit keeps those apart, and they never leave.
//
//   ad:<addon>/f/<path>   a file in the addon's data folder   { text } or { bytes: base64 }
//   ad:<addon>/s/<key>    one of its settings                 { value }
//   ad:<addon>/p/<key>    one value of its page storage       { value }
//
// Reading needs nothing from PolyKit but the files. Writing goes through api.addons.putData, because an addon that
// runs would write what it has in memory over whatever arrives.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { hashOf } = require('./util');

const FILE_MAX = 20 * 1024 * 1024;
const ADDON_MAX = 100 * 1024 * 1024;
const FILES_MAX = 2000;
const KEY_RE = /^ad:([a-z][a-z0-9-]{1,39})\/([fsp])\/([^]+)$/;
const PART = { f: 'files', s: 'settings', p: 'storage' };
const sha1 = (bytes) => createHash('sha1').update(bytes).digest('hex');

const parse = (key) => { const m = KEY_RE.exec(key); return m ? { id: m[1], kind: m[2], name: m[3] } : null; };

/** -1, 0 or 1; "1.2.0-beta" comes before "1.2.0". */
function compareVersions(a, b) {
  const split = (v) => { const [core, pre = ''] = String(v || '0').split('+')[0].split(/-(.*)/s); return [core.split('.').map((n) => Number(n) || 0), pre]; };
  const [[x, p], [y, q]] = [split(a), split(b)];
  for (let i = 0; i < 3; i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
  return p === q ? 0 : !p ? 1 : !q ? -1 : p < q ? -1 : 1;
}

/** `storage()` is the newest look at every addon's page storage: { id: { key: value } }. */
function createAddonData({ api, storage = () => ({}) }) {
  const root = () => api.store.getUserDataDir();
  const folder = (id) => path.join(root(), 'addon-data', id);
  const seen = new Map(); // file -> { stamp, hash }: a file is read again only when it changed

  const installed = () => new Map(api.addons.installed().filter((a) => a.id !== api.id && !a.error).map((a) => [a.id, a]));

  function files(id) {
    const out = [];
    const left = [];
    let total = 0;
    const walk = (rel) => {
      let list;
      try {
        list = fs.readdirSync(path.join(folder(id), rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of list.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const name = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(name);
        else if (e.isFile() && !/\.tmp$/.test(e.name)) {
          const st = fs.statSync(path.join(folder(id), name), { throwIfNoEntry: false });
          if (!st) continue;
          if (st.size > FILE_MAX || total + st.size > ADDON_MAX || out.length >= FILES_MAX) { left.push(name); continue; }
          total += st.size;
          out.push({ name, stamp: `${st.mtimeMs}:${st.size}:${st.ino}` });
        }
      }
    };
    walk('');
    return { files: out, left };
  }

  /** Settings as PolyKit saved them, without the encrypted sign-ins beside them. */
  function settings() {
    let all = {};
    try {
      all = JSON.parse(fs.readFileSync(path.join(root(), 'config.json'), 'utf8')).addons || {};
    } catch (err) {
      return err.code === 'ENOENT' ? {} : null; // not readable now is not empty
    }
    return Object.fromEntries(Object.entries(all).filter(([, v]) => v && typeof v === 'object').map(([id, { secrets: _secrets, ...rest }]) => [id, rest]));
  }

  /** One look at what every addon here holds: key -> a stamp that changes when the content does. */
  function look(uses) {
    const keys = new Map();
    const left = {};
    const config = settings();
    const page = storage();
    const readable = new Set();
    for (const [id] of installed()) {
      if (!uses(id)) continue;
      const found = files(id);
      if (found.left.length) left[id] = found.left;
      for (const f of found.files) keys.set(`ad:${id}/f/${f.name}`, f.stamp);
      for (const [k, v] of Object.entries(config?.[id] || {})) if (v !== undefined && v !== null) keys.set(`ad:${id}/s/${k}`, hashOf({ value: v }));
      for (const [k, v] of Object.entries(page?.[id] || {})) if (v !== undefined && v !== null) keys.set(`ad:${id}/p/${k}`, hashOf({ value: v }));
      if (config && page) readable.add(id);
    }
    return { keys, left, readable, value: (key) => read(key, config, page) };
  }

  function read(key, config = settings(), page = storage()) {
    const { id, kind, name } = parse(key);
    if (kind !== 'f') {
      const value = (kind === 's' ? config : page)?.[id]?.[name];
      return value === undefined || value === null ? null : { value };
    }
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(folder(id), ...name.split('/')));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    seen.set(key, sha1(bytes));
    const text = bytes.toString('utf8');
    return Buffer.from(text, 'utf8').equals(bytes) ? { text } : { bytes: bytes.toString('base64') };
  }

  const bytesOf = (value) => (value ? Buffer.from(value.text !== undefined ? value.text : value.bytes, value.text !== undefined ? 'utf8' : 'base64') : null);

  /** Hands one addon its new data: [{ key, value (null removes it), was: what is here now, mark }]. 'now' | 'later' | 'busy' */
  function put(id, changes) {
    const change = { files: {}, settings: {}, storage: {} };
    for (const { key, value, was, mark } of changes) {
      const { kind, name } = parse(key);
      change[PART[kind]][name] = kind === 'f'
        ? { bytes: bytesOf(value), was: was ? sha1(bytesOf(was)) : null, mark }
        : { value: value ? value.value : null, was: was ? was.value : null, mark };
    }
    return api.addons.putData(id, change);
  }

  /** Tells fn(key, mark) what of it is in place by now. An older PolyKit does not say. */
  function placed(fn) {
    api.addons.placed?.((list) => { for (const { id, part, name, mark } of list) fn(`ad:${id}/${part[0] === 's' && part !== 'settings' ? 'p' : part[0]}/${name}`, mark); });
  }

  return { installed, look, read, put, placed };
}

module.exports = { createAddonData, parse, compareVersions, FILE_MAX };
