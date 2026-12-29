'use strict';

// Writes client.json, which the packed addon needs to sign in to Google. The release build gives the value in
// GOOGLE_CLIENT_SECRET (a secret of this repository's Actions); it is never printed and never committed.
const fs = require('node:fs');
const path = require('node:path');

const secret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
const releasing = process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main';
if (!secret) {
  // Pull requests from other people's copies get no secrets: they are checked and tested without one.
  console.error('GOOGLE_CLIENT_SECRET is not set, so this build cannot sign in to Google.');
  process.exit(releasing ? 1 : 0);
}
if (!/^[\w-]{20,80}$/.test(secret)) {
  console.error('GOOGLE_CLIENT_SECRET does not look like a Google client secret.');
  process.exit(1);
}
fs.writeFileSync(path.join(__dirname, '..', 'client.json'), `${JSON.stringify({ secret })}\n`, { mode: 0o600 });
console.log('client.json written.');
