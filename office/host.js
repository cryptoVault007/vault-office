import { mountWatermark } from './watermark.mjs';

const origin = 'https://vault-editor.invalid';
const frame = document.querySelector('iframe');
const status = document.querySelector('output');
const notice = document.querySelector('small');
const messages = new Map([
  ['p', '为保护文档，已禁用打印。'],
  ['s', '文档只能保存到原容器，无法另存为。'],
  ['o', '请从容器文件列表打开文档。'],
  ['clipboard', '可在同一容器的可编辑文档中粘贴，2 分钟内有效。'],
  ['local-only', '本次内容仅可在当前文档内粘贴。'],
  ['clipboard-empty', '容器剪贴板已失效，请重新复制。'],
  ['paste', '可粘贴纯文本或单张 PNG、JPEG、WebP 图片，图片上限为 8 MiB、1600 万像素。']
]);
let noticeTimer;
function showNotice(key) {
  if (messages.has(key)) notify(messages.get(key));
}
function notify(text) {
  notice.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.textContent = ''; }, 4000);
}
window.vaultDocument.onBlocked(showNotice);

const pending = new Map();
const probe = crypto.randomUUID();
let opening = false, convertPdf = false;
let fileName, readonly = true, opened = false, dirty = false, saving, copying, changes = 0;
let savedCsvOperations = [];
let recovery = false, draftTimer, drafting, firstChange;
let managed = true, accepted = false, rendered = false, openId, renderTimer, openProblem = '';
function report(failed = false, request) {
  window.vaultDocument.reportState({ opened, dirty, saving: !!saving, generation: changes, failed, request,
    ...(failed && { message: openProblem.slice(0, 256) }) });
}
function showOpenProblem(message) {
  if (opened) return;
  clearTimeout(renderTimer);
  openProblem = message;
  status.textContent = message;
  status.className = 'open-problem';
  report(true);
}
async function finishOpen() {
  if (!accepted || !rendered || opened) return;
  clearTimeout(renderTimer);
  if (convertPdf) {
    // This one-shot window returns bytes instead of opening an editing session.
    if (!openId || openProblem) return;
    openId = null;
    try {
      const { buffer } = await request('vault:convert-pdf', 'vault:pdf', {});
      if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength) throw Error('PDF 转换结果无效');
      await window.vaultDocument.pdf(buffer);
    } catch (error) { showOpenProblem(error.message || 'PDF 转换失败'); }
    return;
  }
  opened = true;
  status.className = '';
  status.textContent = '';
  setDirty(dirty);
}
function scheduleDraft() {
  clearTimeout(draftTimer);
  if (!dirty || !opened) { firstChange = undefined; return; }
  firstChange ??= Date.now();
  draftTimer = setTimeout(saveDraft, Math.min(30000, Math.max(0, firstChange + 300000 - Date.now())));
}
function setDirty(value) {
  dirty = value;
  if (recovery) scheduleDraft();
  report();
  const title = !managed && fileName ? fileName : 'Office 文档';
  document.title = title + (readonly ? '（只读）' : dirty ? '（未保存）' : '');
}
function request(type, reply, payload) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(Error('编辑器响应超时')); }, 90000);
    pending.set(id, { resolve, reject, timer, reply });
    frame.contentWindow.postMessage({ id, type, payload }, origin, payload.buffer ? [payload.buffer] : []);
  });
}
window.addEventListener('message', async event => {
  if (event.source !== frame.contentWindow || event.origin !== origin) return;
  const { type, id, payload } = event.data || {};
  if ((type === 'document:ready' || (type === 'document:state' && id === probe)) && !opening) {
    opening = true;
    try {
      status.textContent = '正在读取文档…';
      let doc = await window.vaultDocument.read(true);
      convertPdf = doc.convertPdf === true;
      if (convertPdf && (doc.mode !== 'managed' || !doc.readonly || !/\.(docx|xlsx|pptx)$/i.test(doc.fileName))) {
        throw Error('无法转换此文档');
      }
      if (doc.mode === 'normal' && doc.legacy) {
        status.textContent = '正在转换为无宏副本…';
        const result = await request('vault:import', 'vault:converted', {ext: doc.legacy, buffer: doc.bytes.buffer});
        if (!(result?.buffer instanceof ArrayBuffer)) throw Error('导入结果无效');
        await window.vaultDocument.converted(result.buffer);
        doc = await window.vaultDocument.read(true);
        notify('已转换为副本。请检查公式、格式和嵌入对象，原件未修改。');
      }
      managed = doc.mode !== 'normal';
      if (doc.mode === 'normal') {
        messages.delete('p');
        messages.delete('s');
        messages.set('o', '请使用文件菜单打开文档。');
      }
      if (doc.watermark) mountWatermark(document.querySelector('main'), doc.watermark);
      fileName = doc.fileName;
      readonly = doc.readonly;
      recovery = !managed && !readonly && doc.recovery;
      if (doc.restored && recovery) { dirty = true; changes++; }
      let buffer = doc.bytes && (doc.bytes.byteOffset === 0 && doc.bytes.byteLength === doc.bytes.buffer.byteLength
        ? doc.bytes.buffer : doc.bytes.buffer.slice(doc.bytes.byteOffset, doc.bytes.byteOffset + doc.bytes.byteLength));
      if (doc.contentUrl) {
        const response = await fetch(doc.contentUrl);
        if (!response.ok) throw Error(await response.text() || 'PDF 读取失败');
        buffer = await response.arrayBuffer();
      }
      // The CSV converter accepts a blank record but rejects a zero-byte buffer.
      if (/\.csv$/i.test(fileName) && buffer.byteLength === 0) buffer = Uint8Array.of(10).buffer;
      status.textContent = '正在加载编辑器…';
      openId = crypto.randomUUID();
      const renderTimeout = /\.xlsx$/i.test(fileName) && managed ? 240000 : 90000;
      renderTimer = setTimeout(() => showOpenProblem(managed ? '编辑器解析文档超时。'
        : '编辑器长时间未能显示文档内容。可以关闭此窗口，也可以继续等待解析完成。'), renderTimeout);
      frame.contentWindow.postMessage({ id: openId, type: 'document:open-buffer', payload: { fileName, buffer, readonly, properties: doc.properties } }, origin, [buffer]);
    } catch (err) { showOpenProblem(err.message); }
  } else if (openId && id === openId && type === 'document:opened') {
    // The embed has created the SDK frame. Conversion and first paint can
    // still be pending, including after a slow-open notice in a local window.
    accepted = true;
    if (!rendered && !openProblem) status.textContent = '正在解析文档内容…';
    finishOpen();
  } else if (openId && id === openId && type === 'document:error') {
    showOpenProblem(payload?.message || '编辑器无法打开文档。');
  } else if (type === 'vault:print-pdf' && opened && !managed) {
    try {
      if (!(event.data.bytes instanceof ArrayBuffer)) throw Error('读取打印内容失败');
      await window.vaultDocument.printPdf(event.data.bytes);
    } catch (error) { notify(error.message); }
  } else if (type === 'vault:content-ready') {
    rendered = true;
    finishOpen();
  } else if (type === 'vault:converter-error' && opening && !rendered) {
    showOpenProblem(event.data.memory ? '内存不足，无法加载文档转换器。请关闭其他文档后重试。'
      : '文档转换器加载失败，请重新打开文档。');
  } else if (type === 'vault:open-error' && opening && !rendered && Number.isInteger(payload?.code)) {
    const code = payload?.code;
    showOpenProblem(code === -85 ? '编辑器无法打开文档，文件内容与扩展名不匹配（-85）。'
      : '编辑器无法解析文档内容（' + code + '）。请检查文件是否损坏，或是否超出可用内存。');
  } else if (type === 'document:dirty-changed' && !readonly && payload?.dirty === true) {
    changes++;
    setDirty(true);
  } else if (type === 'vault:user-activity' && recovery && firstChange !== undefined) {
    scheduleDraft();
  } else if (type === 'vault:clipboard' && event.ports.length === 1) {
    const port = event.ports[0];
    try {
      const result = managed && !readonly ? await window.vaultDocument.clipboard(payload.operation, payload.data) : null;
      port.postMessage(result);
    } catch {
      port.postMessage(null);
    } finally {
      port.close();
    }
  } else if (type === 'vault:notice' && managed) {
    showNotice(payload);
  } else if (type === 'vault:request-paste' && opened && !managed && !readonly) {
    try { const item = await window.vaultDocument.clipboard('paste');
      if (item) frame.contentWindow.postMessage({ type: 'vault:local-paste', item }, origin);
    }
    catch (error) { notify('粘贴失败：' + error.message); }
  } else if (type === 'vault:request-save' && opened && !readonly) {
    requestSave();
  } else if (type === 'vault:file-command' && event.data.command === 'save-as' && opened && !managed) {
    void saveAs().catch(error => notify('另存为失败：' + error.message));
  } else if (pending.has(id)) {
    const item = pending.get(id);
    if (type === 'vault:save-properties' && item.reply === 'document:saved') {
      item.properties = payload;
      return;
    }
    if (type !== 'document:error' && type !== item.reply) return;
    pending.delete(id);
    clearTimeout(item.timer);
    if (type === 'document:error') item.reject(Error(payload?.message || '编辑器操作失败'));
    else item.resolve(item.properties === undefined ? payload : { ...payload, properties: item.properties });
  }
});
async function exportDocument() {
  const ext = fileName.split('.').pop().toUpperCase();
  const csv = ext === 'CSV';
  const { file, dirty: moreChanges, properties } = await request('document:save', 'document:saved',
    { targetExt: csv ? 'XLSX' : ext });
  // The SDK reports edits made during export. Track subsequent edits across conversion and persistence.
  const generation = changes;
  if (!(file instanceof Blob)) throw Error('编辑器返回的文档数据无效');
  let output = file, operations;
  if (properties && ext === 'PPTX') await request('vault:check-slides','vault:checked',{});
  if (csv) {
    const { bytes } = await window.vaultDocument.read();
    const result = await request('vault:export-csv', 'vault:csv-exported', { workbook: file, original: new Blob([bytes]), saved: savedCsvOperations });
    if (!(result.file instanceof Blob) || result.file.type !== 'text/csv') throw Error('CSV 导出格式无效');
    output = result.file;
    operations = result.operations;
  }
  return { output, generation, moreChanges, operations, properties };
}
async function saveDraft() {
  if (!recovery || !dirty || !opened) return;
  if (copying || saving || drafting) { draftTimer = setTimeout(saveDraft, 3000); return; }
  firstChange = undefined;
  drafting = (async () => {
    const { output, properties, moreChanges } = await exportDocument();
    // The SDK only announces transitions into dirty state. Edits during an
    // export can keep it dirty continuously and need another snapshot.
    if (moreChanges && recovery && dirty) scheduleDraft();
    await window.vaultDocument.draft(output, properties);
  })();
  try { await drafting; }
  catch (error) { notify('未能更新恢复草稿：' + error.message); }
  finally { drafting = null; }
}
async function saveAs() {
  if (drafting) await drafting.catch(() => {});
  if (copying) return copying;
  const pendingSave = saving;
  copying = (async () => {
    if (pendingSave) await pendingSave;
    // Native code already holds the original bytes of a read-only document.
    const { output, properties } = readonly ? { output: new Blob() } : await exportDocument();
    if (await window.vaultDocument.saveAs(output, fileName.split('.').pop().toLowerCase(), properties)) notify('已另存为副本');
  })();
  try { await copying; } finally { copying = null; }
}
async function saveDocument(automatic = false) {
  if (!opened || readonly) throw Error('文档尚未就绪或为只读');
  if (drafting) await drafting.catch(() => {});
  if (copying) await copying.catch(() => {});
  if (saving) {
    const clean = await saving;
    return clean || saveDocument(automatic);
  }
  status.textContent = '正在保存…';
  saving = (async () => {
    try {
      const { output, generation, moreChanges, operations, properties } = await exportDocument();
      await window.vaultDocument.save(output, generation, properties);
      if (/\.pptx$/i.test(fileName) && properties) frame.contentWindow.postMessage({type:'vault:committed'}, origin);
      if (operations) savedCsvOperations = operations;
      setDirty(!!moreChanges || changes !== generation);
      notify(dirty ? '有未保存的修改' : '已保存');
      return !dirty;
    } catch (err) { setDirty(true); if (!automatic) notify('保存失败：' + err.message); throw err; }
  })();
  report();
  try { return await saving; } finally { saving = null; status.textContent = ''; report(); }
}
window.vaultDocument.onInspect(id => setTimeout(() => report(false, id), 0));
window.vaultDocument.onValidate?.(async ticket => {
  let ok;
  try {
    const doc = await window.vaultDocument.read();
    await request('vault:validate-export', 'vault:validated', { buffer: doc.bytes.buffer });
    ok = true;
  } catch { ok = false; }
  await window.vaultDocument.validated(ticket, ok);
});
window.vaultDocument.onManagedFlush(async (id, frozen, automatic) => {
  try {
    if (saving) await saving;
    if (dirty && !readonly) await saveDocument(automatic);
    if (dirty && !readonly && frozen) await saveDocument();
    window.vaultDocument.flushResult(id, !dirty && !saving);
  } catch { window.vaultDocument.flushResult(id, false); }
});
function requestSave() { void saveDocument().catch(() => {}); }
window.vaultDocument.onSave(requestSave);
window.vaultDocument.onFlush(() => { if (dirty && !readonly) requestSave(); });
window.addEventListener('vault-native', event => {
  if (event.detail?.[0] === 'recovery-failed') {
    recovery = false;
    clearTimeout(draftTimer);
    notify('恢复草稿清理失败，本次编辑已停用自动恢复。');
  }
  if (event.detail?.[0] === 'autosave-failed') notify('自动保存未完成，请手动保存');
});
window.addEventListener('cv-update-save-editors', event => {
  if (dirty || saving) event.detail.push(saveDocument().catch(() => false));
});
window.officeState = () => ({ opened, dirty, saving: !!saving, status: status.textContent || notice.textContent });
window.saveDocument = saveDocument;
const deadline = Date.now() + 90000;
const probeTimer = setInterval(() => {
  if (opening || Date.now() >= deadline) {
    clearInterval(probeTimer);
    if (!opening) showOpenProblem('编辑器启动超时，请关闭后重新打开');
  } else frame.contentWindow.postMessage({ id: probe, type: 'document:get-state' }, origin);
}, 500);
const preferred = navigator.languages.map(tag => new Intl.Locale(tag))
  .find(locale => locale.language === 'zh' || locale.language === 'en');
let locale = 'en';
if (preferred?.language === 'zh') locale = preferred.maximize().script === 'Hant' ? 'zh-TW' : 'zh-CN';
frame.src = origin + '/editor?' + new URLSearchParams({ embed: '1', embedOrigin: location.origin, locale });
