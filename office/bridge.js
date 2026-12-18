// Served only in the trusted top document. Its per-window credential never enters the SDK frame.
(() => {
  if (window !== window.top) return;
  const { session: key, platform } = document.currentScript.dataset;
  document.currentScript.removeAttribute('data-session');
  async function call(name, data, binary = false, contentLength) {
    const headers = { 'X-Vault-Window': key, 'Content-Type': binary ? 'application/octet-stream' : 'application/json' };
    if (contentLength !== undefined) headers['X-Vault-Content-Length'] = String(contentLength);
    const response = await fetch('/native/' + name, { method: 'POST', headers, cache: 'no-store',
      body: binary ? data : JSON.stringify(data ?? null) });
    if (!response.ok) throw Error(await response.text());
    return response;
  }
  const listeners = new Map();
  const on = (method, handler) => listeners.set(method, handler);
  window.addEventListener('vault-native', e => listeners.get(e.detail[0])?.(...e.detail.slice(1)));
  function applyAppearance(theme) {
    if (theme === 'dark' || theme === 'light') document.documentElement.dataset.appearance = theme;
    else delete document.documentElement.dataset.appearance;
  }
  let receivedAppearance = false;
  on('appearance', theme => {
    receivedAppearance = true;
    applyAppearance(theme);
  });
  let states = Promise.resolve();
  // The presentation iframe sends slide pixels on an isolated channel.
  // The native side restricts this to non-managed presentation windows.
  let presenting = false;
  window.addEventListener('message', async event => {
    if (event.data?.type !== 'vault:presenter' || event.origin !== '__EDITOR_ORIGIN__' ||
        event.source?.parent !== document.querySelector('iframe')?.contentWindow || event.ports.length !== 1) return;
    const port = event.ports[0];
    const close = () => { port.postMessage(false); port.close(); };
    if (presenting || !navigator.userActivation?.isActive) return close();
    presenting = true;
    let ending = false;
    const end = () => { presenting = false; close(); };
    try {
      if (!await (await call('presenter?start')).json()) return end();
    } catch { return end(); }
    port.onmessage = async ({data}) => {
      if (ending) return;
      if (data instanceof ArrayBuffer) {
        try {
          await call('presenter?frame', data, true);
          return port.postMessage(true);
        } catch { /* Close if the external screen is no longer available. */ }
      }
      if (ending) return;
      ending = true;
      await call('presenter?stop').catch(() => {});
      end();
    };
    port.postMessage(true);
  });
  function pack(bytes, properties) {
    if (properties === undefined) return bytes;
    const json = new TextEncoder().encode(JSON.stringify(properties));
    const size = new DataView(new ArrayBuffer(4));
    size.setUint32(0, json.length, true);
    return new Blob([bytes, json, size]);
  }
  window.vaultDocument = Object.freeze({
    read: async (editing = false) => {
      const doc = await (await call('info')).json();
      // A live change can arrive while the initial settings are being read.
      if (!receivedAppearance && doc.mode === 'managed') applyAppearance(doc.appearance);
      const prepare = editing && !doc.legacy && /\.(docx|pptx)$/i.test(doc.fileName);
      const buffer = await (await call(prepare ? 'editor-bytes' : 'bytes')).arrayBuffer();
      if (prepare) {
        const end = buffer.byteLength - 4;
        const start = end - new DataView(buffer).getUint32(end, true);
        doc.properties = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, start, end - start)));
        // Release the metadata tail before sending the transferable to the SDK.
        doc.bytes = typeof buffer.transferToFixedLength === 'function'
          ? new Uint8Array(buffer.transferToFixedLength(start)) : new Uint8Array(buffer, 0, start);
      } else doc.bytes = new Uint8Array(buffer);
      return doc;
    },
    async save(bytes, generation, properties) {
      const packed = pack(bytes, properties);
      const isBlob = packed instanceof Blob;
      const length = isBlob ? packed.size : packed.byteLength;
      // WKWebView can drop a Blob body when posting to a custom URL scheme.
      const body = platform === 'macos' && isBlob ? await packed.arrayBuffer() : packed;
      return call('save?generation=' + generation, body, true, length);
    },
    draft: (bytes, properties) => call('draft', pack(bytes, properties), true),
    converted: bytes => call('converted', bytes, true),
    pdf: bytes => call('pdf', bytes, true, bytes.byteLength),
    printPdf: bytes => call('print-pdf', bytes, true),
    saveAs: async (bytes, ext, properties) => (await call('save-as?ext=' + encodeURIComponent(ext), pack(bytes, properties), true)).json(),
    clipboard: async (operation, data) => (await call('clipboard', {operation, data})).json(),
    reportState: state => { states = states.then(() => call('state', state)).catch(() => {}); },
    onManagedFlush: cb => on('flush',cb), onInspect: cb => on('inspect',cb),
    onValidate: cb => on('validate',cb),
    validated: (ticket, ok) => call('validated', {ticket, ok}),
    flushResult: (id, clean) => states.then(() => call('flush-result', {id, clean})).catch(() => {}),
    onSave: cb => on('save',cb), onFlush: cb => on('preflush',cb), onBlocked: cb => on('blocked',cb)
  });
  window.addEventListener('message', event => {
    if (event.origin !== '__EDITOR_ORIGIN__' || event.source !== document.querySelector('iframe')?.contentWindow) return;
    if (event.data?.type === 'vault:user-activity') call('activity').catch(() => {});
    if (event.data?.type === 'vault:file-command' && ['about', 'open', 'close','new'].includes(event.data.command) &&
        navigator.userActivation.isActive) {
      const { command, ext } = event.data;
      const data = command === 'new' ? { ext, locale: new URL(document.querySelector('iframe').src).searchParams.get('locale') } : null;
      call(command, data).catch(error => { document.querySelector('small').textContent = error.message; });
    }
  });
})();

