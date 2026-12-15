'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { gunzipSync } = require('node:zlib');
const { openKernel } = require('../compact-kernel.cjs');

const runtime = process.env.VAULTOFFICE_QA_RUNTIME || path.join(__dirname, '..');
const archive = path.join(runtime, 'resources/office.asar');

// Stub only browser services. The parser, cell dependencies and binary file
// readers/writers come from the actual pinned spreadsheet SDK.
function loadSdk(read) {
  const dom = new Proxy(function () {}, {
    get: (target, key) => key === Symbol.toPrimitive ? () => 0 : Object.hasOwn(target, key) ? target[key] : dom,
    apply: () => dom, construct: () => dom
  });
  const context = vm.createContext({
    document: dom, jQuery: dom, $: dom, Image: dom, HTMLCanvasElement: dom, HTMLElement: dom,
    location: { href: 'https://vault-editor.invalid', protocol: 'https:' },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/124', platform: 'Win32', language: 'zh-CN' },
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, addEventListener() {},
    devicePixelRatio: 1, screen: { width: 1000, height: 800 }
  });
  context.window = context.self = context;
  for (const file of ['web-apps/vendor/xregexp/xregexp-all-min.js', 'web-apps/vendor/underscore/underscore-min.js',
    'sdkjs/cell/sdk-all-min.js', 'sdkjs/cell/sdk-all.js', 'libs/sheetjs/xlsx.full.min.js']) {
    vm.runInContext(read(file).toString(), context, { filename: file });
  }
  const code = read('web-apps/apps/spreadsheeteditor/main/code.js').toString();
  const start = code.indexOf('define("spreadsheeteditor/main/app/view/NamedRangeEditDlg"');
  context.SSE = { Views: {} };
  context.Common = { Views: { AdvancedSettingsWindow: { extend: prototype => ({ prototype }) } } };
  context.define = (_, __, factory) => factory();
  vm.runInContext(code.slice(start, code.indexOf(',define(', start)), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'excel-compat.js'), 'utf8'), context);
  context.AscCommonExcel.getFormulasInfo();
  context.Asc.editor = { frameManager: { isOleEditor: () => false }, sendEvent() {}, asc_GetCalcSettings() {} };
  context.AscCommon.g_oTableId.init();
  context.AscCommon.History.TurnOff();
  return context;
}

async function converter(read) {
  const dir = 'sdkjs/common/wasm/x2t/';
  const worker = { AscCommon: {} };
  vm.compileFunction(read(dir + 'x2t_helper.js').toString(), ['self', 'AscCommon'])(worker, worker.AscCommon);
  const x2t = worker.AscCommon.x2t;
  x2t.setFontSources([]);
  const mod = { wasmBinary: gunzipSync(read(dir + 'x2t.wasm.br')) };
  await new Promise((resolve, reject) => {
    mod.onRuntimeInitialized = resolve;
    mod.onAbort = reject;
    vm.compileFunction(read(dir + 'x2t.js').toString(), ['Module', 'require', '__dirname'])(mod, require, __dirname);
  });
  x2t.createWorkingDirectories(mod);
  x2t.x2tModule = mod;
  x2t.isReady = true;
  return x2t;
}

