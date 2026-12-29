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
  const make = (id) => {
    const api = content.apiFor(id, []);
    return { ...api, id, study: { decks: () => study.listDecks() }, tasks: { ...api.tasks, list: () => structuredClone(tasks.listTodos()) } };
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
  return { api: make('polykit-sync'), other: make('some-addon'), me, content };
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
  const start = () => createEngine({ api: pk.api, copy: createCopy(drive), store: createStore(path.join(dir, 'addon-data')), deviceName: name, parts: () => parts, log: (...a) => { if (process.env.SHOW_LOG) console.log(name, ...a); } });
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
