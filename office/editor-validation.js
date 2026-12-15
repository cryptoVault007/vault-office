// Loaded only in the independent read-only validation window.
(() => {
  const host = 'https://vault-host.invalid';
  let validating = false;
  window.addEventListener('message', async event => {
    if (event.source !== window.parent || event.origin !== host || event.data?.type !== 'vault:validate-export') return;
    const { id, payload } = event.data;
    const reply = (type, message) => window.parent.postMessage({type, id, payload: {message}}, host);
    if (validating) return reply('document:error', '核验正在进行');
    validating = true;
    try {
      const frame = window.frames.frameEditor;
      const api = frame.Asc.editor;
      const ext = {documenteditor: 'docx', spreadsheeteditor: 'xlsx', presentationeditor: 'pptx'}[frame.location.pathname.split('/')[3]];
      if (!ext || !(payload?.buffer instanceof ArrayBuffer)) throw Error('导出格式无效');
      const model = () => api.wbModel || api.WordControl?.m_oLogicDocument;
      const oldModel = model();
      const converter = frame.AscCommon.x2t;
      converter.cleanWorkingDirectory();
      const converted = await converter.convertToBin(new frame.Uint8Array(payload.buffer), id, ext);
      if (!converted?.binary?.length || !oldModel) throw Error('无法读取导出文档');
      api.asc_CloseFile();
      await new Promise((resolve, reject) => {
        let settled = false;
        const ready = () => {
          const loadedModel = model();
          if (loadedModel && loadedModel !== oldModel) queueMicrotask(() => {
            if (model() === loadedModel && api.isDocumentLoadComplete) finish();
          });
        };
        const failed = () => finish(Error('导出文档模型加载失败'));
        function finish(error) {
          if (settled) return;
          settled = true;
          api.asc_unregisterCallback('asc_onDocumentContentReady', ready);
          api.asc_unregisterCallback('asc_onError', failed);
          if (error) reject(error); else resolve();
        }
        api.asc_registerCallback('asc_onDocumentContentReady', ready);
        api.asc_registerCallback('asc_onError', failed);
        try { api.loadDocumentData(converted); } catch (error) { finish(error); }
      });
      reply('vault:validated');
    } catch (error) {
      reply('document:error', error.message);
    } finally {
      validating = false;
    }
  });
})();
