// PolyKit Sync in the window: its page in Settings, a cloud in the top bar, and its Help page.
// Everything it shows comes from main.js as one status; nothing is decided here.
PolyKitAddons.register('polykit-sync', async (api) => {
  const PRIVACY = 'https://al-sayed1.github.io/polykit/docs/privacy.html';
  const PATHS = { cloud: '<path d="M7 18a4.5 4.5 0 0 1-.6-8.96 6 6 0 0 1 11.5 1.5A3.8 3.8 0 0 1 17.5 18H7z"/>', off: '<path d="M9.4 5.6a6 6 0 0 1 8.5 4.94A3.8 3.8 0 0 1 20 16.9M17.5 18H7a4.5 4.5 0 0 1-.6-8.96L7 8.3"/><path d="M3 3l18 18"/>' };
  const icon = (name) => `<svg viewBox="1.4 0.8 21 21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name]}</svg>`;
  let status = await api.invoke('status');
  let offers = [];
  let open = {}; // which folded parts are open
  let pressed = ''; // a button whose work has not come back yet

  /* ------------------------------------------------------------ small pieces */

  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k in node && k !== 'list') node[k] = v;
      else node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return node;
  };
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const listOf = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);
  const when = (ms) => {
    const minutes = Math.round((Date.now() - ms) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${plural(minutes, 'minute')} ago`;
    if (minutes < 60 * 24) return `${plural(Math.round(minutes / 60), 'hour')} ago`;
    const days = Math.round(minutes / 60 / 24);
    return days < 30 ? `${plural(days, 'day')} ago` : new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  };
  const button = (label, id, onclick, kind = '', more = {}) => el('button', { type: 'button', class: `btn btn-sm ${kind}`, disabled: Boolean(pressed), 'data-press': id, onclick, ...more }, label);
  const act = (id, name, ...args) => async () => {
    pressed = id;
    draw();
    const res = await api.invoke(name, ...args);
    pressed = '';
    if (res && res.success === false && res.message) api.toast(res.message);
    draw();
    return res;
  };
  const row = (title, text, ...controls) => el('div', { class: 'settings-row' },
    el('div', {}, el('div', { class: 'pk-sync-name' }, title), text ? el('div', { class: 'pk-sync-text' }, text) : null),
    el('div', { class: 'wrap-flex' }, controls));
  const fold = (id, title, ...content) => el('details', { class: 'pk-sync-fold', open: Boolean(open[id]), 'data-fold': id, ontoggle: (e) => { open[id] = e.target.open; } }, el('summary', {}, title), ...content);
  const toggle = (label, on, onchange, id) => el('input', { type: 'checkbox', class: 'toggle-switch', checked: on, 'aria-label': label, 'data-press': id, onchange: (e) => onchange(e.target.checked) });

  /* ------------------------------------------------------------ the parts of the page */

  const WORK = { look: 'Checking what changed', get: 'Getting what’s new', write: 'Updating this computer', send: 'Sending what changed', 'send-files': 'Sending pictures and files', 'send-docs': 'Sending documents', 'get-docs': 'Getting documents' };
  const DOWNLOAD = 'https://al-sayed1.github.io/polykit/';
  /** Versions of addon data that nobody could join: one question for each addon and computer. */
  function clashes() {
    const out = new Map();
    for (const k of status.kept) if (k.ask) { const id = `${k.key.split('/')[0]}:${k.from}`; if (!out.has(id)) out.set(id, []); out.get(id).push(k); }
    return [...out.values()];
  }
  function now() {
    const { phase, progress, syncedAt, message, waiting, unreadable, newerThings } = status;
    if (phase === 'syncing') return ['busy', `${WORK[progress?.what] || 'Syncing'}…${progress?.total > 20 && progress.done ? ` ${progress.done} of ${progress.total}` : ''}`];
    if (phase === 'leaving') return ['busy', 'Disconnecting…'];
    if (phase === 'saving') return ['busy', 'Making a backup of this computer…'];
    if (phase === 'deleting') return ['busy', 'Deleting the copy…'];
    if (phase === 'connecting') return ['busy', 'Finish signing in in your browser.'];
    if (phase === 'ask') return ['ask', status.ask?.code === 'combine' ? 'Connected. Choose how to start.' : 'PolyKit Sync has a question for you.'];
    if (message) return [['offline', 'busy'].includes(phase) ? 'wait' : 'stop', message];
    if (unreadable) return ['stop', `${plural(unreadable, 'item')} here can’t be read, so ${unreadable === 1 ? 'it isn’t' : 'they aren’t'} synced. Nothing was changed.`];
    const [clash] = clashes();
    if (clash) return ['ask', `Two versions of ${clash[0].title}. Choose which one to go on with.`];
    // What is not done yet, and why.
    const rest = [
      ...status.addons.filter((a) => a.on && a.arriving).map((a) => (a.open ? `New data for ${a.name} goes in when you close it.` : `New data for ${a.name} goes in when PolyKit next opens.`)),
      status.pdfs?.full ? `Your Google Drive is full, so ${plural(status.pdfs.waiting, 'document')} can’t be copied. Everything else syncs.` : status.pdfs?.waiting ? `${plural(status.pdfs.waiting, 'document')} still to send.` : '',
    ].filter(Boolean);
    const base = [!syncedAt ? 'Connected.' : status.unsent ? 'Sending what changed in a moment.' : rest.length ? `Synced ${when(syncedAt)}.` : `Everything is up to date. Checked ${when(syncedAt)}.`, ...rest].join(' ');
    if (newerThings) return ['ok', `${base} Another computer syncs things that this one can’t show yet.`];
    return ['ok', waiting ? `${base} ${plural(waiting, 'item')} will follow in a moment.` : base];
  }

  const CHOICES = ['today', 'timetable', 'settings', 'addons'];
  const first = { how: 'combine', ...Object.fromEntries(CHOICES.map((k) => [k, 'there'])) }; // the choices of the first sync
  /** The first time: what each side has, the two ways to go on, and what syncs, all before anything is copied. */
  function guide() {
    const { ask } = status;
    const [one] = ask.computers;
    const other = ask.computers.length === 1 && one.name !== status.name ? one.name : ask.computers.length === 1 ? 'the other computer' : 'your other computers';
    const Other = other[0].toUpperCase() + other.slice(1);
    const choose = (key, value) => () => { first[key] = value; draw(); };
    const side = (title, note, has, more) => el('div', { class: 'pk-sync-side' }, el('div', { class: 'pk-sync-name' }, title), el('div', { class: 'pk-sync-text' }, note),
      el('ul', {}, [plural(has.notes, 'note'), plural(has.decks, 'deck'), plural(has.tasks, 'task'), has.days && plural(has.days, 'journal day'), more].filter(Boolean).map((t) => el('li', {}, t))));
    const way = (how, title, text) => el('label', { class: 'pk-sync-way' },
      el('input', { type: 'radio', name: 'pk-sync-how', checked: first.how === how, 'data-press': `how-${how}`, onchange: choose('how', how) }),
      el('span', {}, el('span', { class: 'pk-sync-name' }, title), el('span', { class: 'pk-sync-text' }, text)));
    const pick = (key, title, text) => row(title, text, el('div', { class: 'segmented', role: 'group', 'aria-label': title },
      [['there', ask.computers.length === 1 ? Other : 'The others'], ['here', 'This computer']].map(([value, label]) => el('button', { type: 'button', class: first[key] === value ? 'active' : '', 'aria-pressed': String(first[key] === value), 'data-press': `${key}-${value}`, onclick: choose(key, value) }, label))));
    const picks = first.how !== 'combine' ? [] : [
      ask.choose.today && pick('today', 'Today page', 'Its layout and sticky notes.'),
      ask.choose.timetable && pick('timetable', 'Timetable', 'The one you typed.'),
      ask.choose.settings && pick('settings', 'PolyKit’s settings and theme', 'Where the two differ.'),
      ask.choose.addons.length > 0 && pick('addons', 'Addon settings and data', `For ${listOf(ask.choose.addons)}.`),
    ].filter(Boolean);
    const addonsHere = status.addons.length;
    const answer = { how: first.how, ...Object.fromEntries(CHOICES.map((k) => [k, first[k]])) };
    return el('div', { class: 'pk-sync-guide', role: 'group', 'aria-label': 'Set up syncing' },
      el('div', { class: 'pk-sync-sides' },
        side(Other, ask.computers.length === 1 ? `Synced ${when(one.at)}` : 'In your Google Drive', ask.there, ask.addonsThere.length ? plural(ask.addonsThere.length, 'addon') : ''),
        side('This computer', status.name, ask.here, addonsHere ? plural(addonsHere, 'addon') : '')),
      el('div', { class: 'settings-group pk-sync-ways', role: 'radiogroup', 'aria-label': 'How to start' },
        way('combine', 'Bring both together', 'Nothing is lost. The same notebook, deck or task becomes one, and you get a list of what only looks the same.'),
        way('replace', `Make this computer like ${other}`, `What is here is replaced. PolyKit makes a backup first, and you can go back for 30 days. ${Other} ${ask.computers.length === 1 ? 'doesn’t' : 'don’t'} change.`)),
      picks.length ? el('section', { class: 'pk-sync-part' }, el('h3', {}, 'Where only one can stay, use'), el('div', { class: 'settings-group' }, picks)) : null,
      el('section', { class: 'pk-sync-part' }, el('h3', {}, 'What syncs on this computer'), parts(), el('p', { class: 'pk-sync-text' }, 'These switches are only for this computer, and you can change them later. What is off stays as it is.')),
      el('div', { class: 'wrap-flex' },
        button(first.how === 'combine' ? 'Bring Together' : 'Back Up and Replace', 'answer-start', act('answer-start', 'answer', 'combine', answer), 'btn-primary'),
        button('Not Now', 'answer-cancel', act('answer-cancel', 'answer', 'combine', 'cancel'))));
  }
  function question() {
    const { ask } = status;
    const answer = (choice, label, kind) => button(label, `answer-${choice}`, act(`answer-${choice}`, 'answer', ask.code, choice), kind);
    const box = (title, text, ...buttons) => el('div', { class: 'pk-sync-ask', role: 'group', 'aria-label': title }, el('div', { class: 'pk-sync-name' }, title), el('p', {}, text), el('div', { class: 'wrap-flex' }, buttons));
    if (ask.code === 'many-deleted') {
      return box(`Delete ${plural(ask.count, 'item')} on your other computers too?`, 'You deleted a lot here since the last sync. If that wasn’t meant, bring everything back.',
        answer('bring-back', 'Bring back', 'btn-primary'), answer('delete', 'Delete everywhere'));
    }
    if (ask.code === 'copy-gone') {
      return box('The copy in your Google Drive is gone', 'Someone deleted it, here or in Google Drive’s settings. Everything on this computer is still here.',
        answer(true, 'Start a new copy', 'btn-primary'), answer('disconnect', 'Disconnect'));
    }
    return box('Update PolyKit Sync on this computer', `${ask.because || 'Another computer'} uses a newer version that this one can’t read yet. Your other computers go on syncing, and nothing here was changed. Get the update in the Addon Store.`,
      button('Check again', 'sync', act('sync', 'sync')));
  }

  const KEY = 'A private calendar link works like a key: whoever has it can read that calendar.';
  /** The switches, and what each one is for. Every part also has a switch of its own, folded away under them. */
  const GROUPS = [
    ['study', 'Notes and study', 'Notes, the journal, flashcards, practice results, and what you read with your highlights.', ['notes', 'cards', 'exams', 'reader']],
    ['plan', 'Tasks and calendar', `Tasks, starred assignments and imported calendars. ${KEY}`, ['tasks', 'starred', 'calendars']],
    ['home', 'Today and Kip', 'Your Today page, sticky notes, the timetable you typed, and Kip’s level and looks.', ['today', 'kip']],
    ['settings', 'Settings and theme', 'PolyKit’s settings, theme, sidebar and shortcuts. Zoom, folders and AI access stay on each computer.', ['settings']],
    ['addons', 'Addons', 'Which addons you have and everything they save, such as progress in a game. That can include grades, a username or other people’s names. Saved sign-ins stay here.', ['addons']],
  ];
  const SINGLE = {
    notes: ['Notes and journal', ''],
    cards: ['Flashcards and progress', 'Cards made from notes need notes too.'],
    exams: ['Practice results', ''],
    reader: ['Documents and highlights', ''],
    tasks: ['Tasks', ''],
    starred: ['Starred assignments', ''],
    calendars: ['Imported calendars', KEY],
    today: ['Today page and timetable', ''],
    kip: ['Kip’s level and looks', ''],
  };
  const nameOf = { notes: 'notes', cards: 'flashcards', exams: 'practice results', reader: 'documents and highlights', tasks: 'tasks', starred: 'starred assignments', calendars: 'imported calendars', today: 'the Today page', kip: 'Kip’s level and looks', settings: 'PolyKit’s settings and theme' };
  const upper = (text) => text[0].toUpperCase() + text.slice(1);
  function parts() {
    const lacks = Object.keys(nameOf).filter((id) => !status.can.includes(id));
    const set = (ids, on) => api.invoke('setPart', ids, on);
    const groups = GROUPS.map(([id, title, text, all]) => ({ id, title, text, all: all.filter((part) => status.can.includes(part)) })).filter((g) => g.all.length);
    return el('div', { class: 'pk-sync-parts' }, el('div', { class: 'settings-group' }, groups.map(({ id, title, text, all }) => {
      const on = all.filter((part) => status.parts[part]);
      const off = all.filter((part) => !status.parts[part]);
      // Something in here was switched off, or never agreed to. It stays off until they say so.
      const some = on.length && off.length;
      return [
        row(title, some ? el('span', {}, text, ' ', el('strong', {}, `${upper(listOf(off.map((part) => nameOf[part])))} ${off.length > 1 || /s$/.test(nameOf[off[0]]) ? 'are' : 'is'} off here.`)) : text,
          some ? button('Turn On', `rest-${id}`, () => set(off, true)) : null, toggle(title, on.length > 0, (yes) => set(all, yes), `group-${id}`)),
        id === 'addons' && on.length ? addonSwitches() : null,
      ];
    }).flat(),
      lacks.length || !status.joins ? row('Your PolyKit can’t do all of this yet', `Download PolyKit once more and install it over this one. It then also syncs ${listOf([...lacks.map((id) => nameOf[id]), 'progress you make in a game on two computers'])}.`, el('a', { class: 'btn btn-sm', href: DOWNLOAD, target: '_blank', rel: 'noreferrer', 'data-press': 'download' }, 'Download')) : null),
      el('div', {}, fold('single', 'Choose one by one', el('div', { class: 'settings-group pk-sync-single' }, Object.entries(SINGLE).filter(([id]) => status.can.includes(id)).map(([id, [title, text]]) => row(title, text, toggle(title, status.parts[id], (yes) => set(id, yes), `part-${id}`)))))));
  }
  /** Somebody who was connected before these existed hears of them before they start. */
  function news() {
    if (!status.news.length) return null;
    return el('div', { class: 'pk-sync-ask', role: 'group', 'aria-label': 'New in PolyKit Sync' }, el('div', { class: 'pk-sync-name' }, 'PolyKit Sync can do more now'),
      el('p', {}, `It can also sync your ${listOf(status.news.map((id) => nameOf[id]))}.${status.news.includes('calendars') ? ' A private calendar link works like a key, so it goes into your Drive only if you want that.' : ''}${status.can.includes('settings') ? ' PolyKit’s settings and theme have a switch too, which is off.' : ''} You can change all of this below.`),
      el('div', { class: 'wrap-flex' }, button('Sync These Too', 'news-yes', act('news-yes', 'news', true), 'btn-primary'), button('Not Now', 'news-no', act('news-no', 'news', false))));
  }
  const syncs = (title) => el('section', { class: 'pk-sync-part' }, el('h3', {}, title), parts());
  function addonSwitches() {
    const { length } = status.addons;
    if (!length) return el('div', { class: 'pk-sync-inner pk-sync-text' }, 'No other addons on this computer yet. The ones you install sync too.');
    const on = status.addons.filter((a) => a.on).length;
    const noteOf = (a) => [
      a.on && a.needs && `Waits here until the addon is updated to ${a.needs}.`,
      a.on && a.left && `${plural(a.left, 'large file')} ${a.left === 1 ? 'stays' : 'stay'} on this computer.`,
      a.on && a.arriving && (a.open ? 'New data goes in when you close it.' : 'New data goes in when PolyKit next opens.'),
    ].filter(Boolean).join(' ');
    const line = (a) => row(a.name, noteOf(a), a.on && a.arriving && !a.open ? button('Use It Now', `reload-${a.id}`, () => api.invoke('loadData')) : null, toggle(`Sync ${a.name}`, a.on, (yes) => api.invoke('setAddon', a.id, yes), `addon-${a.id}`));
    // What needs a look is not folded away with the rest.
    const [special, rest] = [status.addons.filter(noteOf), status.addons.filter((a) => !noteOf(a))];
    return el('div', { class: 'pk-sync-inner' },
      el('div', { class: 'pk-sync-head' }, el('span', { class: 'pk-sync-text' }, on === length ? `${length === 1 ? 'Your addon syncs' : `All ${length} sync`}, and so do ones you install later.` : `${on} of ${length} sync. Ones you install later do too.`),
        on < length ? button('Enable All', 'all-addons', () => api.invoke('allAddons'), 'btn-primary') : null),
      special.map(line),
      rest.length ? fold('addons', special.length ? 'Other addons' : 'Choose addons', rest.map(line)) : null);
  }

  function offered() {
    if (!offers.length) return null;
    const TEXT = { ready: '', none: 'No version runs on this PolyKit yet.', file: 'No store has it: it was installed from a file. Get asks you for that file.', unknown: 'The Addon Store can’t be reached right now.' };
    return el('section', { class: 'pk-sync-part' }, el('div', { class: 'pk-sync-head' }, el('h3', {}, 'On your other computers'), api.addons?.get ? button(offers.length > 1 ? `Get All ${offers.length}` : 'Get', 'get-all', getAll, 'btn-primary') : null), el('div', { class: 'settings-group' }, offers.map((o) => {
      const r = row(o.name, [`On ${listOf(o.on)}.`, TEXT[o.state]].filter(Boolean).join(' '),
        o.state === 'ready' ? button('View in Store', `get-${o.id}`, act(`get-${o.id}`, 'showAddon', o.id), api.addons?.get ? '' : 'btn-primary') : null,
        button('Hide', `hide-${o.id}`, async () => { await api.invoke('hideOffer', o.id); refreshOffers(); }));
      if (/^data:image\/png;base64,/.test(o.logo || '')) r.firstChild.prepend(el('img', { src: o.logo, alt: '', class: 'pk-sync-logo' }));
      return r;
    })));
  }

  /** PolyKit shows them all with a tick each, asks about a repository once, and installs what stays ticked. */
  async function getAll() {
    const list = await api.invoke('wantedAddons');
    await api.invoke('getting', true);
    try {
      await api.addons.get(list, { reason: `You use these on your other computer. What they saved there comes with them${status.parts.addons ? '' : ', and the Addons switch goes on here'}.` });
    } finally {
      await api.invoke('getting', false);
    }
    await sendAccounts();
    refreshOffers();
  }
  function signIns() {
    if (!status.signIns.length) return null;
    return el('section', { class: 'pk-sync-part' }, el('h3', {}, 'Still to sign in'), el('div', { class: 'settings-group' }, status.signIns.map((a) => row(a.label, `You are signed in on ${listOf(a.on)}. Passwords never sync.`,
      api.accounts?.open ? button('Sign In', `sign-${a.key}`, async () => { await api.accounts.open(a.key); await sendAccounts(); }, 'btn-primary') : null,
      button('Hide', `hide-${a.key}`, async () => { await api.invoke('hideOffer', `account:${a.key}`); })))));
  }

  function clash() {
    return clashes().map((list) => {
      const [k] = list;
      const ids = list.map((x) => x.id);
      const said = (i) => list.map((x) => x.about?.[i]).filter(Boolean).join(', ');
      const side = (name, at, about, label, press, call) => row(name === status.name ? `${name} (this computer)` : name || 'Another computer', [at && `Saved ${when(at)}.`, about && `${about[0].toUpperCase()}${about.slice(1)}.`].filter(Boolean).join(' '), button(label, press, act(press, call, ids)));
      return el('div', { class: 'pk-sync-ask', role: 'group', 'aria-label': `Two versions of ${k.title}` }, el('div', { class: 'pk-sync-name' }, `Two versions of ${k.title}`),
        el('p', {}, 'It was used on both computers before they could sync, and it doesn’t say how to put the two together. The one you don’t pick stays here for 30 days.'),
        el('div', { class: 'settings-group' }, side(k.other, k.otherAt, said(1), 'Keep This One', `keep-${k.id}`, 'settled'), side(k.from, k.at, said(0), 'Use This One', `use-${k.id}`, 'useKept')));
    });
  }

  const KINDS = { page: 'Note', note: 'Note title', notebook: 'Notebook title', deck: 'Deck', card: 'Card', task: 'Task', 'sticky note': 'Sticky note', timetable: 'Timetable', addon: 'Addon data' };
  function setAside() {
    const list = status.kept.filter((k) => !k.ask);
    if (!list.length) return null;
    return fold('kept', `Set aside for you (${list.length})`,
      el('p', { class: 'pk-sync-text' }, 'When the same thing was changed on two computers and only one version could stay, the other one is kept here for 30 days.'),
      el('div', { class: 'settings-group' }, list.map((k) => el('div', { class: 'pk-sync-kept' },
        row(`${KINDS[k.what] || 'Text'}${k.title ? `: ${k.title}` : ''}`, `${k.what === 'addon' ? `${k.key.replace(/^ad:[^/]+\/[fsp]\//, '')}, as it was` : 'As it was'}${k.from ? ` on ${k.from}` : ''}.`,
          k.what === 'addon' ? button('Use This One', `use-${k.id}`, act(`use-${k.id}`, 'useKept', k.id)) : button('Copy', `copy-${k.id}`, async () => { await navigator.clipboard.writeText(k.text); api.toast('Copied.'); }),
          button('Dismiss', `drop-${k.id}`, () => api.invoke('dismiss', k.id))),
        k.text ? el('pre', {}, k.text) : null))));
  }

  /** After the first sync: what came twice on purpose, and the way back. */
  function after() {
    const out = [];
    if (status.back) {
      out.push(el('div', { class: 'pk-sync-ask' }, el('div', { class: 'pk-sync-name' }, `This computer is now like ${status.back.from || 'your other computers'}`),
        el('p', {}, 'What it had before is in a backup. Going back restarts PolyKit and asks you again how to start.'),
        el('div', { class: 'wrap-flex' }, button('Go Back…', 'back', act('back', 'goBack')), button('Keep It', 'back-done', act('back-done', 'done', 'back')))));
    }
    if (status.doubles.length) {
      const DIFFERS = { deck: 'Two decks with different cards.', task: 'Two tasks that say different things.' };
      out.push(el('section', { class: 'pk-sync-part' }, el('h3', {}, 'Same name, not the same'), el('div', { class: 'settings-group' },
        row(`${plural(status.doubles.length, 'item')} to look at`, 'Both versions are here. Keep what you need and delete the rest.', button('Done', 'doubles', act('doubles', 'done', 'doubles'))),
        status.doubles.map((d) => row(d.title || 'Untitled', d.what === 'note' ? `Two notes${d.where ? ` in ${d.where}` : ''}: the second is “${d.copy || `${d.title} (from ${status.name})`}”.` : DIFFERS[d.what])))));
    }
    return out;
  }

  function computers() {
    const name = el('input', { type: 'text', class: 'input', value: status.name, maxLength: 60, 'aria-label': 'Name of this computer', 'data-press': 'name', onchange: async (e) => { const res = await api.invoke('rename', e.target.value); if (res?.name) e.target.value = res.name; } });
    return el('section', { class: 'pk-sync-part' }, el('h3', {}, 'Your computers'), el('div', { class: 'settings-group' },
      row('This computer', 'The name your other computers show.', name),
      status.computers.map((c) => row(c.name, `Last synced ${when(c.at)}.`))));
  }

  const NOT = ['Passwords and other saved sign-ins. Sign in to Moodle, Canvas or your portal once on each computer.', 'What belongs to one computer: zoom, starting with the computer, updates, folders, sounds, and access for AI apps.', 'What can be fetched again, such as course pages and grades from Moodle.'];
  const notSynced = () => fold('not', 'What doesn’t sync', el('ul', { class: 'pk-sync-text' }, NOT.map((t) => el('li', {}, t))));

  async function disconnect() {
    if (!(await api.ui.confirm({ title: 'Disconnect this computer?', text: 'It stops syncing. Everything in PolyKit stays here, and your Google Drive copy stays for your other computers.', confirmLabel: 'Disconnect' }))) return;
    act('disconnect', 'disconnect')();
  }
  async function deleteCopy() {
    if (!(await api.ui.confirm({ title: 'Delete the copy in Google Drive?', text: 'Every computer stops syncing. What is in PolyKit stays on each of them. The copy can’t be brought back.', confirmLabel: 'Delete Copy', danger: true }))) return;
    const res = await act('delete', 'deleteCopy')();
    if (res?.success) api.toast('The copy in your Google Drive is deleted.');
  }

  /* ------------------------------------------------------------ the page */

  const page = api.settings.addPage({ title: 'PolyKit Sync', html: '<div class="pk-sync"></div>' });
  const card = (...content) => el('div', { class: 'card pk-sync-card' }, ...content);
  const root = page.querySelector('.pk-sync');

  function body() {
    const [tone, text] = now();
    const line = el('p', { class: 'pk-sync-now', 'data-tone': tone, role: 'status' }, text);
    if (status.phase === 'broken') return [card(line)];
    if (!status.connected) {
      const connecting = status.phase === 'connecting';
      return [
        card(el('p', { class: 'pk-sync-lead' }, 'Keep your notes, flashcards, tasks, Today page, Kip and addons the same on all your computers, through a hidden folder in your own Google Drive.'),
        status.phase ? line : null,
        el('div', { class: 'wrap-flex' }, connecting
          ? button('Cancel', 'cancel', () => api.invoke('cancel'), '', { disabled: false })
          : button('Connect Google Drive', 'connect', connect, 'btn-primary', { disabled: ['leaving', 'deleting'].includes(status.phase) })),
        el('p', { class: 'pk-sync-text' }, 'PolyKit Sync can’t see your other files. ', el('a', { href: PRIVACY, target: '_blank', rel: 'noreferrer' }, 'Privacy'))),
        syncs('Choose what syncs'),
        notSynced(),
      ];
    }
    if (status.phase === 'ask' && status.ask?.code === 'combine') return [card(line, guide())];
    return [
      card(line, status.phase === 'ask' && status.ask ? question() : null, el('div', { class: 'wrap-flex pk-sync-account' }, status.account ? el('span', { class: 'pk-sync-text' }, status.account) : null,
        ['signed-out', 'setup'].includes(status.phase)
          ? button('Connect Again', 'connect', connect, 'btn-primary')
          : status.phase === 'ask' ? null : button('Sync Now', 'sync', act('sync', 'sync'), '', { disabled: Boolean(pressed) || ['syncing', 'leaving', 'deleting'].includes(status.phase) }))),
      ...clash(),
      news(),
      ...after(),
      offered(),
      signIns(),
      setAside(),
      syncs('What syncs'),
      notSynced(),
      computers(),
      el('div', { class: 'wrap-flex pk-sync-end' }, button('Disconnect', 'disconnect', disconnect), button('Delete Copy…', 'delete', deleteCopy)),
    ];
  }
  async function connect() {
    const res = await act('', 'connect')();
    if (res?.success) refreshOffers();
  }

  /** Draws the page again and leaves the person where they were: the same control has the focus, and typing goes on. */
  function draw() {
    const at = document.activeElement;
    const mine = root.contains(at) ? at.dataset.press : '';
    if (mine === 'name') return; // they are typing the computer's name
    root.replaceChildren(...body().filter(Boolean));
    if (mine) root.querySelector(`[data-press="${CSS.escape(mine)}"]`)?.focus({ preventScroll: true });
  }

  /* ------------------------------------------------------------ the cloud in the top bar */

  // Only a cloud. How it goes is in its hint; what should be seen without pointing at it has a shape: a turning ring while
  // it syncs, an exclamation mark when it needs the person, a cloud struck out without a connection.
  const cloud = api.topbar.addButton({ id: 'cloud', label: 'PolyKit Sync', icon: icon('cloud'), hidden: true, onClick: () => api.settings.reveal(page) });
  const NEEDS = ['ask', 'signed-out', 'full', 'setup', 'broken'];
  let shown = '';
  let busySince = 0;
  function look() {
    const { phase } = status;
    const busy = ['syncing', 'saving', 'deleting', 'leaving'].includes(phase);
    if (!busy) busySince = 0;
    else if (!busySince) { busySince = Date.now(); setTimeout(look, 1000); }
    // Most rounds take less than a second: a ring that flashes every time would only distract.
    const badge = NEEDS.includes(phase) || (phase === 'ok' && clashes().length) ? 'attention' : busy && Date.now() - busySince >= 1000 ? 'busy' : '';
    const [, text] = now();
    const more = status.connected && status.news?.length ? ' It can sync more now: press to choose.' : '';
    const next = { badge, icon: icon(phase === 'offline' ? 'off' : 'cloud'), description: phase === 'offline' ? 'Offline. Your work is safe here and syncs when you’re back.' : `${text}${phase === 'ok' ? more : ''}` };
    if (JSON.stringify(next) !== shown) { shown = JSON.stringify(next); cloud.update(next); }
    cloud.setHidden(!status.connected);
    if (more && api.storage.get('told', '') !== status.news.join()) {
      api.storage.set('told', status.news.join());
      api.toast('PolyKit Sync can sync more now. Press the cloud at the top to choose.');
    }
  }

  async function refreshOffers() {
    if (!status.offers) { offers = []; return draw(); }
    const res = await api.invoke('offers');
    offers = Array.isArray(res) ? res : [];
    return draw();
  }
  function show(next) {
    const had = status;
    status = next;
    look();
    draw();
    if (next.offers !== had.offers) refreshOffers();
  }

  api.on('status', show);
  api.settings.onShow(async () => {
    const next = await api.invoke('status');
    if (next?.parts || next?.phase === 'broken') show(next);
    refreshOffers();
  });
  setInterval(() => { if (!status.connected) return; look(); if (root.offsetParent) draw(); }, 30000);

  // What addons keep in this window's storage can only be read here; main.js asks for it before it syncs.
  const PREFIX = /^pk-addon:([a-z][a-z0-9-]{1,39}):([^]+)$/;
  const sendStorage = () => {
    const all = {};
    for (let i = 0; i < localStorage.length; i += 1) {
      const m = PREFIX.exec(localStorage.key(i));
      if (!m || m[1] === api.id) continue;
      try { (all[m[1]] ||= {})[m[2]] = JSON.parse(localStorage.getItem(m[0])); } catch { /* not PolyKit's */ }
    }
    sendAccounts();
    return api.invoke('storage', all);
  };
  /** Which accounts are signed in here: their names in Settings, so another computer can say what is left to sign in. */
  const sendAccounts = () => api.invoke('accounts', (api.accounts?.list?.() || []).filter((a) => typeof a.connected === 'boolean').map(({ key, addonId, id, label, connected }) => ({ key, addonId, id, label, connected })));
  api.on('storage:ask', sendStorage);

  api.help.addPages([{
    id: 'polykit-sync',
    title: 'PolyKit Sync',
    summary: 'The same notes, flashcards, tasks, Kip and addons on all your computers, through your own Google Drive.',
    icon: 'refresh',
    keywords: ['sync', 'google drive', 'cloud', 'second computer', 'laptop', 'backup', 'copy', 'disconnect', 'delete', 'game progress', 'kiplings', 'get all'],
    sections: [
      { id: 'start', title: 'Set it up', blocks: [
        ['steps', [
          'Open {ui:Settings}, then {ui:PolyKit Sync} under {ui:From your addons}, and press {ui:Connect Google Drive}. Your browser opens, and you sign in to Google there.',
          'Allow PolyKit Sync to use its own folder in your Drive. It can’t see your other files.',
          'Do the same on your other computer. If both already have something in them, PolyKit shows what each one has and asks how to start.',
        ]],
        ['p', 'From then on it syncs by itself: a few seconds after you change something, and every few minutes for what you did elsewhere. Without internet you go on working, and it catches up later.'],
        ['p', 'The cloud in the top bar shows how it goes: point at it to read more. A turning ring means it is syncing, an exclamation mark means it needs you, and a struck-out cloud means there is no internet.'],
        ['p', 'Better use a Google account of your own. A school or company may be able to see what is in an account it runs, and may not allow addons like this one.'],
      ] },
      { id: 'first', title: 'Two computers you already use', blocks: [
        ['facts', [
          ['Bring both together', 'Nothing is lost. What is the same on both becomes one: a notebook with the same name and course, a deck that also has a card in common, a task with the same name and due date. Where the two say different things, both stay, and PolyKit lists them for you.'],
          ['Make this computer like the other', 'What is here is replaced by what the other one has. PolyKit makes a backup of this computer first, and {ui:Go Back…} brings it back for 30 days. The other computer doesn’t change.'],
        ]],
        ['p', 'There is only one Today page and one timetable, so you choose whose to use. The other one’s texts wait under {ui:Set aside for you}.'],
        ['p', 'Is this computer missing addons that you use on the other one? Press {ui:Get All} in PolyKit Sync. PolyKit shows them in one list, installs the ones you leave ticked, and what they saved is there before they first start. One that was installed from a file asks you for that file.'],
        ['p', 'Signing in never syncs. {ui:Still to sign in} lists the accounts you use on another computer and not yet here, each with a button that opens its own sign-in.'],
        ['p', 'Two different accounts, say one Moodle account on each? Signing in stays separate. If an addon should stay different on this computer, switch it off here under {ui:Choose addons}; the others keep syncing it.'],
      ] },
      { id: 'choose', title: 'Choose what syncs', blocks: [
        ['p', 'Five switches, for each computer on its own: {ui:Notes and study}, {ui:Tasks and calendar}, {ui:Today and Kip}, {ui:Settings and theme} and {ui:Addons}. To leave out a single thing, such as flashcards or calendars, open {ui:Choose one by one}. Switching something off deletes nothing anywhere. Switch it on again and both sides are put together.'],
        ['p', '{ui:Settings and theme} starts off. Switched on, it carries your theme, shortcuts, start page, reminder times, study and timer choices and how pages are arranged. Zoom, starting with the computer, updates, folders, sounds and access for AI apps stay where they are.'],
        ['p', '{ui:Addons} starts off too. Switched on, it shows your other computers which addons you have and where you are signed in, and copies everything they save. Addons you install later are included. Under {ui:Choose addons} each one has a switch of its own, and {ui:Enable All} switches all of them on again.'],
        ['p', 'An imported calendar goes along with its link. A private calendar link works like a key, so switch {ui:Imported calendars} off under {ui:Choose one by one} if you don’t want it in your Drive.'],
        ['p', 'Documents you read come along as whole files, a few at a time after everything else. Files over 50 MB stay on their computer. When your Drive is full, only new documents stop.'],
        ['p', 'Passwords and other saved sign-ins never leave a computer, so you sign in to Moodle, Canvas or your portal once on each.'],
      ] },
      { id: 'same', title: 'Changed on two computers', blocks: [
        ['p', 'Work on different parts of a note is put together. If the same line was changed on both, you get two notes side by side, the second one named after the computer it comes from. Reviews on two computers both count.'],
        ['p', 'What Kip earns on each computer adds up.'],
        ['p', 'Games go on where you left them: PolyKit gets the newest progress when one opens and sends yours when you close it. If you played on both before they could sync, a game that knows how puts the two together. Kip’s Break Arcade does: best scores, plays and every Kipling from both are there.'],
        ['p', 'An addon that doesn’t say how gets one question instead: both versions with their computer and time, and you choose which one to go on with. The other one waits under {ui:Set aside for you} for 30 days, as does a title or anything else that can only be one way.'],
      ] },
      { id: 'delete', title: 'Deleting', blocks: [
        ['p', 'What you delete goes to the trash on your other computers too. If you changed it there after that, the change wins and it stays. When you delete a lot at once, PolyKit asks before it does so elsewhere.'],
        ['p', 'Deleted things are cleared from the copy in your Drive after 30 days, the next time PolyKit syncs.'],
      ] },
      { id: 'versions', title: 'Different versions', blocks: [
        ['p', 'Computers with different versions of PolyKit sync with each other. An older one leaves alone what it doesn’t know yet. If it can’t go on without an update, it says so and changes nothing, while the others keep syncing. PolyKit Sync needs PolyKit 4.4 or newer.'],
        ['p', 'PolyKit 4.4 got more for syncing shortly after it came out. If PolyKit Sync says that your PolyKit can’t do all of this yet, download PolyKit once more and install it over the one you have. Everything stays.'],
      ] },
      { id: 'stop', title: 'Stop syncing', blocks: [
        ['facts', [
          ['Disconnect', 'Only this computer stops. Everything stays in PolyKit and in your Drive.'],
          ['Delete Copy…', 'The copy in your Drive is deleted, and every computer stops. What is in PolyKit stays on each.'],
        ]],
        ['p', 'Syncing is not a backup: what you delete is deleted everywhere. Keep using PolyKit’s own backups under {ui:Storage & Data} too.'],
      ] },
    ],
  }]);

  look();
  draw();
  refreshOffers();
  sendStorage();
});
