// Appended to the cell SDK before it reads the workbook. Keep the SDK's tokens
// and dependency tracking, including references inside lambda bodies.
;(() => {
  'use strict';
  const ex = window.AscCommonExcel;
  if (!ex?.parserFormula?.prototype?.calculate || !ex.cUnknownFunction || !ex.cFormulaFunction) return;
  const { parserFormula: Parser, cElementType: type, cErrorType: errors } = ex;
  const { parse, calculate } = Parser.prototype;
  // The SDK strips _xlnm. on import but its writer restores only Print_Area.
  // Adjust the export copies, preserving edited references and deleted names.
  const { saveDefName } = ex.DependencyGraph.prototype;
  ex.DependencyGraph.prototype.saveDefName = function (...args) {
    const names = saveDefName.apply(this, args);
    for (const name of names) {
      if (name.isXLNM === true && name.LocalSheetId != null && name.Name === 'Print_Titles') {
        name.Name = '_xlnm.Print_Titles';
      }
    }
    return names;
  };
  // For margins, null means the Excel default (true). The SDK compares null
  // and false as empty values, losing an explicit false on import and edits.
  const { setAlignWithMargins } = Asc.CHeaderFooter.prototype;
  Asc.CHeaderFooter.prototype.setAlignWithMargins = function (value) {
    if (this.alignWithMargins == null && (value === false || value === 0)) this.alignWithMargins = true;
    return setAlignWithMargins.call(this, value);
  };
  const functions = new Map([
    ['LET', ['Logical', '名称,值,计算', '为公式中的中间结果命名，可依次添加多组名称和值。']],
    ['LAMBDA', ['Logical', '参数,...,计算', '定义可重复调用的函数，可在名称管理器中保存。']],
    ['ISOMITTED', ['Information', '参数', '检查调用 LAMBDA 时是否省略指定参数。']],
    ['REDUCE', ['Logical', '?初始值,数组,函数', '依次将每个元素与累积值传给函数，返回最终值。']],
    ['SCAN', ['Logical', '?初始值,数组,函数', '返回逐个处理数组元素得到的所有累积值。']],
    ['MAP', ['Logical', '数组,函数', '将函数应用到一个或多个数组的对应元素。']],
    ['BYROW', ['Logical', '数组,函数', '将函数应用到数组的每一行。']],
    ['BYCOL', ['Logical', '数组,函数', '将函数应用到数组的每一列。']],
    ['MAKEARRAY', ['Logical', '行数,列数,函数', '使用行号和列号计算数组中的每个元素。']],
    ['DBCS', ['TextAndData', '文本', '将半角字符转换为全角字符。']],
    ['GROUPBY', ['LookupAndReference', '行字段,值,函数,?标题,?总计,?排序', '按一个字段分组并汇总。']],
    ['PIVOTBY', ['LookupAndReference', '行字段,列字段,值,函数,?标题,?行总计,?行排序,?列总计,?列排序', '按行列字段交叉汇总。']],
    ['PERCENTOF', ['Mathematic', '部分,总体', '返回部分与总体的数值之和的比值。']]
  ]);
  const aggregates = new Set(['SUM', 'AVERAGE', 'COUNT', 'COUNTA', 'MIN', 'MAX', 'PRODUCT', 'MEDIAN']);
  const extended = new RegExp('\\b(?:' + [...functions.keys()].join('|') + ')\\(', 'i');
  const key = name => name.replace(/^_xlpm\./i, '').toUpperCase();
  const error = (code = errors.wrong_value_type) => new ex.cError(code);
  const array = rows => {
    const result = new ex.cArray();
    result.fillFromArray(rows);
    return result;
  };
  const scalar = value => value.type === type.cell || value.type === type.cell3D ? value.getValue() : value;
  function matrix(value) {
    if (value.type !== type.cellsRange && value.type !== type.cellsRange3D) return value.getMatrix?.() || [[value]];
    const entries = value.type === type.cellsRange3D ? value.getMatrix()[0] : value.getMatrix();
    const { row, col } = value.getDimensions();
    // Blank trailing cells are absent from the SDK's sparse ranges.
    return Array.from({ length: row }, (_, r) =>
      Array.from({ length: col }, (_, c) => entries[r]?.[c] ?? new ex.cEmpty()));
  }

  // Populate the existing Formula tab and completion list without registering
  // executable custom functions or replacing native parser tokens.
  const view = ex.WorkbookView.prototype, api = Asc.spreadsheet_api.prototype;
  const { getFormulasInfo } = ex, { initFormulasList } = view;
  const { asc_getCustomFunctionInfo, asc_getFormulaLocaleName } = api;
  ex.getFormulasInfo = function () {
    const groups = getFormulasInfo.call(this);
    for (const [name, [group]] of functions) {
      if (ex.cFormulaFunction[name]) continue;
      const entry = new AscCommon.asc_CFormula({ name });
      entry.asc_getLocaleName = () => name;
      groups.find(g => g.asc_getGroupName() === group)?.asc_addFormulaElement(entry);
    }
    return groups;
  };
  view.initFormulasList = function () {
    initFormulasList.call(this);
    for (const name of functions.keys()) if (!this.formulasList.includes(name)) this.addToFormulasList(name);
  };
  api.asc_getFormulaLocaleName = function (name) {
    return functions.has(name) ? name : asc_getFormulaLocaleName.call(this, name);
  };
  api.asc_getCustomFunctionInfo = function (name, ...args) {
    const info = asc_getCustomFunctionInfo.call(this, name, ...args);
    if (info || !functions.has(name)) return info;
    const [, parameters, description] = functions.get(name);
    return {
      asc_getDescription: () => description,
      asc_getArg: () => parameters.split(',').map(arg => ({
        asc_getName: () => arg.replace(/^\?/, ''), asc_getIsOptional: () => arg.startsWith('?')
      }))
    };
  };

  // The original parser treats LAMBDA(...)(...) as multiplication. Parse
  // the call as one expression, including commas in nested calls and strings.
  function applications(text, separator) {
    const stack = [], changes = [];
    for (const match of text.matchAll(/"(?:""|[^"])*"|'(?:''|[^'])*'|\b(?:_xlfn\.)?LAMBDA\(|[()]/gi)) {
      if (match[0].endsWith('(')) stack.push(match[0] === '(' ? null : match.index);
      if (match[0] !== ')') continue;
      const start = stack.pop(), next = match.index + 1;
      if (start != null && text[next] === '(') {
        changes.push([start, 0, '_VAULTCALL('], [next, 1, text[next + 1] === ')' ? '' : separator]);
      }
    }
    for (const [at, count, replacement] of changes.sort((a, b) => b[0] - a[0])) {
      text = text.slice(0, at) + replacement + text.slice(at + count);
    }
    return text;
  }

  function assembleCall(items, offset, count, local) {
    const separator = local ? AscCommon.FormulaSeparators.functionArgumentSeparator : ',';
    const [fn, ...params] = items.slice(offset, offset + count).map(v => local ? v.toLocaleString() : v.toString());
    return new ex.cString(fn + '(' + params.join(separator) + ')');
  }

  // Excel stores new functions with _xlfn. and their local bindings with
  // _xlpm. Only mark lexical names, leaving workbook names and references alone.
  function bindings({ op, args }, locals) {
    const fn = op.type === type.func && op.name;
    if (op.type === type.name && locals.has(key(op.value))) {
      if (!/^_xlpm\./i.test(op.value)) op.value = '_xlpm.' + op.value;
      op.toLocaleString = () => op.value.slice(6);
    }
    if (op instanceof ex.cUnknownFunction) {
      if (locals.has(key(fn))) {
        if (!/^_xlpm\./i.test(fn)) op.name = '_xlpm.' + fn;
        op.Assemble2Locale = function (...parts) {
          const context = Object.create(this);
          context.toString = () => this.name.slice(6);
          return ex.cBaseFunction.prototype.Assemble2Locale.apply(context, parts);
        };
      } else if (functions.has(fn)) op.isXLFN = true;
    }
    if ((fn === 'LAMBDA' || fn === 'LET') && args.length) {
      locals = new Set(locals);
      for (let i = 0; i < args.length - 1; i += fn === 'LET' ? 2 : 1) {
        if (fn === 'LET') bindings(args[i + 1], locals);
        if (args[i].op.type === type.name) locals.add(key(args[i].op.value));
        bindings(args[i], locals);
      }
      bindings(args[args.length - 1], locals);
    } else for (const child of args) bindings(child, locals);
  }

  Parser.prototype.parse = function (...args) {
    const original = this.Formula;
    if (this.isParsed || !extended.test(original)) return parse.apply(this, args);
    const separator = args[1] ? AscCommon.FormulaSeparators.functionArgumentSeparator : ',';
    const rewritten = /LAMBDA\(/i.test(original) ? applications(original, separator) : original;
    this.Formula = rewritten;
    try {
      const parsed = parse.apply(this, args);
      if (!parsed) return parsed;
      if (rewritten !== original) for (const op of this.outStack) {
        if (op.name === '_VAULTCALL' && op instanceof ex.cUnknownFunction) {
          op.Assemble2 = (items, offset, count) => assembleCall(items, offset, count, false);
          op.Assemble2Locale = (items, offset, count) => assembleCall(items, offset, count, true);
        }
      }
      const tree = expression(this.outStack);
      if (tree) bindings(tree, new Set());
      return parsed;
    } finally {
      // Cell.setValueGetParsed retries with the closing parentheses added by
      // the SDK. Discarding the correction would cause an infinite retry.
      if (rewritten !== original) this.Formula = original + this.Formula.slice(rewritten.length);
    }
  };

  // The SDK tracks MYFUNC when it appears as an argument, but MYFUNC(...)
  // is a function token. Subscribe those calls to the same Name Manager events.
  const namedCall = op => op instanceof ex.cUnknownFunction && !functions.has(op.name) &&
    op.name !== '_VAULTCALL' && !/^_xlpm\./i.test(op.name);
  for (const [method, listen] of [['buildDependencies', 'startListeningDefName'], ['removeDependencies', 'endListeningDefName']]) {
    const original = Parser.prototype[method];
    Parser.prototype[method] = function (...args) {
      const before = this.isInDependencies;
      const result = original.apply(this, args);
      if (before !== this.isInDependencies) for (const op of this.outStack) {
        if (namedCall(op)) this.wb.dependencyFormulas[listen](op.name, this);
      }
      return result;
    };
  }
  const rename = Parser.prototype.changeDefName;
  Parser.prototype.changeDefName = function (from, to) {
    rename.call(this, from, to);
    this.outStack.forEach((op, i) => {
      if (!namedCall(op) || key(op.name) !== key(from.name)) return;
      const ref = new ex.cName(op.name, this.ws);
      ref.changeDefName(from, to);
      // Cloned formulas can share a function token.
      this.outStack[i] = Object.assign(new ex.cUnknownFunction(ref.value), op, { name: ref.value.toUpperCase() });
    });
  };
  function definition(parser, name) {
    const def = parser.wb.getDefinesNames(name, parser.ws.getId());
    return def?.parsedRef?.outStack.at(-1)?.name === 'LAMBDA' ? def.parsedRef : null;
  }

  // The bundled Name Manager uses chart-range validation. Accept a LAMBDA
  // expression in its existing reference input and store the SDK's OOXML form.
  function installNames() {
    const dialog = window.SSE?.Views?.NamedRangeEditDlg?.prototype;
    if (!dialog?.afterRender || !dialog?.getSettings) return;
    window.document?.removeEventListener?.('click', installNames, true);
    for (const view of [dialog, window.SSE.Views.NameManagerDlg?.prototype]) {
      if (view?.textDataRange === '数据范围') view.textDataRange = '引用位置';
      if (view?.textDataRange === 'Data range') view.textDataRange = 'Refers to';
    }
    const { afterRender, getSettings } = dialog;
    function lambda(view, text) {
      const ws = view.api.wbModel.getActiveWs();
      const parser = new Parser(text.trim().replace(/^=\s*/, ''), null, ws);
      if (!parser.parse(undefined, true)) return;
      const tree = expression(parser.outStack);
      if (tree?.op.name !== 'LAMBDA' || !tree.args.length) return;
      const params = tree.args.slice(0, -1);
      if (params.some(({ op }) => op.type !== type.name) ||
          new Set(params.map(({ op }) => key(op.value))).size !== params.length) return;
      // Definitions are parsed against the SDK's empty name worksheet.
      // Qualify local references while the originating sheet is still known.
      parser.outStack = parser.outStack.map(op => op.type === type.cell ? new ex.cRef3D(op.value, ws) :
        op.type === type.cellsRange ? new ex.cArea3D(op.value, ws) : op);
      return parser.assemble();
    }
    const isLambda = text => /^\s*=?\s*(?:_xlfn\.)?LAMBDA\(/i.test(text);
    dialog.afterRender = function (...args) {
      const input = this.txtDataRange, validate = input.validation;
      input.validation = text => isLambda(text) ? !!lambda(this, text) || this.textInvalidRange : validate.call(input, text);
      return afterRender.apply(this, args);
    };
    dialog.getSettings = function () {
      const settings = getSettings.call(this);
      if (isLambda(settings.Ref)) settings.Ref = lambda(this, settings.Ref);
      return settings;
    };
  }
  window.document?.addEventListener?.('click', installNames, true);
  installNames();

  // The SDK's locale formatter otherwise adds an implicit intersection (@)
  // before each array argument, changing the next edit to a single-cell read.
  const parentFunction = Parser.prototype._findParentFuncInOutStack;
  Parser.prototype._findParentFuncInOutStack = function (index) {
    const info = parentFunction.call(this, index);
    return info && (info.funcName === '_VAULTCALL' || functions.has(info.funcName) || info.funcName && !ex.cFormulaFunction[info.funcName] &&
      definition(this, info.funcName)) ? { funcName: 'SINGLE' } : info;
  };

  // Native functions evaluate every argument up front. LET and LAMBDA need
  // unevaluated names and bodies, so group the postfix tokens by argument.
  function expression(tokens) {
    const stack = [];
    for (let i = 0; i < tokens.length; i++) {
      const op = tokens[i];
      if (typeof op === 'number' || op.type === type.specialFunctionStart || op.type === type.specialFunctionEnd) continue;
      if (op.type === type.operator && op.name === '(') continue;
      const argc = op.type === type.func ? Math.abs(tokens[i - 1]) : op.type === type.operator ? op.argumentsCurrent : 0;
      if (!Number.isInteger(argc) || argc > stack.length) return null;
      stack.push({ op, args: stack.splice(stack.length - argc) });
    }
    return stack.length === 1 ? stack[0] : null;
  }

  // Single-field GROUPBY/PIVOTBY. Multi-level and custom aggregates must
  // never silently produce flattened data.
  function grouped(pivot, args, aggregate, unsupported, reserve) {
    const count = pivot ? 3 : 2;
    if (typeof aggregate !== 'function' && !aggregates.has(aggregate)) return unsupported();
    const fields = args.slice(0, count);
    if (fields.some(v => v.getDimensions?.()?.col !== 1 || !reserve(v.getDimensions().row))) return unsupported();
    const data = fields.map(v => matrix(v).map(row => row[0]));
    const labels = data[0], numbers = data[count - 1];
    if (data.some(col => col.length !== labels.length)) return error();
    const option = (n, defaultValue) => {
      const v = args[count + n];
      return !v || v.type === type.empty ? defaultValue : scalar(v).value;
    };
    const header = option(1, numbers[0]?.type === type.string && numbers[1]?.type === type.number ? 1 : 0);
    const total = option(2, 1), order = option(3, 1);
    const colTotal = pivot ? option(4, 1) : 0, colOrder = pivot ? option(5, 1) : 1;
    if (![0, 1, 3].includes(header) || (pivot && header === 3) || args.length > count + (pivot ? 6 : 4) ||
        ![0, 1, -1].includes(total) || ![0, 1, -1].includes(colTotal) ||
        ![1, -1].includes(colOrder) || !(pivot ? [1, -1] : [1, -1, 2, -2]).includes(order)) return unsupported();
    const rows = new Map(), cols = new Map(), buckets = new Map();
    const id = value => typeof value.value === 'string' ? value.value.toUpperCase() : value.value;
    const summary = Symbol(), label = new ex.cString(AscCommon.translateManager.getValue('Total'));
    for (let i = header ? 1 : 0; i < labels.length; i++) {
      if (![type.number, type.string].includes(labels[i].type) ||
          (pivot && ![type.number, type.string].includes(data[1][i].type))) return unsupported();
      const r = id(labels[i]), c = pivot ? id(data[1][i]) : 0;
      if (!rows.has(r)) rows.set(r, labels[i]);
      if (!cols.has(c)) cols.set(c, data[1][i]);
      for (const y of total ? [r, summary] : [r]) {
        if (!buckets.has(y)) buckets.set(y, new Map());
        const row = buckets.get(y);
        for (const x of colTotal ? [c, summary] : [c]) {
          if (!row.has(x)) row.set(x, []);
          row.get(x).push(numbers[i]);
        }
      }
    }
    if (!rows.size || !reserve((cols.size + 1) * (rows.size + 1))) return unsupported();
    const sorted = (values, sort, depth) => {
      const keys = [...values.keys()].sort((a, b) => compare(a, b) * sort);
      if (depth) keys[depth > 0 ? 'push' : 'unshift'](summary);
      return keys;
    };
    const compare = (a, b) => typeof a === typeof b
      ? typeof a === 'number' ? a - b : a.localeCompare(b) : typeof a === 'number' ? -1 : 1;
    const columns = sorted(cols, colOrder, colTotal);
    const output = sorted(rows, Math.sign(order), total).map(r => [
      r === summary ? label : rows.get(r),
      ...columns.map(c => {
        const items = buckets.get(r).get(c);
        if (!items) return new ex.cString('');
        return typeof aggregate === 'function' ? aggregate([array(items.map(item => [item]))]) :
          ex.cFormulaFunction[aggregate].prototype.Calculate([array([items])]);
      })
    ]);
    if (Math.abs(order) === 2) output.sort((a, b) => {
      if (a[0] === label) return total;
      if (b[0] === label) return -total;
      return compare(a[1].value, b[1].value) * order;
    });
    if (pivot) output.unshift([new ex.cString(''), ...columns.map(c => c === summary ? label : cols.get(c))]);
    else if (header === 3) output.unshift([labels[0], numbers[0]]);
    return array(output);
  }

  function evaluate(parser, args, unsupported) {
    const root = expression(parser.outStack);
    if (!root) return unsupported();
    const parent = parser.parent;
    const cell = args[1] || (parent?.nRow != null && new Asc.Range(parent.nCol, parent.nRow, parent.nCol, parent.nRow));
    const native = new Parser('', null, parser.ws);
    // Bound materialized cells across nested arrays, including generated ones.
    let budget = 100000;
    const reserve = cells => (budget -= cells) >= 0;
    const definitions = new Map();
    let depth = 0;
    function named(name) {
      const def = definition(parser, name);
      if (!def) return null;
      if (!definitions.has(def)) {
        if (def.outStack.some(op => op.type === type.cell || op.type === type.cellsRange)) return () => unsupported(name);
        const body = run(expression(def.outStack), new Map());
        definitions.set(def, params => {
          if (depth >= 128 || !reserve(1)) return unsupported(name);
          depth++;
          try { return body(params); }
          finally { depth--; }
        });
      }
      return definitions.get(def);
    }
    function run({ op, args: children }, scope) {
      if (op.type === type.name) {
        if (scope.has(key(op.value))) return scope.get(key(op.value));
        const lambda = named(op.value);
        if (lambda) return lambda;
      }
      const fn = op.type === type.func && op.name;
      const last = children.length - 1;
      if (fn === 'LET' || fn === 'LAMBDA') {
        const names = new Map();
        if (last < 0) return error();
        if (fn === 'LET' && (last < 2 || last % 2)) return error();
        for (let i = 0; i < last; i += fn === 'LET' ? 2 : 1) {
          const token = children[i].op;
          if (token.type !== type.name || names.has(key(token.value))) return error();
          names.set(key(token.value), i);
        }
        if (fn === 'LAMBDA') return params => {
          if (params.length !== names.size) return error();
          const inner = new Map(scope);
          for (const [name, index] of names) inner.set(name, params[index]);
          return run(children[last], inner);
        };
        const inner = new Map(scope);
        for (const [name, index] of names) inner.set(name, run(children[index + 1], inner));
        return run(children[last], inner);
      }
      if (fn === 'GROUPBY' || fn === 'PIVOTBY') {
        const at = fn === 'PIVOTBY' ? 3 : 2;
        if (!children[at]) return error();
        const token = children[at].op;
        const name = token.type === type.name && token.value.replace(/^_xlfn\./i, '').toUpperCase();
        const aggregate = aggregates.has(name) ? name : run(children[at], scope);
        return grouped(fn === 'PIVOTBY', children.map((child, i) => i === at ? null : run(child, scope)),
          aggregate, () => unsupported(fn), reserve);
      }
      // Leave the unused branch of a scalar IF unevaluated, in particular
      // the recursive step of a named function when its base case is reached.
      const values = [];
      for (let i = 0; i < children.length; i++) {
        if (fn === 'IF' && i && last <= 2) {
          const test = scalar(values[0]);
          if ([type.bool, type.number, type.empty].includes(test.type) && i !== (test.tocBool().value ? 1 : 2)) {
            values.push(new ex.cEmpty());
            continue;
          }
        }
        const child = children[i];
        if (i === last && ['BYROW', 'BYCOL', 'REDUCE', 'SCAN', 'MAP'].includes(fn) && child.op.type === type.name &&
            aggregates.has(child.op.value.toUpperCase())) {
          values.push(params => ex.cFormulaFunction[child.op.value.toUpperCase()].prototype.Calculate(params));
        } else values.push(run(child, scope));
      }
      if (fn === '_VAULTCALL') return typeof values[0] === 'function' ? values[0](values.slice(1)) : error();
      if (fn && scope.has(key(fn))) {
        const apply = scope.get(key(fn));
        return typeof apply === 'function' ? apply(values) : error();
      }
      if (namedCall(op)) {
        const apply = named(fn);
        if (apply) return apply(values);
      }
      if (fn === 'ISOMITTED') return last === 0 ? new ex.cBool(values[0].type === type.empty) : error();
      if (fn === 'PERCENTOF') {
        if (last !== 1) return error();
        const [part, whole] = values.map(value => ex.cFormulaFunction.SUM.prototype.Calculate([value]));
        if (part.type === type.error) return part;
        if (whole.type === type.error) return whole;
        return whole.value ? new ex.cNumber(part.value / whole.value) : error(errors.division_by_zero);
      }
      if (fn && functions.has(fn)) {
        const lambda = values[last];
        if (fn !== 'DBCS' && typeof lambda !== 'function') return unsupported();
        if (fn === 'MAKEARRAY') {
          if (last !== 2) return error();
          const [height, width] = values.slice(0, 2).map(v => Math.trunc(scalar(v).tocNumber().value));
          if (!(height > 0 && width > 0)) return error();
          if (!reserve(height * width)) return unsupported();
          return array(Array.from({ length: height }, (_, r) => Array.from({ length: width },
            (_, c) => lambda([new ex.cNumber(r + 1), new ex.cNumber(c + 1)]))));
        }
        const inputs = fn === 'DBCS' ? values : fn === 'SCAN' || fn === 'REDUCE' ? values.slice(1, -1) : values.slice(0, -1);
        if (!inputs.length || (fn !== 'MAP' && inputs.length !== 1)) return error();
        for (const value of inputs) {
          const size = value.getDimensions?.();
          if (!reserve(size ? size.row * size.col : 1)) return unsupported();
        }
        const matrices = inputs.map(matrix), [rows] = matrices;
        if (fn === 'DBCS') {
          const fullWidth = v => v.type === type.error ? v : new ex.cString(v.tocString().value
            .replace(/[ -~]/g, ch => ch === ' ' ? '　' : String.fromCharCode(ch.charCodeAt(0) + 0xfee0))
            .replace(/[｡-ﾟ]+/g, s => s.normalize('NFKC')));
          return rows.length === 1 && rows[0].length === 1 ? fullWidth(rows[0][0]) : array(rows.map(row => row.map(fullWidth)));
        }
        if (fn === 'BYROW') return array(rows.map(row => [lambda([array([row])])]));
        if (fn === 'BYCOL') return array([rows[0].map((_, c) => lambda([array(rows.map(row => [row[c]]))]))]);
        if (fn === 'MAP') {
          if (matrices.some(m => m.length !== rows.length || m[0].length !== rows[0].length)) return error();
          return array(rows.map((row, r) => row.map((_, c) => lambda(matrices.map(m => m[r][c])))));
        }
        let acc = values[0];
        const step = v => (acc = acc.type === type.empty ? v : lambda([acc, v]));
        if (fn === 'SCAN') return array(rows.map(row => row.map(step)));
        for (const row of rows) for (const v of row) step(v);
        return acc;
      }
      if (fn && !ex.cFormulaFunction[fn]) return unsupported(fn);
      if (values.some(v => typeof v === 'function')) return unsupported();
      if (!children.length && op.type !== type.func && op.type !== type.name && op.type !== type.name3D && op.type !== type.table) return op;
      native.outStack = fn ? [...values, values.length, op] : [...values, op];
      // Keep intermediate arrays intact until the outer formula has a chance
      // to aggregate them, e.g. SUM(ScaleBy(A1:A5)).
      return calculate.call(native, args[0], cell, args[2], undefined, undefined, args[5], true);
    }
    const result = run(root, new Map());
    return typeof result === 'function' ? unsupported() : result;
  }

  const problems = new WeakMap(), affected = new WeakSet();
  Parser.prototype.calculate = function (...args) {
    const tokens = this.outStack;
    const missing = tokens.find(t => t.type === type.func && !ex.cFormulaFunction[t.name]);
    if (!missing || Asc.editor?.wb?.customFunctionEngine?.getFunc?.(missing.name)) return calculate.apply(this, args);
    const unsupported = (name = missing.name) => {
      affected.add(this.wb);
      problems.set(this, name);
      return error(errors.wrong_name);
    };
    problems.delete(this);
    if (!tokens.some(t => t.type === type.func && functions.has(t.name)) && !definition(this, missing.name)) {
      unsupported();
      return calculate.apply(this, args);
    }
    try {
      let result;
      try {
        result = evaluate(this, args, unsupported);
        if (!result || result.type === type.array && result.getMatrix().some(row =>
          row.some(v => !v || typeof v === 'function' || v.type === type.array))) result = unsupported();
      }
      catch { result = unsupported(); }
      this.outStack = [result];
      return calculate.apply(this, args);
    } finally { this.outStack = tokens; }
  };

  window.vaultExcelSaveProblem = api => {
    const wb = api?.wbModel;
    if (!affected.has(wb)) return '';
    const failed = wb.getAllFormulas().find(f => problems.has(f));
    return failed ? '公式 ' + problems.get(failed) + ' 无法正确重算，已取消保存，以免覆盖原有结果。' : '';
  };
})();
