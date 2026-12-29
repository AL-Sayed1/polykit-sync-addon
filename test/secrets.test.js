'use strict';

// Nothing secret, and nothing that belongs to one computer, may get into the copy: not with the settings, not with what
// addons save, not beside them. Every place PolyKit could keep such a thing gets a mark, and the whole copy is searched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { startGoogle } = require('./google');
const { real, computer, settle, ROOT } = require('./computers');

const skip = real ? false : 'needs PolyKit 4.4 beside this folder (or POLYKIT_DIR)';
const MARK = 'LEAK';
/** Every text in it is a mark that says where it was. */
const marked = (value, at = '') => (Array.isArray(value) ? [`${MARK}:${at}[]`]
  : value && typeof value === 'object' ? { ...Object.fromEntries(Object.entries(value).map(([k, v]) => [k, marked(v, `${at}.${k}`)])), unheard_of: `${MARK}:${at}.unheard_of` }
    : typeof value === 'string' ? `${MARK}:${at}` : value);

/** The copy as somebody with the Google account could read it, and its file names. */
const readAll = (google) => [...google.files.values()].map((f) => { let text = f.bytes.toString('latin1'); try { text = zlib.gunzipSync(f.bytes).toString(); } catch { /* a PDF or a picture */ } return `${f.name}\n${text}`; }).join('\n');

test('no key, token, account, path or id of this computer is in the copy, with everything switched on', { skip }, async () => {
  const google = await startGoogle();
  try {
    const a = await computer(google, 'Laptop', { parts: { settings: true, addons: true } });
    const { getDefaultConfig: defaultConfig } = require(path.join(ROOT, 'src/services/configStore'));
    const NAMES = require(path.join(ROOT, 'src/shared/preferences')).NAMES;
    const whole = marked(defaultConfig());
    // What travels keeps a real value; everything else in the file is a mark.
    Object.assign(whole, {
      ai: { key: `${MARK}:ai`, providers: [{ name: 'x', api_key: `${MARK}:provider` }] },
      mcp: { ...whole.mcp, enabled: true, token: `${MARK}:mcp-token`, host: `${MARK}:mcp-host`, port: 48713 },
      account: { id: `${MARK}:account`, licence: `${MARK}:licence`, email: `${MARK}@example.org` },
      device_id: `${MARK}:device`,
      window: { id: `${MARK}:window`, bounds: { x: 48711 } },
      offline_vault: { folder: `/home/${MARK}/vault` },
      encrypted: `enc:v1:${MARK}`,
      pomodoro: { ...defaultConfig().pomodoro, focus_minutes: 40 },
      study: defaultConfig().study,
      notifier: { ...defaultConfig().notifier, ntfy_topic: `${MARK}:topic` },
      start_view: 'study',
      addons: {
        'my-school': { baseUrl: 'https://school.example', secrets: { token: `enc:${MARK}`, password: `${MARK}:password` } },
        'polykit-sync': { connected: true, account: `${MARK}@gmail.example`, secrets: { refresh: `enc:${MARK}` } },
        gone: { note: `${MARK}:an addon that is not here`, secrets: { token: MARK } },
      },
    });
    a.has.install('my-school', '1.0.0', { name: 'My School' });
    fs.writeFileSync(path.join(a.dir, 'config.json'), JSON.stringify(whole));
    const put = (rel) => { fs.mkdirSync(path.dirname(path.join(a.dir, rel)), { recursive: true }); fs.writeFileSync(path.join(a.dir, rel), `${MARK}:${rel}`); };
    // Files beside what syncs: the cache, sign-ins, logs, the window's own folder, a temporary copy, another addon's folder.
    for (const rel of ['addon-cache/my-school/courses.json', 'secrets.json', 'main.log', 'mcp.json', 'electron/Cookies', 'addon-data/my-school/save.json.tmp', 'addon-data/polykit-sync/client.json', 'addon-data/gone/data.json', 'addons/my-school/client.json', 'backups/one.pkbackup']) put(rel);
    a.has.write('my-school', 'courses.json', '{"mine":1}');
    a.me.preferences.write({ 'timer.focus': 50, theme: { base: 'dark', look: '' }, shortcuts: { 'study.dailyReview': 'Alt+S' } });
    a.me.page('Hello', 'text');
    await a.sync();
    const all = readAll(google);
    assert.ok(all.includes('https://school.example') && all.includes('"value":50') && all.includes('mine'), 'what should travel does');
    const leaks = [...new Set(all.match(new RegExp(`.{0,60}${MARK}.{0,40}`, 'g')) || [])];
    assert.deepStrictEqual(leaks, []);
    assert.ok(![...google.refresh, ...google.access?.keys?.() || []].some((t) => all.includes(t)), 'no Google sign-in');
    assert.ok(!all.includes('48711') && !all.includes('48713') && !all.includes(a.dir) && !all.includes(google.email));
    const names = [...new Set([...all.matchAll(/"set:([^"]+)"/g)].map((m) => m[1]))];
    assert.ok(names.length >= 3 && names.every((n) => NAMES.includes(n) || n.startsWith('shortcut.')), names.join());
    // And another computer writes nothing of that kind over its own.
    const b = await computer(google, 'Desktop', { parts: { settings: true, addons: true } });
    b.has.install('my-school', '1.0.0');
    b.has.set('my-school', { secrets: { token: 'enc:MINE' } });
    const before = JSON.parse(fs.readFileSync(path.join(b.dir, 'config.json'), 'utf8'));
    await b.syncAnswering({ combine: { how: 'combine', settings: 'there', addons: 'there' } });
    await settle(b, a);
    const after = JSON.parse(fs.readFileSync(path.join(b.dir, 'config.json'), 'utf8'));
    assert.deepStrictEqual([after.addons['my-school'].secrets, after.mcp ?? null, after.offline_vault ?? null], [{ token: 'enc:MINE' }, before.mcp ?? null, before.offline_vault ?? null]);
    assert.ok(!JSON.stringify(after).includes(MARK));
  } finally {
    await google.close();
  }
});

test('the settings that travel are a list, and what belongs to one computer is not on it', { skip }, () => {
  const { NAMES, CONFIG } = require(path.join(ROOT, 'src/shared/preferences'));
  const paths = Object.values(CONFIG).map((p) => p.join('.'));
  for (const never of [/token|key$|secret|password|host|(^|[._])port|licen[cs]e|account|email|device|folder|path|url|bounds|zoom/i, /^(mcp|ai|offline_vault|addons|autostart|close_to_tray|auto_update|start_hidden)\b/]) assert.deepStrictEqual(paths.concat(NAMES).filter((n) => never.test(n)), [], String(never));
});
