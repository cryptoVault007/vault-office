'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { gunzipSync } = require('node:zlib');
const { openKernel } = require('../compact-kernel.cjs');
const { validateOffice } = require('./format.js');

const runtime = process.env.VAULTOFFICE_QA_RUNTIME || path.join(__dirname, '..');
const archive = path.join(runtime, 'resources/office.asar');
const templates = path.join(__dirname, '../../cryptoVault/public/templates');
const worker = fs.readFileSync(path.join(__dirname, 'legacy-import.js'), 'utf8');

test('legacy conversion worker', { skip: !fs.existsSync(archive) && 'Set VAULTOFFICE_QA_RUNTIME to a prepared editor directory' }, async t => {
  const { read } = openKernel(archive);
  const context = {};
  vm.runInNewContext(read('libs/sheetjs/xlsx.full.min.js').toString(), context);
  const { XLSX } = context;
  async function convert(ext, input) {
    let reply;
    const env = vm.createContext({
      WorkerGlobalScope: function () {}, location: { href: 'https://vault.invalid/vault-legacy.js' },
      navigator: { userAgent: 'Mozilla' }, performance, Response, URL, Blob, File, TextEncoder, TextDecoder,
      setInterval, clearInterval, setTimeout, clearTimeout,
      fetch: async url => new Response(gunzipSync(read(url.slice(1)))),
      importScripts: url => vm.runInContext(read(url.slice(1)).toString(), env, { filename: url }),
      postMessage: msg => { reply = msg; }
    });
    env.self = env;
    vm.runInContext(worker, env);
    const bytes = vm.runInContext('new Uint8Array(' + input.length + ')', env);
    bytes.set(input);
    await env.onmessage({ data: { ext, buffer: bytes.buffer } });
    return reply;
  }

  for (const ext of ['doc', 'xls', 'ppt']) {
    const file = path.join(templates, 'empty.' + ext);
    await t.test('converts ' + ext + ' template to valid OOXML', { skip: !fs.existsSync(file) && 'Missing sibling template' }, async () => {
      const result = await convert(ext, fs.readFileSync(file));
      assert.ifError(result.error);
      await validateOffice(Buffer.from(result.buffer), ext + 'x');
    });
  }

  function sample(ext) {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Test', '中文'], [3, 5], [true, '0012']]), '数据');
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Sheet two']]), '说明');
    return Buffer.from(XLSX.write(book, { type: 'array', bookType: ext }));
  }
  for (const ext of ['xls', 'xlsb']) await t.test('preserves nonempty cells on both sheets for ' + ext, async () => {
    const result = await convert(ext, sample(ext));
    assert.ifError(result.error);
    await validateOffice(Buffer.from(result.buffer), 'xlsx');
    const saved = XLSX.read(new Uint8Array(result.buffer), { type: 'array' }).Sheets;
    assert.equal(saved['数据'].B1.v, '中文');
    assert.equal(saved['数据'].B2.v, 5);
    assert.equal(saved['数据'].B3.v, '0012');
    assert.equal(saved['说明'].A1.v, 'Sheet two');
  });

  await t.test('rejects a mismatched input, macro storage and unsupported extension', async () => {
    const xls = sample('xls');
    const storage = XLSX.CFB.read(xls, { type: 'array' });
    XLSX.CFB.utils.cfb_add(storage, '/VBA/test', new Uint8Array([0]));
    const macro = XLSX.CFB.write(storage, { type: 'buffer' });
    assert.match((await convert('xls', macro)).error, /宏/);
    assert.ok((await convert('doc', xls)).error);
    assert.ok((await convert('xlsm', xls)).error);
    assert.ok((await convert('xlsb', sample('xlsx'))).error);
  });
});
