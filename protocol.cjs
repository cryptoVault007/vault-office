'use strict';

// JavaScript implementation for examples/managed-host.cjs. The editor uses src-tauri/src/wire.rs.
const { constants } = require('node:buffer');
const { createHash, randomUUID } = require('node:crypto');
const limits = Object.freeze({ metadata: 64 * 1024, chunk: 256 * 1024, office: constants.MAX_LENGTH });
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const validLength = (length, max, min = 1) => Number.isSafeInteger(length) && length >= min && length <= max;
const isCsv = name => typeof name === 'string' && name.toLowerCase().endsWith('.csv');

// Protocol v2 uses two inherited byte streams. Pipe reads may split or join frames.
function attach(peer, onFrame, onDisconnect) {
  const input = peer.stdout, output = peer.stdin;
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let queued = Buffer.alloc(0), ended = false;
  function stop(error) {
    if (ended) return;
    ended = true;
    input.off('data', receive);
    onDisconnect(error);
  }
  function receive(bytes) {
    if (ended) return;
    queued = queued.length ? Buffer.concat([queued, bytes]) : bytes;
    try {
      let offset = 0;
      while (queued.length - offset >= 8) {
        const header = queued.readUInt32BE(offset), size = queued.readUInt32BE(offset + 4);
        if (!validLength(header, limits.metadata) || size > limits.chunk) throw Error('invalid frame length');
        const start = offset + 8, end = start + header + size;
        if (end > queued.length) break;
        const meta = JSON.parse(utf8.decode(queued.subarray(start, start + header)));
        if (!meta || !validId(meta.type) || (size && !['CHUNK', 'HOST_ICON'].includes(meta.type))) throw Error('invalid frame type');
        Promise.resolve(onFrame({ meta, bytes: queued.subarray(start + header, end) })).catch(stop);
        offset = end;
      }
      queued = queued.subarray(offset);
    } catch (error) { stop(error); }
  }
  input.on('data', receive);
  input.on('error', stop);
  output.on('error', stop);
  input.once('end', () => stop(queued.length ? Error('truncated frame') : undefined));
  peer.once('error', stop);
  return {
    send(type, fields = {}, bytes = Buffer.alloc(0)) {
      if (ended || !output.writable) return Promise.reject(Error('connection closed'));
      const meta = Buffer.from(JSON.stringify({ ...fields, type }));
      if (!validId(type) || meta.length > limits.metadata || !Buffer.isBuffer(bytes) || bytes.length > limits.chunk ||
          (bytes.length && type !== 'CHUNK' && type !== 'HOST_ICON')) return Promise.reject(Error('invalid outbound frame'));
      const prefix = Buffer.allocUnsafe(8);
      prefix.writeUInt32BE(meta.length);
      prefix.writeUInt32BE(bytes.length, 4);
      return new Promise((ok, fail) => output.write(Buffer.concat([prefix, meta, bytes]), error => error ? fail(error) : ok()));
    },
    close() { output.end(); stop(); }
  };
}

async function sendFile(wire, type, fields, bytes, active = () => true) {
  const csvSave = type === 'SAVE' && isCsv(fields.fileName);
  const allowEmpty = csvSave || (type === 'OPEN' && typeof fields.readonly === 'boolean' && isCsv(fields.fileName));
  if (!validId(fields.id) || !Buffer.isBuffer(bytes) || (!bytes.length && !allowEmpty)) throw Error('invalid file');
  const check = () => { if (!active()) throw Error('transfer ended'); };
  check();
  await wire.send(type, { ...fields, length: bytes.length });
  for (let offset = 0; offset < bytes.length; offset += limits.chunk) {
    check();
    await wire.send('CHUNK', { id: fields.id, offset }, bytes.subarray(offset, offset + limits.chunk));
  }
  check();
  await wire.send('END', { id: fields.id });
}

class Transfer {
  constructor(meta, maxBytes = limits.office, allowEmpty = false) {
    if (!validId(meta.id) || !validLength(meta.length, Math.min(maxBytes, constants.MAX_LENGTH), allowEmpty ? 0 : 1)) throw Error('invalid transfer length');
    this.meta = meta;
    this.received = 0;
    this.parts = [];
  }
  append(meta, bytes) {
    if (this.parts === null || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > limits.chunk || meta.id !== this.meta.id ||
        meta.offset !== this.received || this.received + bytes.length > this.meta.length) throw Error('invalid file chunk');
    let offset = 0;
    while (offset < bytes.length) {
      const position = this.received % limits.chunk;
      if (!position) this.parts.push(Buffer.allocUnsafe(Math.min(limits.chunk, this.meta.length - this.received)));
      const part = this.parts[this.parts.length - 1];
      const copied = bytes.copy(part, position, offset, offset + Math.min(bytes.length - offset, part.length - position));
      this.received += copied;
      offset += copied;
    }
  }
  finish(id) {
    if (this.parts === null || id !== this.meta.id || this.received !== this.meta.length) throw Error('incomplete transfer');
    const result = Buffer.concat(this.parts, this.received);
    this.clear();
    return result;
  }
  clear() {
    for (const part of this.parts || []) part.fill(0);
    this.parts = null;
  }
}

const historyLimit = 64;
const reject = (meta, code) => ({ type: 'REJECTED', id: meta.id, document: meta.document, code });

function sameRequest(a, b) {
  return ['document', 'base', 'generation', 'length', 'sha256'].every(key => a[key] === b[key]);
}

class ManagedSaves {
  constructor() {
    this.highest = 0;
    this.requests = new Map();
    this.transfers = new Map();
  }

