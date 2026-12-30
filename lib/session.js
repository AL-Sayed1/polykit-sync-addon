'use strict';

// PolyKit Sync as the person sees it: connected or not, when it syncs, and what it says about it. One round at a time;
// a round starts a few seconds after the last change here, when a PolyKit window comes to the front, and every few
// minutes for what the other computers did.
const { signIn, createTokens, revoke } = require('./oauth');
const { createDrive } = require('./drive');
const { createCopy } = require('./copy');
const { createStore } = require('./store');
const { createEngine } = require('./engine');
const { createAddonData } = require('./addonData');
const { choices, able, has, PARTS } = require('./parts');

const TIMES = { settle: 10000, most: 60000, poll: 2 * 60000, quietPoll: 10 * 60000, closed: 700, more: 2000, focus: 20000, retry: [30000, 60000, 2 * 60000, 5 * 60000, 10 * 60000], leave: 8000 };
/** What the person reads. `sign`: only signing in again helps. */
const TROUBLE = {
  offline: 'PolyKit can’t reach Google Drive right now. Your work is safe here and syncs once it can.',
  busy: 'Google Drive is busy. PolyKit tries again in a few minutes.',
  'signed-out': 'Google signed this computer out. Connect again to go on syncing.',
  full: 'Your Google Drive is full. Free some space and syncing goes on by itself.',
  setup: 'This copy of PolyKit Sync can’t sign in to Google. Get it again from the Addon Store.',
  error: 'Something went wrong while syncing. Nothing was lost, and PolyKit tries again in a few minutes.',
};
const BACK_MS = 30 * 24 * 60 * 60 * 1000;
const KIND = { denied: 'signed-out', gone: 'busy', refused: 'error' };