test('Excel compatibility', { skip: !fs.existsSync(archive) && 'Set VAULTOFFICE_QA_RUNTIME to a prepared editor directory' }, async t => {
  const { read } = openKernel(archive);
  const context = loadSdk(read);
  const { AscCommonExcel: ex, XLSX, vaultExcelSaveProblem } = context;
  const x2t = await converter(read);
  const input = XLSX.utils.book_new();
  const formulas = [
    'SUM(B1,1)',
    '_xlfn.LET(_xlpm.x,B1,_xlpm.x+1)',
    '_xlfn.LAMBDA(_xlpm.x,_xlpm.x+1)(B1)',
    '_xlfn.XLOOKUP(B1,{1,2,3},{10,20,30})',
    '_xlfn.REDUCE(B1,{1,0},_xlfn.LAMBDA(_xlpm.a,_xlpm.b,_xlpm.a+_xlpm.b))'
  ];
  const sheet = XLSX.utils.aoa_to_sheet([[3, 2], [3], [3], [20], [3]]);
  formulas.forEach((formula, i) => { sheet['A' + (i + 1)].f = formula; });
  XLSX.utils.book_append_sheet(input, sheet, 'Test');
  async function open(bytes) {
    const { binary } = await x2t.convertToBin(Buffer.from(bytes), 'test.xlsx', 'xlsx');
    const book = new ex.Workbook(new ex.asc_CHandlersList({}), context.Asc.editor, true);
    ex.g_DefNameWorksheet = new ex.Worksheet(book, -1);
    new ex.BinaryFileReader().Read(binary, book);
    book.dependencyFormulas.buildDependency();
    return book;
  }
  async function exportXlsx(book) {
    const binary = new ex.BinaryFileWriter(book).Write(true, false);
    const output = await x2t.convertFromBin({ binary: Buffer.from(binary), fileName: 'save.bin', targetExt: 'xlsx', medias: {} });
    return output.binary;
  }
  const wbModel = await open(XLSX.write(input, { type: 'array', bookType: 'xlsx' }));
  const ws = wbModel.aWorksheets[0];
  const values = sheet => formulas.map((_, i) => sheet.getRange2('A' + (i + 1)).getValue());
  function evaluate(text) {
    const parser = new ex.parserFormula(text, null, ws);
    assert.ok(parser.parse(), text);
    return parser.calculate().toString();
  }

  await t.test('the existing formula groups and completion menu list compatible functions without custom code', () => {
    const view = Object.assign(Object.create(ex.WorkbookView.prototype), { model: wbModel, getDefinedNames: () => [] });
    view.initFormulasList();
    const menu = [];
    view._getEditableFunctions(1, 'lamb', menu);
    assert.deepEqual(menu.map(item => item.asc_getName()), ['LAMBDA']);
    const api = Object.assign(Object.create(context.Asc.spreadsheet_api.prototype), { wb: view, formulasList: ex.getFormulasInfo() });
    const logic = api.asc_getFormulasInfo().find(group => group.asc_getGroupName() === 'Logical');
    assert.equal(logic.asc_getFormulasArray().filter(item => item.asc_getLocaleName() === 'LET').length, 1);
    const info = api.asc_getCustomFunctionInfo('REDUCE');
    assert.match(info.asc_getDescription(), /累积值/);
    assert.equal(info.asc_getArg()[0].asc_getIsOptional(), true);
    assert.equal(ex.cFormulaFunction.LAMBDA, undefined);
  });

  await t.test('editing a precedent, saving and reopening preserves formula text and updated results', async () => {
    assert.deepEqual(values(ws), ['3', '3', '3', '20', '3']);
    ws.getRange2('B1').setValue('3');
    assert.deepEqual(values(ws), ['4', '4', '4', '30', '4']);
    assert.equal(vaultExcelSaveProblem({ wbModel }), '');
    const saved = (await open(await exportXlsx(wbModel))).aWorksheets[0];
    context.AscCommon.History.Set_LogicDocument(wbModel);
    assert.deepEqual(values(saved), values(ws));
    assert.deepEqual(formulas.map((_, i) => saved.getRange2('A' + (i + 1)).getFormula()), formulas);
  });

  await t.test('a report retains print titles and area, including explicit edits, removal and an ordinary namesake', async () => {
    const report = XLSX.utils.book_new();
    const data = XLSX.utils.aoa_to_sheet([
      ['Account', 'Amount'], ['Sales', 100], ['Other', 200], ['Total', 300],
      ['Sales only', 100], ['Tax', 13], ['Visible total', 300], ['Subtotal', 300]
    ]);
    data.B4.f = 'SUM(B2:B3)';
    data.B5.f = 'SUMIFS(B2:B3,A2:A3,"Sales")';
    data.B6.f = 'ROUND(B2*13%,2)';
    data.B7.f = 'SUBTOTAL(109,B2:B3)';
    data.B8.f = '_xlfn.AGGREGATE(9,6,B2:B3)';
    XLSX.utils.book_append_sheet(report, data, 'Annual Report');
    XLSX.utils.book_append_sheet(report, XLSX.utils.aoa_to_sheet([[42]]), 'Notes');
    const area = "'Annual Report'!$A$1:$B$4", titles = "'Annual Report'!$A:$B,'Annual Report'!$1:$2";
    report.Workbook = { Names: [
      { Name: '_xlnm.Print_Area', Sheet: 0, Ref: area },
      { Name: '_xlnm.Print_Titles', Sheet: 0, Ref: titles },
      { Name: 'Print_Titles', Sheet: 1, Ref: 'Notes!$A$1' }
    ] };
    const model = await open(XLSX.write(report, { type: 'array', bookType: 'xlsx' }));
    const source = model.aWorksheets[0];
    source.getRange2('B2').setValue('101');
    assert.equal(source.getRange2('B4').getValue(), '301');
    const current = () => model.getDefinesNames('Print_Titles', source.getId()).getAscCDefName();
    const title = ref => new context.Asc.asc_CDefName('Print_Titles', ref, 0, null, null, null, true);
    async function verify(expected) {
      assert.equal(vaultExcelSaveProblem({ wbModel: model }), '');
      const exported = XLSX.read(await exportXlsx(model), { type: 'array' });
      const names = exported.Workbook.Names;
      assert.deepEqual([4, 5, 6, 7, 8].map(row => exported.Sheets['Annual Report']['B' + row].v), [301, 101, 13.13, 301, 301]);
      assert.equal(names.find(n => n.Name === '_xlnm.Print_Area' && n.Sheet === 0)?.Ref, area);
      assert.equal(names.find(n => n.Name === '_xlnm.Print_Titles' && n.Sheet === 0)?.Ref, expected);
      assert.equal(names.find(n => n.Name === 'Print_Titles')?.Sheet, 1);
    }
    await verify(titles);
    assert.equal(current().Name, 'Print_Titles');
    model.editDefinesNames(current(), title("'Annual Report'!$2:$4"));
    await verify("'Annual Report'!$2:$4");
    model.delDefinesNames(current());
    await verify(undefined);
    model.editDefinesNames(null, title("'Annual Report'!$A:$B"));
    await verify("'Annual Report'!$A:$B");
    context.AscCommon.History.Set_LogicDocument(wbModel);
  });

  await t.test('an explicit unaligned header/footer survives import, an unrelated edit and a later alignment change', async () => {
    const model = await open(XLSX.write(input, { type: 'array', bookType: 'xlsx' }));
    const footer = model.getActiveWs().headerFooter;
    assert.equal(footer.getAlignWithMargins(), true);
    footer.setOddFooter('&CPage &P of &N');
    footer.setAlignWithMargins(false);
    assert.equal(footer.getAlignWithMargins(), false);
    const imported = await open(await exportXlsx(model));
    const report = imported.getActiveWs();
    assert.equal(report.headerFooter.getAlignWithMargins(), false);
    report.getRange2('B1').setValue('3');
    const saved = await open(await exportXlsx(imported));
    const retained = saved.getActiveWs().headerFooter;
    assert.equal(retained.getAlignWithMargins(), false);
    assert.equal(retained.getOddFooter().getStr(), '&CPage &P of &N');
    retained.setAlignWithMargins(true);
    const changed = await open(await exportXlsx(saved));
    assert.equal(changed.getActiveWs().headerFooter.getAlignWithMargins(), true);
    context.AscCommon.History.Set_LogicDocument(wbModel);
  });

  await t.test('Name Manager edits, dependent formulas and workbook LAMBDA names survive an XLSX round trip', async () => {
    const book = XLSX.utils.book_new();
    const data = XLSX.utils.aoa_to_sheet([[6, 3], [12], [120]]);
    data.A1.f = 'DOUBLEIT(B1)';
    data.A2.f = 'SUM(_xlfn.MAP({1;2;3},DoubleIt))';
    data.A3.f = 'FACTORIALOF(5)';
    XLSX.utils.book_append_sheet(book, data, 'Test');
    book.Workbook = { Names: [
      { Name: 'DoubleIt', Ref: '_xlfn.LAMBDA(_xlpm.x,_xlpm.x*2)' },
      { Name: 'FactorialOf', Ref: '_xlfn.LAMBDA(_xlpm.x,IF(_xlpm.x<=1,1,_xlpm.x*FACTORIALOF(_xlpm.x-1)))' }
    ] };
    const model = await open(XLSX.write(book, { type: 'array', bookType: 'xlsx' }));
    const sheet = model.aWorksheets[0];
    const read = sheet => ['A1', 'A2', 'A3'].map(address => sheet.getRange2(address).getValue());
    sheet.getRange2('B2').setValue('1');
    sheet.getRange2('C1').setValue('=SUM(DoubleIt(B1:B2))');
    sheet.getRange2('B1').setValue('4');
    assert.equal(sheet.getRange2('C1').getValue(), '10');
    sheet.getRange2('A3').setValue('=FactorialOf(6)');
    assert.deepEqual(read(sheet), ['8', '12', '720']);
    const name = (id, formula) => new context.Asc.asc_CDefName(id, formula);
    const recursive = name('FactorialOf', book.Workbook.Names[1].Ref);
    model.editDefinesNames(recursive, name('MultiplyDown', recursive.Ref));
    assert.equal(sheet.getRange2('A3').getFormula(), 'MULTIPLYDOWN(6)');
    const dialog = Object.create(context.SSE.Views.NamedRangeEditDlg.prototype);
    const text = '=LAMBDA(x,x*$B$1)';
    Object.assign(dialog, {
      api: { wbModel: model, asc_registerCallback() {} },
      txtDataRange: { getValue: () => text, validation: value => value === 'A1' },
      inputName: { getValue: () => 'DoubleIt' }, cmbScope: { getValue: () => -255 },
      props: name('DoubleIt', book.Workbook.Names[0].Ref), wrapEvents: {}, _setDefaults() {}, setTitle() {}
    });
    dialog.afterRender();
    assert.equal(dialog.txtDataRange.validation('A1'), true);
    assert.equal(dialog.txtDataRange.validation('=LAMBDA(1,2)'), dialog.textInvalidRange);
    assert.equal(dialog.txtDataRange.validation(text), true);
    const edited = model.editDefinesNames(dialog.props, dialog.getSettings());
    assert.deepEqual(read(sheet), ['16', '24', '720']);
    model.editDefinesNames(name('DoubleIt', edited.ref), name('ScaleBy', edited.ref));
    sheet.getRange2('B1').setValue('5');
    assert.deepEqual(read(sheet), ['25', '30', '720']);
    assert.equal(vaultExcelSaveProblem({ wbModel: model }), '');
    const saved = await open(await exportXlsx(model));
    assert.equal(saved.getDefinesNames('ScaleBy').getRef(true), 'LAMBDA(x,x*Test!$B$1)');
    const reopened = saved.aWorksheets[0];
    assert.equal(reopened.getRange2('A1').getFormula(), 'SCALEBY(B1)');
    assert.deepEqual(read(reopened), read(sheet));
    reopened.getRange2('B1').setValue('6');
    assert.deepEqual(read(reopened), ['36', '36', '720']);
    assert.equal(reopened.getRange2('C1').getValue(), '42');
    reopened.getRange2('A3').setValue('=MultiplyDown(4)');
    assert.equal(reopened.getRange2('A3').getValue(), '24');
    assert.equal(vaultExcelSaveProblem({ wbModel: saved }), '');
    context.AscCommon.History.Set_LogicDocument(wbModel);
  });

  await t.test('nested scopes, arrays and native arithmetic', () => {
    for (const [formula, expected] of [
      ['LET(a,2,b,a+1,LET(a,4,a*b))', '12'],
      ['LET(f,LAMBDA(x,x+1),f(10))', '11'],
      ['LAMBDA(x,y,x+y)(1+1,B1)', '5'],
      ['LAMBDA(x,y,IF(ISOMITTED(y),x,x+y))(2,)', '2'],
      ['LAMBDA(x,y,IF(ISOMITTED(y),x,x+y))(2,3)', '5'],
      ['PERCENTOF({1;2},{1;2;3})', '0.5'],
      ['PERCENTOF(2,0)', '#DIV/0!'],
      ['REDUCE(0,{1;2;3},SUM)', '6'],
      ['BYROW({1,2;3,4},MAX)', '{2;4}'],
      ['GROUPBY({1;2;1},{2;8;3},LAMBDA(grp,MAX(grp)-MIN(grp)))', '{1,1;2,0;"Total",6}'],
      ['LET(x,1,1/0)', '#DIV/0!'],
      ['SUM(MAP({1;2},{3;4},LAMBDA(a,b,a*b)))', '11'],
      ['SCAN(0,{1;2;3},LAMBDA(a,b,a+b))', '{1;3;6}'],
      ['BYROW({1,2;3,4},LAMBDA(row,SUM(row)))', '{3;7}'],
      ['BYCOL({1,2;3,4},LAMBDA(col,SUM(col)))', '{4,6}'],
      ['MAKEARRAY(2,3,LAMBDA(i,j,i*j))', '{1,2,3;2,4,6}'],
      ['GROUPBY({1;2;1},{2;8;3},SUM,,,-2)', '{2,8;1,5;"Total",13}'],
      ['GROUPBY({"B";"A";"B"},{2;3;4},AVERAGE,0,0)', '{"A",3;"B",3}'],
      ['PIVOTBY({1;2},{1;2},{2;3},SUM,0,0,,0)', '{"",1,2;1,2,"";2,"",3}'],
      ['DBCS("A1 中文")', 'Ａ１　中文'],
      ['SUM(MAP(F1:F3,LAMBDA(x,x+1)))', '3'],
      ['REDUCE(0,A1:A5,LAMBDA(a,b,a+b))', '46']
    ]) assert.equal(evaluate(formula), expected, formula);
  });

  await t.test('typed LAMBDA retains call syntax, including an SDK auto-completed parenthesis', () => {
    const cell = ws.getRange2('D1');
    cell.setValue('=LAMBDA(x,y,x+y)(B1,2');
    assert.equal(cell.getValue(), '5');
    assert.equal(cell.getFormula(), '_xlfn.LAMBDA(_xlpm.x,_xlpm.y,_xlpm.x+_xlpm.y)(B1,2)');
  });

  await t.test('the SDK can allocate, populate and display an array without inserting @', () => {
    const formula = 'GROUPBY({1;1;2},{2;3;4},SUM)';
    const parser = new ex.parserFormula(formula, new ex.CCellWithFormula(ws, 0, 5), ws);
    parser.parse();
    const range = ws.dynamicArrayManager.getDynamicRangeByFormula(parser);
    assert.equal(range.getName(), 'F1:G3');
    assert.equal(parser.assembleLocale(), formula);
    ws.getRange2(range.getName()).setValue('=' + formula, undefined, undefined, range, undefined, { range });
    assert.deepEqual(['G1', 'G2', 'G3'].map(name => ws.getRange2(name).getValue()), ['5', '4', '9']);
  });

  await t.test('a recalculated unsupported formula blocks overwriting until corrected', () => {
    const cell = ws.getRange2('D1');
    cell.setValue('=NO_SUCH_EXCEL_FUNCTION(B1)');
    assert.match(vaultExcelSaveProblem({ wbModel }), /NO_SUCH_EXCEL_FUNCTION/);
    cell.setValue('=GROUPBY({1,2;2,3},{2;3},SUM)');
    assert.match(vaultExcelSaveProblem({ wbModel }), /GROUPBY/);
    cell.setValue('=SUM(B1,1)');
    assert.equal(vaultExcelSaveProblem({ wbModel }), '');
  });

  await t.test('Data > From Table/Range creates a live local result, including after XLSX export and reopen', async () => {
    const book = XLSX.utils.book_new();
    const rows = [['Item', 'Amount', 'Region'], ['Alice', 2, 'A'], ['Bob', 4, 'B'], ['Chris', 3, 'A'], ['Alice', 2, 'A']];
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Bob's list");
    const model = await open(XLSX.write(book, { type: 'array', bookType: 'xlsx' }));
    const source = model.getActiveWs();
    source.getSelection().getLast().assign(0, 0, 2, 4);
    const api = Object.assign(Object.create(context.Asc.spreadsheet_api.prototype), {
      wbModel: model, wb: { getWorksheet: () => ({ model: model.getActiveWs(), draw() {} }),
        updateWorksheetByModel() {}, showWorksheet() {} },
      restrictions: context.Asc.c_oAscRestrictionType.None, handlers: { trigger() {} },
      asc_isWorksheetLockedOrDeleted: () => false, _isLockedAddWorksheets: callback => callback(true),
      asc_setLocale() {}, asc_setLocalization() {}, asc_setViewMode() {},
      inkDrawer: { startSilentMode() {}, endSilentMode() {} }
    });
    // Initialize the spreadsheet API's history pointer without browser services.
    context.AscCommon.baseEditorsApi.prototype._onEndLoadSdk = () => {};
    api._onEndLoadSdk();
    const warnings = [], controls = new Map();
    let click, install, dialog;
    const menu = {
      addItem(item) { this.item = item; },
      on(event, callback) { if (event === 'item:click') click = () => callback(this, this.item); }
    };
    context.SSE.getController = id => id === 'DataTab' && { api, view: { btnDataFromText: { menu } } };
    context.document.addEventListener = (event, callback) => { if (event === 'click') install = callback; };
    context.Common.Views.AdvancedSettingsWindow = class {
      constructor(options) { dialog = options; }
      show() {}
      getChild() { return { find: selector => ({ selector, text() {} }) }; }
    };
    class Field {
      constructor({ el, labelText, value }) {
        controls.set(labelText || el.selector, this);
        this.value = value === true ? 'checked' : value;
      }
      setValue(value) { this.value = value; }
      getValue() { return this.value; }
    }
    context.Common.UI = { CheckBox: Field, ComboBox: Field, InputField: Field, warning: e => warnings.push(e.msg) };
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'query-compat.js'), 'utf8'), context);
    api.isViewMode = true;
    install();
    assert.equal(menu.item, undefined);
    api.isViewMode = false;
    install();
    assert.equal(menu.item.caption, '从表格/区域');
    const table = source.createTablePart();
    table.Ref = ex.g_oRangeCache.getAscRange('A1:C5');
    source.addTablePart(table, false);
    source.getSelection().getLast().assign(1, 1, 1, 1);
    click();
    source.TableParts.pop();
    controls.get('3. Region').setValue('unchecked');
    controls.get('.query-filter').setValue(3);
    controls.get('.query-value').setValue('A');
    controls.get('.query-sort').setValue(2);
    controls.get('.query-direction').setValue(1);
    controls.get('删除所选列中的重复行').setValue('checked');
    api.isViewMode = true;
    assert.equal(dialog.handler('ok'), true);
    assert.equal(model.aWorksheets.length, 1);
    api.isViewMode = false;
    warnings.length = 0;
    ex.g_R1C1Mode = true;
    dialog.handler('ok');
    assert.equal(ex.g_R1C1Mode, true);
    ex.g_R1C1Mode = false;
    assert.deepEqual(warnings, []);
    const result = model.getActiveWs();
    const read = sheet => ['A1', 'B1', 'A2', 'B2', 'A3', 'B3', 'A4', 'B4'].map(address => sheet.getRange2(address).getValue());
    assert.equal(result.getName(), '查询1');
    assert.deepEqual(read(result), ['Item', 'Amount', 'Chris', '3', 'Alice', '2', '', '']);
    source.getRange2('B2').setValue('7');
    assert.deepEqual(read(result), ['Item', 'Amount', 'Alice', '7', 'Chris', '3', 'Alice', '2']);
    const saved = await open(await exportXlsx(model));
    const [original, reopened] = saved.aWorksheets;
    assert.deepEqual(read(reopened), read(result));
    assert.equal(reopened.getRange2('A1').getFormula(), `IF(ISBLANK('Bob''s list'!$A$1),"",'Bob''s list'!$A$1)`);
    assert.doesNotMatch(reopened.getRange2('A2').getFormula(), /CHOOSECOLS|VSTACK/);
    assert.match(reopened.getRange2('A2').getFormula(), /FILTER\(.*\{1,1,0\}/);
    original.getRange2('B1').setValue('Total');
    assert.equal(reopened.getRange2('B1').getValue(), 'Total');
    original.getRange2('B1').setValue('Amount');
    original.getRange2('C2').setValue('B');
    assert.deepEqual(read(reopened), ['Item', 'Amount', 'Chris', '3', 'Alice', '2', '', '']);
    original.getRange2('C4').setValue('B');
    original.getRange2('C5').setValue('B');
    assert.deepEqual(read(reopened), ['Item', 'Amount', '', '', '', '', '', '']);
    assert.equal(vaultExcelSaveProblem({ wbModel: saved }), '');
    // A criterion containing formula syntax must stay a literal string.
    context.AscCommon.History.Set_LogicDocument(model);
    model.setActive(0);
    controls.get('.query-value').setValue('x"),UNEXPECTED("x');
    dialog.handler('ok');
    assert.deepEqual(warnings, []);
    const literal = model.getActiveWs();
    assert.equal(literal.getName(), '查询2');
    assert.deepEqual(read(literal), ['Item', 'Amount', '', '', '', '', '', '']);
    const parser = new ex.parserFormula(literal.getRange2('A2').getFormula(), null, literal);
    assert.ok(parser.parse());
    assert.equal(parser.outStack.some(token => token.name === 'UNEXPECTED'), false);
    // Regress the desktop case: all columns with only Remove Duplicates.
    model.setActive(0);
    source.getSelection().getLast().assign(0, 0, 1, 4);
    source.getRange2('B2').setValue('2');
    click();
    controls.get('删除所选列中的重复行').setValue('checked');
    dialog.handler('ok');
    const unique = model.getActiveWs();
    assert.deepEqual(warnings, []);
    assert.deepEqual(read(unique), ['Item', 'Amount', 'Alice', '2', 'Bob', '4', 'Chris', '3']);
    assert.equal(unique.getRange2('A5').getValue(), '');
    assert.match(unique.getRange2('A2').getFormula(), /^_xlfn\.UNIQUE\(IF\(ISBLANK\(/);
    source.getRange2('B2').setValue('7');
    assert.equal(unique.getRange2('B5').getValue(), '2');
    model.setActive(0);
    source.getSelection().getLast().assign(0, 0, 2, 4);
    click();
    controls.get('2. Amount').setValue('unchecked');
    dialog.handler('ok');
    const nonAdjacent = model.getActiveWs();
    assert.deepEqual(read(nonAdjacent), ['Item', 'Region', 'Alice', 'A', 'Bob', 'B', 'Chris', 'A']);
    assert.match(nonAdjacent.getRange2('A2').getFormula(), /FILTER\(.*\{1,0,1\}/);
  });
});
