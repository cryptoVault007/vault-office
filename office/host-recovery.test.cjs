'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('./host.js'), 'utf8').replace(/^import .*;\r?\n/, '');

async function host(options = {}) {
  const messages = [], timers = new Map(), listeners = {}, reports = [], pdf = [];
  let now = 0, drafts = 0;
  const frame = { contentWindow: { postMessage(message) { messages.push(message); } } };
  const window = {
    addEventListener(name, callback) { listeners[name] = callback; },
    vaultDocument: {
      onBlocked() {}, onInspect() {}, onManagedFlush() {}, onSave() {}, onFlush() {},
      reportState(state) { reports.push(state); }, pdf(buffer) { pdf.push(buffer); },
      read: () => ({ mode: 'normal', fileName: 'draft.docx', readonly: false, recovery: true,
        bytes: Uint8Array.of(1), ...options }),
      draft() { drafts++; }, save() {}
    }
  };
  vm.runInNewContext(source, {
    window, navigator: { languages: ['zh'] }, document: { querySelector: s => s === 'iframe' ? frame : {} },
    crypto, Blob, ArrayBuffer, URLSearchParams, location: { origin: 'https://vault-host.invalid' },
    Date: { now: () => now }, setInterval() {}, clearInterval() {},
    setTimeout(fn, ms) { timers.set(fn, now + ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); }
  });
  const emit = (type, payload, id, override) => listeners.message({
    source: frame.contentWindow, origin: 'https://vault-editor.invalid', data: { type, payload, id }, ...override
  });
  await emit('document:ready');
  const opening = messages.shift();
  await emit('document:opened', {}, opening.id);
  if (options.converterFailure) {
    await listeners.message({source: frame.contentWindow, origin: 'https://vault-editor.invalid',
      data: {type:'vault:converter-error', memory:true}});
    return window.officeState();
  }
  await emit('vault:content-ready');
  await emit('document:dirty-changed', { dirty: true });
  return {
    emit, messages, reports, pdf,
    get due() { return [...timers].find(([fn]) => fn.name === 'saveDraft')?.[1]; },
    get drafts() { return drafts; },
    activity(ms) { now = ms; return emit('vault:user-activity'); },
    async export(dirty, manual = false) {
      const action = manual ? window.saveDocument : [...timers.keys()].find(f => f.name === 'saveDraft');
      if (!manual) { now = this.due; timers.delete(action); }
      const done = action();
      const request = messages.shift();
      assert.equal(request.type, 'document:save');
      await emit('document:saved', { file: new Blob(['draft']), dirty }, request.id);
      await done;
    }
  };
}

test('受管转换只接收一次已核对来源、窗口和请求号的 PDF，不触发保存', async () => {
  const mode = { mode: 'managed', readonly: true };
  const doc = await host({...mode, convertPdf: true});
  const [{type, id}] = doc.messages;
  assert.equal(type, 'vault:convert-pdf');
  const payload = {buffer: new TextEncoder().encode('%PDF-1.7').buffer};
  await doc.emit('vault:pdf', payload, id, {origin:'https://example.invalid'});
  await doc.emit('vault:pdf', payload, id, {source:{}});
  await doc.emit('vault:pdf', payload, 'wrong');
  assert.equal(doc.pdf.length, 0);
  await doc.emit('vault:pdf', payload, id);
  await doc.emit('vault:pdf', payload, id);
  await doc.emit('vault:content-ready');
  assert.deepEqual(doc.pdf, [payload.buffer]);
  assert.equal(doc.messages.length, 1);
  assert.equal(doc.reports.length, 0);
  const regular = await host(mode);
  await regular.emit('vault:pdf', payload, id);
  assert.equal(regular.pdf.length, 0);
  assert.equal(regular.messages.length, 0);
});

test('转换失败上报失败状态，不发送 PDF 或打开回执', async () => {
  const doc = await host({mode:'managed', readonly:true, convertPdf:true});
  await doc.emit('document:error', {message:'转换失败'}, doc.messages[0].id);
  assert.equal(doc.pdf.length, 0);
  assert.equal(doc.reports.length, 1);
  assert.equal(doc.reports[0].failed, true);
  assert.equal(doc.reports[0].opened, false);
});

