'use strict';

// The copy in Google Drive, inside PolyKit Sync's hidden folder:
//
//   head-<computer>.gz   everything one computer holds: for each item the version it has (never the content), which
//                        packs the content is in, and the computer's name. Only that computer writes it.
//   pack-<id>.gz         the content of the versions sent in one go: { "<hash>": <item> }. Never changed once written.
//   file-<sha1>.<ext>    a picture or document, named by its content. Never changed.
//
// Content goes up first and the head last, so an upload that is cut off changes nothing for anyone.
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { hashOf, randomId } = require('./util');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const FORMAT = 1;
const PACK_BYTES = 6 * 1024 * 1024; // of JSON
const MARKER = 'head-deleted';
const MAX_UNZIPPED = 512 * 1024 * 1024;

const pack = async (value) => gzip(Buffer.from(JSON.stringify(value)));
const unpack = async (bytes) => JSON.parse((await gunzip(bytes, { maxOutputLength: MAX_UNZIPPED })).toString('utf8'));

function createCopy(drive) {
  const heads = new Map(); // file id -> { stamp, head }
  const fileId = new Map(); // name -> id, for packs and files

  return {
    now: drive.now,

    /** Every computer's head: [{ fileId, head }]. Only changed ones are fetched again. A damaged one is `head: null`.
     * Null when the copy is being deleted. */
    async heads() {
      const list = await drive.list('head-');
      if (list.some((f) => f.name === MARKER)) return null;
      const seen = new Set();
      for (const f of list) {
        seen.add(f.id);
        const stamp = `${f.md5Checksum || ''}:${f.modifiedTime}:${f.size}`;
        if (heads.get(f.id)?.stamp === stamp) continue;
        let head = null;
        try {
          head = await unpack(await drive.read(f.id));
          if (!head || typeof head.items !== 'object' || !head.device?.id) head = null;
        } catch (err) {
          if (err.code === 'gone') { seen.delete(f.id); continue; }
          if (err.code) throw err; // Drive's trouble, not the file's
        }
        heads.set(f.id, { stamp, head, name: f.name });
      }
      for (const id of [...heads.keys()]) if (!seen.has(id)) heads.delete(id);
      return [...heads].map(([id, { head, name }]) => ({ fileId: id, name, head }));
    },

    /** Whether this computer's own head is still there, when the list does not show it. */
    headThere: (id) => drive.has(id),

    /** Everything in the folder, by name, as Drive lists it now. */
    async files() {
      const list = await drive.list();
      fileId.clear();
      for (const f of list) if (!f.name.startsWith('head-')) fileId.set(f.name, f.id);
      return new Map(list.map((f) => [f.name, f]));
    },

    /** The content of `hashes` out of the packs that say they hold it: Map hash -> item. What cannot be found is left out. */
    async contents(hashes, packs) {
      const out = new Map();
      const wanted = new Set(hashes);
      for (const [name, holds] of packs) {
        if (!holds.some((h) => wanted.has(h) && !out.has(h))) continue;
        const id = fileId.get(name);
        if (!id) continue;
        let content;
        try {
          content = await unpack(await drive.read(id));
        } catch (err) {
          if (err.code && err.code !== 'gone') throw err;
          continue; // gone or damaged: another pack may have it
        }
        // Only what is really what it says it is.
        for (const [hash, value] of Object.entries(content)) if (wanted.has(hash) && hashOf(value) === hash) out.set(hash, value);
      }
      return out;
    },

    /** Uploads content, in packs of a few megabytes: [[name, [hash, …]], …]. */
    async addContents(contents, onPack = () => {}) {
      const made = [];
      let batch = {};
      let bytes = 0;
      const flush = async () => {
        if (!Object.keys(batch).length) return;
        const name = `pack-${randomId(10)}.gz`;
        const file = await drive.create(name, await pack(batch));
        fileId.set(name, file.id);
        made.push([name, Object.keys(batch)]);
        onPack(name, Object.keys(batch));
        batch = {};
        bytes = 0;
      };
      for (const [hash, value] of contents) {
        const size = JSON.stringify(value).length;
        if (bytes && bytes + size > PACK_BYTES) await flush();
        batch[hash] = value;
        bytes += size;
      }
      await flush();
      return made;
    },

    hasFile: (name) => fileId.has(name),
    async addFile(name, bytes) {
      const file = await drive.create(name, bytes);
      fileId.set(name, file.id);
    },
    async readFile(name) {
      return fileId.has(name) ? drive.read(fileId.get(name)) : null;
    },
    async removeByName(name) {
      if (fileId.has(name)) await drive.remove(fileId.get(name));
      fileId.delete(name);
    },

    /** Writes this computer's head in one step. */
    async writeHead(id, head) {
      const bytes = await pack(head);
      const file = id ? await drive.replace(id, bytes) : await drive.create(`head-${head.device.id}.gz`, bytes);
      heads.set(file.id, { stamp: `${file.md5Checksum || ''}:${file.modifiedTime}:${file.size}`, head, name: file.name });
      return file.id;
    },
    async removeHead(id) {
      await drive.remove(id);
      heads.delete(id);
    },

    /**
     * Deletes the whole copy. A marker goes up first and is deleted last, so a computer that looks in the middle of it
     * stops and asks instead of putting its part back.
     */
    async clear() {
      const marker = await drive.create(MARKER, Buffer.alloc(1));
      for (let round = 0; round < 3; round += 1) {
        const list = (await drive.list()).filter((f) => f.id !== marker.id);
        if (!list.length) break;
        for (const f of list) await drive.remove(f.id);
      }
      await drive.remove(marker.id);
      heads.clear();
      fileId.clear();
    },
    /** Takes away what an interrupted clear() left, before a new copy is started. */
    async removeMarkers() {
      for (const f of await drive.list(MARKER)) await drive.remove(f.id);
    },
    forget() { heads.clear(); fileId.clear(); },
  };
}

module.exports = { createCopy, FORMAT };
