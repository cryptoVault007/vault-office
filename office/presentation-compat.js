'use strict';
(() => {
  const readonly = document.currentScript.dataset.readonly === 'true';
  const local = document.currentScript.dataset.mode === 'normal';
  const api = () => window.Asc?.editor || window.editor;
  const slides = () => api()?.WordControl?.m_oLogicDocument?.Slides;
  let base, pending, definitions, edited = false;
  const usedIds = new Set();

  // Moving a slide keeps its object. Duplicating it creates a different object,
  // even when every shape and the slide title are identical.
  function order(items) {
    return new Map(items.map((slide, i) => [slide, i]));
  }
  function current(items) {
    const indices = order(items);
    return definitions.map(({id, name, slides}) => ({
      id, name, slides: slides.filter(s => indices.has(s)).map(s => indices.get(s))
    })).filter(show => show.slides.length);
  }

  // x2t pairs a thumbnail with its media by stem (display7 for video,
  // display8 for audio). Keep both in the same in-memory registry as pictures.
  async function insertMedia(file, video) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (video ? ext !== 'mp4' : !['wav','mp3'].includes(ext)) throw Error('不支持的媒体格式');
    const editor = api();
    const doc = editor.WordControl.m_oLogicDocument;
    const slide = doc.GetCurrentSlide();
    if (!slide || editor.isMasterMode() || !doc.CanEdit()) throw Error('请先选择可编辑的幻灯片');
    const media = document.createElement(video ? 'video' : 'audio');
    const url = URL.createObjectURL(file);
    let poster;
    try {
      await new Promise((resolve, reject) => {
        media.onloadeddata = resolve;
        media.onerror = () => reject(Error('当前系统无法读取此媒体文件'));
        media.preload = 'auto';
        media.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = video ? 640 : 96;
      canvas.height = video ? Math.max(1, Math.round(640 * media.videoHeight / media.videoWidth)) : 96;
      const ctx = canvas.getContext('2d');
      if (video) ctx.drawImage(media, 0, 0, canvas.width, canvas.height);
      else {
        ctx.fillStyle = '#3669a3';
        ctx.beginPath();
        ctx.arc(48,48,47,0,2 * Math.PI);
        ctx.fill();
        ctx.textAlign = 'center';
        ctx.font = '54px sans-serif';
        ctx.fillStyle = 'white';
        ctx.fillText('♫',48,66);
      }
      poster = URL.createObjectURL(await new Promise(resolve => canvas.toBlob(resolve)));
      await new Promise(resolve => editor.ImageLoader.LoadImagesWithCallback([poster], resolve));
      if (!editor.ImageLoader.LoadImage(poster, 1)?.Image || slide !== doc.GetCurrentSlide()) {
        throw Error('请在当前幻灯片重新插入媒体');
      }
      const urls = window.AscCommon.g_oDocumentUrls;
      let number = 1, stem;
      do { stem = (video ? 'display7image' : 'display8image') + number++; }
      while (urls.getImageUrl(stem + '.png') || urls.getImageUrl(stem + '.' + ext));
      urls.addImageUrl(stem + '.png', poster);
      urls.addImageUrl(stem + '.' + ext, url);
      doc.addImages([{src:poster, Image:canvas, [video ? 'videoUrl' : 'audioUrl']:stem + '.' + ext}]);
    } catch (error) {
      URL.revokeObjectURL(url);
      if (poster) URL.revokeObjectURL(poster);
      throw error;
    } finally {
      media.removeAttribute('src');
      media.load();
    }
  }

  function mediaButtons() {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'vault-media-file';
    input.hidden = true;
    document.body.append(input);
    for (const kind of ['audio','video']) {
      const slot = document.getElementById('slot-btn-ins' + kind);
      if (!slot || slot.children.length) continue;
      const group = slot.closest('.group');
      if (!group) continue;
      group.style.display = '';
      if (group.previousElementSibling) group.previousElementSibling.style.display = '';
      const video = kind === 'video';
      const button = new window.Common.UI.Button({
        id:'tlbtn-ins' + kind, cls:'btn-toolbar x-huge icon-top',
        iconCls:'toolbar__icon btn-' + kind, caption:video ? '视频' : '音频'
      });
      button.on('click', () => {
        input.accept = video ? '.mp4' : '.wav,.mp3';
        input.value = '';
        input.onchange = () => {
          if (input.files[0]) insertMedia(input.files[0], video).catch(() =>
            window.Common.UI.warning({msg:'无法插入媒体，请选择可编辑的幻灯片和本机可播放的 WAV、MP3 或 MP4 文件。'}));
        };
        input.click();
      });
      button.render(window.$(slot));
    }
  }

  // Use the SDK's image rendering path at export resolution. Its cached
  // getBase64Img() only provides a thumbnail, even on a high-DPI display.
  function paintSlide(canvas, page) {
    const sdk = window.AscCommon;
    const previous = sdk.IsShapeToImageConverter;
    try {
      sdk.IsShapeToImageConverter = true;
      canvas.width = canvas.width;
      const graphics = new sdk.CGraphics();
      graphics.init(canvas.getContext('2d'), canvas.width, canvas.height, page.Width, page.Height);
      graphics.m_oFontManager = sdk.g_fontManager;
      graphics.transform(1, 0, 0, 1, 0, 0);
      page.draw(graphics, 0);
    } finally {
      if (sdk.g_fontManager) sdk.g_fontManager.m_pFont = null;
      if (sdk.g_fontManager2) sdk.g_fontManager2.m_pFont = null;
      sdk.IsShapeToImageConverter = previous;
    }
  }

  async function video(pages, ms, mimeType, progress, signal) {
    const source = document.createElement('canvas'), frame = document.createElement('canvas');
    const {Width, Height} = pages[0] || {Width:16, Height:9};
    const scale = Math.min(1920 / Width, 1080 / Height);
    frame.width = source.width = 2 * Math.round(scale * Width / 2);
    frame.height = source.height = 2 * Math.round(scale * Height / 2);
    const ctx = frame.getContext('2d', {alpha:false});
    if (pages[0]) paintSlide(source, pages[0]);
    else source.getContext('2d').fillRect(0, 0, source.width, source.height);
    ctx.drawImage(source, 0, 0);
    const stream = frame.captureStream(10);
    let recorder, timer, abort;
    try {
      recorder = new window.MediaRecorder(stream, {mimeType});
      return await new Promise((resolve, reject) => {
        const chunks = [];
        let index = 0, start = performance.now(), bytes = 0;
        recorder.ondataavailable = ({data}) => {
          bytes += data.size;
          if (bytes > 256 * 1024 * 1024) reject(Error('视频超过 256 MiB，请缩短时长。'));
          else if (data.size) chunks.push(data);
        };
        recorder.onerror = () => reject(Error('无法编码视频。'));
        recorder.onstop = () => {
          if (!chunks.length || index < pages.length) reject(Error('视频录制中断。'));
          else resolve(new Blob(chunks, {type:mimeType}));
        };
        abort = () => reject(Error('已取消'));
        signal?.addEventListener('abort', abort, {once:true});
        // Repaint static slides as well, so the encoder includes the last
        // slide's entire duration even when there is only one slide.
        const tick = () => {
          try {
            if (performance.now() - start >= ms) {
              if (++index === pages.length) return recorder.stop();
              paintSlide(source, pages[index]);
              progress?.(index + 1);
              start = performance.now();
            }
            ctx.drawImage(source, 0, 0);
            timer = setTimeout(tick, 100);
          } catch (error) { reject(error); }
        };
        recorder.start(1000);
        progress?.(1);
        tick();
      });
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
      clearTimeout(timer);
      if (recorder?.state === 'recording') recorder.stop();
      for (const track of stream.getTracks()) track.stop();
    }
  }

  function videoDialog(mimeType, ext) {
    const pages = slides().filter(page => page.show !== false);
    const dialog = document.createElement('dialog');
    dialog.id = 'vault-video-dialog';
    dialog.setAttribute('aria-label', '创建视频');
    dialog.innerHTML = `<style>
      #vault-video-dialog {margin:auto;width:min(390px,95vw);padding:20px;border:1px solid var(--border-divider);
        border-radius:8px;background:var(--background-normal);color:var(--text-normal);font-size:14px;line-height:1.6}
      #vault-video-dialog::backdrop {background:#0004}
      #vault-video-dialog :is(input,button) {padding:5px 10px;border:1px solid var(--border-regular-control);
        background:var(--background-fill-input);color:inherit;border-radius:4px;font:inherit}
      #vault-video-dialog input {width:82px;margin:12px 0;user-select:text}
      #vault-video-dialog footer {display:flex;gap:8px;justify-content:flex-end;margin-top:14px}
      #vault-video-dialog button:last-child {background:#2860ac;color:white}
      #vault-video-dialog progress {width:100%}
    </style><strong>创建视频 · ${ext.toUpperCase()}</strong>
    <div>按顺序导出 ${pages.length} 张可见幻灯片的静态画面，不含动画、切换和音视频播放。</div>
    <label>每张幻灯片停留的秒数 <input type="number" min="1" max="600" value="5"></label>
    <progress hidden max="${pages.length}"></progress><div role="status">导出时请保持窗口在前台。</div>
    <footer><button>取消</button><button>创建视频</button></footer>`;
    const [cancel, create] = dialog.querySelectorAll('button');
    const input = dialog.querySelector('input'), progress = dialog.querySelector('progress');
    const status = dialog.querySelector('[role=status]');
    const controller = new AbortController();
    cancel.onclick = () => { controller.abort(); dialog.close(); };
    dialog.oncancel = () => controller.abort();
    dialog.onclose = () => {
      controller.abort();
      dialog.remove();
      api().asc_enableKeyEvents(true);
    };
    if (!pages.length) {
      status.textContent = '请先取消隐藏至少一张幻灯片。';
      create.disabled = true;
    }
    create.onclick = async () => {
      const seconds = Number(input.value);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600) {
        status.textContent = '请输入 1 到 600 之间的整数。';
        return;
      }
      input.disabled = create.disabled = true;
      progress.hidden = false;
      try {
        const blob = await video(pages, seconds * 1000, mimeType, n => {
          progress.value = n;
          status.textContent = '正在导出第 ' + n + ' / ' + pages.length + ' 张，请保持窗口在前台。';
        }, controller.signal);
        if (controller.signal.aborted) return;
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = '演示文稿.' + ext;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        dialog.close();
      } catch (error) {
        status.textContent = '无法导出视频。' + error.message;
        progress.hidden = true;
        input.disabled = create.disabled = false;
      }
    };
    document.body.append(dialog);
    api().asc_enableKeyEvents(false);
    dialog.showModal();
  }

  function videoButton() {
    if (!window.MediaRecorder?.isTypeSupported || !window.HTMLCanvasElement?.prototype.captureStream ||
        !window.AscCommon?.CGraphics || !window.HTMLDialogElement) return;
    const menu = document.getElementById('file-menu-panel');
    if (!menu) return;
    const add = async () => {
      const items = menu.querySelector('#panel-saveas .format-items');
      if (!items) return;
      observer.disconnect();
      // Some WebViews advertise a MIME type without an installed encoder.
      // Confirm a short blank recording before offering any export command.
      for (const mime of ['video/mp4;codecs=avc1.42E028', 'video/mp4', 'video/webm;codecs=vp8']) {
        if (!window.MediaRecorder.isTypeSupported(mime)) continue;
        try {
          // WebView2 may not flush its first H.264 fragment until one second.
          const sample = URL.createObjectURL(await video([null], mime.startsWith('video/mp4') ? 1200 : 400, mime));
          URL.revokeObjectURL(sample);
          if (!sample.startsWith('blob:https://vault-editor.invalid/')) return;
        } catch { continue; }
        const ext = mime.split(/[\/;]/)[1];
        const item = document.createElement('div');
        item.className = 'format-item float-left';
        item.innerHTML = `<button class="btn-doc-format" id="vault-export-video" data-format="${ext}"
          aria-label="创建视频" title="创建视频" style="background:none;border:0;padding:0">
          <svg width="70" height="90" viewBox="0 0 70 90" aria-hidden="true">
          <path fill="#7855a3" d="M2 0H56L70 14V88Q70 90 68 90H2Q0 90 0 88V2Q0 0 2 0Z"/>
          <path fill="#5a3e7d" d="M56 0V14H70Z"/>
          <rect x="17" y="30" width="36" height="25" rx="3" fill="white"/>
          <path fill="#7855a3" d="M30 35L43 42.5L30 50Z"/>
          <text x="35" y="82" text-anchor="middle" fill="white" font-size="12" font-weight="bold">${ext.toUpperCase()}</text>
          </svg></button>`;
        item.firstElementChild.onclick = () => videoDialog(mime, ext);
        const last = items.lastElementChild;
        const previous = last.previousElementSibling;
        (previous?.classList.contains('divider') ? previous : last).before(item);
        return;
      }
    };
    const observer = new MutationObserver(add);
    observer.observe(menu, {childList:true, subtree:true});
    add();
  }

  // The host opens a fixed, local slide viewer only on an extended desktop.
  // Never capture the window, notes, next slide or any other part of the UI.
  function audience(viewer, heading) {
    if (!local || !window.MessageChannel) return () => {};
    const {port1: port, port2} = new window.MessageChannel();
    const frame = document.createElement('canvas');
    let timer, stopped = false, lastSize = 0, unchanged = 0;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      heading.textContent = '同屏演讲者视图';
      port.postMessage(null);
      port.close();
    };
    const capture = async () => {
      const rect = viewer.Transition?.Rect;
      if (!viewer.Canvas || !rect?.w || !rect.h) {
        timer = setTimeout(capture, 100);
        return;
      }
      try {
        const {x, y, w, h} = rect;
        const scale = Math.min(1, 1920 / w, 1080 / h);
        const width = Math.round(w * scale), height = Math.round(h * scale);
        if (frame.width !== width || frame.height !== height) {
          frame.width = width;
          frame.height = height;
        }
        const ctx = frame.getContext('2d', {alpha:false});
        ctx.fillRect(0, 0, width, height);
        if (viewer.SlideNum < viewer.GetSlidesCount()) {
          ctx.drawImage(viewer.Canvas, x, y, w, h, 0, 0, width, height);
          if (viewer.Overlay) ctx.drawImage(viewer.Overlay, x, y, w, h, 0, 0, width, height);
        }
        const jpeg = await new Promise(resolve => frame.toBlob(resolve, 'image/jpeg', .92));
        const bytes = await jpeg.arrayBuffer();
        if (stopped) return;
        unchanged = bytes.byteLength === lastSize ? unchanged + 1 : 0;
        lastSize = bytes.byteLength;
        port.postMessage(bytes, [bytes]);
      } catch { stop(); }
    };
    // Acknowledgement gates each frame. Reduce the rate on static slides,
    // but leave exact byte comparisons to the native side.
    port.onmessage = ({data}) => {
      if (stopped) return;
      if (data !== true) return stop();
      heading.textContent = '扩展屏演讲者视图';
      timer = setTimeout(capture, unchanged > 5 ? 200 : 50);
    };
    try { window.top.postMessage({type:'vault:presenter'}, 'https://vault-host.invalid', [port2]); }
    catch { stop(); }
    return stop;
  }

  function presenter(editor) {
    const preview = document.getElementById('pe-preview');
    if (!preview || preview.querySelector('#vault-presenter')) return;
    const panel = document.createElement('aside');
    panel.id = 'vault-presenter';
    panel.innerHTML = `<style>
      #pe-preview:has(#vault-presenter) #presentation-preview {width:68%!important;position:relative}
      #vault-presenter {position:absolute;inset:0 0 0 68%;padding:18px;background:#22232b;color:#f4f4f5;
        display:flex;flex-direction:column;gap:12px;font-size:15px;cursor:auto}
      #vault-presenter header, #vault-presenter footer {display:flex;justify-content:space-between;gap:6px}
      #vault-presenter time {font-variant-numeric:tabular-nums}
      #vault-presenter img {height:28%;width:100%;object-fit:contain;background:#111}
      #vault-presenter [role=note] {white-space:pre-wrap;overflow:auto;flex:1;overflow-wrap:anywhere;line-height:1.6}
      #vault-presenter button {background:#383b48;border:0;padding:6px;color:inherit;border-radius:4px;flex:1}
      #vault-presenter button:hover {background:#50566a}
    </style><header><strong>同屏演讲者视图</strong><time>00:00</time></header>
    <span></span><img alt="下一张幻灯片"><strong>本页备注</strong><div role="note"></div>
    <footer><button>上一张</button><button>下一张</button><button>结束</button></footer>`;
    const viewer = editor.WordControl.DemonstrationManager;
    const [prev, next, exit] = panel.querySelectorAll('button');
    prev.onclick = () => editor.DemonstrationPrevSlide();
    next.onclick = () => editor.DemonstrationNextSlide();
    exit.onclick = () => editor.EndDemonstration();
    const image = panel.querySelector('img');
    const update = i => {
      const deck = slides();
      const paragraphs = deck[i]?.notesShape?.getDocContent()?.GetAllParagraphs() || [];
      panel.querySelector('[role=note]').textContent =
        paragraphs.map(p => p.GetText({ParaSeparator:''})).join('\n').trim() || '暂无备注';
      const j = deck[i] ? viewer.GetNextVisibleSlide() : -1;
      panel.querySelector('span').textContent = deck[j] ? '下一张 · 第 ' + (j + 1) + ' 张' : '放映结束';
      const src = deck[j]?.getBase64Img();
      image.hidden = !src;
      if (src) image.src = src;
    };
    const start = Date.now();
    const timer = setInterval(() => {
      const t = Math.floor((Date.now() - start) / 1000);
      panel.querySelector('time').textContent = [Math.floor(t / 60), t % 60].map(n => String(n).padStart(2,'0')).join(':');
    }, 1000);
    const stopAudience = audience(viewer, panel.querySelector('strong'));
    const end = () => {
      stopAudience();
      clearInterval(timer);
      editor.asc_unregisterCallback('asc_onDemonstrationSlideChanged', update);
      editor.asc_unregisterCallback('asc_onEndDemonstration', end);
      panel.remove();
    };
    preview.append(panel);
    editor.asc_registerCallback('asc_onDemonstrationSlideChanged', update);
    editor.asc_registerCallback('asc_onEndDemonstration', end);
  }

  // Use the editor's normal preview, animations and timer. Only the next and
  // previous page choices differ. The editable Slides array never changes.
  function play(pages) {
    const editor = api();
    const start = editor.StartDemonstrationFromBeginning;
    const custom = function (element) {
      this.StartDemonstrationFromBeginning = start;
      const viewer = this.WordControl.DemonstrationManager;
      const original = {};
      let at = 0;
      const navigation = {
        GetFirstVisibleSlide: () => pages[0],
        GetLastVisibleSlide: () => pages[pages.length - 1],
        GoToNextVisibleSlide() {
          if (++at === pages.length && this.isLoop()) at = 0;
          this.SlideNum = pages[at] ?? this.GetSlidesCount() + (at - pages.length);
        },
        PrevSlide() {
          if (!at && !this.isLoop()) return;
          at = at ? at - 1 : pages.length - 1;
          if (this.SlideNum === pages[at]) this.StartSlide(true, false);
          else original.GoToSlide.call(this, pages[at]);
        },
        GoToSlide(page) {
          const i = pages.indexOf(page);
          if (i === -1) return;
          at = i;
          original.GoToSlide.call(this, page);
        },
        End(...args) {
          Object.assign(this, original);
          return original.End.apply(this, args);
        }
      };
      for (const key of Object.keys(navigation)) original[key] = viewer[key];
      Object.assign(viewer, navigation);
      try { this.StartDemonstration(element, pages[0]); }
      finally { if (!viewer.Mode) Object.assign(viewer, original); }
    };
    editor.StartDemonstrationFromBeginning = custom;
    window.Common.NotificationCenter.trigger('preview:start', 0, false, false, false);
    // The preview controller can decline to start during print preview.
    setTimeout(() => {
      if (editor.StartDemonstrationFromBeginning === custom) editor.StartDemonstrationFromBeginning = start;
    }, 1000);
  }

  function manage() {
    const items = slides().slice();
    const list = current(items);
    const dialog = document.createElement('dialog');
    dialog.id = 'vault-custom-shows';
    dialog.setAttribute('aria-label', '自定义放映');
    dialog.innerHTML = `<style>
      #vault-custom-shows {margin:auto; width:min(390px,95vw); padding:20px; border:1px solid var(--border-divider);
        border-radius:8px; background:var(--background-normal); color:var(--text-normal); font-size:14px}
      #vault-custom-shows::backdrop {background:#0004}
      #vault-custom-shows :is(input,select,button) {border:1px solid var(--border-regular-control); border-radius:4px;
        color:inherit; background:var(--background-fill-input); font:inherit; padding:6px 10px}
      #vault-custom-shows :is(input,select) {display:block; width:100%; margin:6px 0 12px; user-select:text}
      #vault-custom-shows button:hover {background:var(--highlight-button-hover)}
      #vault-custom-shows footer {display:flex; gap:8px; justify-content:flex-end; margin-top:14px}
      #vault-custom-shows button:last-child {background:#2860ac; color:white}
    </style>
    <strong>自定义放映</strong>
    <select aria-label="选择放映"></select>
    <label>放映名称<input name="title" autocomplete="off"></label>
    <label>幻灯片顺序<input name="pages" placeholder="例如 2, 1, 3"></label>
    <small>共 ${items.length} 张。请按放映顺序输入页码，用逗号分隔。</small>
    <div role="alert" style="color:#dc5840"></div>
    <footer><button style="margin-right:auto">删除</button><button>放映</button><button>取消</button><button>确定</button></footer>`;
    const select = dialog.querySelector('select');
    const [title, pages] = dialog.querySelectorAll('input');
    const [remove, preview, cancel, apply] = dialog.querySelectorAll('button');
    const error = dialog.querySelector('[role=alert]');
    for (const show of list) select.add(new Option(show.name));
    if (!readonly) select.add(new Option('＋ 新建放映'));
    title.readOnly = pages.readOnly = readonly;
    apply.hidden = readonly;
    select.onchange = () => {
      const show = list[select.selectedIndex];
      title.value = show?.name || '';
      pages.value = show?.slides.map(i => i + 1).join(', ') || '';
      remove.hidden = readonly || !show;
      error.textContent = '';
    };
    select.onchange();
    const finish = () => {
      definitions = list.map(show => ({...show, slides: show.slides.map(i => items[i])}));
      edited = true;
      api().SetDocumentModified(true);
      api().sendEvent('asc_onDocumentChanged');
      dialog.close();
    };
    function sequence() {
      const nums = pages.value.trim().split(/[\s,，、]+/);
      if (nums.some(n => !/^\d+$/.test(n) || +n < 1 || +n > items.length)) {
        error.textContent = '请检查页码是否在幻灯片范围内。';
        return;
      }
      return nums.map(n => +n - 1);
    }
    preview.onclick = () => {
      const order = sequence();
      if (!order) return;
      dialog.close();
      play(order);
    };
    apply.onclick = () => {
      if (readonly) return;
      const name = title.value.trim();
      const index = select.selectedIndex;
      if (!name || list.some((s, i) => i !== index && s.name === name)) {
        error.textContent = '请输入不重复的放映名称。';
        return;
      }
      const order = sequence();
      if (!order) return;
      let id = list[index]?.id;
      if (id == null) {
        id = 0;
        while (usedIds.has(id)) id++;
        usedIds.add(id);
      }
      list[index] = {id, name, slides: order};
      finish();
    };
    remove.onclick = () => {
      if (readonly) return;
      list.splice(select.selectedIndex, 1);
      finish();
    };
    cancel.onclick = () => dialog.close();
    dialog.onclose = () => { dialog.remove(); api().asc_enableKeyEvents(true); };
    document.body.append(dialog);
    api().asc_enableKeyEvents(false);
    dialog.showModal();
  }

  window.VaultPresentation = {
    load(shows) {
      const editor = api();
      if (local && !readonly && !window.AscDesktopEditor && !base) mediaButtons();
      if (local && !window.AscDesktopEditor && !base) videoButton();
      const report = editor?.DemonstrationReporterStart;
      if (report && !base) {
        editor.DemonstrationReporterStart = function (...args) {
          if (this.reporterWindow || window.AscDesktopEditor) return report.apply(this, args);
          // A denied window.open can consume the activation needed by the host.
          presenter(this);
        };
      }
      if (!Array.isArray(shows) || !Array.isArray(slides()) || base) return;
      base = slides().slice();
      if (shows.some(show => show.slides.some(i => !base[i]))) return;
      definitions = shows.map(show => ({...show, slides: show.slides.map(i => base[i])}));
      for (const show of shows) usedIds.add(show.id);
      if (readonly && !definitions.length) return;
      for (const id of ['Toolbar', 'Statusbar']) {
        const menu = window.PE?.getController(id)?.getView(id)?.btnPreview?.menu;
        if (!menu) continue;
        const item = new window.Common.UI.MenuItem({caption:'自定义放映…', value:'vault-custom-shows'});
        item.on('click', manage);
        menu.addItem(item);
      }
    },
    snapshot() {
      if (!definitions) return null;
      pending = slides().slice();
      const previous = order(base);
      return {mapping: pending.map(s => previous.get(s) ?? null), shows: current(pending), edited};
    },
    verify() {
      if (pending && (slides().length !== pending.length || pending.some((s, i) => s !== slides()[i]))) {
        throw Error('导出期间幻灯片顺序发生变化，请重新保存。');
      }
    },
    committed() {
      if (pending) {
        base = pending;
        // Undo can restore removed references after the saved deck has lost
        // their old slide IDs. The live show definition is then authoritative.
        const retained = new Set(base);
        if (definitions.some(show => show.slides.some(s => !retained.has(s)))) edited = true;
      }
      pending = null;
    }
  };
})();
