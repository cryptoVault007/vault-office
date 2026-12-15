'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const script = require('node:fs').readFileSync(require.resolve('./proofing.js'), 'utf8');

async function editor(languages, provider) {
  const requests = [], replies = [], events = {};
  const manager = { Use: true, IsOn: () => true, Paragraphs: {}, WaitingParagraphs: {}, CheckPara: {},
    ContinueSpellCheck() {}, IsErrorsExceed: () => false };
  class Element {
    children = [];
    nodes = {};
    append(el) { this.children.push(el); }
    replaceChildren() { this.children = []; }
    querySelector(key) { return this.nodes[key] ??= new Element(); }
    showModal() { this.open = true; }
    close() { this.open = false; this.onclose(); }
    setAttribute() {}
    remove() {}
  }
  class Api {
    WordControl = { m_oLogicDocument: { Spelling: manager, RemoveSelection() {}, UpdateSelection() {} } };
    asc_setSpellCheck(v) { manager.Use = v; }
    asc_restartCheckSpelling() { events.restarted = (events.restarted || 0) + 1; }
    asc_IsSpellCheckCurrentWord() { return !!events.current; }
    asc_putSpellCheckCurrentWord(v) { events.current = v; }
    asc_enableKeyEvents(v) { events.keys = v; }
    sendEvent(name, ids) { events[name] = Array.from(ids); }
    SpellCheck_CallBack(data) { replies.push(structuredClone(data)); }
  }
  const document = { createElement: () => new Element(), body: new Element(), head: new Element(),
    getElementById: () => null, querySelectorAll: () => [] };
  const context = {
    document, queueMicrotask, setTimeout, navigator: { language: 'zh-CN' },
    Asc: { asc_docs_api: Api, g_oLcidNameToIdMap: { 'en-US': 1033, 'en-GB': 2057, 'de-DE': 1031, 'zh-CN': 2052 } },
    MutationObserver: class { observe() {} },
    addEventListener(name, fn) { events[name] = fn; },
    async fetch(url, options) {
      assert.equal(url, '/vault-proofing');
      assert.equal(options.headers['X-Vault-Proofing'], '1');
      assert.equal(options.redirect, 'error');
      const data = JSON.parse(options.body);
      requests.push(data);
      return { ok: true, json: () => data.op === 'languages' ? languages : provider(data) };
    }
  };
  context.window = context;
  vm.runInNewContext(script, context);
  const api = new Api();
  api._coSpellCheckInit();
  await new Promise(resolve => setImmediate(resolve));
  return { api, service: api.SpellCheckApi, manager, requests, replies, events, document };
}

const packet = (words, lang = 1033) => ({ type: 'spell', ParagraphId: 'p1', RecalcId: 7,
  ElementId: 0, usrWords: words, usrLang: words.map(() => lang) });

test('多段落合并去重、分语言检查，向 SDK 返回原始段落和索引，宿主仅收到单词', async () => {
  const { service, requests, replies, events } = await editor(['en_US', 'de'], ({ words }) => words.map(w => w !== 'documnt'));
  assert.deepEqual(events.asc_onSpellCheckInit, ['1033', '2057', '1031']);
  assert.equal(service.checkDictionary(2052), false);
  const first = packet(['a', 'documnt', 'a']);
  const second = { ...packet(['documnt', 'word']), ParagraphId: 'p2' };
  await Promise.all([service.spellCheck(first), service.spellCheck(second)]);
  assert.deepEqual(requests, [
    { op: 'languages' }, { op: 'spell', lang: 'en_US', words: ['a', 'documnt', 'word'] }
  ]);
  assert.deepEqual(replies.find(r => r.ParagraphId === 'p1'), { ...first, usrCorrect: [true, false, true] });
  assert.deepEqual(replies.find(r => r.ParagraphId === 'p2'), { ...second, usrCorrect: [false, true] });
  await service.spellCheck(packet(['Wort'], 1031));
  assert.equal(requests.at(-1).lang, 'de');
});

test('分批限制有效，建议按内核的二维数组格式和原始位置回传', async () => {
  const { service, requests, replies } = await editor(['en-US'], ({ op, words }) => op === 'suggest' ? ['document'] : words.map(() => true));
  await service.spellCheck(packet(Array.from({ length: 260 }, (_, i) => 'word' + i)));
  assert.deepEqual(requests.slice(1).map(r => r.words.length), [128, 128, 4]);
  const p = { ...packet(['documnt']), type: 'suggest', ElementId: 9 };
  await service.spellCheck(p);
  assert.deepEqual(replies[1], { ...p, usrSuggest: [['document']] });
});

test('无英语词典时仅检查已知误拼并保留大小写，不将陌生词判错', async () => {
  const { service, requests, replies } = await editor([]);
  await service.spellCheck(packet(['Speling', 'VaultOffice', 'document', 'teh', 'WROLD']));
  assert.deepEqual(replies[0].usrCorrect, [false, true, true, false, false]);
  await service.spellCheck({ ...packet(['Speling']), type: 'suggest' });
  assert.deepEqual(replies[1].usrSuggest, [['Spelling']]);
  assert.deepEqual(requests, [{ op: 'languages' }]);
});

test('词典服务异常仍回传结果，状态栏重新启用时触发重新检查', async () => {
  const { api, service, events, replies } = await editor(['en-US'], () => null);
  await service.spellCheck(packet(['document']));
  assert.deepEqual(replies[0].usrCorrect, [true]);
  api.asc_setSpellCheck(false);
  assert.equal(service.checkDictionary(1033), false);
  const before = events.restarted;
  api.asc_setSpellCheck(true);
  assert.equal(service.checkDictionary(1033), true);
  assert.equal(events.restarted, before + 1);
});

test('F7 在校对时选择错词并用原生命令替换，关闭后还原当前词和键盘状态', async () => {
  const { manager, api, events, document } = await editor([]);
  const el = { GetWord: () => 'teh', GetVariants: () => ['the'], IsWrong: () => true,
    GetStartPos: () => 3, GetEndPos: () => 6 };
  manager.Paragraphs.p1 = { SpellChecker: { Elements: [el] }, IsUseInDocument: () => true,
    GetId: () => 'p1', StartSelectionFromCurPos() {}, SelectThisElement() {},
    SetSelectionContentPos(start, end) { assert.deepEqual([start, end], [3, 6]); } };
  api.asc_replaceMisspelledWord = (word, item) => {
    assert.equal(item.Element, el);
    assert.equal(item.ParaId, 'p1');
    assert.equal(word, 'the');
    delete manager.Paragraphs.p1;
  };
  events.keydown({ key: 'F7', preventDefault() {}, stopImmediatePropagation() {} });
  await new Promise(resolve => setImmediate(resolve));
  const [dialog] = document.body.children;
  assert.equal(events.current, true);
  assert.equal(dialog.querySelector('p').textContent, 'teh');
  dialog.querySelector('section').children[0].onclick();
  assert.equal(dialog.querySelector('p').textContent, '拼写检查完成。');
  dialog.close();
  assert.equal(events.current, false);
  assert.equal(events.keys, true);
});
