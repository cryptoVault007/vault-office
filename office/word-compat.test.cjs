'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const script = fs.readFileSync(require.resolve('./word-compat.js'), 'utf8');

// The SDK retains the old and new direct properties in its history record.
function editor({ readonly = false, records = [], panel, layout } = {}) {
  class CParaPr {
    Ind = {};
    Spacing = {};
    Copy() {
      const copy = new CParaPr();
      copy.Ind = { ...this.Ind };
      copy.Spacing = { ...this.Spacing };
      copy.Jc = this.Jc;
      return copy;
    }
  }
  class Paragraph {
    Pr = new CParaPr();
    constructor(id, size) { this.id = id; this.size = size; }
    GetParaId() { return this.id; }
    SetParaId(id) { this.id = id; }
    Get_FirstTextPr2() { return { FontSize: this.size }; }
    SetDirectParaPr(pr) { this.Pr = pr.Copy(true); }
    Recalc_CompiledPr() {}
    Recalculate_Page() {}
  }
  const a = new Paragraph(0x01234567, 10.5), b = new Paragraph(undefined, 16);
  const doc = {
    selected: [a], actions: 0,
    IsSelectionUse() { return this.selected.length > 1; },
    GetTableOfContents(current) { return current && this.toc; },
    UpdateFields(selected) { this.bulk = selected; },
    GetAllParagraphs: () => [a, b],
    GetSelectedParagraphs() { return this.selected; },
    IsSelectionLocked() { return this.locked; },
    StartAction() { this.previous = this.selected.map(p => p.Pr); },
    FinalizeAction() { this.actions++; },
    Recalculate() {}, RecalculateFromStart() {}, UpdateSelection() {}, UpdateInterface() {}
  };
  const context = {
    document: { currentScript: { dataset: { readonly: String(readonly) } }, head: { append() {} },
      createElement: () => ({}), getElementById: () => null },
    MutationObserver: class { observe() {} },
    Common: { Locale: { getCurrentLanguage: () => 'zh' }, UI: {
      Window: class {}, alert(options) { doc.prompt = options; }
    } },
    DE: { getController: id => id === 'Toolbar' ? {controllers:{pageLayout: layout}} : {getView: () => ({paragraphSettings: panel})} },
    Asc: { editor: { WordControl: { m_oLogicDocument: doc } } },
    AscWord: { CParaPr, Paragraph }, AscDFH: {},
    AscCommon: { align_Justify: 3, CreateDurableId: () => 0x1abcdef0 }
  };
  context.window = context;
  vm.runInNewContext(script, context);
  const word = context.VaultWord;
  word.load(records);
  return { a, b, doc, api: context.Asc.editor, apply: word.apply, save: () => structuredClone(word.snapshot()) };
}

function widget() {
  return {
    options: {}, el: {closest() {}}, off() {}, on(event, fn) { this[event] = fn; },
    setMinValue() {}, setMaxValue() {}, setStep() {},
    setValue(n) { this.value = n; }, getValue() { return this.value; },
    getNumberValue() { return this.value; }, getUnitValue() { return this.options.defaultUnit; }
  };
}

test('布局选项卡与段落设置共用字符和行，未更改的悬挂缩进保持原值', () => {
  const toolbar = {numIndentsLeft:widget(), numIndentsRight:widget(), numSpacingBefore:widget(), numSpacingAfter:widget()};
  const layout = {toolbar, ChangeSettingsPara() {}};
  const {a, save} = editor({layout, records:[{id:'01234567', leftChars:300, hangingChars:200}]});
  layout.ChangeSettingsPara({});
  assert.equal(toolbar.numIndentsLeft.getValue(), 1);
  assert.equal(toolbar.numIndentsLeft.getUnitValue(), '字符');
  assert.equal(toolbar.numSpacingBefore.getUnitValue(), '行');
  toolbar.numIndentsLeft.setValue(1.5);
  toolbar.numIndentsLeft.change();
  toolbar.numSpacingBefore.setValue(0.5);
  toolbar.numSpacingBefore.change();
  assert.equal(a.Pr.Spacing.BeforeLines, 50);
  assert.deepEqual(save(), [{id:'01234567', leftChars:350, hangingChars:200}]);
});

test('原段落面板选择首行缩进默认 2 字符，回显、清除和悬挂沿用同一组控件', () => {
  const panel = {ChangeSettings() {}, fireEvent() {}, cmbSpecial: widget(), numSpecialBy: widget(),
    numIndentsLeft: widget(), numIndentsRight: widget(), numSpacingBefore: widget(), numSpacingAfter: widget()};
  const {save} = editor({panel});
  panel.ChangeSettings({});
  panel.cmbSpecial.select = value => {
    panel.cmbSpecial.setValue(value);
    panel.cmbSpecial.selected(null, {value});
    panel.ChangeSettings({});
  };
  panel.cmbSpecial.select(1);
  assert.equal(panel.numSpecialBy.getValue(), 2);
  assert.equal(panel.numSpecialBy.getUnitValue(), '字符');
  assert.equal(save()[0].firstLineChars, 200);
  panel.cmbSpecial.select(0);
  assert.equal(save()[0].firstLineChars, 0);
  panel.cmbSpecial.select(2);
  assert.equal(save()[0].hangingChars, 200);
  assert.equal(panel.numIndentsLeft.getValue(), 0);
});

