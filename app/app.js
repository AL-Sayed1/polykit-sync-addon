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

  const WORK = { look: 'Checking what changed', get: 'Getting what’s new', write: 'Updating this computer', send: 'Sending what changed', 'send-files': 'Sending pictures and files' };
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
    const base = syncedAt ? `Synced ${when(syncedAt)}.` : 'Connected.';
    if (newerThings) return ['ok', `${base} Another computer has a newer PolyKit Sync that adds things this one doesn’t show yet.`];
    return ['ok', waiting ? `${base} ${plural(waiting, 'item')} will follow in a moment.` : base];
  }

  const first = { how: 'combine', today: 'there', timetable: 'there', addons: 'there' }; // the choices of the first sync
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
      ask.choose.addons.length > 0 && pick('addons', 'Addon settings and data', `For ${listOf(ask.choose.addons)}.`),
    ].filter(Boolean);
    const addonsHere = status.addons.length;
    const answer = { how: first.how, ...Object.fromEntries(['today', 'timetable', 'addons'].map((k) => [k, first[k]])) };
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

  const PARTS = [
    ['notes', 'Notes and journal', 'With their pictures, files and the questions inside them.'],
    ['cards', 'Flashcards and progress', 'Decks, what you know so far, and your review history. For cards made from notes, keep notes on too.'],
    ['tasks', 'Tasks', 'With their dates, steps, reminders and links.'],
    ['today', 'Today page and timetable', 'Your layout, sticky notes, AI widgets and the timetable you typed.'],
    ['addons', 'Addons', 'Which addons you have and everything they save. That can include grades, a username or other people’s names. Saved sign-ins stay here.'],
  ];
  function parts() {
    return el('div', { class: 'settings-group' }, PARTS.map(([id, title, text]) => row(title, text, toggle(title, status.parts[id], (on) => api.invoke('setPart', id, on), `part-${id}`))),
      status.parts.addons ? addonSwitches() : null);
  }
  const syncs = (title) => el('section', { class: 'pk-sync-part' }, el('h3', {}, title), parts());
  function addonSwitches() {
    if (!status.addons.length) return el('div', { class: 'pk-sync-addons pk-sync-text' }, 'No other addons on this computer.');
    return el('div', { class: 'pk-sync-addons' }, status.addons.map((a) => {
      const notes = [
        a.on && a.needs && `Waits here until the addon is updated to ${a.needs}.`,
        a.on && a.left && `${plural(a.left, 'large file')} ${a.left === 1 ? 'stays' : 'stay'} on this computer.`,
        a.on && a.arriving && 'New data goes in place when PolyKit next starts.',
      ].filter(Boolean).join(' ');
      return row(a.name, notes, a.on && a.arriving ? button('Use It Now', `reload-${a.id}`, () => api.invoke('loadData')) : null, toggle(`Sync ${a.name}`, a.on, (on) => api.invoke('setAddon', a.id, on), `addon-${a.id}`));
    }));
  }

  function offered() {
    if (!offers.length) return null;
    const TEXT = { ready: '', none: 'No version runs on this PolyKit yet.', file: 'It was installed from a file, so install that file here.', unknown: 'The Addon Store can’t be reached right now.' };
    return el('section', { class: 'pk-sync-part' }, el('h3', {}, 'On your other computers'), el('div', { class: 'settings-group' }, offers.map((o) => {
      const r = row(o.name, [`On ${listOf(o.on)}.`, TEXT[o.state]].filter(Boolean).join(' '),
        o.state === 'ready' ? button('View in Store', `get-${o.id}`, act(`get-${o.id}`, 'showAddon', o.id), 'btn-primary') : null,
        button('Hide', `hide-${o.id}`, async () => { await api.invoke('hideOffer', o.id); refreshOffers(); }));
      if (/^data:image\/png;base64,/.test(o.logo || '')) r.firstChild.prepend(el('img', { src: o.logo, alt: '', class: 'pk-sync-logo' }));
      return r;
    })));
  }

  const KINDS = { page: 'Note', note: 'Note title', notebook: 'Notebook title', deck: 'Deck', card: 'Card', task: 'Task', 'sticky note': 'Sticky note', timetable: 'Timetable', addon: 'Addon data' };
  function setAside() {
    if (!status.kept.length) return null;
    return fold('kept', `Set aside for you (${status.kept.length})`,
      el('p', { class: 'pk-sync-text' }, 'When the same thing was changed on two computers and only one version could stay, the other one is kept here for 30 days.'),
      el('div', { class: 'settings-group' }, status.kept.map((k) => el('div', { class: 'pk-sync-kept' },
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

  const NOT = ['Passwords and other saved sign-ins: sign in to Moodle, Canvas or your portal once on each computer', 'PolyKit’s own settings, theme and shortcuts', 'Highlights and documents in the document reader', 'Practice exam results', 'Kip’s level and looks', 'Imported calendars and starred assignments'];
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
        card(el('p', { class: 'pk-sync-lead' }, 'Keep your notes, flashcards, tasks and Today page the same on all your computers, through a hidden folder in your own Google Drive.'),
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
      ...after(),
      setAside(),
      offered(),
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
    const badge = NEEDS.includes(phase) ? 'attention' : busy && Date.now() - busySince >= 1000 ? 'busy' : '';
    const [, text] = now();
    const next = { badge, icon: icon(phase === 'offline' ? 'off' : 'cloud'), description: phase === 'offline' ? 'Offline. Your work is safe here and syncs when you’re back.' : text };
    if (JSON.stringify(next) !== shown) { shown = JSON.stringify(next); cloud.update(next); }
    cloud.setHidden(!status.connected);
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
    return api.invoke('storage', all);
  };
  api.on('storage:ask', sendStorage);

  api.help.addPages([{
    id: 'polykit-sync',
    title: 'PolyKit Sync',
    summary: 'The same notes, flashcards, tasks and Today page on all your computers, through your own Google Drive.',
    icon: 'refresh',
    keywords: ['sync', 'google drive', 'cloud', 'second computer', 'laptop', 'backup', 'copy', 'disconnect', 'delete'],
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
        ['p', 'Two different accounts, say one Moodle account on each? Signing in stays separate. If an addon should stay different on this computer, switch it off here; the others keep syncing it.'],
      ] },
      { id: 'choose', title: 'Choose what syncs', blocks: [
        ['p', 'Each kind of thing has its own switch, on each computer. Switching one off deletes nothing anywhere. Switch it on again and both sides are put together.'],
        ['p', '{ui:Addons} starts off. Switched on, it shows your other computers which addons you have, and copies everything they save. Each addon has a switch of its own. Your other computers offer the addons they are missing; nothing is installed until you do it.'],
        ['p', 'Passwords and other saved sign-ins never leave a computer, so you sign in to Moodle, Canvas or your portal once on each.'],
      ] },
      { id: 'same', title: 'Changed on two computers', blocks: [
        ['p', 'Work on different parts of a note is put together. If the same line was changed on both, you get two notes side by side, the second one named after the computer it comes from. Reviews on two computers both count.'],
        ['p', 'Where only one version can stay, such as a title or an addon’s file, the other one waits under {ui:Set aside for you} for 30 days.'],
      ] },
      { id: 'delete', title: 'Deleting', blocks: [
        ['p', 'What you delete goes to the trash on your other computers too. If you changed it there after that, the change wins and it stays. When you delete a lot at once, PolyKit asks before it does so elsewhere.'],
        ['p', 'Deleted things are cleared from the copy in your Drive after 30 days, the next time PolyKit syncs.'],
      ] },
      { id: 'versions', title: 'Different versions', blocks: [
        ['p', 'Computers with different versions of PolyKit sync with each other. An older one leaves alone what it doesn’t know yet. If it can’t go on without an update, it says so and changes nothing, while the others keep syncing. PolyKit Sync needs PolyKit 4.4 or newer.'],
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
