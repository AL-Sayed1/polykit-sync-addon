'use strict';

// Google's sign-in for desktop apps: the person's own browser, a page on this computer that catches the answer, and
// PKCE, so the answer is of no use to anyone else. https://developers.google.com/identity/protocols/oauth2/native-app
const http = require('node:http');
const crypto = require('node:crypto');

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const WAIT_MS = 5 * 60 * 1000;
const base64url = (bytes) => bytes.toString('base64url');

class SignInError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // cancelled | timeout | denied | no-drive | setup | offline | failed
  }
}

const page = (title, text) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>PolyKit Sync</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f2eb;color:#1f1a15;font:17px/1.5 system-ui,sans-serif}main{max-width:26rem;padding:2rem;text-align:center}h1{font:600 1.7rem/1.25 Georgia,serif;margin:0 0 .5rem}p{margin:0;color:#584d42}@media(prefers-color-scheme:dark){body{background:#141210;color:#f4efe8}p{color:#b8ada1}}</style>
<main><h1>${title}</h1><p>${text}</p></main></html>`;

async function tokenRequest(client, params, { fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(client.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}), ...params }),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new SignInError('offline', 'Google could not be reached.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  if (res.status >= 500 || res.status === 429) throw new SignInError('offline', 'Google could not be reached.');
  if (data.error === 'invalid_grant') throw new SignInError('denied', 'Google no longer accepts this sign-in.');
  if (data.error === 'invalid_client' || /client_secret/.test(data.error_description || '')) throw new SignInError('setup', 'This copy of PolyKit Sync is not set up for Google.');
  throw new SignInError('failed', 'Google refused the sign-in.');
}

/**
 * Opens the browser and waits for the person. Resolves to { refreshToken, accessToken, expiresAt }.
 * `signal` stops waiting (Cancel in Settings).
 */
async function signIn(client, { openBrowser, signal, fetchImpl, waitMs = WAIT_MS } = {}) {
  const verifier = base64url(crypto.randomBytes(48));
  const state = base64url(crypto.randomBytes(24));
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new SignInError('failed', 'This computer did not let PolyKit wait for Google\'s answer.')));
    server.listen(0, '127.0.0.1', resolve);
  });
  const redirect = `http://127.0.0.1:${server.address().port}`;
  let timer;
  let stop;
  try {
    const answer = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new SignInError('timeout', 'Nobody finished the sign-in in the browser.')), waitMs);
      stop = () => reject(new SignInError('cancelled', 'The sign-in was cancelled.'));
      if (signal?.aborted) stop();
      signal?.addEventListener('abort', stop, { once: true });
      server.on('request', (req, res) => {
        const url = new URL(req.url, redirect);
        const send = (status, html) => {
          res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
          res.end(html);
        };
        const given = url.searchParams;
        // Anything but Google's answer to this very request: another page, or the browser asking for an icon.
        if (req.method !== 'GET' || url.pathname !== '/' || given.get('state') !== state) return send(404, page('Nothing here', 'You can close this tab.'));
        if (given.get('code')) {
          send(200, page('Back to PolyKit', 'PolyKit is finishing the sign-in. You can close this tab.'));
          return resolve(given.get('code'));
        }
        send(200, page('Not connected', 'Nothing was changed. You can close this tab and try again from PolyKit.'));
        return reject(new SignInError('cancelled', 'The sign-in was cancelled.'));
      });
    });
    const url = new URL(client.authUrl);
    url.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirect,
      response_type: 'code',
      scope: SCOPE,
      state,
      code_challenge: base64url(crypto.createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
    });
    answer.catch(() => {}); // reported below, also when the browser does not open
    await openBrowser(url.href);
    const code = await answer;
    const token = await tokenRequest(client, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect }, { fetchImpl });
    if (!String(token.scope || SCOPE).split(' ').includes(SCOPE)) throw new SignInError('no-drive', 'Google Drive was not allowed, so there is nowhere to keep the copy.');
    if (!token.refresh_token) throw new SignInError('failed', 'Google did not finish the sign-in.');
    return { refreshToken: token.refresh_token, accessToken: token.access_token, expiresAt: Date.now() + (token.expires_in || 3600) * 1000 };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    server.close();
    server.closeIdleConnections?.();
  }
}

/** Keeps a working access token. `load`/`save` are the refresh token's place in PolyKit's encrypted settings. */
function createTokens(client, { load, onSignedOut, redact = () => {}, fetchImpl }) {
  let access = null;
  let refreshing = null;
  return {
    set(tokens) { access = { token: tokens.accessToken, expiresAt: tokens.expiresAt }; redact(tokens.accessToken); },
    clear() { access = null; },
    async get({ fresh = false } = {}) {
      if (!fresh && access && access.expiresAt - Date.now() > 60000) return access.token;
      refreshing ||= (async () => {
        const refreshToken = load();
        if (!refreshToken) throw new SignInError('denied', 'Not signed in.');
        try {
          const token = await tokenRequest(client, { grant_type: 'refresh_token', refresh_token: refreshToken }, { fetchImpl });
          access = { token: token.access_token, expiresAt: Date.now() + (token.expires_in || 3600) * 1000 };
          redact(access.token);
          return access.token;
        } catch (err) {
          if (err.code === 'denied') { access = null; onSignedOut?.(); }
          throw err;
        }
      })().finally(() => { refreshing = null; });
      return refreshing;
    },
  };
}

/** Takes PolyKit Sync's access back. This signs out every computer, so it is only for "delete the copy". */
async function revoke(client, refreshToken, { fetchImpl = fetch } = {}) {
  await fetchImpl(client.revokeUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: refreshToken }), signal: AbortSignal.timeout(20000) });
}

module.exports = { signIn, createTokens, revoke, SignInError, SCOPE };
