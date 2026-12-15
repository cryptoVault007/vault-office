'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const script = fs.readFileSync(require.resolve('./presentation-compat.js'), 'utf8');

function editor(readonly = false, setup) {
  const slides = [{title:'重复标题'}, {title:'重复标题'}];
  const select = {selectedIndex:0, add() {}};
  const inputs = [{}, {}], buttons = [{}, {}, {}, {}], error = {};
  const dialog = {
    setAttribute() {}, showModal() {}, close() { this.onclose(); }, remove() {},
    querySelector: tag => tag === 'select' ? select : error,
    querySelectorAll: tag => tag === 'button' ? buttons : inputs
  };
  const viewer = {
    GetSlidesCount: () => slides.length, isLoop: () => false,
    End() { this.Mode = false; },
    GoToNextVisibleSlide() { this.SlideNum++; },
    GoToSlide(i) { this.SlideNum = i; }
  };
  const api = {
    WordControl: {m_oLogicDocument: {Slides: slides}, DemonstrationManager: viewer},
    SetDocumentModified(value) { this.dirty = value; },
    sendEvent() {}, asc_enableKeyEvents() {},
    StartDemonstration(_, i) { viewer.Mode = true; viewer.SlideNum = i; }
  };
  const menu = {addItem(item) { this.show = item.click; }};
  const context = {
    Asc: {editor: api}, setTimeout() {}, Option: class {},
    document: {currentScript:{dataset:{readonly:String(readonly)}}, createElement: () => dialog, body:{append() {}}},
    PE: {getController: () => ({getView: () => ({btnPreview: {menu}})})},
    Common: {
      UI: {MenuItem: class {on(key, fn) { this[key] = fn; }}},
      NotificationCenter: {trigger: () => api.StartDemonstrationFromBeginning('presentation-preview')}
    }
  };
  context.window = context;
  setup?.(context, api, viewer, slides);
  vm.runInNewContext(script, context);
  const doc = context.VaultPresentation;
  doc.load([{id:0, name:'倒序', slides:[1,0]}]);
  const state = () => JSON.parse(JSON.stringify(doc.snapshot()));
  return {doc, slides, select, inputs, buttons, error, menu, viewer, state, api};
}

test('reorder, copy and delete by slide identity across saves', () => {
  const {doc, slides, state} = editor();
  slides.reverse();
  slides.splice(1,0,{...slides[0]});
  assert.deepEqual(state().mapping, [1,null,0]);
  assert.deepEqual(state().shows[0].slides, [0,2]);
  doc.verify();
  slides.shift();
  assert.throws(() => doc.verify(), /导出期间/);
  doc.committed();
  assert.deepEqual(state().mapping, [1,2]);
  assert.deepEqual(state().shows[0].slides, [1]);
  slides.pop();
  assert.deepEqual(state().shows, []);
});

test('create, rename, repeat and delete shows, validate page numbers', () => {
  const {menu, inputs, select, buttons, state, error, api} = editor();
  menu.show();
  select.selectedIndex = 1;
  select.onchange();
  inputs[0].value = '另一个';
  inputs[1].value = '3';
  buttons[3].onclick();
  assert.match(error.textContent, /页码/);
  inputs[1].value = '1，2，1';
  buttons[3].onclick();
  assert.equal(api.dirty, true);
  assert.deepEqual(state().shows[1], {id:1,name:'另一个',slides:[0,1,0]});
  menu.show();
  inputs[0].value = '新名称';
  buttons[3].onclick();
  assert.equal(state().shows[1].name, '新名称');
  menu.show();
  buttons[0].onclick();
  assert.equal(state().shows.length, 1);
  assert.equal(state().edited, true);
});

