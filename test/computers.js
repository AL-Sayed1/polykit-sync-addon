'use strict';

// Computers to sync between. Each has its own notes, decks, tasks and Today, the way PolyKit keeps them: the real
// stores when PolyKit's source is beside this folder (or POLYKIT_DIR says where), else the addon harness's stand-ins.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDrive } = require('../lib/drive');
const { createCopy } = require('../lib/copy');
const { createStore } = require('../lib/store');
const { createEngine } = require('../lib/engine');
const { createAddonData } = require('../lib/addonData');

const ROOT = process.env.POLYKIT_DIR || path.join(__dirname, '..', '..', 'polykit');
const real = fs.existsSync(path.join(ROOT, 'src/services/content/today.js'));
const src = (file) => require(path.join(ROOT, 'src', file)); // eslint-disable-line global-require

function polykit(dir) {
  const { createAddonContent } = src('main/addonContent');
  const { createSharedData } = src('main/sharedData');
  const { StudyDeckStore } = src('services/studyDeckStore');
  const { createTodoStore } = src('services/todoStore');
  const { NotebookStore } = src('services/notebookStore');
  const { createNotebookCardSync } = src('services/notes/cardSync');
  const { todayStores } = src('services/content/today');
  const study = new StudyDeckStore({ dataDir: dir });
  const tasks = createTodoStore({ dataDir: dir });
  const notebook = new NotebookStore({ dataDir: dir });
  const cardSync = createNotebookCardSync({ notebookStore: notebook, studyDeckStore: study });
  const shared = createSharedData({ store: { getUserDataDir: () => dir } });
  const content = createAddonContent({
    dataDir: dir,
    stores: { study: () => study, tasks: () => tasks, notebook: () => notebook, cardSync: () => cardSync, today: todayStores(dir), timetable: () => shared },
  });
  content.snapshot.beforeWrite = async () => {}; // the daily backup is PolyKit's to test, and slow
  // Addons, the way PolyKit keeps them: put through its own code for arriving data, with a page that is just a map.
  const { createAddonArrivals } = src('main/addonArrivals');
  const { arrive } = src('shared/addonStorage');
  const addons = new Map(); // id -> { version, name, repository, on }
  const page = {}; // localStorage
  const ls = { getItem: (k) => page[k] ?? null, setItem: (k, v) => { page[k] = v; }, removeItem: (k) => { delete page[k]; }, key: (i) => Object.keys(page)[i], get length() { return Object.keys(page).length; } };
  const configFile = path.join(dir, 'config.json');
  const config = () => { try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; } };
  const saveSettings = (id, change) => { const c = config(); c.addons = { ...c.addons, [id]: { ...c.addons?.[id], ...change } }; fs.writeFileSync(configFile, JSON.stringify(c)); };
  const dataFile = (id, rel) => path.join(dir, 'addon-data', id, ...rel.split('/'));
  let how = 'stops'; // what the addons here allow: 'stops' | 'page' (their code is in the window) | 'busy'
  const arrivals = createAddonArrivals({
    dir: path.join(dir, 'addons', '.arriving'),
    fileOf: dataFile,
    settings: { get: (id) => { const { secrets: _s, ...rest } = config().addons?.[id] || {}; return rest; }, set: (id, v) => { const c = config(); c.addons = { ...c.addons, [id]: { ...v, secrets: c.addons?.[id]?.secrets } }; fs.writeFileSync(configFile, JSON.stringify(c)); } },
    sendStorage: (id, values) => { arrive({ [id]: values }, ls); return true; },
  });
  const addonsApi = {
    installed: () => [...addons].map(([id, a]) => ({ id, name: a.name || id, version: a.version, on: a.on !== false, error: '', repository: a.repository ?? 'official' })),
    putData: (id, change) => arrivals.put(id, change, { running: true, onArrive: how === 'busy' ? () => false : null, pause: how === 'stops' ? async (fn) => fn() : null }),
  };
  const storage = () => { const out = {}; for (const [k, v] of Object.entries(page)) { const [, id, key] = /^pk-addon:([^:]+):(.*)$/.exec(k); (out[id] ||= {})[key] = JSON.parse(v); } return out; };
  const has = {
    install: (id, version = '1.0.0', more = {}) => addons.set(id, { ...addons.get(id), version, ...more }),
    remove: (id) => { addons.delete(id); fs.rmSync(path.join(dir, 'addon-data', id), { recursive: true, force: true }); const c = config(); if (c.addons) delete c.addons[id]; fs.writeFileSync(configFile, JSON.stringify(c)); for (const k of Object.keys(page)) if (k.startsWith(`pk-addon:${id}:`)) delete page[k]; },
    write: (id, rel, content) => { fs.mkdirSync(path.dirname(dataFile(id, rel)), { recursive: true }); fs.writeFileSync(dataFile(id, rel), content); },
    read: (id, rel) => { try { return fs.readFileSync(dataFile(id, rel), 'utf8'); } catch { return null; } },
    drop: (id, rel) => fs.rmSync(dataFile(id, rel), { force: true }),
    set: saveSettings,
    settings: (id) => config().addons?.[id] || {},
    keep: (id, key, value) => { if (value === null) delete page[`pk-addon:${id}:${key}`]; else page[`pk-addon:${id}:${key}`] = JSON.stringify(value); },
    kept: (id) => storage()[id] || {},
    are: (next) => { how = next; },
    /** The window loads again: what waited goes in place before any addon runs. */
    reload: () => { for (const id of arrivals.ids()) arrivals.settle(id); arrive(arrivals.takeStorage(), ls); },
    storage,
  };
  const make = (id) => {
    const api = content.apiFor(id, []);
    return { ...api, id, addons: addonsApi, store: { getUserDataDir: () => dir }, study: { decks: () => study.listDecks() }, tasks: { ...api.tasks, list: () => structuredClone(tasks.listTodos()) } };
  };
  // What the person does, through the same stores the app uses.
  const me = {
    study, tasks, notebook, cardSync, shared, today: todayStores(dir)(),
    page: (title, markdown = '', parentId = null) => {
      const n = notebook.createNode({ title, markdown, parentId });
      cardSync.sync(n.id);
      return n.id;
    },
    notebook_: (title, parentId = null) => notebook.createNode({ kind: 'notebook', title, parentId }).id,
    edit: (id, change) => {
      const p = notebook.readPage({ id });
      cardSync.save({ pageId: id, markdown: change(p.markdown), expectedRevision: p.revision });
    },
    write: (date, change) => {
      const p = notebook.readJournal({ date });
      cardSync.save({ pageId: date, markdown: change(p.markdown), expectedRevision: p.revision });
    },
    trash: (id) => {
      const { pageIds } = notebook.context({ id });
      notebook.trashNode({ id });
      cardSync.archiveSubtree(id, pageIds);
    },
    text: (id) => notebook.readPage({ id }).markdown,
    titles: () => notebook.getTree().nodes.map((n) => n.title).sort(),
  };
  return { api: make('polykit-sync'), other: make('some-addon'), me, content, has };
}

