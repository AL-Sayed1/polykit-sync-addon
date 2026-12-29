'use strict';

// A stand-in for the parts of Google that PolyKit Sync talks to: the sign-in page, tokens, and a Drive with its hidden
// app folder. Strict where Google is (client secret, PKCE, one use of a code), and able to break on purpose.
const http = require('node:http');
const crypto = require('node:crypto');

async function startGoogle({ clientId = 'test-client', clientSecret = 'test-secret', email = 'student@example.edu' } = {}) {
  const codes = new Map();
  const refresh = new Set();
  const access = new Map(); // token -> refresh token
  const files = new Map(); // id -> { id, name, bytes, createdTime, modifiedTime }
  const sessions = new Map();
  const log = [];
  const g = {
    files, log, email, refresh, clientId, clientSecret,
    skew: 0, // what Google's clock says, compared with this one
    fail: null, // (req, url) => status | 'drop' | 'cut' | null
    grant: 'https://www.googleapis.com/auth/drive.appdata',
    quota: Infinity,
    lag: 0, // how many lists a new file is missing from, as Google's sometimes are
    expireTokens() { access.clear(); },
    signOutEverywhere() { access.clear(); refresh.clear(); },
    names: () => [...files.values()].map((f) => f.name).sort(),
  };
  const id = (n = 16) => crypto.randomBytes(n).toString('hex');
  const now = () => new Date(Date.now() + g.skew);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), size: body.length });
    const json = (status, data, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', date: now().toUTCString(), ...headers });
      res.end(data === null ? undefined : JSON.stringify(data));
    };
    const error = (status, reason) => json(status, { error: { code: status, errors: [{ reason }] } });
    const broken = g.fail?.(req, url, body);
    if (broken === 'drop') return req.socket.destroy();
    if (typeof broken === 'number') return error(broken, broken === 403 ? 'userRateLimitExceeded' : 'backendError');

    if (url.pathname === '/auth') {
      const p = url.searchParams;
      if (p.get('client_id') !== clientId || p.get('code_challenge_method') !== 'S256' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(p.get('redirect_uri'))) return json(400, {});
      const code = id();
      codes.set(code, { challenge: p.get('code_challenge'), redirect: p.get('redirect_uri') });
      const back = new URL(p.get('redirect_uri'));
      back.search = new URLSearchParams(g.deny ? { error: 'access_denied', state: p.get('state') } : { state: p.get('state'), code });
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === '/token') {
      const p = new URLSearchParams(body.toString());
      if (p.get('client_id') !== clientId) return json(401, { error: 'invalid_client' });
      if (!p.get('client_secret')) return json(400, { error: 'invalid_request', error_description: 'client_secret is missing.' });
      if (p.get('client_secret') !== clientSecret) return json(401, { error: 'invalid_client' });
      const token = id();
      if (p.get('grant_type') === 'authorization_code') {
        const c = codes.get(p.get('code'));
        codes.delete(p.get('code'));
        const challenge = crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url');
        if (!c || c.challenge !== challenge || c.redirect !== p.get('redirect_uri')) return json(400, { error: 'invalid_grant' });
        const r = `r-${id()}`;
        refresh.add(r);
        access.set(token, r);
        return json(200, { access_token: token, refresh_token: r, expires_in: 3600, scope: g.grant, token_type: 'Bearer' });
      }
      if (!refresh.has(p.get('refresh_token'))) return json(400, { error: 'invalid_grant' });
      access.set(token, p.get('refresh_token'));
      return json(200, { access_token: token, expires_in: 3600, scope: g.grant, token_type: 'Bearer' });
    }
    if (url.pathname === '/revoke') { g.signOutEverywhere(); return json(200, {}); }

    const session = url.pathname === '/session' && sessions.get(url.searchParams.get('id'));
    if (!access.has((req.headers.authorization || '').replace('Bearer ', ''))) return error(401, 'authError');
    const shape = (f) => ({ id: f.id, name: f.name, size: String(f.bytes.length), createdTime: f.createdTime, modifiedTime: f.modifiedTime, md5Checksum: crypto.createHash('md5').update(f.bytes).digest('hex') });
    const put = (f, bytes) => {
      const used = [...files.values()].reduce((n, x) => n + (x === f ? 0 : x.bytes.length), 0);
      if (used + bytes.length > g.quota) return error(403, 'storageQuotaExceeded');
      Object.assign(f, { bytes, modifiedTime: now().toISOString() });
      files.set(f.id, f);
      if (broken === 'cut') return req.socket.destroy(); // done, but the answer never arrives
      return json(200, shape(f));
    };
    const made = (name) => ({ id: id(12), name, createdTime: now().toISOString(), hidden: g.lag });
    if (session) return put(session, body);
    if (url.pathname === '/drive/v3/about') return json(200, { user: { emailAddress: g.email } });
    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      if (url.searchParams.get('spaces') !== 'appDataFolder') return error(403, 'insufficientFilePermissions');
      const prefix = /name contains '([^']*)'/.exec(url.searchParams.get('q') || '')?.[1] || '';
      const list = [...files.values()].filter((f) => { if (f.hidden > 0) { f.hidden -= 1; return false; } return f.name.startsWith(prefix); });
      const size = Math.min(Number(url.searchParams.get('pageSize') || 100), g.pageSize || 1000);
      const at = Number(url.searchParams.get('pageToken') || 0);
      return json(200, { files: list.slice(at, at + size).map(shape), ...(list.length > at + size ? { nextPageToken: String(at + size) } : {}) });
    }
    const one = /^(\/upload)?\/drive\/v3\/files(?:\/([^/]+))?$/.exec(url.pathname);
    if (!one) return error(404, 'notFound');
    const file = one[2] && files.get(one[2]);
    if (one[2] && !file) return error(404, 'notFound');
    if (one[1]) {
      const type = url.searchParams.get('uploadType');
      if (type === 'media') return put(file, body);
      if (type === 'resumable') {
        const s = id();
        sessions.set(s, file || made(JSON.parse(body.toString()).name));
        return json(200, null, { location: `${g.url}/session?id=${s}` });
      }
      const boundary = `--${/boundary=(.+)$/.exec(req.headers['content-type'])[1]}`;
      const second = body.indexOf(boundary, 10);
      const meta = JSON.parse(body.subarray(body.indexOf('\r\n\r\n') + 4, second).toString());
      if (meta.parents?.[0] !== 'appDataFolder') return error(403, 'insufficientFilePermissions');
      const start = body.indexOf('\r\n\r\n', second) + 4;
      return put(made(meta.name), body.subarray(start, body.length - boundary.length - 4));
    }
    if (req.method === 'DELETE') { files.delete(file.id); return json(204, null); }
    if (url.searchParams.get('alt') !== 'media') return json(200, { ...shape(file), trashed: false });
    res.writeHead(200, { date: now().toUTCString(), 'content-length': file.bytes.length });
    if (broken === 'half') { res.write(file.bytes.subarray(0, file.bytes.length >> 1)); return setTimeout(() => req.socket.destroy(), 5); }
    return res.end(file.bytes);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  g.url = `http://127.0.0.1:${server.address().port}`;
  g.client = { id: clientId, secret: clientSecret, authUrl: `${g.url}/auth`, tokenUrl: `${g.url}/token`, revokeUrl: `${g.url}/revoke` };
  g.close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
  return g;
}

/** The person in the browser: follows the sign-in page back to PolyKit. */
async function browse(url) {
  const res = await fetch(url, { redirect: 'manual' });
  const back = res.headers.get('location');
  return back ? (await fetch(back)).text() : '';
}

module.exports = { startGoogle, browse };