test('专用只读窗口等待排版并将整份文档的绘制指令交给 x2t，普通窗口拒绝转换', async () => {
  const script = fs.readFileSync(require.resolve('./editor-controls.js'), 'utf8');
  for (const fileType of ['docx','pptx','xlsx']) {
    const listeners = {}, replies = [], stream = Uint8Array.of(1,2,3);
    const parent = { postMessage(data) { replies.push(data); } };
    const drawing = { m_lPagesCount:2, m_lCountCalculatePages:1, ToRendererPart: () => stream };
    const api = {
      isLoadFullApi:true, isDocumentLoadComplete:true, isLongAction:() => false, asc_isFinalizedVersion:() => false,
      WordControl:{m_oDrawingDocument:drawing},
      wb: {
        printPreviewState:{}, _executeWithoutZoom: fn => fn(),
        calcPagesPrint: options => ({arrPages:options.all ? [1,2] : [1]}),
        printSheets: pages => ({DocumentRenderer:{Memory:{GetData:() => pages.arrPages.length === 2 ? stream : null}}})
      }
    };
    const frameEditor = {
      Asc:{editor:api, c_oAscPrintType:{EntireWorkbook:1}, asc_CAdjustPrint:class { asc_setPrintType(v) { this.all = v === 1; } }},
      AscCommonExcel:{c_kMaxPrintPages:100}, AscCommon:{g_oDocumentUrls:{urls:{}}, x2t:{
        convertFromBin({binary, targetExt}) {
          assert.equal(binary, stream);
          assert.equal(targetExt, 'pdf');
          if (fileType === 'docx') assert.equal(drawing.m_lCountCalculatePages, 2);
          return {binary:Uint8Array.of(0,37,80,68,70,45,0).subarray(1,6)};
        }
      }}
    };
    const window = {parent, frames:{frameEditor}, DocsAPI:{DocEditor:class {}},
      addEventListener(name, fn) { listeners[name] = fn; }};
    const document = {currentScript:{dataset:{mode:'managed', readonly:'true'}}, createElement:() => ({}), head:{appendChild(){}}};
    const event = {source:parent, origin:'https://vault-host.invalid', data:{type:'vault:convert-pdf', id:'one'}};
    for (const allowed of [false,true]) {
      document.currentScript.dataset.convertPdf = String(allowed);
      vm.runInNewContext(script, {window, document, HTMLInputElement:class {}, localStorage:{setItem(){}},
        location:{pathname:'/editor'}, setTimeout(fn) { drawing.m_lCountCalculatePages = 2; fn(); }});
      new window.DocsAPI.DocEditor('iframe', {document:{fileType}, editorConfig:{customization:{}}, events:{}});
      listeners.message({...event, source:{}, data:{...event.data, id:'wrong-window'}});
      listeners.message({...event, origin:'https://example.invalid', data:{...event.data, id:'wrong-origin'}});
      listeners.message(event);
      listeners.message(event);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(replies.length, Number(allowed));
    }
    assert.equal(replies[0].type, 'vault:pdf');
    assert.equal(replies[0].id, 'one');
    assert.equal(Buffer.from(replies[0].payload.buffer).toString(), '%PDF-');
  }
});

test('PDF 桥接按字节数提交原始二进制', async () => {
  const window = {addEventListener() {}};
  window.top = window;
  const document = {currentScript:{dataset:{}, removeAttribute() {}}};
  const buffer = new ArrayBuffer(17);
  let request;
  vm.runInNewContext(fs.readFileSync(require.resolve('./bridge.js'), 'utf8'), {
    window, document, fetch(path, init) { request = {path, ...init}; return {ok:true}; }
  });
  await window.vaultDocument.pdf(buffer);
  assert.equal(request.path, '/native/pdf');
  assert.equal(request.body, buffer);
  assert.equal(request.headers['X-Vault-Content-Length'], '17');
  assert.equal(request.headers['Content-Type'], 'application/octet-stream');
});

test('转换器在首次绘制前内存不足时立即提示，文档保持未打开状态', async () => {
  const state = await host({converterFailure:true});
  assert.match(state.status, /内存不足/);
  assert.equal(state.opened, false);
});

test('大文档拆出格式信息后只向内核交付原始内容，兼容旧版 WebView', async () => {
  const bridge = fs.readFileSync(require.resolve('./bridge.js'), 'utf8');
  for (const transfer of [true, false]) {
    const buffer = new ArrayBuffer(4 * 1024 * 1024 + 6);
    const bytes = new Uint8Array(buffer);
    bytes.set([80, 75]);
    bytes.set([123, 125, 2, 0, 0, 0], bytes.length - 6);
    if (!transfer) buffer.transferToFixedLength = undefined;
    const window = {addEventListener() {}};
    window.top = window;
    const document = {currentScript:{dataset:{}, removeAttribute() {}}};
    const fetch = async () => ({ok:true, json:() => ({fileName:'test.docx'}), arrayBuffer:() => buffer});
    vm.runInNewContext(bridge, {window, document, fetch, TextDecoder, DataView, Uint8Array});
    const doc = await window.vaultDocument.read(true);
    assert.equal(JSON.stringify(doc.properties), '{}');
    assert.equal(doc.bytes.length, 4 * 1024 * 1024);
    assert.deepEqual(Array.from(doc.bytes.slice(0,2)), [80,75]);
    if (typeof buffer.transferToFixedLength === 'function') {
      assert.equal(buffer.byteLength, 0);
      assert.equal(doc.bytes.buffer.byteLength, doc.bytes.length);
    }
  }
});

test('草稿导出期间继续编辑，即使没有后续脏状态通知也再次排队', async () => {
  const doc = await host();
  await doc.export(true);
  assert.equal(doc.drafts, 1);
  assert.equal(doc.due, 60000);
  await doc.export(false);
  await doc.activity(61000);
  assert.equal(doc.drafts, 2);
  assert.equal(doc.due, undefined);
});

test('活动刷新空闲时间但不推迟五分钟上限，手动保存取消待写草稿', async () => {
  const doc = await host();
  assert.equal(doc.due, 30000);
  await doc.activity(15000);
  assert.equal(doc.due, 45000);
  for (let ms = 40000; ms < 300000; ms += 25000) await doc.activity(ms);
  assert.equal(doc.due, 300000);
  await doc.export(false, true);
  assert.equal(doc.due, undefined);
  assert.equal(doc.drafts, 0);
});

test('容器文件、只读文件和恢复停用的文档不创建本地草稿', async () => {
  for (const options of [{ mode: 'managed' }, { readonly: true }, { recovery: false }]) {
    const doc = await host(options);
    await doc.activity(1000);
    assert.equal(doc.due, undefined);
  }
});
