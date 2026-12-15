// 只覆盖预览区域，水印不进入编辑器、保存数据或视频帧。
export function mountWatermark(container, { user, device }) {
  const stepX = 352, stepY = 184, tilt = 24;
  const layer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  layer.id = 'watermark';
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;user-select:none;overflow:hidden;z-index:10';
  layer.innerHTML = `
    <defs></defs>
    <g id="stamp" style="font:500 13px system-ui,sans-serif;letter-spacing:.6px;fill:#415b78;fill-opacity:.15;stroke:#fff;stroke-opacity:.14;stroke-width:1px;paint-order:stroke" text-anchor="middle">
      <text y="-4" id="identity"></text>
      <text y="17" id="timestamp"></text>
    </g>
    <g id="marks" style="transform:translate(50%,50%) rotate(-${tilt}deg)"></g>`;
  container.appendChild(layer);
  const identity = layer.querySelector('#identity');
  identity.textContent = user + ' · ' + device;
  const textWidth = identity.getComputedTextLength();
  if (textWidth > 326) {
    identity.setAttribute('textLength', '326');
    identity.setAttribute('lengthAdjust', 'spacingAndGlyphs');
  }
  const timestamp = layer.querySelector('#timestamp');
  // 先测量再移入 defs，按实际文字宽度限制左右移动，给相邻水印留出间隙。
  layer.querySelector('defs').append(layer.querySelector('#stamp'));
  const marks = layer.querySelector('#marks');
  const maxX = Math.min(52, (stepX - Math.min(textWidth, 326)) / 2 - 6);
  const jitter = range => Math.round((Math.random() * 2 - 1) * range);
  let columns = 0, rows = 0;
  function scatter() {
    let copies = '';
    for (let row = -rows; row <= rows; row++) {
      const shift = jitter(56);
      for (let col = -columns; col <= columns; col++) {
        const x = col * stepX + shift + jitter(maxX);
        const y = row * stepY + jitter(40);
        copies += `<use href="#stamp" x="${x}" y="${y}"/>`;
      }
    }
    marks.innerHTML = copies;
  }
  // 围绕窗口中心铺满旋转后的可视区。缩放或全屏时只在行列数变化时重排。
  const angle = tilt * Math.PI / 180;
  const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
    const nextColumns = Math.ceil((width * Math.cos(angle) + height * Math.sin(angle)) / (2 * stepX));
    const nextRows = Math.ceil((height * Math.cos(angle) + width * Math.sin(angle)) / (2 * stepY));
    if (columns === nextColumns && rows === nextRows) return;
    columns = nextColumns;
    rows = nextRows;
    scatter();
  });
  observer.observe(layer);
  let timer;
  function refresh() {
    const now = new Date();
    const pad = value => String(value).padStart(2, '0');
    timestamp.textContent = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) +
      ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
    scatter();
    timer = setTimeout(refresh, 60000 - (now.getTime() % 60000));
  }
  refresh();
  return () => {
    clearTimeout(timer);
    observer.disconnect();
    layer.remove();
  };
}
