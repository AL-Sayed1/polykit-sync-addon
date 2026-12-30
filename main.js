// PolyKit Sync, main module: everything it does happens here (lib/). The window only shows it (app/).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSession } = require('./lib/session');
const { FORMAT } = require('./lib/copy');

const GOOGLE = {
  id: '337755490994-ll6uc1auha9t27bh7ocasfn68fjcgk6e.apps.googleusercontent.com',
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  driveUrl: 'https://www.googleapis.com',
};
/** What PolyKit has to offer for this to work. A later PolyKit that lost one of these gets a sentence, not a crash. */
const NEEDS = ['notes.createAs', 'notes.place', 'notes.restore', 'notes.journalDays', 'decks.createAs', 'cards.createAs', 'tasks.createAs', 'progress.read', 'progress.write', 'today.read', 'today.write', 'timetable.read', 'reviews.append', 'attachments.add', 'changes.since', 'addons.installed', 'addons.putData', 'addons.loadData', 'secrets.get', 'backup.saveAll', 'backup.restoreAll'];

function client(electron) {
  // Google wants desktop apps to send a "client secret" that, as it says itself, is no secret in an app people install.
  // The release build writes it (build/client.js); it is never in this repository.
  let secret = '';
  try {
    ({ secret } = JSON.parse(fs.readFileSync(path.join(__dirname, 'client.json'), 'utf8')));
  } catch {
    // built without one: Settings says so when somebody tries to connect
  }
  const google = { ...GOOGLE, secret };
  // Tests answer for Google from this computer. An installed PolyKit never looks at this.
  const stand = !electron?.app?.isPackaged && process.env.POLYKIT_SYNC_TEST_GOOGLE;
  if (!stand) return google;
  const at = new URL(stand).origin;
  return { id: 'test', secret: 'test', authUrl: `${at}/auth`, tokenUrl: `${at}/token`, revokeUrl: `${at}/revoke`, driveUrl: at };
}

let session = null;
const undo = [];

exports.activate = (api) => {
  const { app, BrowserWindow, shell } = api.electron;
  const missing = NEEDS.filter((path) => typeof path.split('.').reduce((o, k) => o?.[k], api) !== 'function');
  if (missing.length) {
    api.log.error('this PolyKit lacks', missing.join(', '));
    const status = { connected: api.settings.get()?.connected === true, phase: 'broken', message: 'Syncing has stopped: this version of PolyKit Sync doesn’t work with this version of PolyKit. Nothing was lost. Update PolyKit Sync in the Addon Store.' };
    api.ipc.handle('status', () => status);
    return;
  }
  const say = teller(api);
  session = createSession({
    api,
    client: client(api.electron),
    hostname: os.hostname().replace(/\.(?:local|lan|home)$/i, '').slice(0, 60) || 'My computer',
    version: { sync: api.manifest.version, polykit: api.appVersion, format: FORMAT },
    openBrowser: (url) => shell.openExternal(url),
    isFocused: () => Boolean(BrowserWindow.getFocusedWindow?.()),
    ...(process.env.POLYKIT_SYNC_TEST_GOOGLE && !app?.isPackaged ? { times: { ...require('./lib/session').TIMES, settle: 400, poll: 1500, quietPoll: 1500, focus: 0 } } : {}),
    askStorage: () => { if (!BrowserWindow.getAllWindows?.().length) return false; api.emit('storage:ask'); return true; },
    onStatus: (status) => { api.emit('status', status); say(status); },
  });
  const s = session;
  const handlers = {
    status: () => s.status(),
    connect: () => s.connect(),
    cancel: () => s.cancel(),
    disconnect: () => s.disconnect(),
    deleteCopy: () => s.deleteCopy(),
    answer: (code, choice) => s.answer(String(code), choice),
    setPart: (part, on) => s.setPart([part].flat().map(String), on === true),
    setAddon: (id, on) => s.setAddon(String(id), on === true),
    allAddons: () => s.allAddons(),
    useKept: (ids) => s.useKept(ids),
    storage: (all) => { s.gotStorage(all); return { success: true }; },
    sync: () => s.sync(),
    rename: (name) => s.rename(name),
    goBack: () => s.goBack(),
    done: (what) => s.done(String(what)),
    settled: (ids) => s.settled(ids),
    news: (yes) => s.answerNews(yes === true),
    accounts: (list) => { s.gotAccounts(list); return { success: true }; },
    dismiss: (id) => s.dismiss(String(id)),
    offers: () => s.offered(),
    loadData: () => ({ success: api.addons.loadData() }),
    wantedAddons: () => s.wantedAddons(),
    getting: (on) => s.getting(on === true),
    showAddon: (id) => s.showAddon(String(id)),
    hideOffer: (id) => s.hideOffer(String(id)),
  };
  for (const [name, fn] of Object.entries(handlers)) api.ipc.handle(name, fn);

  const own = `addon:${api.id}`;
  const heard = (record) => { if (record?.origin !== own) s.changed(); };
  for (const group of ['notes', 'decks', 'cards', 'tasks', 'reviews', 'progress', 'today', 'timetable']) api[group].onChange(heard);
  // Newer in PolyKit than PolyKit Sync's first version: an older one goes on without them.
  for (const group of ['exams', 'documents', 'stars', 'calendars', 'kip', 'preferences']) api[group]?.onChange?.(heard);
  api.addons.onChange(() => s.changed());
  undo.push(...[api.addons.onUse?.((use) => s.used(use)), api.addons.onWanted?.((id) => s.wanted(id)), api.addons.beforeFirstStart?.((id) => s.wanted(id, { first: true }))].filter((off) => typeof off === 'function'));
  const front = () => s.look();
  app.on?.('browser-window-focus', front);
  undo.push(() => app.removeListener?.('browser-window-focus', front));
  s.start();
};

/** A desktop notification when syncing stopped and only the person can make it go on, once a day at most. */
function teller(api) {
  const WORDS = {
    'signed-out': 'Google signed this computer out. Connect again in Settings.',
    full: 'Your Google Drive is full, so nothing new is synced.',
    'many-deleted': 'A lot was deleted here. Should it be deleted on your other computers too?',
    'copy-gone': 'The copy in your Google Drive was deleted. Nothing in PolyKit changed.',
    update: 'This computer needs the newest PolyKit Sync to go on.',
  };
  return ({ connected, phase, ask }) => {
    const what = phase === 'ask' ? ask?.code : phase;
    if (connected && WORDS[what]) api.notify('PolyKit Sync has stopped', WORDS[what], { category: 'stopped', once: `${what}:${new Date().toISOString().slice(0, 10)}` });
  };
}

exports.deactivate = async () => {
  for (const off of undo.splice(0)) off();
  const s = session;
  session = null;
  await s?.stop();
};