function createSession({ api, client, openBrowser, hostname, version, onStatus = () => {}, isFocused = () => true, askStorage = () => false, times = TIMES, fetchImpl }) {
  const settings = () => api.settings.get() || {};
  const set = (patch) => api.settings.set({ ...settings(), ...patch });
  const connected = () => settings().connected === true;
  /* What syncs here: the person's choices, as far as this PolyKit can do them. Somebody who has been connected since
     before a part existed starts with it off, and reads about it first (`news`). */
  const can = () => able(api);
  const agreed = () => (Array.isArray(settings().agreed) ? settings().agreed : []);
  const parts = () => choices(settings().parts, { agreed: connected() ? agreed() : true, can: can() });
  const news = () => (connected() ? can().filter((part) => PARTS[part].asks && PARTS[part].on && !agreed().includes(part) && typeof settings().parts?.[part] !== 'boolean') : []);
  /** Whether what one addon saved syncs here. */
  const uses = (id) => connected() && parts().addons && !parts().without.includes(id) && id !== api.id;
  const log = (...a) => api.log.info(...a);

  let phase = ''; // '' | connecting | syncing | leaving | deleting | ok | ask | offline | busy | signed-out | full | setup | error
  let ask = null;
  let progress = null;
  let last = null; // what the last whole round found
  let life = 0; // goes up when the person disconnects: what is still running then no longer counts
  let running = null;
  let again = null; // a round that is wanted once the running one is over: in so many ms
  let urgent = false; // the round that is planned does not wait for a quiet moment
  let fails = 0;
  let timer = null;
  let firstChange = 0;
  let endedAt = 0;
  let fresh = false; // the person has just connected, so a new copy may be started without asking
  let waitingFor = null; // AbortController of a sign-in
  let stopped = false;

  /* What addons keep in PolyKit's window (api.storage) is only readable there. The window sends a look at it when asked,
     and the last one is kept for when no window is open. */
  let storage = api.data.readJson('storage.json', null);
  let heard = [];
  function gotStorage(all) {
    const before = JSON.stringify(storage);
    storage = all && typeof all === 'object' ? all : {};
    if (JSON.stringify(storage) !== before) {
      api.data.writeJson('storage.json', storage);
      if (!heard.length) changed();
    }
    for (const done of heard.splice(0)) done(true);
  }
  /* Who is signed in where is only known in the window too. Never more than an account's name in Settings. */
  let accounts = api.data.readJson('accounts.json', []);
  function gotAccounts(list) {
    const next = (Array.isArray(list) ? list : []).filter((a) => a?.key && a.addonId && a.id).map((a) => ({ key: String(a.key), addonId: String(a.addonId), id: String(a.id).slice(0, 80), label: String(a.label || a.id).slice(0, 80), connected: a.connected === true }));
    if (JSON.stringify(next) === JSON.stringify(accounts)) return;
    accounts = next;
    api.data.writeJson('accounts.json', accounts);
    tell();
    changed();
  }
  const freshStorage = () => new Promise((resolve) => {
    if (!askStorage()) return resolve(false);
    heard.push(resolve);
    setTimeout(() => resolve(false), 1500).unref?.();
    return undefined;
  });

  const tokens = createTokens(client, { load: () => api.secrets.get('refresh'), redact: (t) => t && api.log.redact(t), fetchImpl });
  const drive = createDrive({ baseUrl: client.driveUrl, tokens, fetchImpl });
  const copy = createCopy(drive);
  const engine = createEngine({
    api,
    copy,
    store: createStore(api.dataDir),
    deviceName: hostname,
    parts,
    addons: () => api.addons.installed().filter((a) => a.id !== api.id),
    accounts: () => accounts,
    addonData: createAddonData({ api, storage: () => storage || {} }),
    onStorage: freshStorage,
    version,
    log,
    retired: () => api.secrets.get('retired'),
    onRetired: () => api.secrets.set('retired', ''),
    onProgress: (p) => { progress = p; tell(); },
  });

  function status() {
    const state = engine.state();
    const on = connected();
    const list = addonList();
    return {
      connected: on,
      phase: phase || (on ? 'ok' : ''),
      message: TROUBLE[phase] || '',
      ask: on ? ask : null,
      progress: phase === 'syncing' ? progress : null,
      syncedAt: on ? state.syncedAt || 0 : 0,
      account: on ? settings().account || '' : '',
      name: state.device.name,
      parts: parts(),
      can: can(),
      joins: has(api, 'addons.joinData'), // a PolyKit from before that cannot join what two computers saved
      news: news(),
      computers: on ? (state.computers || []).filter((c) => !c.left).map(({ id, name, at }) => ({ id, name, at })) : [],
      kept: on ? (state.shown || []).map(({ h: _h, ...k }) => k) : [],
      unsent: on && Boolean(firstChange || again !== null || state.dirty),
      pdfs: on ? engine.pdfs() : null,
      waiting: on ? (last?.unreadable || 0) + (last?.waiting || 0) : 0,
      unreadable: on ? last?.unreadable || 0 : 0,
      newerThings: on && (state.unknown || []).length > 0,
      offers: on ? offers().length : 0,
      doubles: on ? state.doubles || [] : [],
      back: on && backNow() ? { from: settings().back.from } : null,
      signIns: on ? signIns() : [],
      addons: list,
    };
  }

  /** Every addon here with its own switch, and what is worth knowing about it. */
  function addonList() {
    const { without } = parts();
    const { left, behind, arriving } = engine.addons();
    return api.addons.installed().filter((a) => a.id !== api.id).map((a) => ({
      id: a.id,
      name: a.name,
      on: !without.includes(a.id),
      open: Boolean(api.addons.inUse?.(a.id)),
      left: (left[a.id] || []).length,
      needs: behind[a.id] || '',
      arriving: arriving.includes(a.id),
    })).sort((a, b) => a.name.localeCompare(b.name));
  }

  let toldAt = 0;
  let telling = null;
  /** At most a few times a second, and always once at the end. */
  function tell() {
    if (telling) return;
    telling = setTimeout(() => { telling = null; toldAt = Date.now(); onStatus(status()); }, Math.max(0, 150 - (Date.now() - toldAt)));
    telling.unref?.();
  }
  const show = (next, more = {}) => {
    phase = next;
    if ('ask' in more) ask = more.ask;
    if (next !== 'syncing') progress = null;
    tell();
  };

  /* ------------------------------------------------------------ when */

  function plan(ms, { now = false } = {}) {
    clearTimeout(timer);
    urgent = now;
    if (stopped || !connected() || phase === 'signed-out' || phase === 'setup') return;
    timer = setTimeout(() => { timer = null; sync(); }, ms);
    timer.unref?.();
  }
  /** Something changed here: soon, once it has been quiet for a moment, and at the latest after a minute. */
  function changed() {
    if (!connected() || phase === 'signed-out') return;
    if (running) { again = Math.min(again ?? Infinity, times.settle); return; }
    firstChange ||= Date.now();
    if (timer && urgent) return;
    plan(Math.max(0, Math.min(times.settle, firstChange + times.most - Date.now())));
  }
  /** Not after the next quiet moment but now, or right after the round that runs. */
  function soon(ms = 0) {
    if (!connected() || phase === 'signed-out') return;
    if (running) again = Math.min(again ?? Infinity, ms);
    else plan(ms, { now: true });
  }
  /** Something of an addon filled the window or was closed: what is newer comes in, and what was done goes out. */
  function used({ id, open }) {
    if (!uses(id)) return;
    if (open) { if (!running && Date.now() - endedAt > 3000) soon(); } else soon(times.closed);
    tell();
  }
  /** An addon is about to read what it saved, or starts for the first time: everything there is, as far as it can be had. */
  let getting = false; // the person is choosing in PolyKit's list which of the other computers' addons to get
  async function wanted(id, { first = false } = {}) {
    if (first && getting && connected() && !parts().addons) set({ parts: { ...settings().parts, addons: true } }); // the list said so
    if (!uses(id) || ['signed-out', 'setup', 'ask'].includes(phase)) return;
    if (running) await running;
    else if (!first && Date.now() - endedAt < 3000) return;
    if (first || Date.now() - endedAt >= 3000) await sync();
  }
  /** A window came to the front. (After sleep, the timer that is due starts a round by itself.) */
  function look() {
    if (connected() && !running && phase !== 'signed-out' && Date.now() - endedAt > times.focus) plan(0);
  }

  function sync() {
    if (running) { again = Math.min(again ?? Infinity, times.settle); return running; }
    if (stopped || !connected()) return Promise.resolve();
    running = rounds().finally(() => {
      running = null;
      endedAt = Date.now();
      if (again !== null) { const ms = again; again = null; plan(ms, { now: ms < times.settle }); }
    });
    return running;
  }

  async function rounds() {
    const mine = life;
    clearTimeout(timer);
    timer = null;
    firstChange = 0;
    urgent = false;
    // A question the person is reading stays where it is; only what it says is looked up again.
    if (phase !== 'ask' || !ask || ask.code === 'update') show('syncing');
    for (let n = 0; n < 4; n += 1) {
      try {
        last = await engine.sync();
        if (mine !== life) return;
        fresh = false;
        fails = 0;
        show('ok', { ask: null });
        plan(last.more ? times.more : isFocused() ? times.poll : times.quietPoll);
        return;
      } catch (err) {
        if (mine !== life) return;
        if (err.code === 'ASK') {
          if (err.ask.code === 'copy-gone' && fresh) { await engine.answer('copy-gone', true); continue; }
          show('ask', { ask: err.ask });
          plan(times.quietPoll);
          return;
        }
        const kind = KIND[err.code] || (TROUBLE[err.code] ? err.code : 'error');
        if (kind === 'error') api.log.error('sync stopped:', err.stack || err);
        else log('sync stopped:', kind);
        show(kind, { ask: null });
        fails += 1;
        plan(times.retry[Math.min(fails, times.retry.length) - 1]);
        return;
      }
    }
  }

  /* ------------------------------------------------------------ what the person does */

  async function connect() {
    if (waitingFor || running) return { success: false, message: 'PolyKit Sync is busy. Try again in a moment.' };
    if (!client.id || !client.secret) { show('setup'); return { success: false, message: TROUBLE.setup }; }
    const before = connected() ? phase : '';
    waitingFor = new AbortController();
    show('connecting');
    try {
      const got = await signIn(client, { openBrowser, signal: waitingFor.signal, fetchImpl });
      const old = api.secrets.get('refresh');
      api.log.redact(got.refreshToken);
      api.secrets.set('refresh', got.refreshToken);
      tokens.set(got);
      let account;
      try {
        account = await drive.account();
      } catch (err) {
        api.secrets.set('refresh', old || '');
        tokens.clear();
        throw err;
      }
      const was = settings();
      if (was.account && was.account !== account) engine.reset(); // what was agreed on with another account means nothing here
      else if (!was.connected) engine.rejoin();
      copy.forget();
      // Connecting now, they see every switch before anything is copied. Connecting again changes nothing for them.
      set({ connected: true, account, ...(was.connected ? {} : { agreed: Object.keys(PARTS).filter((part) => PARTS[part].asks && can().includes(part)) }) });
      fresh = true;
      fails = 0;
      last = null;
      waitingFor = null;
      show('syncing', { ask: null });
      sync();
      return { success: true };
    } catch (err) {
      waitingFor = null;
      show(before);
      if (err.code === 'cancelled') return { success: false, cancelled: true };
      return { success: false, message: ['offline', 'busy'].includes(err.code) ? 'PolyKit can’t reach Google right now. Check your internet and try again.' : err.message };
    }
  }

  const cancel = () => waitingFor?.abort();

  async function quiet() {
    life += 1;
    again = null;
    clearTimeout(timer);
    timer = null;
    await running?.catch(() => {});
    life += 1;
  }

  /** Only this computer: its sign-in is forgotten, and everything in PolyKit and in the copy stays. */
  async function disconnect() {
    show('leaving', { ask: null });
    await quiet();
    let late;
    await Promise.race([engine.leave().catch(() => {}), new Promise((r) => { late = setTimeout(r, times.leave); })]);
    clearTimeout(late);
    api.secrets.set('refresh', '');
    tokens.clear();
    set({ connected: false });
    last = null;
    show('');
    return { success: true };
  }

  /** The whole copy, for every computer. What is in PolyKit stays everywhere. */
  async function deleteCopy() {
    show('deleting', { ask: null });
    await quiet();
    try {
      await copy.clear();
    } catch (err) {
      const kind = KIND[err.code] || (TROUBLE[err.code] ? err.code : 'error');
      show(kind);
      plan(times.retry[0]);
      return { success: false, message: kind === 'signed-out' ? TROUBLE[kind] : 'The copy could not be deleted completely. Check your internet and try again.' };
    }
    const token = api.secrets.get('refresh');
    await revoke(client, token, { fetchImpl }).catch(() => {}); // it can also be taken back in the Google account
    api.secrets.set('refresh', '');
    tokens.clear();
    engine.reset();
    set({ connected: false, account: '' });
    last = null;
    show('');
    return { success: true };
  }

  async function answer(code, choice) {
    if (ask?.code !== code) return { success: false };
    if (code === 'copy-gone' && choice === 'disconnect') return disconnect();
    if (code === 'combine' && choice === 'cancel') return disconnect();
    await running?.catch(() => {});
    if (code === 'combine' && choice?.how === 'replace') {
      // Everything here is kept first. Without that copy nothing is replaced.
      const from = ask?.computers?.length === 1 ? ask.computers[0].name : '';
      phase = 'saving';
      tell();
      try {
        const { id } = await api.backup.saveAll();
        set({ back: { id, day: Date.now(), from } });
      } catch (err) {
        api.log.error('no backup:', err.message);
        show('ask');
        return { success: false, message: 'PolyKit couldn’t make a backup of this computer, so nothing was changed. Is the disk full?' };
      }
    }
    await engine.answer(code, choice);
    ask = null;
    sync();
    return { success: true };
  }

  const backNow = () => settings().back?.id && Date.now() - settings().back.day < BACK_MS;
  /** Offers what this computer had before it was made like another. PolyKit asks the person and restarts. */
  async function goBack() {
    if (!backNow()) return { success: false };
    await running?.catch(() => {});
    // What this computer sent under its name so far is let go of once it is back (the engine's `retired`).
    api.secrets.set('retired', engine.state().device.id);
    try {
      await api.backup.restoreAll(settings().back.id);
      return { success: true };
    } catch (err) {
      api.log.error('no way back:', err.message);
      return { success: false, message: /gone/.test(err.message) ? 'That backup is no longer there.' : 'PolyKit is already restoring a backup. Finish that first.' };
    }
  }

  /** One part, or several that share a switch. */
  function setPart(part, on) {
    const list = [part].flat().filter((p) => Object.hasOwn(PARTS, p));
    if (!list.length) return { success: false };
    set({ parts: { ...settings().parts, ...Object.fromEntries(list.map((p) => [p, Boolean(on)])) } });
    tell();
    if (connected()) soon(1500);
    return { success: true };
  }
  /** The person has read what is new, and wants it or not. Every switch stays theirs. */
  function answerNews(yes) {
    const parts_ = news();
    set({ agreed: [...new Set([...agreed(), ...parts_])], ...(yes ? {} : { parts: { ...settings().parts, ...Object.fromEntries(parts_.map((part) => [part, false])) } }) });
    tell();
    if (yes) soon(300);
    return { success: true };
  }

  function setAddon(id, on) {
    const without = new Set(parts().without);
    if (on) without.delete(id); else without.add(id);
    set({ parts: { ...settings().parts, without: [...without].sort() } });
    tell();
    if (connected()) soon(1500);
    return { success: true };
  }

  /** Every addon here, and the ones that come later: nobody is left out any more. */
  function allAddons() {
    set({ parts: { ...settings().parts, addons: true, without: [] } });
    tell();
    if (connected()) soon(1500);
    return { success: true };
  }

  /** One version that was set aside, or everything that was for the same question. */
  async function useKept(ids) {
    await running?.catch(() => {});
    try {
      let done = false;
      for (const id of [ids].flat()) done = (await engine.useKept(String(id))) || done;
      if (done) soon(300);
      return { success: Boolean(done), when: done || '' };
    } catch {
      return { success: false };
    }
  }

  /* ------------------------------------------------------------ the other computers' addons */

  /** Addons in use on another computer and not installed here, that the person has not waved away. */
  function offers() {
    const here = new Set(api.addons.installed().map((a) => a.id));
    const hidden = new Set(settings().hidden || []);
    const out = new Map();
    for (const c of engine.state().computers || []) {
      if (c.left) continue;
      for (const a of c.addons || []) {
        if (!/^[a-z][a-z0-9-]{1,39}$/.test(String(a?.id)) || a.on === false || here.has(a.id) || hidden.has(a.id)) continue;
        if (!out.has(a.id)) out.set(a.id, { id: a.id, name: String(a.name || a.id).slice(0, 80), repository: String(a.repository || ''), on: [] });
        out.get(a.id).on.push(c.name);
      }
    }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Accounts in use on another computer whose addon is here too, not signed in yet. The sign-in itself never travels. */
  function signIns() {
    const hidden = new Set(settings().hidden || []);
    const out = new Map();
    for (const c of engine.state().computers || []) {
      if (c.left) continue;
      for (const a of c.addons || []) for (const other of Array.isArray(a?.accounts) ? a.accounts : []) {
        const mine = accounts.find((x) => x.addonId === a.id && x.id === String(other?.id));
        if (!mine || mine.connected || hidden.has(`account:${mine.key}`)) continue;
        if (!out.has(mine.key)) out.set(mine.key, { key: mine.key, label: mine.label, on: [] });
        out.get(mine.key).on.push(c.name);
      }
    }
    return [...out.values()].sort((a, b) => a.label.localeCompare(b.label));
  }
  const looked = new Map();
  /** With what the store has for this PolyKit. `state`: ready | none (no version runs here yet) | file | unknown */
  async function offered() {
    return Promise.all(offers().map(async (offer) => {
      const known = looked.get(offer.id);
      if (known && Date.now() - known.at < 10 * 60000) return { ...offer, ...known.found };
      let found;
      try {
        // Installed from a file there, but PolyKit's own list may have it all the same.
        const repository = offer.repository || 'official';
        const listing = await api.addons.find(offer.id, repository);
        found = listing ? { state: 'ready', repository, logo: listing.logo, summary: listing.summary } : { state: offer.repository ? 'none' : 'file' };
        looked.set(offer.id, { at: Date.now(), found });
      } catch {
        found = { state: offer.repository ? 'unknown' : 'file' };
      }
      return { ...offer, ...found };
    }));
  }

  return {
    status,
    connect,
    cancel,
    disconnect,
    deleteCopy,
    answer,
    setPart,
    setAddon,
    allAddons,
    useKept,
    goBack,
    gotStorage,
    gotAccounts,
    answerNews,
    used,
    wanted,
    getting: (on) => { getting = on; if (!on) soon(300); return { success: true }; },
    /** The version in use is the right one: nobody asks again. */
    settled: (ids) => { for (const id of [ids].flat()) engine.settled(String(id)); tell(); soon(300); return { success: true }; },
    /** The person has seen what came twice, or needs no way back any more. */
    done: (what) => { if (what === 'doubles') engine.seenDoubles(); if (what === 'back') set({ back: undefined }); tell(); return { success: true }; },
    sync: async () => { await sync(); return { success: true }; },
    rename: (name) => { engine.rename(name); tell(); changed(); return { success: true, name: engine.state().device.name }; },
    dismiss: (id) => { engine.dismiss(id); tell(); changed(); return { success: true }; },
    offered,
    /** What PolyKit's own list takes (api.addons.get). */
    wantedAddons: async () => (await offered()).map(({ id, name, repository }) => ({ id, name, repository })),
    showAddon: async (id) => { const o = (await offered()).find((x) => x.id === id); return { success: Boolean(o?.repository) && api.addons.show(id, o.repository) }; },
    hideOffer: (id) => { set({ hidden: [...new Set([...(settings().hidden || []), id])].slice(-300) }); tell(); return { success: true }; },
    changed,
    look,
    start() { if (connected()) plan(2000); tell(); },
    /** PolyKit is closing: one last try to send what is not sent yet. What does not make it goes next time. */
    async stop(ms = 2500) {
      cancel();
      const unsent = connected() && (firstChange || again !== null || running || engine.unseen());
      let late;
      if (unsent) await Promise.race([sync(), new Promise((r) => { late = setTimeout(r, ms); })]).catch(() => {});
      clearTimeout(late);
      stopped = true;
      life += 1;
      clearTimeout(timer);
      clearTimeout(telling);
      engine.close();
    },
    engine,
  };
}

module.exports = { createSession, TIMES };
