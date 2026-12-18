'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { attach } = require('../protocol.cjs');
const { sources, buildFiles } = require('../build.cjs');
const samples = require('./protocol-v2.json');

test('the JavaScript example and its fixtures ship only in the source archive', () => {
  const hashes = sources();
  for (const file of ['protocol.cjs', 'examples/protocol-v2.json', 'examples/managed-host.cjs', 'examples/sample.docx']) {
    assert.equal(Object.hasOwn(hashes, file), false, file);
    assert.ok(buildFiles.includes(file), file);
  }
});

function decode(chunks) {
  const child = Object.assign(new EventEmitter(), { stdin: new EventEmitter(), stdout: new EventEmitter() });
  const frames = [];
  let failure;
  attach(child, ({ meta, bytes }) => frames.push({ meta, dataHex: bytes.toString('hex') }), error => { failure = error; });
  for (const bytes of chunks) child.stdout.emit('data', bytes);
  child.stdout.emit('end');
  return { frames, failure };
}

test('the standalone host decodes public v2 samples in split or joined pipe reads', () => {
  assert.equal(samples.version, 2);
  const stream = Buffer.from(samples.valid.map(frame => frame.hex).join(''), 'hex');
  const expected = samples.valid.map(({ meta, dataHex }) => ({ meta, dataHex }));
  for (const chunks of [[stream], Array.from(stream, byte => Buffer.from([byte]))]) {
    const { frames, failure } = decode(chunks);
    assert.ifError(failure);
    assert.deepEqual(frames, expected);
  }
});

test('the standalone host rejects every malformed sample without delivering a frame', () => {
  for (const { name, hex } of samples.invalid) {
    const { frames, failure } = decode([Buffer.from(hex, 'hex')]);
    assert.ok(failure, name);
    assert.equal(frames.length, 0, name);
  }
});