test('play backwards in preview without reordering the deck, restore normal controls on exit', () => {
  const {menu, buttons, viewer, state, api} = editor(true);
  const original = viewer.GoToNextVisibleSlide;
  menu.show();
  assert.ok(buttons[0].hidden && buttons[3].hidden);
  buttons[1].onclick();
  assert.equal(viewer.SlideNum, 1);
  viewer.GoToNextVisibleSlide();
  assert.equal(viewer.SlideNum, 0);
  viewer.PrevSlide();
  assert.equal(viewer.SlideNum, 1);
  viewer.GoToNextVisibleSlide();
  viewer.GoToNextVisibleSlide();
  assert.equal(viewer.SlideNum, 2);
  viewer.End();
  assert.equal(viewer.GoToNextVisibleSlide, original);
  assert.deepEqual(state().mapping, [0,1]);
  assert.ok(!api.dirty);
});

test('presenter fallback follows slides, reads notes and releases timers on close', () => {
  const callbacks = {}, nodes = {}, panel = {
    querySelector: key => nodes[key] ||= {}, querySelectorAll: () => [{},{},{}],
    remove() { this.removed = true; }
  };
  const {api} = editor(false, (context, api, viewer, slides) => {
    context.MessageChannel = class { constructor() { assert.fail('managed session attempted to present externally'); } };
    api.DemonstrationReporterStart = () => {};
    api.asc_registerCallback = (name, fn) => { callbacks[name] = fn; };
    api.asc_unregisterCallback = name => { delete callbacks[name]; };
    context.setInterval = () => 42;
    context.clearInterval = id => assert.equal(id, 42);
    context.document.getElementById = () => ({querySelector: () => null, append() {}});
    context.document.createElement = () => panel;
    slides[0].notesShape = {getDocContent: () => ({GetAllParagraphs: () => [{GetText: () => '下一页讲价格'}]})};
    slides[1].getBase64Img = () => 'test-preview';
    viewer.GetNextVisibleSlide = () => 1;
  });
  api.DemonstrationReporterStart();
  callbacks.asc_onDemonstrationSlideChanged(0);
  assert.equal(nodes.img.src, 'test-preview');
  assert.equal(nodes['[role=note]'].textContent, '下一页讲价格');
  callbacks.asc_onEndDemonstration();
  assert.ok(panel.removed);
  assert.deepEqual(callbacks, {});
  api.reporterWindow = {};
  api.DemonstrationReporterStart();
  assert.deepEqual(callbacks, {});
});

test('extended display sends only cropped slide pixels with acknowledgement and single-screen fallback', async () => {
  const callbacks = {}, heading = {}, sent = [], draws = [], ports = [];
  let timer;
  const panel = {
    querySelector: key => key === 'strong' ? heading : {}, querySelectorAll: () => [{},{},{}], remove() {}
  };
  const frame = {
    getContext: () => ({fillRect() {}, drawImage(...args) { draws.push(args); }}),
    toBlob(cb, type, quality) {
      assert.equal(type, 'image/jpeg');
      assert.ok(quality >= .9);
      cb({arrayBuffer: async () => new ArrayBuffer(8)});
    }
  };
  const {api, viewer} = editor(true, (context, api, viewer) => {
    context.document.currentScript.dataset.mode = 'normal';
    context.MessageChannel = class {
      constructor() {
        this.port1 = {postMessage: data => sent.push(data), close() { this.closed = true; }};
        this.port2 = {peer:this.port1};
      }
    };
    context.top = {postMessage(msg, origin, [port]) {
      assert.equal(msg.type, 'vault:presenter');
      assert.equal(origin, 'https://vault-host.invalid');
      ports.push(port.peer);
    }};
    context.setTimeout = fn => { timer = fn; return 42; };
    context.clearTimeout = () => { timer = undefined; };
    context.setInterval = context.clearInterval = () => {};
    context.document.getElementById = () => ({querySelector: () => null, append() {}});
    context.document.createElement = tag => tag === 'canvas' ? frame : panel;
    api.DemonstrationReporterStart = () => assert.fail('must not request a popup');
    api.asc_registerCallback = (name, fn) => { callbacks[name] = fn; };
    api.asc_unregisterCallback = name => { delete callbacks[name]; };
    Object.assign(viewer, {Canvas:{}, Overlay:{}, SlideNum:0, Transition:{Rect:{x:5, y:40, w:3840, h:2160}}});
  });
  api.DemonstrationReporterStart();
  ports[0].onmessage({data:false});
  assert.equal(heading.textContent, '同屏演讲者视图');
  assert.ok(ports[0].closed);
  assert.equal(timer, undefined);
  callbacks.asc_onEndDemonstration();
  api.DemonstrationReporterStart();
  ports[1].onmessage({data:true});
  assert.equal(heading.textContent, '扩展屏演讲者视图');
  const capture = timer;
  timer = undefined;
  await capture();
  assert.deepEqual(draws, [viewer.Canvas,viewer.Overlay].map(layer => [layer,5,40,3840,2160,0,0,1920,1080]));
  assert.ok(sent.at(-1) instanceof ArrayBuffer);
  assert.equal(timer, undefined);
  ports[1].onmessage({data:true});
  viewer.SlideNum = 2;
  await timer();
  assert.equal(draws.length, 2);
  callbacks.asc_onEndDemonstration();
  assert.ok(ports[1].closed);
  assert.equal(sent.at(-1), null);
  assert.equal(timer, undefined);
  ports[1].onmessage({data:true});
  assert.equal(timer, undefined);
});

