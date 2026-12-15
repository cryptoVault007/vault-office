// Data > Get Data > From Table/Range. The result is a dynamic-array formula
// referencing this workbook only. No connections, query scripts or macros.
;(() => {
  'use strict';
  const ex = window.AscCommonExcel;
  if (!ex?.parserFormula || !ex.bIsSupportDynamicArrays) return;
  const warn = msg => Common.UI.warning({ msg, buttons: ['ok'] });
  const editable = (api, ws) => api.canEdit() && api.wbModel.getActiveWs() === ws &&
    !api.asc_isProtectedWorkbook() && !api.asc_isProtectedSheet() &&
    !api.asc_isWorksheetLockedOrDeleted(ws.getIndex());

  // The SDK's mode helper does not restore the previous mode on exceptions.
  function inA1Mode(fn) {
    const mode = ex.g_R1C1Mode;
    try { ex.g_R1C1Mode = false; return fn(); }
    finally { ex.g_R1C1Mode = mode; }
  }

  function source(ws) {
    const selection = ws.getSelection();
    if (selection.ranges.length !== 1 || /[\[\]:]/.test(ws.getName())) return;
    let range = selection.getLast().clone();
    if (range.isOneCell()) {
      const table = ws.TableParts.find(item => item.Ref.contains(range.c1, range.r1));
      if (!table || table.HeaderRowCount === 0) return;
      range = table.Ref.clone();
      if (table.TotalsRowCount) range.r2--;
    }
    const { r1, c1, r2, c2 } = range;
    const width = c2 - c1 + 1;
    if (r1 >= r2 || width > 100 || width * (r2 - r1 + 1) > 100000 ||
        ws.isUserProtectedRangesIntersection([range])) return;
    const names = Array.from({ length: width }, (_, i) =>
      ws.getRange3(r1, c1 + i, r1, c1 + i).getValue().slice(0, 60) || '列 ' + (i + 1));
    return { ws, range, names };
  }

  function query(data, options) {
    const { ws, range } = data;
    const { columns, filter, comparison, value, sort, descending, distinct } = options;
    const { r1, c1, r2, c2 } = range;
    const ref = (row, end, left = c1, right = c2) => AscCommon.parserHelp.get3DRef(ws.getName(),
      new Asc.Range(left, row, right, end).getName(Asc.referenceType.A));
    // Avoid newer functions (CHOOSECOLS and VSTACK) on FILTER-capable Excel.
    // Keep the header independent of the spilled rows and select columns
    // with a horizontal FILTER mask so non-adjacent columns also work.
    const content = cell => 'IF(ISBLANK(' + cell + '),"",' + cell + ')';
    const headers = columns.map(i => content(ref(r1, r1, c1 + i - 1, c1 + i - 1)));
    let result = content(ref(r1 + 1, r2)), mask;
    if (columns.length !== data.names.length) {
      const keep = data.names.map((_, i) => columns.includes(i + 1) ? 1 : 0);
      result = 'FILTER(' + result + ',{' + keep.join(',') + '})';
    }
    if (filter) {
      const column = c1 + filter - 1;
      const field = ref(r1 + 1, r2, column, column);
      // Only a number or a quoted literal can enter the generated formula.
      // Never use user text as a function name, operator or reference.
      const literal = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) ? value : '"' + value.replace(/"/g, '""') + '"';
      const operator = ['=', '<>', '>', '>=', '<', '<='][comparison];
      if (!operator || value.length > 255 || /[\x00-\x1f]/.test(value)) return;
      mask = field + operator + literal;
      result = 'FILTER(' + result + ',' + mask + ',"")';
    }
    if (distinct) result = 'UNIQUE(' + result + ')';
    if (sort) result = 'SORT(' + result + ',' + (columns.indexOf(sort) + 1) + ',' + (descending ? -1 : 1) + ')';
    if (mask) result = 'IF(SUMPRODUCT(--(' + mask + '))>0,' + result + ',{' + columns.map(() => '""').join(',') + '})';
    const parser = new ex.parserFormula(result, null, ws);
    if (!parser.parse()) return;
    const output = parser.calculate(null, null, null, null, null, null, true);
    const size = output?.getDimensions?.();
    if (output?.type === ex.cElementType.error || size?.col !== columns.length || size.row > r2 - r1) return;
    return { headers, body: result, single: size.row === 1 && size.col === 1 };
  }

  function load(api, data, options) {
    if (!options.columns.length) return '请至少保留一列。';
    if (options.sort && !options.columns.includes(options.sort)) return '请保留用于排序的列。';
    const canLoad = () => editable(api, data.ws) && !data.ws.isUserProtectedRangesIntersection([data.range]);
    if (!canLoad()) return '源工作表已切换或受保护，无法加载。';
    const formula = inA1Mode(() => query(data, options));
    if (!formula) return '无法生成结果，请检查筛选值和数据区域。';
    // Use the same collaboration lock and worksheet creation path as Add Sheet.
    const accepted = api._isLockedAddWorksheets(ok => {
      if (!ok || !canLoad()) return warn('无法在当前工作簿中添加工作表。');
      const book = api.wbModel;
      let id = 1;
      while (book.getWorksheetByName('查询' + id, true)) id++;
      const history = AscCommon.History;
      history.Create_NewPoint();
      history.StartTransaction();
      try {
        const [dest] = api._addWorksheetsWithoutLock(['查询' + id], book.getActive() + 1);
        inA1Mode(() => {
          formula.headers.forEach((header, i) => dest.getRange3(0, i, 0, i).setValue('=' + header, undefined, true));
          const parser = new ex.parserFormula(formula.body, new ex.CCellWithFormula(dest, 1, 0), dest);
          parser.parse();
          const range = dest.dynamicArrayManager.getDynamicRangeByFormula(parser);
          if (range) dest.getRange2(range.getName()).setValue('=' + formula.body, undefined, true, range, undefined, { range });
          else if (formula.single) dest.getRange2('A2').setValue('=' + formula.body, undefined, true);
          else throw Error();
          if (!dest.getRange2('A2').getFormula()) throw Error();
        });
        api.wb.getWorksheet().draw();
      } catch {
        warn('未能加载结果。可使用撤销移除新建的工作表。');
      } finally { history.EndTransaction(); }
    });
    if (accepted === false) return '无法在当前工作簿中添加工作表。';
  }

  function open(api) {
    const ws = api.wbModel.getActiveWs();
    if (!editable(api, ws)) return;
    const data = source(ws);
    if (!data) return warn('请选择表格中的一个单元格，或包含标题和数据的连续区域。最多支持 100 列、10 万个单元格。');
    const dialog = new Common.Views.AdvancedSettingsWindow({
      title: '从表格/区域', contentWidth: 470, contentStyle: 'padding:12px',
      buttons: [{ value: 'ok', caption: '加载到新工作表' }, 'cancel'],
      contentTemplate: `<div class="settings-panel active">
        <div class="query-source" style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis"></div>
        <div style="margin:12px 0 6px">选择列</div>
        <div class="query-columns" style="display:grid;grid-template-columns:1fr 1fr;gap:6px;max-height:128px;overflow:auto"></div>
        <div style="margin:12px 0 6px">筛选行</div>
        <div style="display:flex;gap:8px"><div class="query-filter"></div><div class="query-op"></div><div class="query-value"></div></div>
        <div style="margin:12px 0 6px">排序</div>
        <div style="display:flex;gap:8px"><div class="query-sort"></div><div class="query-direction"></div></div>
        <div class="query-distinct" style="margin:12px 0"></div>
        <div>首行用作标题。结果使用公式，随所选区域内的数据变化自动更新。</div>
      </div>`,
      handler(result) {
        if (result !== 'ok') return;
        const error = load(api, data, {
          columns: checks.flatMap((item, i) => item.getValue() === 'checked' ? [i + 1] : []),
          filter: filter.getValue(), comparison: comparison.getValue(), value: value.getValue() || '',
          sort: sort.getValue(), descending: direction.getValue() === 1, distinct: distinct.getValue() === 'checked'
        });
        if (error) { warn(error); return true; }
      }
    });
    dialog.show();
    const root = dialog.getChild();
    root.find('.query-source').text(ws.getName() + ' · ' + data.range.getName());
    // The packaged CheckBox sets textContent and ComboBox HTML-encodes labels.
    const titles = data.names.map((name, i) => (i + 1) + '. ' + name);
    const checks = titles.map(labelText => new Common.UI.CheckBox({
      el: $('<div style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis"></div>').appendTo(root.find('.query-columns')),
      labelText, value: true
    }));
    const combo = (selector, items, width) => {
      const box = new Common.UI.ComboBox({ el: root.find(selector), style: 'width:' + width + 'px;',
        editable: false, takeFocusOnClose: true, data: items.map((displayValue, value) => ({ value, displayValue })) });
      box.setValue(0);
      return box;
    };
    const filter = combo('.query-filter', ['不筛选', ...titles], 158);
    const comparison = combo('.query-op', ['等于', '不等于', '大于', '大于或等于', '小于', '小于或等于'], 118);
    const value = new Common.UI.InputField({ el: root.find('.query-value'), style: 'width:150px;', maxLength: 255 });
    const sort = combo('.query-sort', ['原始顺序', ...titles], 158);
    const direction = combo('.query-direction', ['升序', '降序'], 118);
    const distinct = new Common.UI.CheckBox({ el: root.find('.query-distinct'), labelText: '删除所选列中的重复行' });
  }

  function install() {
    if (!window.Common?.Views?.AdvancedSettingsWindow) return;
    const tab = window.SSE?.getController?.('DataTab');
    const menu = tab?.view?.btnDataFromText?.menu;
    if (!menu?.addItem || !tab.api?.canEdit?.()) return;
    document.removeEventListener('click', install, true);
    document.removeEventListener('keydown', install, true);
    menu.addItem({ caption: '从表格/区域', value: 'vault-range' });
    menu.on('item:click', (_, item) => { if (item.value === 'vault-range') open(tab.api); });
  }
  document.addEventListener('click', install, true);
  document.addEventListener('keydown', install, true);
})();