test('更新域只询问当前目录的更新范围，取消不改动，批量和普通域沿用原逻辑', () => {
  const {api, doc, b} = editor();
  const calls = [];
  api.asc_UpdateTableOfContents = (...args) => calls.push(args);
  doc.UpdateFields(true);
  assert.equal(doc.bulk, true);
  doc.toc = {};
  doc.UpdateFields(true);
  const choose = (result, checked) => doc.prompt.callback.call({getChild: () => [{checked}]}, result);
  choose('cancel', true);
  assert.equal(calls.length, 0);
  choose('ok', true);
  choose('ok', false);
  assert.deepEqual(calls, [[true, doc.toc], [false, doc.toc]]);
  doc.bulk = doc.prompt = null;
  doc.selected.push(b);
  doc.UpdateFields(true);
  assert.equal(doc.bulk, true);
  assert.equal(doc.prompt, null);
});

test('首行两字符按每段字号计算，保留段落 ID，整个选区仅记一次撤销', () => {
  const { a, b, doc, apply, save } = editor();
  doc.selected = [a, b];
  assert.equal(apply({ firstLineChars: 200 }), true);
  assert.equal(doc.actions, 1);
  assert.ok(Math.abs(a.Pr.Ind.FirstLine - 21 * 25.4 / 72) < 1e-8);
  assert.ok(Math.abs(b.Pr.Ind.FirstLine - 32 * 25.4 / 72) < 1e-8);
  assert.deepEqual(save(), [{ id: '01234567', firstLineChars: 200 }, { id: '1ABCDEF0', firstLineChars: 200 }]);
  a.size = 14;
  a.Recalculate_Page(0);
  assert.ok(Math.abs(a.Pr.Ind.FirstLine - 28 * 25.4 / 72) < 1e-8);
  a.size = 18;
  assert.equal(save()[0].firstLineChars, 200);
  assert.ok(Math.abs(a.Pr.Ind.FirstLine - 36 * 25.4 / 72) < 1e-8);
  [a.Pr, b.Pr] = doc.previous;
  assert.deepEqual(save(), [{ id: '01234567', firstLineChars: 0 }, { id: '1ABCDEF0', firstLineChars: 0 }]);
});

test('导入字符和分散对齐，不产生编辑记录，固定长度、清除和撤销不恢复过期值', () => {
  const record = { id: '01234567', firstLineChars: 200, rightChars: 150, distribute: true };
  const { a, doc, apply, save } = editor({ records: [record] });
  assert.equal(doc.actions, 0);
  assert.equal(a.vaultDistribute, true);
  assert.deepEqual(save(), [record]);
  apply({ hangingChars: 200, beforeLines: 50, afterLines: 125, distribute: false });
  assert.equal(a.Pr.Ind.Left, -a.Pr.Ind.FirstLine);
  assert.equal(a.Pr.Spacing.BeforeLines, 50);
  assert.equal(a.Pr.Spacing.AfterLines, 125);
  assert.equal(a.vaultDistribute, false);
  assert.deepEqual(save(), [{ ...record, firstLineChars: 0, hangingChars: 200, leftChars: 200, distribute: false }]);
  a.Pr = doc.previous[0];
  const restored = { ...record, hangingChars: 0, leftChars: 0 };
  assert.deepEqual(save(), [restored]);
  a.Pr.Ind.Right = 15;
  a.Pr.Jc = 0;
  a.Recalculate_Page(0);
  assert.equal(a.Pr.Ind.Right, 15);
  assert.deepEqual(save(), [{ ...restored, rightChars: 0, distribute: false }]);
  a.Pr = new a.Pr.constructor();
  assert.deepEqual(save(), [{ ...restored, firstLineChars: 0, rightChars: 0, distribute: false }]);
});

test('只读、锁定选区均拒绝段落修改', () => {
  for (const readonly of [true, false]) {
    const { doc, apply, save } = editor({ readonly });
    doc.locked = !readonly;
    assert.equal(apply({ leftChars: 100 }), false);
    assert.equal(doc.actions, 0);
    assert.deepEqual(save(), []);
  }
});

test('从悬挂改为首行时保留原来的左边距和右边距', () => {
  const { a, apply, save } = editor();
  apply({ leftChars: 100, hangingChars: 150, rightChars: 50 });
  assert.equal(save()[0].leftChars, 250);
  apply({ firstLineChars: 200 });
  assert.deepEqual(save(), [{id:'01234567', leftChars:100, rightChars:50, firstLineChars:200, hangingChars:0}]);
  assert.ok(Math.abs(a.Pr.Ind.Left * 2 - a.Pr.Ind.FirstLine) < 1e-8);
});

test('手输固定长度、取消特殊缩进和段落行距可覆盖既有字符属性', () => {
  const { a, apply, save } = editor({ records: [{id:'01234567', firstLineChars:200, distribute:true}] });
  apply({firstLineMM: 10, align: 1, beforeLines:150, lineRule:1, height:1.5});
  assert.equal(a.Pr.Ind.FirstLine, 10);
  assert.equal(save()[0].firstLineChars, 0);
  assert.equal(a.Pr.Spacing.BeforeLines, 150);
  assert.equal(a.Pr.Spacing.Line, 1.5);
  assert.equal(a.vaultDistribute, false);
  apply({firstLineChars: 0, beforeMM: 4, align: 4});
  assert.equal(a.Pr.Ind.FirstLine, 0);
  assert.equal(a.Pr.Spacing.BeforeLines, undefined);
  assert.equal(a.Pr.Spacing.Before, 4);
  assert.equal(a.vaultDistribute, true);
});