test('local media import uses paired filenames and stays out of managed and read-only windows', async () => {
  const slots = {}, urls = {};
  let input, inserted;
  function install(context, api, _, slides) {
    context.document.currentScript.dataset.mode = 'normal';
    context.document.body.append = file => { input = file; };
    context.document.getElementById = () => ({children:[], closest: () => ({style:{}, previousElementSibling:{style:{}}})});
    context.document.createElement = tag => {
      if (tag === 'input') return {click() {}};
      if (tag === 'canvas') return {
        getContext: () => ({beginPath() {}, arc() {}, fill() {}, fillText() {}, drawImage() {}}),
        toBlob: cb => cb({})
      };
      return {set src(value) { this.onloadeddata(); }, removeAttribute() {}, load() {}, videoHeight:360, videoWidth:640};
    };
    context.URL = {createObjectURL: file => 'blob:' + (file.name || 'poster')};
    context.AscCommon = {g_oDocumentUrls:{getImageUrl: key => urls[key], addImageUrl: (k,v) => { urls[k] = v; }}};
    context.$ = slot => slot;
    context.Common.UI.Button = class {
      constructor({id}) { slots[id] = this; }
      render() {}
      on(key, fn) { this[key] = fn; }
    };
    api.isMasterMode = () => false;
    api.ImageLoader = {LoadImagesWithCallback: (_, cb) => cb(), LoadImage: () => ({Image:{}})};
    Object.assign(api.WordControl.m_oLogicDocument, {
      CanEdit: () => true, GetCurrentSlide: () => slides[0], addImages: arr => { inserted = arr[0]; }
    });
  }
  editor(true, install);
  assert.equal(input, undefined);
  editor(false);
  assert.equal(input, undefined);
  editor(false, install);
  for (const [kind, ext, prefix] of [['audio','wav','display8image1'],['video','mp4','display7image1']]) {
    slots['tlbtn-ins' + kind].click();
    input.files = [{name:'sample.' + ext}];
    input.onchange();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(inserted[kind + 'Url'], prefix + '.' + ext);
    assert.equal(urls[prefix + '.' + ext], 'blob:sample.' + ext);
    assert.equal(urls[prefix + '.png'], 'blob:poster');
  }
});

