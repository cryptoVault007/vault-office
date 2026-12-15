'use strict';

// Keep a local fast path for the SDK. Only an explicit paste retrieves data
// from the current container's private clipboard. Never populate the OS clipboard.
(() => {
  const readonly = document.currentScript.dataset.readonly !== 'false';
  const cancel = event => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  let selection = null;
  let selectionUntil = 0, writeReady;
  let availableUntil = 0;
  let generation = 0;
  let expiry;
  const getClipboard = () => window.AscCommon?.g_clipboardBase;
  const notify = payload => window.parent.postMessage({ type: 'vault:notice', payload }, 'https://vault-editor.invalid');

  function request(operation, data) {
    return new Promise(resolve => {
      const { port1, port2 } = new MessageChannel();
      const timeout = setTimeout(() => finish(null), 3000);
      function finish(value) {
        clearTimeout(timeout);
        port1.close();
        resolve(value);
      }
      port1.onmessage = event => finish(event.data);
      window.parent.postMessage({ type: 'vault:clipboard', payload: { operation, data } },
        'https://vault-editor.invalid', [port2]);
    });
  }

  function reset() {
    generation++;
    clearTimeout(expiry);
    selection = null;
    selectionUntil = 0;
    writeReady = null;
    availableUntil = 0;
  }

  async function checkAvailability() {
    if (readonly || !getClipboard()?.Api || !document.hasFocus() || selection) return;
    const current = generation;
    const until = await request('peek');
    if (current === generation) availableUntil = until || 0;
  }

  function copy(cut) {
    const clip = getClipboard();
    const format = window.AscCommon?.c_oAscClipboardDataFormat;
    // permissions.copy disables the SDK's system clipboard path. Serialize the
    // selected objects directly into this frame's private buffer instead.
    if (readonly || !clip?.Api || !format || clip.IsWorking()) return false;
    const data = new Map();
    clip.bCut = cut;
    try {
      clip.Api.asc_CheckCopy({
        pushData(type, value) {
          if (value != null && value !== '') data.set(type, value);
        }
      }, format.Internal | format.Text);
      if (!data.size) return false;
      reset();
      selection = { text: data.get(format.Text) || '', internal: data.get(format.Internal) || '' };
      selectionUntil = Date.now() + 120000;
      expiry = setTimeout(reset, 120000);
      // Oversized selections stay in this frame. Invalidate the previous
      // shared item without copying a potentially large object through IPC.
      const { text, internal } = selection;
      const canShare = typeof text === 'string' && typeof internal === 'string' &&
        text.length + internal.length <= 8 * 1024 * 1024;
      if (cut) clip.Api.asc_SelectionCut();
      const current = generation;
      writeReady = request('write', canShare ? selection : null).then(until => {
        if (current === generation) notify(until ? 'clipboard' : 'local-only');
      });
      return true;
    } finally {
      clip.bCut = false;
    }
  }

  function insert(api, { internal, text }) {
    const format = window.AscCommon.c_oAscClipboardDataFormat;
    if (internal) {
      api.asc_PasteData(format.Internal, internal, null, text);
    } else {
      api.asc_PasteData(format.Text, text);
    }
  }

  function pasteSelection() {
    const api = getClipboard()?.Api;
    if (readonly || !api || api.isLongAction()) return false;
    if (selection) {
      if (Date.now() >= selectionUntil) { reset(); return false; }
      const current = generation;
      Promise.resolve(writeReady).then(() => request('local')).then(allowed => {
        if (current === generation && Date.now() < selectionUntil && allowed && document.hasFocus() &&
            getClipboard()?.Api === api && !api.isLongAction()) insert(api, selection);
      });
      return true;
    }
    if (availableUntil <= Date.now()) return false;
    const current = generation;
    request('read').then(data => {
      if (current !== generation || !document.hasFocus() || getClipboard()?.Api !== api) return;
      if (!data) {
        reset();
        notify('clipboard-empty');
      } else if (!api.isLongAction() && Date.now() < availableUntil) insert(api, data);
    });
    return true;
  }

  // Toolbar and context-menu buttons otherwise try navigator.clipboard or
  // execCommand first. The browser's native paste event handles external input.
  function bindButtons() {
    const clip = getClipboard();
    if (!clip?.Api) return;
    clip.Button_Copy = () => copy(false);
    clip.Button_Cut = () => copy(true);
    clip.Button_Paste = pasteSelection;
    void checkAvailability();
  }
  window.addEventListener('vault:clipboard-ready', bindButtons);
  window.addEventListener('focus', checkAvailability);
  window.addEventListener('blur', reset);
  window.addEventListener('pagehide', reset);

  for (const type of ['copy', 'cut']) {
    window.addEventListener(type, event => {
      cancel(event);
      if (getClipboard()?.Api?.asc_IsFocus(true)) copy(type === 'cut');
    }, true);
  }
  window.addEventListener('keydown', event => {
    if ((!event.ctrlKey && !event.metaKey) || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 'c' || key === 'x' || key === 'insert') {
      cancel(event);
      if (getClipboard()?.Api?.asc_IsFocus(true)) copy(key === 'x');
    } else if (key === 'v' && (selection || availableUntil > Date.now()) && getClipboard()?.Api?.asc_IsFocus(true)) {
      cancel(event);
      pasteSelection();
    }
  }, true);

  async function pasteImage(clip, file) {
    if (!file || file.size > 8 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return;
    // Decode and re-encode pixels. Never pass HTML, SVG, file paths or the
    // original file's metadata to the document.
    const image = await createImageBitmap(file);
    try {
      if (image.width * image.height > 16000000 || !document.hasFocus()) return;
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext('2d').drawImage(image, 0, 0);
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!png || png.size > 8 * 1024 * 1024 || !await request('external') || !document.hasFocus() || getClipboard() !== clip) return;
      const data = new DataTransfer();
      data.items.add(new File([png], 'image.png', { type: 'image/png' }));
      if (!document.onpaste) return;
      document.onpaste(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }));
      return true;
    } finally {
      image.close();
    }
  }

  window.addEventListener('paste', async event => {
    cancel(event);
    const data = event.clipboardData;
    if (!data) return;
    const clip = getClipboard();
    const text = data.getData('text/plain');
    if (!clip?.Api?.asc_IsFocus(true)) {
      const target = event.target;
      if (text && new Blob([text]).size <= 8 * 1024 * 1024 && target.matches?.('input, textarea, [contenteditable="true"]') &&
          !readonly && await request('external') && target === document.activeElement && document.hasFocus()) {
        document.execCommand('insertText', false, text);
      }
      return;
    }
    if (readonly || clip.Api.isLongAction() || pasteSelection()) return;
    if (data.files.length === 1) {
      void pasteImage(clip, data.files[0]).then(ok => { if (!ok) notify('paste'); }, () => notify('paste'));
    } else if (!data.files.length && text) {
      if (new Blob([text]).size <= 8 * 1024 * 1024 && await request('external') && document.hasFocus() && getClipboard() === clip) {
        clip.Api.asc_PasteData(window.AscCommon.c_oAscClipboardDataFormat.Text, text);
      }
    } else notify('paste');
  }, true);
})();
