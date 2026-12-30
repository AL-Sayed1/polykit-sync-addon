'use strict';

// The few requests PolyKit Sync makes to Google Drive, all inside its own hidden folder (appDataFolder).
const { randomId } = require('./util');

const TRIES = 4;
const SMALL = 5 * 1024 * 1024;
const FIELDS = 'id,name,size,createdTime,modifiedTime,md5Checksum';

class DriveError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.code = code; // offline | signed-out | full | gone | busy | refused
    this.status = status;
  }
}

function createDrive({ baseUrl = 'https://www.googleapis.com', tokens, fetchImpl = fetch, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
  let serverTime = 0; // Google's clock as last seen, and this computer's at that moment
  let seenAt = 0;

  async function request(method, url, { headers = {}, body, timeoutMs = 60000, raw = false } = {}) {
    const target = new URL(url, baseUrl);
    if (target.origin !== new URL(baseUrl).origin) throw new DriveError('refused', 'Google answered with an address elsewhere.');
    let fresh = false;
    for (let attempt = 1; ; attempt += 1) {
      const token = await tokens.get({ fresh });
      let res = null;
      let failure = null;
      try {
        res = await fetchImpl(target, { method, headers: { ...headers, authorization: `Bearer ${token}` }, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      } catch {
        failure = new DriveError('offline', 'Google Drive could not be reached.');
      }
      if (res) {
        const date = Date.parse(res.headers.get('date') || '');
        if (Number.isFinite(date)) { serverTime = date; seenAt = Date.now(); }
        if (res.ok) {
          if (raw) return res;
          try {
            return res.status === 204 ? null : await res.json();
          } catch {
            failure = new DriveError('offline', 'The answer from Google Drive was cut off.');
          }
        } else {
          const reason = (await res.json().catch(() => null))?.error?.errors?.[0]?.reason || '';
          if (res.status === 401) {
            if (fresh) throw new DriveError('signed-out', 'Google no longer accepts this sign-in.', 401);
            fresh = true;
            continue;
          }
          if (res.status === 404) throw new DriveError('gone', 'The file is no longer in Google Drive.', 404);
          if (reason === 'storageQuotaExceeded') throw new DriveError('full', 'Your Google Drive is full.', res.status);
          if (['insufficientPermissions', 'insufficientFilePermissions', 'appNotAuthorizedToFile'].includes(reason)) throw new DriveError('signed-out', 'PolyKit Sync may no longer use its folder in Google Drive.', res.status);
          failure = res.status === 429 || res.status >= 500 || /rateLimit/i.test(reason)
            ? new DriveError('busy', 'Google Drive is busy.', res.status)
            : new DriveError('refused', `Google Drive refused a request (${res.status}${reason ? ` ${reason}` : ''}).`, res.status);
          if (failure.code === 'refused') throw failure;
        }
      }
      // Creating a file twice is harmless here: names say what a file holds, and spare ones are cleared later.
      if (attempt >= TRIES) throw failure;
      await sleep(500 * 2 ** attempt * (0.7 + Math.random() * 0.6));
    }
  }

  return {
    /** Google's time, so nothing depends on this computer's clock. */
    now: () => (serverTime ? serverTime + (Date.now() - seenAt) : Date.now()),

    async list(prefix = '') {
      const files = [];
      let pageToken = '';
      do {
        const query = new URLSearchParams({
          spaces: 'appDataFolder', pageSize: '1000', fields: `nextPageToken,files(${FIELDS})`,
          ...(prefix ? { q: `name contains '${prefix}'` } : {}), ...(pageToken ? { pageToken } : {}),
        });
        const res = await request('GET', `/drive/v3/files?${query}`);
        files.push(...(res.files || []));
        pageToken = res.nextPageToken || '';
      } while (pageToken);
      return files.filter((f) => f.name.startsWith(prefix));
    },

    async read(id) {
      for (let attempt = 1; ; attempt += 1) {
        const res = await request('GET', `/drive/v3/files/${encodeURIComponent(id)}?alt=media`, { raw: true, timeoutMs: 10 * 60 * 1000 });
        try {
          return Buffer.from(await res.arrayBuffer());
        } catch {
          if (attempt >= TRIES) throw new DriveError('offline', 'A download from Google Drive was cut off.');
          await sleep(500 * 2 ** attempt);
        }
      }
    },

    async create(name, bytes) {
      const meta = { name, parents: ['appDataFolder'] };
      if (bytes.length > SMALL) return resumable('POST', `/upload/drive/v3/files?uploadType=resumable&fields=${FIELDS}`, meta, bytes);
      const boundary = `polykit-${randomId(12)}`;
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\ncontent-type: application/octet-stream\r\n\r\n`),
        bytes, Buffer.from(`\r\n--${boundary}--`),
      ]);
      return request('POST', `/upload/drive/v3/files?uploadType=multipart&fields=${FIELDS}`, { headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body, timeoutMs: 5 * 60 * 1000 });
    },

    /** Replaces a file's content in one step: a reader sees the old one or the new one, never half. */
    async replace(id, bytes) {
      if (bytes.length > SMALL) return resumable('PATCH', `/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=resumable&fields=${FIELDS}`, {}, bytes);
      return request('PATCH', `/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=media&fields=${FIELDS}`, { headers: { 'content-type': 'application/octet-stream' }, body: bytes, timeoutMs: 5 * 60 * 1000 });
    },

    async remove(id) {
      try {
        await request('DELETE', `/drive/v3/files/${encodeURIComponent(id)}`);
      } catch (err) {
        if (err.code !== 'gone') throw err;
      }
    },

    /** Whether a file is still there, asked for by its id: a list can be a little behind. */
    async has(id) {
      try {
        const file = await request('GET', `/drive/v3/files/${encodeURIComponent(id)}?fields=id,trashed`);
        return !file.trashed;
      } catch (err) {
        if (err.code === 'gone') return false;
        throw err;
      }
    },

    async account() {
      const { user } = await request('GET', '/drive/v3/about?fields=user(emailAddress)');
      return user?.emailAddress || '';
    },
  };

  async function resumable(method, url, meta, bytes) {
    const start = await request(method, url, { raw: true, headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-length': String(bytes.length) }, body: JSON.stringify(meta) });
    const location = start.headers.get('location');
    if (!location) throw new DriveError('refused', 'Google Drive did not start the upload.');
    return request('PUT', location, { headers: { 'content-type': 'application/octet-stream' }, body: bytes, timeoutMs: 30 * 60 * 1000 });
  }
}

module.exports = { createDrive, DriveError };
