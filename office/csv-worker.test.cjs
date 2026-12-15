'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { openKernel } = require('../compact-kernel.cjs');

// Use the same SheetJS distribution as the editor, including compacted development kernels.
const runtime = process.env.VAULTOFFICE_QA_RUNTIME || path.join(__dirname, '..');
const archive = path.join(runtime, 'resources/office.asar');
const context = vm.createContext({ TextDecoder, TextEncoder, Uint8Array, ArrayBuffer, importScripts() {} });
context.self = context;
if (fs.existsSync(archive)) {
  vm.runInContext(openKernel(archive).read('libs/sheetjs/xlsx.full.min.js').toString(), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'csv-worker.js'), 'utf8'), context);
}

async function convert(data) {
  let result;
  context.postMessage = message => { result = message; };
  await context.onmessage({ data });
  if (!result.ok) throw Error(result.error);
  return result.data;
}

async function roundTrip(text, edit, operations, saved) {
  let bytes = await convert({ operation: 'csv-to-xlsx', data: text });
  if (edit) {
    const book = context.XLSX.read(new Uint8Array(bytes), { type: 'array' });
    edit(book.Sheets[book.SheetNames[0]]);
    bytes = context.XLSX.write(book, { type: 'array', bookType: 'xlsx' });
  }
  const csv = await convert({ operation: 'export-csv', workbook: new Blob([bytes]), original: new Blob([text]), operations, saved });
  return new TextDecoder().decode(csv);
}

test('CSV worker round trips', { skip: !context.XLSX && 'Set VAULTOFFICE_QA_RUNTIME to a prepared editor directory' }, async t => {
  const records = 'name,phone,city\r\nJohn,100,Shanghai\r\nMary,200,Beijing\r\n';
  await t.test('clearing a middle cell leaves the other fields in place', async () => {
    assert.equal(await roundTrip(records, s => { s.B2.v = ''; }), records.replace('100', ''));
  });
  await t.test('clearing the final field keeps its delimiter even if the SDK drops the cell', async () => {
    for (const edit of [s => { s.C2.v = ''; }, s => { delete s.C2; }]) {
      assert.equal(await roundTrip(records, edit), records.replace('Shanghai', ''));
    }
  });
  await t.test('an emptied final record retains its original width', async () => {
    const clear = s => { delete s.A3; delete s.B3; delete s.C3; };
    assert.equal(await roundTrip(records, clear), records.replace('Mary,200,Beijing', ',,'));
    const cleared = await roundTrip('name\nlast', s => { delete s.A2; });
    assert.equal(cleared, 'name\n""');
    assert.equal(await roundTrip(cleared), cleared);
  });
  await t.test('explicit row and column deletes apply once and Undo restores a deleted field', async () => {
    const removeCol = { row: false, start: 2, count: -1 };
    const removeRow = { row: true, start: 2, count: -1 };
    const next = await roundTrip(records, s => {
      delete s.A3; delete s.B3; delete s.C3; delete s.C1; delete s.C2;
    }, [removeCol, removeRow]);
    assert.equal(next, 'name,phone\r\nJohn,100\r\n');
    assert.equal(await roundTrip(next, null, [removeCol, removeRow], [removeCol, removeRow]), next);
    const restored = await roundTrip('a,b\n1,2\n', s => { s.C1 = { t: 's', v: 'c' }; s['!ref'] = 'A1:C2'; },
      [], [{ row: false, start: 1, count: -1 }]);
    assert.equal(restored, 'a,b,c\n1,2,\n');
  });
  await t.test('inserting a blank row keeps later ragged records aligned', async () => {
    const original = 'a,b,c\nX,Y\n';
    const actual = await roundTrip(original, s => {
      s.A3 = s.A2; s.B3 = s.B2; delete s.A2; delete s.B2; s['!ref'] = 'A1:C3';
    }, [{ row: true, start: 1, count: 1 }]);
    assert.equal(actual, 'a,b,c\n\nX,Y\n');
  });
  await t.test('a column insertion preserves short rows and untouched quoted fields', async () => {
    const original = 'a,b,c\nX,"Y"\nZ\n';
    const actual = await roundTrip(original, s => {
      s.D1 = s.C1; s.C1 = s.B1; s.C2 = s.B2;
      delete s.B1; delete s.B2; s['!ref'] = 'A1:D3';
    }, [{ row: false, start: 1, count: 1 }]);
    assert.equal(actual, 'a,,b,c\nX,,"Y"\nZ\n');
  });
  await t.test('unequal widths, quoted fields, embedded lines and trailing blanks stay independent', async () => {
    const original = 'sep=;\r\nA;B;C\r\n"one;two";"A""B";"x\r\ny"\r\n3;4\r\n5;6;;';
    assert.equal(await roundTrip(original, s => { delete s.B3; }), original.replace('3;4', '3;'));
  });
  await t.test('literal escape-like text survives XLSX serialization', async () => {
    const input = 'code,id\none,SKU_x0041_01\ntwo,_x000A_\nthree,_x005F_\nfour,_x005F_x0041_\nfive,_X0041__x0042_\n';
    assert.equal(await roundTrip(input), input);
    assert.equal(await roundTrip('code,_X0041_\n', s => { s.B1.v = 'A'; }), 'code,A\n');
  });
  await t.test('empty input remains an empty file', async () => {
    assert.equal(await roundTrip(''), '');
  });
});