async function videoEditor(supported, mode = 'normal') {
  const draws = [], attempts = [], downloads = [], tracks = [];
  const input = {value:'1'}, status = {}, buttons = [{},{}], apiKeys = [];
  const dialog = {
    querySelectorAll: () => buttons,
    querySelector: name => name === 'input' ? input : name === 'progress' ? {} : status,
    showModal() {}, setAttribute() {}, close() { this.onclose(); }, remove() {}
  };
  let item, now = 0;
  const items = {lastElementChild:{before: node => { item = node.firstElementChild; }}};
  const {slides} = editor(true, (context, api, viewer, slides) => {
    context.document.currentScript.dataset.mode = mode;
    context.document.getElementById = id => id === 'file-menu-panel' && {
      querySelector: selector => selector === '#panel-saveas .format-items' && items
    };
    context.document.createElement = tag => {
      if (tag === 'dialog') return dialog;
      if (tag === 'div') return {firstElementChild:{}};
      if (tag === 'a') return {click() { downloads.push(this.download); }, remove() {}};
      return {
        getContext: () => ({drawImage() {}, fillRect() {}}),
        captureStream: () => ({getTracks: () => [{stop() { tracks.push(true); }}]})
      };
    };
    context.MediaRecorder = class {
      static isTypeSupported(mime) { return supported.includes(mime); }
      constructor(stream, {mimeType}) { attempts.push(mimeType); this.mime = mimeType; }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        if (this.mime !== 'video/mp4') this.ondataavailable({data:new Blob(['encoded'])});
        this.onstop();
      }
    };
    context.performance = {now: () => now};
    context.setTimeout = (fn, ms) => queueMicrotask(() => { now += ms; fn(); });
    context.clearTimeout = () => {};
    context.AscCommon = {CGraphics:class {
      init(_, w, h) { assert.equal(w,1920); assert.equal(h,1080); }
      transform() {}
    }};
    context.MutationObserver = class { observe() {} disconnect() {} };
    context.HTMLCanvasElement = class { captureStream() {} };
    Object.assign(context, {Blob, AbortController, HTMLDialogElement:class {},
      URL:{createObjectURL: () => 'blob:https://vault-editor.invalid/file', revokeObjectURL() {}}});
    api.asc_enableKeyEvents = enabled => apiKeys.push(enabled);
    slides.push({});
    for (const [i,page] of slides.entries()) {
      Object.assign(page, {show:i !== 1, Width:16, Height:9, draw() { draws.push(i); }});
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  return {item, draws, attempts, downloads, tracks, apiKeys, input, buttons, status, slides};
}

test('local video export probes actual encoder, draws visible slides in order and releases all streams', async () => {
  const webm = 'video/webm;codecs=vp8';
  const v = await videoEditor(['video/mp4', webm]);
  assert.deepEqual(v.attempts, ['video/mp4',webm]);
  assert.deepEqual(v.draws, []);
  v.item.onclick();
  v.input.value = '0';
  await v.buttons[1].onclick();
  assert.match(v.status.textContent, /整数/);
  v.input.value = '1';
  await v.buttons[1].onclick();
  assert.deepEqual(v.draws, [0,2]);
  assert.deepEqual(v.downloads, ['演示文稿.webm']);
  assert.equal(v.tracks.length, 3);
  assert.deepEqual(v.apiKeys, [false,true]);
  assert.equal((await videoEditor(['video/mp4'])).item, undefined);
  assert.deepEqual((await videoEditor([webm], 'managed')).attempts, []);
});

test('video export prioritises H.264 and cancellation never downloads a partial file', async () => {
  const v = await videoEditor(['video/mp4;codecs=avc1.42E028','video/webm;codecs=vp8']);
  assert.deepEqual(v.attempts, ['video/mp4;codecs=avc1.42E028']);
  v.item.onclick();
  const result = v.buttons[1].onclick();
  v.buttons[0].onclick();
  await result;
  assert.deepEqual(v.downloads, []);
  assert.equal(v.tracks.length, 2);
  assert.deepEqual(v.apiKeys, [false,true]);
});