  begin(meta, doc, documentCount) {
    const sequence = /^s([1-9]\d{0,15})$/.exec(meta.id);
    const budget = Math.min(limits.office, Math.floor(require('node:os').freemem() / 3));
    if (!sequence || !Number.isSafeInteger(Number(sequence[1])) || !validId(meta.document) || !validId(meta.base) ||
        !Number.isSafeInteger(meta.generation) || meta.generation <= 0 || !/^[a-f0-9]{64}$/.test(meta.sha256) ||
        !validLength(meta.length, Math.max(budget, 0), 0)) throw Error('独立编辑器保存请求无效');
    const previous = this.transfers.get(meta.id);
    if (previous) {
      // A repeated header can precede the first chunk. A partially sent frame must finish or disconnect.
      if (!previous.offset && sameRequest(previous.meta, meta)) return;
      throw Error('保存分块尚未结束');
    }
    if (this.transfers.size >= Math.max(1, documentCount)) throw Error('独立编辑器保存传输数超限');
    const entry = { meta, offset: 0, doc };
    this.transfers.set(meta.id, entry);
    const known = this.requests.get(meta.id);
    if (!this.allowed(doc)) {
      entry.rejection = 'access-or-version';
      this.highest = Math.max(this.highest, Number(sequence[1]));
      return;
    }
    if (meta.length === 0 && !isCsv(doc?.routes?.fileName)) {
      entry.rejection = 'empty-office';
      this.highest = Math.max(this.highest, Number(sequence[1]));
      return;
    }
    if (Number(sequence[1]) <= this.highest) {
      if (!known || !doc || doc.routes.readonly) entry.rejection = known ? 'access-or-version' : 'UNCONFIRMED';
      else if (!sameRequest(known.meta, meta)) entry.rejection = 'request-mismatch';
      else { entry.request = known; entry.hash = createHash('sha256'); }
      return;
    }
    this.highest = Number(sequence[1]);
    const request = { meta: { id: meta.id, document: meta.document, base: meta.base, generation: meta.generation,
      length: meta.length, sha256: meta.sha256 } };
    this.requests.set(meta.id, request);
    entry.request = request;
    if (!doc || doc.routes.readonly || doc.unconfirmed || doc.saving || meta.base !== doc.version || meta.generation <= doc.generation) {
      request.result = reject(meta, 'access-or-version');
      this.trim();
      return;
    }
    doc.saving = meta.id;
    entry.transfer = new Transfer(meta, limits.office, true);
    entry.hash = createHash('sha256');
  }

  allowed(doc) {
    if (!doc || doc.routes.readonly) return false;
    try { doc.routes.check(); return true; } catch { return false; }
  }

  trim() {
    if (this.requests.size <= historyLimit) return;
    let completed = 0;
    for (const request of this.requests.values()) if (request.result) completed++;
    for (const [id, request] of this.requests) {
      if (completed <= historyLimit) break;
      if (request.result) { this.requests.delete(id); completed--; }
    }
  }

  chunk(meta, bytes) {
    const entry = this.transfers.get(meta.id);
    if (!entry || !bytes.length || meta.offset !== entry.offset || entry.offset + bytes.length > entry.meta.length) throw Error('保存分块无效');
    if (!entry.rejection && !this.allowed(entry.doc)) {
      entry.rejection = 'access-or-version';
      if (entry.transfer) {
        entry.transfer.clear();
        entry.doc.saving = null;
        entry.request.result = reject(entry.meta, entry.rejection);
        this.trim();
      }
      entry.hash = entry.transfer = null;
    }
    entry.transfer?.append(meta, bytes);
    entry.hash?.update(bytes);
    entry.offset += bytes.length;
  }

  async end(id, active) {
    const entry = this.transfers.get(id);
    if (!entry || entry.offset !== entry.meta.length) throw Error('保存数据不完整');
    this.transfers.delete(id);
    const { meta, request, doc, transfer } = entry;
    if (entry.rejection) return reject(meta, entry.rejection);
    if (entry.hash && entry.hash.digest('hex') !== meta.sha256) {
      if (transfer) {
        transfer.clear();
        doc.saving = null;
        request.result = reject(meta, 'request-mismatch');
        this.trim();
      }
      return reject(meta, 'request-mismatch');
    }
    if (transfer) {
      const payload = transfer.finish(id);
      request.task = (async () => {
        try {
          if (!active(doc)) throw Error('文档已关闭');
          doc.routes.check();
          await doc.routes.save(payload);
          if (!active(doc)) return reject(meta, 'UNCONFIRMED');
          doc.generation = meta.generation;
          doc.version = randomUUID();
          return { type: 'COMMITTED', id, document: doc.id, generation: doc.generation, version: doc.version };
        } catch (error) {
          if (error.code === 'UNCONFIRMED') doc.unconfirmed = true;
          return reject(meta, error.code === 'UNCONFIRMED' ? 'UNCONFIRMED' : 'save-failed');
        } finally {
          doc.saving = null;
          payload.fill(0);
        }
      })();
      request.result = await request.task;
      delete request.task;
      this.trim();
    }
    const result = request.result || await request.task;
    if (!active(doc) || !this.allowed(doc)) return reject(meta, 'access-or-version');
    return result;
  }

  clear() {
    for (const entry of this.transfers.values()) entry.transfer?.clear();
    this.transfers.clear();
    this.requests.clear();
  }
}

// Older v1 editors included id (null for the window close button) after a
// successful close. Unlabelled unsolicited closes could also mean a lost renderer.
function interruptedClose(meta) {
  if (meta.reason === undefined) return meta.id !== null && !validId(meta.id);
  return meta.reason !== 'closed' && meta.reason !== 'revoked';
}

module.exports = { attach, sendFile, Transfer, ManagedSaves, limits, validId, interruptedClose };