/** A computer signed in to `google`. `clock` moves its clock (ms). */
async function computer(google, name, { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-sync-')), token, parts = {} } = {}) {
  const pk = polykit(dir);
  let refresh = token;
  if (!refresh) {
    refresh = `r-${Math.random()}`;
    google.refresh.add(refresh);
  }
  const { createTokens } = require('../lib/oauth');
  const tokens = createTokens(google.client, { load: () => refresh });
  const drive = createDrive({ baseUrl: google.url, tokens, sleep: async () => {} });
  const start = () => createEngine({ api: pk.api, copy: createCopy(drive), store: createStore(path.join(dir, 'addon-data')), deviceName: name, parts: () => parts, addons: () => pk.api.addons.installed(), addonData: createAddonData({ api: pk.api, storage: pk.has.storage }), log: (...a) => { if (process.env.SHOW_LOG) console.log(name, ...a); } });
  const c = { name, dir, parts, ...pk, drive, tokens, engine: start() };
  c.sync = () => c.engine.sync();
  c.restart = () => { c.engine = start(); };
  /** Syncs, giving `answers` ({ combine: true, 'many-deleted': 'delete' }) when asked. */
  c.syncAnswering = async (answers) => {
    for (let i = 0; i < 5; i += 1) {
      try {
        return await c.sync();
      } catch (err) {
        if (err.code !== 'ASK' || !(err.ask.code in answers)) throw err;
        await c.engine.answer(err.ask.code, answers[err.ask.code]);
      }
    }
    throw new Error('kept asking');
  };
  return c;
}

/** Everything a computer holds that syncs, in a form that can be compared between computers. */
function contents(c) {
  const { createLocal } = require('../lib/local');
  const local = createLocal(c.api, { device: () => 'compare', decks: () => ({ ...c.engine.state().decks }) });
  const v = local.view();
  const out = {};
  for (const key of local.keys(v).sort()) {
    if (key.startsWith('log:')) continue;
    const value = local.read(key, v);
    if (key.startsWith('prog:') && !Object.keys(value.cards).length) continue;
    // PolyKit makes these with their first card, so one that is empty may be missing elsewhere.
    if (['deck:journal', 'deck:unfiled'].includes(key) && !Object.keys(value.cards).length) continue;
    // The task of a piece of coursework has one id everywhere. Made on two computers, each keeps the moment it was made there.
    if (key.startsWith('task:todo_cw_')) delete value.createdAt;
    out[key] = value;
  }
  return out;
}

/** Syncs every computer until nobody has anything left to say. */
async function settle(...computers) {
  for (let i = 0; i < 6; i += 1) {
    let moved = 0;
    for (const c of computers) {
      const res = await c.sync();
      moved += (res?.applied || 0) + (res?.changed || 0);
    }
    if (!moved && i) return;
  }
  throw new Error('the computers do not settle');
}

module.exports = { real, computer, contents, settle, ROOT };
