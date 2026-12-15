'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { openKernel } = require('../compact-kernel.cjs');

const runtime = process.env.VAULTOFFICE_QA_RUNTIME || path.join(__dirname, '..');
const archive = path.join(runtime, 'resources/office.asar');

test('spreadsheet solver', { skip: !fs.existsSync(archive) && 'Set VAULTOFFICE_QA_RUNTIME to a prepared editor directory' }, async t => {
  const { read } = openKernel(archive);
  const dom = new Proxy(function () {}, {
    get: (target, key) => key === Symbol.toPrimitive ? () => 0 : Object.hasOwn(target, key) ? target[key] : dom,
    apply: () => dom, construct: () => dom
  });
  const env = vm.createContext({
    document: dom, jQuery: dom, $: dom, Image: dom, HTMLCanvasElement: dom, HTMLElement: dom,
    location: { href: 'https://vault-editor.invalid', protocol: 'https:' },
    navigator: { userAgent: 'Mozilla/5.0 Chrome/124', platform: 'Win32', language: 'zh-CN' },
    setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {}, addEventListener() {},
    devicePixelRatio: 1, screen: { width: 1000, height: 800 }
  });
  env.window = env.self = env;
  let install;
  dom.addEventListener = (event, callback) => { if (event === 'click') install = callback; };
  for (const file of ['web-apps/vendor/xregexp/xregexp-all-min.js', 'web-apps/vendor/underscore/underscore-min.js',
    'sdkjs/cell/sdk-all-min.js']) vm.runInContext(read(file).toString(), env);
  const scripts = ['excel-compat.js', 'solver-compat.js'].map(file => fs.readFileSync(path.join(__dirname, file), 'utf8'));
  // Match the injected response and exercise the late-loaded dialog bundle.
  vm.runInContext([read('sdkjs/cell/sdk-all.js').toString(), ...scripts].join('\n;'), env);
  const ex = env.AscCommonExcel;
  ex.getFormulasInfo();
  env.Asc.editor = { frameManager: { isOleEditor: () => false }, sendEvent() {}, asc_GetCalcSettings() {} };
  env.AscCommon.g_oTableId.init();
  env.AscCommon.History.TurnOff();
  const book = new ex.Workbook(new ex.asc_CHandlersList({}), env.Asc.editor, true);
  const sheet = new ex.Worksheet(book, 0);
  ex.g_oDefaultFormat.Num = new ex.Num({ f: 'General', id: 0 });
  book.aWorksheets.push(sheet);
  book.aWorksheetsById[sheet.getId()] = sheet;
  book.init({});
  const cell = address => sheet.getRange2(address);
  for (const [address, input] of Object.entries({ A1: '0', B1: '0', C1: '=3*A1+2*B1', D1: '=SUM(A1:B1)' })) cell(address).setValue(input);
  const operators = ex.c_oAscOperator, status = ex.c_oAscResultStatus;
  const params = new ex.asc_CSolverParams();
  params.asc_setObjectiveFunction('C1');
  params.asc_setChangingCells('A1:B1');
  const rule = (i, cellRef, operator, constraint) => params.asc_addConstraint(i, { cellRef, operator, constraint });
  const result = () => ['A1', 'B1', 'C1'].map(name => cell(name).getValue());
  function solve() {
    const solver = new ex.CSolver(params, sheet);
    if (solver.checkModel()) {
      solver.prepare();
      solver.setStartTime(Date.now());
      for (let n = 0; !solver.calculate(false); n++) assert.ok(n < 50);
    }
    return solver;
  }
  // Exercise the packaged dialog methods, substituting only their DOM widgets.
  class Input {
    on() {}
    setValue(value) { this.value = value; }
    getValue() { return this.value; }
    setData(data) { this.data = data; }
  }
  env.Common = { UI: { Window: { extend: prototype => ({ prototype }), prototype: { render() {} } },
    InputFieldBtn: Input, ComboBox: Input } };
  env.Common.Views = { AdvancedSettingsWindow: env.Common.UI.Window };
  env.SSE = { Views: {} };
  env.define = (_, __, factory) => factory();
  const code = read('web-apps/apps/spreadsheeteditor/main/code.js').toString();
  const start = code.indexOf('define("spreadsheeteditor/main/app/view/SolverDlg"');
  const end = code.indexOf(',define("spreadsheeteditor/main/app/view/SolverMethodDialog"', start);
  vm.runInContext(code.slice(start, end), env);
  install();

  await t.test('the active dialog offers int, bin and diff, retaining numeric validation', () => {
    const dialog = Object.create(env.SSE.Views.ConstraintDialog.prototype);
    dialog.$window = dom;
    dialog.constraintOperator = { 1: '<=', 2: '=', 3: '>=', 4: 'int', 5: 'bin', 6: 'diff' };
    dialog.api = { asc_checkDataRange: (kind, value) => {
      if (kind === env.Asc.c_oAscSelectionDialogType.Solver_Constraint && value !== '0') return env.Asc.c_oAscError.ID.DataConstraintError;
      return env.Asc.c_oAscError.ID.No;
    } };
    dialog.render();
    assert.deepEqual(Array.from(dialog.cmbOperator.data, item => item.displayValue), ['<=', '=', '>=', 'int', 'bin', 'diff']);
    dialog.txtCellRef.setValue('A1:B1');
    dialog.cmbOperator.setValue(operators.diff);
    assert.equal(dialog.getSettings().constraint, 'AllDifferent');
    assert.equal(params.isOperatorNotSupported(operators.diff), false);
    dialog.cmbOperator.setValue(operators.bin);
    dialog.txtConstraint.setValue('二进制');
    assert.equal(dialog.isRangeValid(), true);
    assert.equal(dialog.getSettings().constraint, 'binary');
    params.asc_addConstraint(1, dialog.getSettings());
  });
  await t.test('binary maximum and initial values for cancellation', () => {
    rule(2, 'D1', operators['<='], '1');
    const solver = solve();
    assert.equal(solver.getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['1', '0', '3']);
    assert.deepEqual({ ...solver.getStartChangingCells() }, { A1: '0', B1: '0' });
  });
  await t.test('a rejected variable write restores earlier changes', () => {
    cell('C1').setValue('=3*B1+2*A1');
    const write = ex.Range.prototype.setValue;
    ex.Range.prototype.setValue = function (...args) {
      if (this.getName() === 'B1' && args[0] === '1') return;
      return write.apply(this, args);
    };
    try {
      assert.equal(solve().getResultStatus(), status.errorInModel);
      assert.deepEqual(result(), ['1', '0', '2']);
    } finally {
      ex.Range.prototype.setValue = write;
      cell('C1').setValue('=3*A1+2*B1');
    }
  });
  await t.test('bounded integer maximum, minimum and a quadratic objective', () => {
    rule(1, 'A1:B1', operators.integer, 'integer');
    rule(2, 'D1', operators['<='], '4');
    rule(3, 'A1:B1', operators['<='], '3');
    assert.equal(solve().getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['3', '1', '11']);
    rule(2, 'D1', operators['>='], '4');
    params.asc_setOptimizeResultTo(ex.c_oAscOptimizeTo.min);
    assert.equal(solve().getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['1', '3', '9']);
    cell('C1').setValue('=(A1-2)^2+(B1-2)^2');
    assert.equal(solve().getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['2', '2', '0']);
  });
  await t.test('infeasible, oversized and unbounded domains leave cells untouched', () => {
    rule(2, 'D1', operators['>='], '10');
    assert.equal(solve().getResultStatus(), status.notFindFeasibleSolution);
    rule(3, 'A1:B1', operators['<='], '1000');
    assert.equal(solve().getResultStatus(), status.errorInModel);
    params.asc_removeConstraint(3);
    assert.equal(solve().getResultStatus(), status.errorInModel);
    rule(1, 'A1', operators.bin, 'binary');
    assert.equal(solve().getResultStatus(), status.errorInModel);
    assert.deepEqual(result(), ['2', '2', '0']);
  });
  await t.test('AllDifferent uses distinct integers from 1 through the number of cells', () => {
    cell('C1').setValue('=3*A1+2*B1');
    params.asc_setOptimizeResultTo(ex.c_oAscOptimizeTo.max);
    rule(1, 'A1:B1', operators.diff, 'AllDifferent');
    params.asc_removeConstraint(2);
    assert.equal(solve().getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['2', '1', '8']);
    rule(2, 'A1:B1', operators['>='], '2');
    assert.equal(solve().getResultStatus(), status.notFindFeasibleSolution);
    assert.deepEqual(result(), ['2', '1', '8']);
  });
  await t.test('bounded mixed integer optimization respects fractional and equality constraints', () => {
    rule(1, 'A1', operators.integer, 'integer');
    rule(2, 'D1', operators['<='], '4.5');
    rule(3, 'A1:B1', operators['<='], '3.1');
    assert.equal(solve().getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['3', '1.5', '12']);
    rule(2, 'D1', operators['='], '3.25');
    assert.equal(solve().getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['3', '0.25', '9.5']);
    rule(1, 'A1', operators.bin, 'binary');
    assert.equal(solve().getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['1', '2.25', '7.5']);
  });
  await t.test('mixed quadratic interior and boundary optima, unsupported higher powers never overwrite cells', () => {
    rule(1, 'A1', operators.integer, 'integer');
    rule(2, 'D1', operators['<='], '4.5');
    params.asc_setOptimizeResultTo(ex.c_oAscOptimizeTo.min);
    cell('C1').setValue('=POWER(A1-2,2)+(B1-1.75)^2');
    assert.equal(solve().getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['2', '1.75', '0']);
    params.asc_setOptimizeResultTo(ex.c_oAscOptimizeTo.max);
    cell('C1').setValue('=A1+2*B1');
    cell('D1').setValue('=A1^2+B1^2');
    rule(2, 'D1', operators['<='], '5');
    assert.equal(solve().getResultStatus(), status.foundOptimalSolution);
    assert.deepEqual(result(), ['1', '2', '5']);
    cell('C1').setValue('=A1+B1^3');
    assert.equal(solve().getResultStatus(), status.errorInModel);
    assert.deepEqual(result(), ['1', '2', '9']);
    params.asc_removeConstraint(3);
  });
  await t.test('fractional problems still use the native simplex', () => {
    cell('C1').setValue('=A1*1');
    params.asc_setChangingCells('A1');
    params.asc_setOptimizeResultTo(ex.c_oAscOptimizeTo.max);
    params.asc_removeConstraint(1);
    rule(2, 'A1', operators['<='], '3.5');
    const solver = solve();
    assert.equal(solver.getResultStatus(), status.foundOptimalSolution);
    assert.ok(solver.getSimplexTableau());
    assert.equal(cell('A1').getValue(), '3.5');
  });
});
