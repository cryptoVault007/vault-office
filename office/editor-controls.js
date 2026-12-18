'use strict';

// Injected before the pinned ranuts embed and each of its SDK frames.
(() => {
  const editorOrigin = 'https://vault-editor.invalid';
  const hostOrigin = 'https://vault-host.invalid';
  const readonly = document.currentScript.dataset.readonly !== 'false';
  const localFile = document.currentScript.dataset.mode === 'normal';
  const nativePdfPrint = localFile && document.currentScript.dataset.pdfPrint !== undefined;
  const isEmbed = location.pathname === '/editor';
  let pdfAllowed = readonly && !localFile && document.currentScript.dataset.convertPdf === 'true';
  // The WASM loader can fail before the SDK has registered its error handler.
  window.addEventListener('unhandledrejection', event => {
    const message = event.reason?.message;
    if (!/^X2T module failed to instantiate:/.test(message)) return;
    window.parent.postMessage({type:'vault:converter-error', memory:/out of memory|cannot allocate|\(507\)/i.test(message)},
      isEmbed ? hostOrigin : editorOrigin);
  });
  let documentType, csv = false;
  let csvSnapshot;
  let properties;
  let saveDeadline = 0;
  const disabled = () => false;
  const cancel = event => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  function requestSave() {
    if (!readonly) window.parent.postMessage({ type: 'vault:request-save' }, isEmbed ? hostOrigin : editorOrigin);
  }

  function captureCsv(frame) {
    const sheet = frame.Asc.editor.wbModel.getActiveWs();
    const history = frame.AscCommon.History;
    const { historyitem_Worksheet_RemoveRows, historyitem_Worksheet_RemoveCols,
      historyitem_Worksheet_AddRows, historyitem_Worksheet_AddCols } = frame.AscCH;
    const operations = [], literals = [];
    // Only committed worksheet actions describe a structural change. The SDK
    // records a plain Delete key as a cell edit, even for a whole selected row.
    for (let i = 0; i <= history.Index; i++) {
      for (const item of history.Points[i].Items) {
        if (item.Class !== frame.AscCommonExcel.g_oUndoRedoWorksheet || item.SheetId !== sheet.getId()) continue;
        const remove = item.Type === historyitem_Worksheet_RemoveRows || item.Type === historyitem_Worksheet_RemoveCols;
        if (!remove && item.Type !== historyitem_Worksheet_AddRows && item.Type !== historyitem_Worksheet_AddCols) continue;
        const { bRow: row, from: start, to } = item.Data;
        if (!Number.isInteger(start) || !Number.isInteger(to) || start < 0 || to < start || to >= (row ? 1048576 : 16384)) {
          throw Error('无法确认 CSV 行列变更，已取消保存。');
        }
        operations.push({ row, start, count: (to - start + 1) * (remove ? -1 : 1) });
      }
    }
    // The pinned editor preserves _xhhhh_ but not _Xhhhh_ in exported OOXML.
    const range = sheet.getRange3(0, 0, Math.max(0, sheet.getRowsCount() - 1), Math.max(0, sheet.getColsCount() - 1));
    range._foreachNoEmpty(cell => {
      const value = cell.text ?? (cell.multiText && cell.getValueWithoutFormat());
      if (value && /_X[0-9a-fA-F]{4}_/.test(value) && !cell.isFormula()) literals.push([cell.nRow, cell.nCol, value]);
    });
    return { operations, literals };
  }

  let lastInput = 0;
  const activity = e => {
    if (!e.isTrusted || Date.now() - lastInput < 1000) return;
    lastInput = Date.now();
    window.parent.postMessage({type:'vault:user-activity'}, isEmbed ? hostOrigin : editorOrigin);
  };
  for (const name of ['pointerdown','keydown','wheel']) window.addEventListener(name, activity, true);
  window.addEventListener('keydown', event => {
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === 's') {
      cancel(event);
      if (!event.altKey && !event.shiftKey) requestSave();
      if (localFile && event.shiftKey && !event.altKey && !event.repeat && event.isTrusted) {
        window.parent.postMessage({ type: 'vault:file-command', command: 'save-as' }, isEmbed ? hostOrigin : editorOrigin);
      }
    }
    else if (key === 'n') {
      cancel(event);
      if (localFile && !event.altKey && !event.shiftKey && !event.repeat && event.isTrusted) {
        const ext = location.pathname.includes('spreadsheeteditor') ? 'xlsx'
          : location.pathname.includes('presentationeditor') ? 'pptx' : 'docx';
        window.parent.postMessage({ type:'vault:file-command', command:'new', ext }, isEmbed ? hostOrigin : editorOrigin);
      }
    } else if (key === 'o' || key === 'w') {
      cancel(event);
      if (localFile && !event.altKey && !event.shiftKey && !event.repeat && event.isTrusted) {
        window.parent.postMessage({ type: 'vault:file-command', command: key === 'o' ? 'open' : 'close' },
          isEmbed ? hostOrigin : editorOrigin);
      }
    } else if (key === 'p' && (!localFile || isEmbed)) {
      cancel(event);
      if (localFile && !event.repeat && event.isTrusted) window.frames.frameEditor?.Asc?.editor?.asc_Print();
    }
  }, true);

  const isWord = location.pathname === '/web-apps/apps/documenteditor/main/index.html';
  if (isWord) {
    // Word reads the page theme before its first paint, independently of the UI.
    localStorage.setItem('content-theme', 'light');
    // The pinned Word SDK swaps bold and italic when loading a subset of styles.
    // For families with only regular and bold faces this skips the bold font,
    // leaving the first glyph measured at the previous run's size.
    document.addEventListener('load', function onWordSdk(event) {
      if (!event.target.src?.endsWith('/sdkjs/word/sdk-all.js')) return;
      document.removeEventListener('load', onWordSdk, true);
      const proto = window.AscFonts.CFontInfo.prototype;
      const check = proto.CheckFontLoadStyles;
      proto.CheckFontLoadStyles = function (loader) {
        const boldOrBoldItalic = 4 | 8;
        if ((this.NeedStyles & boldOrBoldItalic) && this.indexB !== -1 && this.indexI === -1 && this.indexBI === -1) {
          this.needB = true;
        }
        return check.call(this, loader);
      };
    }, true);
  }

  // The local embed builds a new SDK config even in read-only mode. Apply the
  // host's policy on every construction, including font-loading retries.
  if (isEmbed) {
    // This partition is private to one Office window. Let the SDK track
    // Electron's effective theme from its loading screen through live edits.
    localStorage.setItem('ui-theme-id', 'theme-system');
    window.DocsAPI.DocEditor = new Proxy(window.DocsAPI.DocEditor, {
      construct(Editor, args) {
        const config = args[1];
        documentType = config.document.fileType.toUpperCase();
        saveDeadline = 0;
        const view = readonly || !['DOCX', 'XLSX', 'PPTX'].includes(documentType);
        config.document.permissions = {
          ...config.document.permissions,
          edit: !view, download: localFile, print: localFile, copy: localFile,
          protect: localFile && !view && !csv && ['DOCX', 'XLSX'].includes(documentType),
          ...(!localFile && {chat: false})
        };
        if (view) {
          Object.assign(config.document.permissions, { comment: false, review: false, fillForms: false });
          config.editorConfig.mode = 'view';
        }
        const options = config.editorConfig;
        Object.assign(options.customization, { autosave: false, forcesave: false });
        if (localFile && !view && documentType === 'DOCX') {
          const features = options.customization.features ||= {};
          features.spellcheck = {mode: true, change: true};
        }
        if (!localFile) {
          Object.assign(options, { recent: [], plugins: { pluginsData: [], autostart: [] } });
          Object.assign(options.customization, {
            plugins: false, macros: false, macrosMode: 'disable', help: false, suggestFeature: false
          });
        }
        const onError = config.events.onError;
        config.events.onError = function (event) {
          const { errorCode, errorLevel } = event?.data || {};
          if (Number.isInteger(errorCode) && (errorCode === -82 || errorCode === -85 || errorLevel === -1)) {
            window.parent.postMessage({ type: 'vault:open-error', payload: { code: errorCode } }, hostOrigin);
          }
          return onError?.apply(this, arguments);
        };
        const onAppReady = config.events.onAppReady;
        config.events.onAppReady = function (...params) {
          const tips = window.frames.frameEditor?.Common?.UI?.TooltipManager;
          if (!localFile && tips?.showTip) {
            const show = tips.showTip;
            tips.showTip = function (tip, ...rest) {
              if (tip?.step === 'copyDisabled') {
                if (!view) tip.text = '复制和剪切的内容仅可在同一容器的可编辑文档中粘贴。';
                tip.closable = false;
                setTimeout(() => tips.closeTip('copyDisabled'), 3000);
              }
              return show.call(this, tip, ...rest);
            };
          }
          return onAppReady?.apply(this, params);
        };
        return Reflect.construct(Editor, args);
      }
    });

    // The embed uses asc_DownloadAs to serialize a save to memory. Allow one
    // conversion of the original type per trusted host request.
    const configured = new WeakSet();
    window.addEventListener('document:content-ready', () => {
      for (const frame of Array.from(window.frames)) {
        const api = frame.Asc?.editor || frame.editor;
        if (!api || configured.has(api)) continue;
        configured.add(api);
        if (documentType === 'DOCX') {
          frame.VaultWord.load(properties?.paragraphs || []);
          const locks = new Map((properties?.locks || []).map(item => [item.id, item.indexes]));
          if (locks.size) {
            const positions = new Map();
            for (const field of api.WordControl.m_oLogicDocument.GetAllFields(false)) {
              const para = field.GetBeginChar?.()?.GetParagraph?.();
              if (!para) continue;
              const id = (para.GetParaId() >>> 0).toString(16).padStart(8, '0').toUpperCase();
              const index = positions.get(id) || 0;
              positions.set(id, index + 1);
              if (locks.get(id)?.includes(index)) field.Update = () => false;
            }
          }
        }
        if (documentType === 'PPTX') frame.VaultPresentation.load(properties);
        if (nativePdfPrint) {
          // WKWebView cannot print the SDK's nested blob frame. Send the PDF
          // produced by its print layout to the local macOS document window.
          const processFile = api.processSavedFile;
          api.processSavedFile = function (url, type, ...options) {
            if (type !== 'asc_onPrintUrl') return processFile.call(this, url, type, ...options);
            if (url !== this._localPrintUrl || !url?.startsWith('blob:')) return;
            frame.fetch(url).then(response => {
              if (!response.ok) throw Error('读取打印内容失败');
              return response.arrayBuffer();
            }).then(bytes => window.parent.postMessage({type:'vault:print-pdf', bytes}, hostOrigin, [bytes]))
              .catch(() => window.parent.postMessage({type:'vault:print-pdf'}, hostOrigin));
          };
        }
        const fileMenu = frame.document.getElementById('file-menu-panel');
        if (fileMenu) {
          // The SDK builds the File menu the first time it is opened.
          const locale = new URLSearchParams(location.search).get('locale');
          function addCommand(anchor, position, command, captions, iconClass) {
            if (!anchor) return;
            const item = frame.document.createElement('li');
            item.id = 'fm-btn-vault-' + command;
            item.className = 'fm-btn vault-file-command';
            const link = frame.document.createElement('a');
            link.className = 'menu-item';
            link.href = '#';
            const icon = frame.document.createElement('span');
            icon.className = 'menu-item-icon menu__icon ' + iconClass;
            link.append(icon, captions[locale] || captions.en);
            link.addEventListener('click', event => {
              cancel(event);
              if (event.isTrusted) window.parent.postMessage(command.startsWith('new-')
                ? { type:'vault:file-command', command:'new', ext:command.slice(4) }
                : { type: 'vault:file-command', command }, hostOrigin);
            });
            item.append(link);
            anchor.insertAdjacentElement(position, item);
          }
          const insertCommands = () => {
            const info = fileMenu.querySelector('#fm-btn-info');
            if (!info || fileMenu.querySelector('#fm-btn-vault-about')) return;
            addCommand(info, 'afterend', 'about', { 'zh-CN': '关于', 'zh-TW': '關於', en: 'About' }, 'btn-menu-about');
            if (localFile) {
              for (const [ext,cn,tw,en] of [['docx','新建文档','新增文件','New document'],['xlsx','新建工作簿','新增活頁簿','New workbook'],['pptx','新建演示文稿','新增簡報','New presentation']]) {
                addCommand(fileMenu.querySelector('#fm-btn-save'), 'beforebegin', 'new-' + ext,
                  { 'zh-CN':cn+'…', 'zh-TW':tw+'…', en:en+'…' }, 'btn-new');
              }
              addCommand(fileMenu.querySelector('#fm-btn-save'), 'beforebegin', 'open',
                { 'zh-CN': '打开…', 'zh-TW': '開啟…', en: 'Open…' }, 'btn-open');
              addCommand(fileMenu.querySelector('#fm-btn-save'), 'afterend', 'save-as',
                { 'zh-CN': '另存为…', 'zh-TW': '另存新檔…', en: 'Save As…' }, 'btn-save');
              addCommand(fileMenu.querySelector('#fm-btn-settings'), 'afterend', 'close',
                { 'zh-CN': '关闭', 'zh-TW': '關閉', en: 'Close' }, 'btn-close');
            }
          };
          insertCommands();
          new MutationObserver(insertCommands).observe(fileMenu, { childList: true });
        }
        if (!localFile) {
          const serialize = api.asc_DownloadAs;
          api.asc_DownloadAs = function (options) {
            if (readonly || !saveDeadline || performance.now() > saveDeadline ||
                !options?.fileType || options.fileType !== frame.Asc.c_oAscFileType[documentType] ||
                options.isSaveAs || options.isPdfPrint || options.isNaturalDownload || options.isDownloadEvent) return false;
            saveDeadline = 0;
            return serialize.call(this, options);
          };
          for (const method of ['asc_Print', 'asc_DownloadOrigin', 'asc_DownloadAsMailMerge', 'asc_sendMailMergeData',
            'asc_StartMailMerge', 'asc_pluginRun', 'asc_runMacros', 'asc_runAutostartMacroses',
            'asc_setCurrentPassword', 'asc_resetPassword', 'asc_openExternalReference', 'asc_updateExternalReferences']) {
            if (typeof api[method] === 'function') api[method] = disabled;
          }
        }
        if (localFile && documentType !== 'PDF') window.parent.postMessage({ type: 'vault:content-ready' }, hostOrigin);
        if (!localFile || documentType === 'PDF') {
          if (!localFile) api.copyOutEnabled = false;
          // A theme chosen in the editor applies until the desktop next changes appearance.
          frame.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
            const themes = frame.Common?.UI?.Themes;
            if (themes && themes.currentThemeId() !== 'theme-system') themes.setTheme('theme-system');
          });
          if (documentType !== 'PDF') window.parent.postMessage({ type: 'vault:content-ready' }, hostOrigin);
          else {
            // The center can be the transparent gap between pages, even after a successful paint.
            const deadline = Date.now() + 90000;
            const rendered = () => {
              const canvas = frame.document.getElementById('id_viewer');
              if (api.getCountPages?.() > 0 && canvas?.width && canvas.height &&
                  api.getDocumentRenderer?.()?.initPaintDone === true) {
                window.parent.postMessage({ type: 'vault:content-ready' }, hostOrigin);
              } else if (Date.now() < deadline) setTimeout(rendered, 75);
            };
            rendered();
          }
          if (!localFile) frame.dispatchEvent(new Event('vault:clipboard-ready'));
        } else if (!readonly) {
          const clipboard = frame.AscCommon.g_clipboardBase;
          // The SDK button falls back to the last internal copy when Chromium
          // denies execCommand('paste'). Restore its input focus, then request a
          // native paste event so the SDK reads the current system clipboard.
          clipboard.Button_Paste = () => {
            if (!frame.navigator.userActivation.isActive || !frame.document.hasFocus() || api.isLongAction()) return false;
            const input = clipboard.inputContext;
            if (input?.isHardCheckKeyboard) input.enableVirtualKeyboard_Hard();
            input?.HtmlArea.focus();
            api.asc_enableKeyEvents(true, true);
            window.parent.postMessage({ type: 'vault:request-paste' }, hostOrigin);
            return true;
          };
        }
        // The SDK draws the empty presentation hint in fixed dark gray.
        // Limit the contrast adjustment to this placeholder, never a real slide.
        const drawer = api.WordControl?.SlideDrawer;
        if (drawer?.DrawSlide) {
          const draw = drawer.DrawSlide;
          drawer.DrawSlide = function (context, ...args) {
            if (!this.bIsEmptyPresentation || !frame.document.body.classList.contains('theme-type-dark')) {
              return draw.call(this, context, ...args);
            }
            context.save();
            context.filter = 'invert(1)';
            try { return draw.call(this, context, ...args); }
            finally { context.restore(); }
          };
          api.WordControl.OnScroll();
        }
      }
    });
  }

  // Feed the SDK's page drawing commands to x2t. The offline converter cannot
  // turn an OOXML ZIP directly into a PDF. Keep download and print disabled.
  async function renderPdf(id) {
    try {
      const frame = window.frames.frameEditor;
      const { Asc, AscCommon } = frame, api = Asc.editor;
      const word = documentType === 'DOCX';
      const drawing = api.WordControl?.m_oDrawingDocument;
      const deadline = Date.now() + 85000;
      while (!api.isLoadFullApi || !api.isDocumentLoadComplete || api.isLongAction() ||
          (word && (drawing.m_bIsDocumentCalculating || !drawing.m_lPagesCount ||
            drawing.m_lCountCalculatePages < drawing.m_lPagesCount))) {
        if (Date.now() >= deadline) throw Error('文档排版超时');
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      let binary;
      if (documentType === 'XLSX') {
        const options = new Asc.asc_CAdjustPrint();
        options.asc_setPrintType(Asc.c_oAscPrintType.EntireWorkbook);
        const wb = api.wb;
        wb._executeWithoutZoom(() => {
          wb.printPreviewState.advancedOptions = options;
          const pages = wb.calcPagesPrint(options);
          if (pages.arrPages.length >= frame.AscCommonExcel.c_kMaxPrintPages) throw Error('超出工作簿打印页数限制');
          binary = wb.printSheets(pages, null, options).DocumentRenderer.Memory.GetData();
        });
      } else {
        binary = drawing.ToRendererPart(true, word && api.asc_isFinalizedVersion());
      }
      const { binary: bytes } = await AscCommon.x2t.convertFromBin({
        binary, fileName: 'document', fileExt: 'bin', targetExt: 'pdf', medias: AscCommon.g_oDocumentUrls.urls
      });
      const buffer = bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
      window.parent.postMessage({ type:'vault:pdf', id, payload:{buffer} }, hostOrigin, [buffer]);
    } catch {
      window.parent.postMessage({ type:'document:error', id, payload:{message:'PDF 转换失败'} }, hostOrigin);
    }
  }

  window.addEventListener('message', event => {
    if (event.data?.__bridge === '__ranuts_bridge__') {
      event.stopImmediatePropagation();
      return;
    }
    const type = event.data?.type;
    if (isEmbed && event.source === window.parent && event.origin === hostOrigin) {
      if (type === 'vault:convert-pdf' && pdfAllowed && ['DOCX', 'XLSX', 'PPTX'].includes(documentType)) {
        pdfAllowed = false;
        void renderPdf(event.data.id);
        return;
      }
      if (type === 'document:open-buffer') {
        csv = /\.csv$/i.test(event.data.payload?.fileName || '');
        properties = event.data.payload?.properties;
      }
      if (type === 'vault:committed') {
        window.frames.frameEditor?.VaultPresentation?.committed();
        return;
      }
      if (type === 'vault:check-slides') {
        const { id } = event.data;
        try {
          window.frames.frameEditor.VaultPresentation.verify();
          window.parent.postMessage({type:'vault:checked', id}, hostOrigin);
        } catch (error) {
          window.parent.postMessage({type:'document:error',id,payload:{message:error.message}},hostOrigin);
        }
        return;
      }
      if (type === 'vault:import' && localFile && !documentType && !readonly) {
        const worker = new Worker('/vault-legacy.js');
        const { id, payload } = event.data;
        const done = ({ buffer, error }) => {
          worker.terminate();
          window.parent.postMessage(error ? { type:'document:error',id,payload:{message:error} }
            : {type:'vault:converted',id,payload:{buffer}}, hostOrigin, error ? [] : [buffer]);
        };
        worker.onmessage = e => done(e.data);
        worker.onerror = () => done({error:'无法转换此文件，请检查文件类型或加密状态。'});
        worker.postMessage(payload,[payload.buffer]);
        return;
      }
      if (type === 'vault:export-csv' && csv && !readonly && documentType === 'XLSX') {
        const { workbook, original, saved } = event.data.payload || {};
        if (!(workbook instanceof Blob) || !(original instanceof Blob)) return;
        const snapshot = csvSnapshot;
        csvSnapshot = null;
        if (!snapshot) {
          window.parent.postMessage({ type: 'document:error', id: event.data.id,
            payload: { message: 'CSV 快照已失效，请重新保存。' } }, hostOrigin);
          return;
        }
        const worker = new Worker('/libs/sheetjs/convert.worker.js');
        const reply = (type, payload) => {
          worker.terminate();
          window.parent.postMessage({ type, id: event.data.id, payload }, hostOrigin);
        };
        worker.onmessage = ({ data }) => data.ok
          ? reply('vault:csv-exported', { file: new Blob([data.data], { type: 'text/csv' }), operations: snapshot.operations })
          : reply('document:error', { message: data.error });
        worker.onerror = () => reply('document:error', { message: 'CSV 转换失败' });
        worker.postMessage({ operation: 'export-csv', workbook, original, saved, ...snapshot });
        return;
      }
    }
    if (type === 'vault:local-paste' && isEmbed && localFile && !readonly && event.source === window.parent && event.origin === hostOrigin) {
      const frame = window.frames.frameEditor;
      const clip = frame?.AscCommon?.g_clipboardBase;
      if (clip?.Api && frame.document.hasFocus()) {
        if (typeof event.data.item.text === 'string') clip.Api.asc_PasteData(frame.AscCommon.c_oAscClipboardDataFormat.Text, event.data.item.text);
        else if (event.data.item.png) {
          const bytes = Uint8Array.from(atob(event.data.item.png), c => c.charCodeAt(0));
          const data = new frame.DataTransfer();
          data.items.add(new frame.File([bytes], 'clipboard.png', {type: 'image/png'}));
          frame.document.onpaste(new frame.ClipboardEvent('paste', {clipboardData:data, cancelable:true}));
        }
      }
      return;
    }
    if (type === 'vault:clipboard') {
      event.stopImmediatePropagation();
      if (isEmbed && !localFile && !readonly && event.origin === editorOrigin && event.source === window.frames.frameEditor &&
          event.ports.length === 1) window.parent.postMessage(event.data, hostOrigin, event.ports);
      return;
    }
    if (isEmbed && event.origin === editorOrigin && Array.from(window.frames).includes(event.source)) {
      if (type === 'vault:converter-error') window.parent.postMessage({type, memory:event.data.memory === true}, hostOrigin);
      if (type === 'vault:file-command' && localFile && ['open', 'close', 'save-as','new'].includes(event.data.command)) {
        window.parent.postMessage({ type, command: event.data.command, ext:event.data.ext }, hostOrigin);
      }
      if (type === 'vault:user-activity') window.parent.postMessage({type}, hostOrigin);
      if (type === 'vault:request-save') requestSave();
      if (type === 'vault:notice') window.parent.postMessage({ type, payload: event.data.payload }, hostOrigin);
    }
    if (typeof type !== 'string') return;
    if (type.startsWith('agent:')) {
      const peer = isEmbed ? window.frames.frameEditor : window.parent;
      const expected = isEmbed ? 'agent:toggle' : 'agent:state';
      if (!localFile || type !== expected || event.origin !== editorOrigin || event.source !== peer) {
        event.stopImmediatePropagation();
      }
      return;
    }
    if (isEmbed && type.startsWith('document:')) {
      if (event.source !== window.parent || event.origin !== hostOrigin) return event.stopImmediatePropagation();
      if (type === 'document:save' && !readonly && documentType && event.data.payload?.targetExt === documentType) {
        const sdk = window.frames.frameEditor;
        const reject = message => {
          event.stopImmediatePropagation();
          window.parent.postMessage({ type: 'document:error', id: event.data.id, payload: { message } }, hostOrigin);
        };
        if (documentType === 'DOCX' || documentType === 'PPTX') {
          try {
            const payload = (documentType === 'DOCX' ? sdk.VaultWord : sdk.VaultPresentation).snapshot();
            window.parent.postMessage({type:'vault:save-properties', id:event.data.id, payload}, hostOrigin);
          } catch (error) { return reject(error.message || '无法读取文档格式信息'); }
        }
        // DownloadAs serializes the workbook model. An active cell still owns its
        // input until the SDK accepts it, including any validation or formula checks.
        if (documentType === 'XLSX') {
          const api = window.frames.frameEditor?.Asc?.editor;
          if (api?.isCellEdited) {
            let accepted;
            try { accepted = api.asc_closeCellEditor() !== false && !api.isCellEdited; }
            catch { accepted = false; }
            if (!accepted) {
              event.stopImmediatePropagation();
              window.parent.postMessage({ type: 'document:error', id: event.data.id,
                payload: { message: '当前单元格无法提交，请检查输入后再保存。' } }, hostOrigin);
              return;
            }
          }
          try {
            const problem = sdk?.vaultExcelSaveProblem?.(api);
            if (problem) return reject(problem);
          } catch (error) { return reject(error.message); }
          if (csv) {
            try { csvSnapshot = captureCsv(window.frames.frameEditor); }
            catch {
              event.stopImmediatePropagation();
              window.parent.postMessage({ type: 'document:error', id: event.data.id,
                payload: { message: '无法确认 CSV 单元格及行列变更，已取消保存。' } }, hostOrigin);
              return;
            }
          }
        }
        saveDeadline = performance.now() + 90000;
      } else if (type !== 'document:get-state' && type !== 'document:open-buffer') {
        event.stopImmediatePropagation();
      }
    }
  }, true);

  const saveButtons = '#fm-btn-save, #slot-btn-save, #slot-btn-dt-save, #btn-save, #id-toolbar-btn-save, [data-layout-name="header-save"]';
  // Restrict editing and worksheet protection use standard OOXML. Passwords
  // for opening an encrypted package require a different import/export path.
  const blocked = localFile ? ['#slot-btn-add-password', '#slot-btn-change-password'] : [
    '.agent-panel', '#btn-agent', '#id-toolbar-btn-agent',
    '.fm-btn:not(#fm-btn-return, #fm-btn-save, #fm-btn-info, .vault-file-command, #fm-btn-settings, #fm-btn-close)',
    '#panel-print', '#panel-saveas', '#panel-savecopy', '#panel-protect',
    '#slot-hbtn-print', '#slot-hbtn-print-quick', '#slot-hbtn-download', '#slot-btn-print',
    '#slot-btn-dt-print', '#slot-btn-dt-print-quick', '#id-toolbar-btn-print', '#slot-btn-share',
    '#slot-btn-history', '#slot-btn-add-password', '#slot-btn-change-password',
    '#slot-btn-macros', '#slot-btn-macro-start', '#slot-btn-macro-pause', '#slot-btn-plugins',
    '#slot-background-plugin', '#slot-btn-data-external-links', '#slot-btn-data-from-text',
    '#slot-btn-mailrecepients', '#slot-btn-text-from-file', '.slot-insertimage', '#slot-btn-insimage',
    '.slot-insertimg', '#slot-btn-insvideo', '.toolbar-collaboration-mailmerge',
    '.ribtab:has(> a:is([data-tab="plugins"], [data-tab="protect"]))',
    'a[download]', 'input[type="file"]'
  ];
  if (isWord) blocked.push('#slot-btn-dark-document');
  if (readonly) blocked.push(saveButtons);
  const blockedSelector = blocked.join(', ');
  const style = document.createElement('style');
  style.textContent = blockedSelector ? `${blockedSelector} { display: none !important }` : '';
  // The SDK disables its native button while a cell is still being edited.
  // Let its enclosing save control receive the click and run the host save.
  if (!readonly) style.textContent += `:is(#slot-btn-save, #slot-btn-dt-save, [data-layout-name="header-save"]) button:disabled,
    :is(#slot-btn-save, #slot-btn-dt-save, [data-layout-name="header-save"]) button:disabled * { pointer-events: none !important }`;
  document.head.appendChild(style);

  window.addEventListener('click', event => {
    const el = event.target;
    const link = el.closest?.('a[href]')?.getAttribute('href')?.trim();
    if ((blockedSelector && el.closest?.(blockedSelector)) || (!localFile && link && !link.startsWith('#') && !/^javascript:void\(0\);?$/i.test(link))) {
      cancel(event);
    } else if (el.closest?.(saveButtons)) {
      cancel(event);
      requestSave();
    }
  }, true);
  if (localFile) return;
  for (const name of ['dragstart', 'dragover', 'drop']) window.addEventListener(name, cancel, true);
  for (const name of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker',
    'SpeechRecognition', 'webkitSpeechRecognition', 'RTCPeerConnection', 'webkitRTCPeerConnection']) {
    if (name in window) Object.defineProperty(window, name, { value: undefined });
  }
  for (const method of ['click', 'showPicker']) {
    const original = HTMLInputElement.prototype[method];
    if (original) HTMLInputElement.prototype[method] = function (...args) {
      if (this.type !== 'file') return original.apply(this, args);
    };
  }
  window.print = disabled;
  window.open = () => null;
})();
