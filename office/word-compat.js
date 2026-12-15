'use strict';

// The SDK stores physical lengths. Keep character units on its paragraph
// properties so the same history action restores both representations.
(() => {
  const readonly = document.currentScript.dataset.readonly !== 'false';
  const units = Symbol('Word paragraph units');
  const model = () => window.Asc?.editor?.WordControl?.m_oLogicDocument;
  const idOf = p => (p.GetParaId() >>> 0).toString(16).toUpperCase().padStart(8, '0');
  const dimensions = { firstLineChars: 'FirstLine', hangingChars: 'FirstLine', leftChars: 'Left', rightChars: 'Right' };
  const original = new Map();
  function values(p) {
    const saved = p.Pr[units], result = {};
    if (saved) {
      for (const [key, field] of Object.entries(dimensions)) {
        // An edit in the SDK ruler or length controls supersedes character units.
        if (saved[key]) result[key] = saved[key].mm === p.Pr.Ind?.[field] ? saved[key].count : 0;
      }
      if ('distribute' in saved) result.distribute = p.vaultDistribute;
    }
    return result;
  }
  function length(p, key, count) {
    const size = p.Get_FirstTextPr2()?.FontSize || p.GetParaEndCompiledPr().FontSize;
    return count * size * 25.4 / 7200 * (key === 'hangingChars' ? -1 : 1);
  }
  function setUnits(p, pr, changes) {
    const state = { ...pr[units] };
    if ('firstLineChars' in changes || 'hangingChars' in changes || 'firstLineMM' in changes || 'hangingMM' in changes) {
      delete state.firstLineChars;
      delete state.hangingChars;
    }
    for (const [key, field] of Object.entries(dimensions)) {
      const physical = changes[key.replace('Chars', 'MM')];
      if (physical != null) {
        delete state[key];
        pr.Ind[field] = key === 'hangingChars' ? -physical : physical;
        continue;
      }
      if (changes[key] == null || (key === 'firstLineChars' && changes.hangingChars)
        || (key === 'hangingChars' && !changes.hangingChars && 'firstLineChars' in changes)) continue;
      const count = changes[key];
      const mm = length(p, key, count);
      pr.Ind[field] = mm;
      state[key] = { count, mm };
    }
    if ('distribute' in changes || 'align' in changes) {
      pr.Jc = changes.align == null || changes.align === 4 ? AscCommon.align_Justify : changes.align;
      state.distribute = changes.distribute ?? changes.align === 4;
    }
    if (changes.lineRule != null) {
      pr.Spacing.LineRule = changes.lineRule;
      pr.Spacing.Line = changes.height;
    }
    for (const side of ['Before', 'After']) {
      const mm = changes[side.toLowerCase() + 'MM'];
      if (mm != null) {
        pr.Spacing[side + 'Lines'] = undefined;
        pr.Spacing[side + 'AutoSpacing'] = mm < 0;
        pr.Spacing[side] = Math.max(0, mm);
        continue;
      }
      const count = changes[side.toLowerCase() + 'Lines'];
      if (count == null) continue;
      pr.Spacing[side + 'Lines'] = count;
      pr.Spacing[side + 'AutoSpacing'] = false;
      // Same 12 pt fallback as ParaSpacing.CalculateBefore/After.
      pr.Spacing[side] = count * 12 * 25.4 / 7200;
    }
    pr[units] = state;
  }

  // Font edits made through the builder API can defer layout until after Save.
  function syncLengths(p) {
    let updated;
    for (const [key, field] of Object.entries(dimensions)) {
      const entry = p.Pr[units][key];
      if (!entry?.count || entry.mm !== p.Pr.Ind[field]) continue;
      const mm = length(p, key, entry.count);
      if (mm === entry.mm) continue;
      updated ||= { ...p.Pr[units] };
      updated[key] = { count: entry.count, mm };
      p.Pr.Ind[field] = mm;
    }
    if (updated) {
      p.Pr[units] = updated;
      p.Recalc_CompiledPr();
    }
  }

  let installed = false;
  function install() {
    if (installed) return;
    installed = true;
    const props = AscWord.CParaPr.prototype, paragraph = AscWord.Paragraph.prototype;
    const copy = props.Copy;
    props.Copy = function (...args) {
      const clone = copy.apply(this, args);
      if (this[units]) clone[units] = this[units];
      return clone;
    };
    Object.defineProperty(paragraph, 'vaultDistribute', {
      get() { return !!this.Pr[units]?.distribute && this.Pr.Jc === AscCommon.align_Justify; }
    });
    const recalc = paragraph.Recalculate_Page;
    paragraph.Recalculate_Page = function (page, ...args) {
      // Follow font changes without writing a second undo record or replacing
      // a length the user explicitly entered in the built-in paragraph pane.
      if (!page && this.Pr[units]) syncLengths(this);
      return recalc.call(this, page, ...args);
    };
    if (!readonly) installControls();
  }

  function load(records) {
    install();
    original.clear();
    for (const record of records) original.set(record.id, record);
    if (!original.size) return;
    const doc = model();
    for (const p of doc.GetAllParagraphs()) {
      const record = original.get(idOf(p));
      if (!record) continue;
      setUnits(p, p.Pr, record);
      p.Recalc_CompiledPr();
    }
    doc.RecalculateFromStart();
  }

  function snapshot() {
    const result = [];
    for (const p of model().GetAllParagraphs()) {
      const id = idOf(p), prior = original.get(id);
      if (!prior && !p.Pr[units]) continue;
      if (p.Pr[units]) syncLengths(p);
      const current = values(p);
      if (prior) {
        for (const key of Object.keys(dimensions)) if (key in prior) current[key] ??= 0;
        if ('distribute' in prior) current.distribute ??= false;
      }
      if (Object.keys(current).length) {
        // The host uses the last successful save as its merge base. An undo
        // after saving must clear attributes added during this session too.
        original.set(id, current);
        result.push({ id, ...current });
      }
    }
    return result;
  }

  function apply(changes) {
    const doc = model();
    if (readonly || !doc || doc.IsSelectionLocked(AscCommon.changestype_Paragraph_Properties)) return false;
    if (!Object.keys(changes).length) return true;
    const selected = doc.GetSelectedParagraphs();
    if (!selected.length) return false;
    doc.StartAction(AscDFH.historydescription_Document_SetParagraphPr);
    try {
      for (const p of selected) {
        if (!p.GetParaId()) p.SetParaId(AscCommon.CreateDurableId());
        const pr = p.Pr.Copy(true);
        const patch = { ...changes };
        const ind = p.Get_CompiledPr?.(false)?.ParaPr.Ind || pr.Ind;
        const oldHang = Math.max(0, -ind.FirstLine || 0);
        const special = ['firstLineChars','hangingChars','firstLineMM','hangingMM'].some(k => k in patch);
        if ((oldHang || patch.hangingChars || patch.hangingMM) && (special || 'leftChars' in patch || 'leftMM' in patch)) {
          const ch = length(p, 'leftChars', 1);
          const hang = special ? (patch.hangingMM ?? (patch.hangingChars || 0) * ch) : oldHang;
          const margin = patch.leftMM ?? (patch.leftChars == null ? (ind.Left || 0) - oldHang : patch.leftChars * ch);
          if ('leftMM' in patch || 'hangingMM' in patch || 'firstLineMM' in patch) {
            delete patch.leftChars;
            patch.leftMM = margin + hang;
          } else patch.leftChars = Math.round((margin + hang) / ch);
        }
        setUnits(p, pr, patch);
        p.SetDirectParaPr(pr);
      }
      doc.Recalculate();
      doc.UpdateSelection();
      doc.UpdateInterface();
    } finally {
      doc.FinalizeAction();
    }
    return true;
  }

  const pt = 25.4 / 72;
  // The SDK reports distances in mm. Word displays the left edge before
  // hanging indent, but saves the position of the following lines in w:left.
  function selection() {
    const rows = model().GetSelectedParagraphs().map(p => {
      const pr = p.Get_CompiledPr?.(false)?.ParaPr || p.Pr;
      const ind = pr.Ind, spacing = pr.Spacing;
      const ch = length(p, 'leftChars', 100);
      const first = ind.FirstLine || 0;
      const line = side => spacing[side + 'AutoSpacing'] ? -1 :
        (spacing[side + 'Lines'] ?? Math.round((spacing[side] || 0) / (12 * pt) * 100)) / 100;
      return {
        special: first < 0 ? 2 : first > 0 ? 1 : 0, amount: Math.abs(first) / ch,
        left: ((ind.Left || 0) + Math.min(first, 0)) / ch, right: (ind.Right || 0) / ch,
        before: line('Before'), after: line('After'), distribute: p.vaultDistribute
      };
    });
    return key => {
      const first = rows[0]?.[key];
      if (rows.some(row => typeof first === 'number' ? Math.abs(row[key] - first) > .005 : row[key] !== first)) return '';
      return typeof first === 'number' ? Math.round(first * 100) / 100 : first ?? '';
    };
  }

  function installControls() {
    const lang = window.Common.Locale.getCurrentLanguage();
    const t = (cn, tw, en) => /^zh[-_](tw|hk|hant)/i.test(lang) ? tw : /^zh/i.test(lang) ? cn : en;
    const char = t('字符', '字元', 'ch'), line = t('行', '行', 'lines');
    const paragraph = t('段落', '段落', 'Paragraph');
    const unitsMM = { '厘米':10, '公分':10, cm:10, mm:1, '毫米':1, '磅':pt, '點':pt, pt, in:25.4, '英寸':25.4 };

    // The context menu and F9 both go through UpdateFields. A selection may
    // contain many different fields, so leave bulk updates to the editor.
    const doc = model(), updateFields = doc.UpdateFields;
    doc.UpdateFields = function (selected) {
      const toc = selected && !this.IsSelectionUse() && this.GetTableOfContents(true);
      if (!toc) return updateFields.call(this, selected);
      Common.UI.alert({
        title: t('更新目录', '更新目錄', 'Update Table of Contents'),
        width: 320, buttons: ['ok', 'cancel'],
        msg: `<label class="toc-update"><input type="radio" name="toc-scope" value="pages" checked>
          ${t('仅更新页码', '只更新頁碼', 'Update page numbers only')}</label>
          <label class="toc-update"><input type="radio" name="toc-scope" value="all">
          ${t('更新整个目录', '更新整個目錄', 'Update entire table')}</label>`,
        callback(result) {
          if (result === 'ok') Asc.editor.asc_UpdateTableOfContents(this.getChild('input[value="pages"]')[0].checked, toc);
        }
      });
    };
    function lineSpacing(view, change, draw) {
      const combo = view.cmbLineRule, spin = view.numLineHeight;
      const preset = [1, 1.5, 2];
      const spacing = view._originalProps.get_Spacing();
      const rule = spacing.get_LineRule(), height = spacing.get_Line();
      const initial = rule === 1 ? preset.indexOf(height) : -1;
      combo.off('selected');
      spin.off('change');
      combo.setData([t('单倍行距','單行間距','Single'),t('1.5 倍行距','1.5 倍行高','1.5 lines'),
        t('2 倍行距','雙行間距','Double'), view.textAtLeast, view.textExact, view.textAuto]
        .map((displayValue, value) => ({displayValue, value})));
      function configure(index, number) {
        const fixed = index === 3 || index === 4;
        spin.options.defaultUnit = fixed ? t('磅','點','pt') : '';
        spin.setStep(fixed ? 1 : .1);
        spin.setMinValue(fixed ? 1 : .5);
        spin.setMaxValue(fixed ? 1584 : 132);
        spin.setValue(number, true);
        spin.setDisabled(index === '' || index < 3);
      }
      function update() {
        const i = Number(combo.getValue()), n = spin.getNumberValue();
        if (!Number.isFinite(n)) return;
        const lineRule = i === 3 ? 0 : i === 4 ? 2 : 1;
        change({lineRule, height: preset[i] ?? (lineRule === 1 ? n : n * pt)});
        draw();
      }
      const index = rule == null ? '' : rule === 0 ? 3 : rule === 2 ? 4 : initial < 0 ? 5 : initial;
      combo.setValue(index);
      configure(index, height == null ? '' : rule === 1 ? height : Math.round(height / pt * 100) / 100);
      combo.on('selected', (_, item) => {
        configure(item.value, preset[item.value] ?? (item.value === 5 ? 1.15 : 12));
        update();
      });
      spin.on('change', update);
    }
    function controls(view, change, preview) {
      const fields = { left: view.numIndentsLeft, right: view.numIndentsRight,
        before: view.numSpacingBefore, after: view.numSpacingAfter };
      const { cmbSpecial } = view;
      if (cmbSpecial) fields.amount = view.numSpecialBy;
      const update = name => {
        const spin = fields[name], v = spin.getNumberValue(), factor = unitsMM[spin.getUnitValue()];
        if (!Number.isFinite(v)) return;
        const edit = {};
        if (name === 'amount') {
          const kind = v === 0 ? 0 : Number(cmbSpecial.getValue()) || 1;
          cmbSpecial.setValue(kind);
          edit[(kind === 2 ? 'hanging' : 'firstLine') + (factor ? 'MM' : 'Chars')] = factor ? v * factor : Math.round(v * 100);
        } else if (name === 'before' || name === 'after') {
          if (v < 0 || factor) edit[name + 'MM'] = v < 0 ? -1 : v * factor;
          else edit[name + 'Lines'] = Math.round(v * 100);
        } else {
          edit[name + (factor ? 'MM' : 'Chars')] = factor ? v * factor : Math.round(v * 100);
        }
        change(edit);
        preview?.();
      };
      for (const [name, spin] of Object.entries(fields)) {
        const spacing = name === 'before' || name === 'after';
        const unit = spacing ? line : char;
        // Keep the editor's native spinner, keyboard, focus and error handling.
        // Typing an explicit length such as 1 cm still sets a fixed distance.
        const set = spin.setValue;
        spin.setValue = function (value, silent) {
          if (!silent && typeof value === 'string') {
            const match = value.trim().match(/^(?:[-+]?\d*(?:[.,]\d+)?)\s*([^\s\d.,]+)$/);
            const suffix = match?.[1].toLowerCase();
            this.options.defaultUnit = Object.hasOwn(unitsMM, suffix) ? suffix : unit;
          }
          return set.call(this, value, silent);
        };
        spin.setStep(spacing ? .5 : .1);
        spin.setMinValue(name === 'left' || name === 'right' ? -100 : 0);
        spin.setMaxValue(100);
        spin.off('change');
        spin.on('change', () => update(name));
        spin.on('changing', () => preview?.());
      }
      cmbSpecial?.off('selected');
      cmbSpecial?.on('selected', (_, item) => {
        const amount = fields.amount;
        const v = item.value === 0 ? 0 : amount.getNumberValue() || 2;
        if (!amount.getNumberValue()) amount.options.defaultUnit = char;
        amount.setValue(v, true);
        update('amount');
      });
      return get => {
        for (const [name, spin] of Object.entries(fields)) {
          spin.options.defaultUnit = name === 'before' || name === 'after' ? line : char;
          spin.setValue(get(name), true);
        }
        cmbSpecial?.setValue(get('special'));
      };
    }

    function layout(view) {
      const root = view.getChild()[0];
      const content = root.querySelector('#id-adv-paragraph-indents .inner-content');
      const box = document.createElement('div');
      box.className = 'word-paragraph-grid';
      const section = text => {
        const h = document.createElement('strong');
        h.textContent = text;
        box.append(h);
      };
      function row(label, id, position) {
        const field = root.querySelector('#paragraphadv-spin-' + id);
        const caption = document.createElement('label');
        caption.textContent = label;
        if (position) {
          const [r,c] = position;
          caption.style.gridArea = r + '/' + c;
          field.style.gridArea = (r+1) + '/' + c;
          caption.className = 'paragraph-by-label';
        }
        const input = field.querySelector('input');
        if (input) {
          input.id ||= field.id + '-value';
          caption.htmlFor = input.id;
          input.setAttribute('aria-label', label);
        }
        box.append(caption, field);
      }
      section(t('常规', '一般', 'General'));
      row(t('对齐方式', '對齊方式', 'Alignment'), 'text-alignment');
      row(view.strIndentsOutlinelevel, 'outline-level');
      section(view.strIndent);
      row(t('左侧', '左', 'Left'), 'indent-left');
      row(t('特殊格式', '特殊格式', 'Special'), 'special', [4,3]);
      row(t('右侧', '右', 'Right'), 'indent-right');
      row(t('缩进值', '位移點數', 'By'), 'special-by', [4,4]);
      section(view.strSpacing);
      row(t('段前', '段落前', 'Before'), 'spacing-before');
      row(t('行距', '行距', 'Line spacing'), 'line-rule', [7,3]);
      row(t('段后', '段落後', 'After'), 'spacing-after');
      row(t('设置值', '行高', 'At'), 'line-height', [7,4]);
      const checkbox = root.querySelector('#paragraphadv-checkbox-add-interval');
      box.append(checkbox);
      const direction = document.createElement('div');
      direction.className = 'paragraph-direction';
      direction.append(view.strDirection, root.querySelector('#paragraphadv-dir-ltr'), root.querySelector('#paragraphadv-dir-rtl'));
      box.append(direction);
      section(t('预览', '預覽', 'Preview'));
      const preview = root.querySelector('#paragraphadv-indent-preview');
      box.append(preview);
      content.replaceChildren(box);
      const sample = document.createElement('div');
      const first = model().GetSelectedParagraphs()[0];
      const text = first?.GetText?.() || t('示例文字', '範例文字', 'Sample text');
      sample.textContent = text.trim().slice(0, 130) + ' ' + t(
        '在这里预览段落的对齐方式、缩进与行距。更改上方设置，查看首行和后续各行的起始位置。',
        '在這裡預覽段落的對齊方式、縮排與行距。變更上方設定，查看首行和後續各行的起始位置。',
        'Preview how the selected alignment, indentation and line spacing affect the first and subsequent lines in this paragraph.');
      preview.append(sample);
      function draw() {
        const number = spin => {
          const v = Number.parseFloat(spin.getRawValue()) || 0;
          const unit = unitsMM[spin.getUnitValue()];
          return unit ? v * unit / (12 * pt) : v;
        };
        const indent = number(view.numSpecialBy) * (view.cmbSpecial.getValue() == 2 ? -1 : 1);
        const align = view.cmbTextAlignment.getValue();
        const height = number(view.numLineHeight);
        Object.assign(sample.style, {
          lineHeight: String(Math.min(2.2, Math.max(1.05, height * 1.25))),
          textIndent: indent + 'em', paddingLeft: (number(view.numIndentsLeft) - Math.min(0, indent)) + 'em',
          paddingRight: number(view.numIndentsRight) + 'em',
          marginTop: Math.min(16, number(view.numSpacingBefore) * 6) + 'px',
          marginBottom: Math.min(16, number(view.numSpacingAfter) * 6) + 'px',
          textAlign: ['right','left','center','justify','justify'][align] || 'left',
          textAlignLast: align == 4 ? 'justify' : 'auto'
        });
      }
      return draw;
    }

    function setup(view) {
      const draw = layout(view);
      const patch = {};
      const edit = change => {
        for (const [key, value] of Object.entries(change)) {
          const stem = key.replace(/(Chars|Lines|MM)$/, '');
          for (const k of Object.keys(patch)) {
            if (k.startsWith(stem) || (['hanging','firstLine'].includes(stem) && /^(hanging|firstLine)/.test(k))) delete patch[k];
          }
          patch[key] = value;
        }
      };
      const get = selection();
      controls(view, edit, draw)(get);
      lineSpacing(view, edit, draw);
      const align = view.cmbTextAlignment;
      const selected = align.getValue();
      align.setData([...view._arrTextAlignment, {value:4, displayValue:t('分散对齐', '分散對齊', 'Distributed')}]);
      align.setValue(get('distribute') === true ? 4 : selected);
      align.off('selected');
      align.on('selected', (_, item) => { patch.align = item.value; draw(); });
      draw();
      const handler = view.handler;
      view.handler = function (result, data) {
        if (result !== 'ok') return handler.call(this, result, data);
        for (const spin of [this.numSpecialBy, this.numIndentsLeft, this.numIndentsRight, this.numSpacingBefore, this.numSpacingAfter, this.numLineHeight]) {
          if (spin.$input[0] === document.activeElement) spin.onEnterValue();
        }
        const keep = handler.call(this, result, data);
        if (!keep && Object.keys(patch).length) apply(patch);
        return keep;
      };
    }

    // All entry points construct the same lazy-loaded ParagraphSettingsAdvanced.
    const proto = window.Common.UI?.Window?.prototype;
    if (!proto) return;
    const initialize = proto.initialize;
    proto.initialize = function (options) {
      if (options?.toggleGroup === 'paragraph-adv-settings-group' && !options.isChart && !options.isSmartArtInternal) {
        options.cls += ' word-paragraph';
        options.title = paragraph;
        this.storageName = undefined;
        this.contentWidth = 488;
        options.contentHeight = Math.min(467, Math.max(240, window.innerHeight - 130));
        const after = this.afterRender;
        this.afterRender = function () {
          after.call(this);
          setup(this);
        };
      }
      return initialize.call(this, options);
    };
    // Layout has the same four spinners but no special-indent dropdown.
    const page = window.DE.getController('Toolbar')?.controllers?.pageLayout;
    if (/^zh/i.test(lang) && page?.toolbar?.numIndentsLeft) {
      const refresh = controls(page.toolbar, apply);
      page.ChangeSettingsPara = () => refresh(selection());
      page.ChangeSettingsPara();
    }
    const sidebar = () => window.DE.getController('RightMenu')?.getView('RightMenu')?.paragraphSettings;
    const panel = sidebar();
    if (panel) {
      const sync = panel.ChangeSettings;
      let refresh;
      panel.ChangeSettings = function (pr) {
        sync.call(this, pr);
        if (!pr || !this.numSpecialBy || this.isChart || this.isSmartArtInternal) return;
        if (!refresh) {
          const row = this.numSpecialBy.el.closest('tr')?.previousElementSibling;
          if (row?.cells.length === 1) {
            row.cells[0].colSpan = 1;
            const label = document.createElement('label');
            label.className = 'input-label';
            label.textContent = t('缩进值', '位移點數', 'By');
            row.insertCell().append(label);
          }
          refresh = controls(this, changes => {
            if (!this._locked && !this.isChart && !this.isSmartArtInternal && apply(changes)) this.fireEvent('editcomplete', this);
          });
        }
        refresh(selection());
      };
    }
    function mount() {
      const slot = document.getElementById('slot-btn-linespace')?.closest('.group');
      if (!slot || slot.querySelector('.paragraph-launcher')) return;
      const launcher = document.createElement('button');
      launcher.className = 'paragraph-launcher';
      launcher.type = 'button';
      launcher.title = paragraph;
      launcher.setAttribute('aria-label', paragraph);
      launcher.onmousedown = e => e.preventDefault();
      launcher.onclick = () => {
        const pane = sidebar();
        if (!pane || pane._locked) return;
        pane.openAdvancedSettings();
      };
      slot.append(launcher);
    }
    mount();
    new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
  }

  window.VaultWord = { load, snapshot, apply };
})();
