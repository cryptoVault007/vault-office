// The SDK's simplex tableau skips discrete constraints. Use a separate exact
// search for bounded discrete models with at most one continuous variable.
;(() => {
  'use strict';
  const ex = window.AscCommonExcel;
  if (!ex?.CSolver?.prototype?.checkModel || !ex.asc_CSolverParams || !ex.c_oAscOperator) return;
  const { c_oAscOperator: op, c_oAscResultStatus: status, cElementType: type } = ex;
  const discrete = n => n === op.integer || n === op.bin || n === op.diff;
  const limit = 10000;
  const supported = new Set(['SUM', 'SUMPRODUCT', 'PRODUCT', 'MIN', 'MAX', 'AVERAGE', 'ABS', 'POWER', 'ROUND', 'SQRT']);
  const invalid = () => { throw Error('仅支持同一张表中的数值变量、直接引用这些变量的算术公式和常用汇总函数。'); };

  // For each discrete assignment reduce the remaining formulas to a+b*x+c*x².
  // Prove the degree from the tokens. Sampling a nonlinear function at three
  // points could misidentify it as a quadratic and report a false optimum.
  function polynomial(tokens, variable) {
    const stack = [];
    const term = number => variable.has(number) ? [0, 1, 0] : [number.value, 0, 0];
    const reject = () => { throw Error('混合整数模型中，连续变量只支持一次或二次多项式和线性汇总。'); };
    const add = (x, y) => x.map((v, i) => v + y[i]);
    const multiply = ([a, b, c], [d, e, f]) => {
      if (c * f || b * f || c * e) reject();
      return [a * d, a * e + b * d, a * f + b * e + c * d];
    };
    for (const [index, token] of tokens.entries()) {
      if (token.type === type.number) stack.push([term(token)]);
      else if (token.type === type.array) stack.push(token.getMatrix().flat().map(term));
      else if (token.type === type.func || token.type === type.operator) {
        const n = token.type === type.func ? Math.abs(tokens[index - 1]) : token.argumentsCurrent;
        const args = stack.splice(-n), name = token.name;
        if (name === 'SUM' || name === 'AVERAGE' || name === 'PRODUCT') {
          const terms = args.flat();
          const sum = terms.reduce(name === 'PRODUCT' ? multiply : add);
          stack.push([name === 'AVERAGE' ? sum.map(v => v / terms.length) : sum]);
        } else if (name === 'SUMPRODUCT') {
          if (args.some(row => row.length !== args[0].length)) reject();
          stack.push([args[0].map((_, i) => args.map(row => row[i]).reduce(multiply)).reduce(add)]);
        } else {
          if (args.some(row => row.length !== 1)) reject();
          const [x, y] = args.flat();
          if (name === '+') stack.push([add(x, y)]);
          else if (name === '-') stack.push([add(x, y.map(v => -v))]);
          else if (name === '*') stack.push([multiply(x, y)]);
          else if (name === '/' && !y[1] && !y[2] && y[0]) stack.push([x.map(v => v / y[0])]);
          else if ((name === '^' || name === 'POWER') && !y[1] && !y[2] && y[0] === 2) stack.push([multiply(x, x)]);
          else if (name === 'un_minus' || name === '%') stack.push([x.map(v => name === '%' ? v / 100 : -v)]);
          else if (name === '(' || name === 'un_plus') stack.push([x]);
          else reject();
        }
      }
    }
    if (stack.length !== 1 || stack[0].length !== 1 || !stack[0][0].every(Number.isFinite)) reject();
    return stack[0][0];
  }

  // On a bounded interval a quadratic reaches its constrained optimum at
  // an endpoint, a stationary point or a constraint boundary.
  function candidates(variable, objective, checks) {
    const points = new Set([variable.low, variable.high]);
    const [, b, c] = objective(true);
    if (c) points.add(-b / (2 * c));
    for (const { read, rhs } of checks) {
      const [constant, linear, square] = read(true);
      const offset = constant - rhs;
      if (!square) {
        if (linear) points.add(-offset / linear);
        continue;
      }
      const d = linear * linear - 4 * square * offset;
      if (!Number.isFinite(d)) invalid();
      if (d < 0) continue;
      const q = -0.5 * (linear + (linear < 0 ? -1 : 1) * Math.sqrt(d));
      points.add(q / square);
      if (q) points.add(offset / q);
    }
    return [...points].filter(x => x >= variable.low && x <= variable.high);
  }

  function model(solver) {
    const changing = solver.getChangingCell(), ws = changing.worksheet;
    const vars = new Map(), checks = [], distinct = [];
    const options = solver.getOptions();
    if (options.asc_getIgnoreIntConstraints() || options.asc_getShowIterResults()) {
      throw Error('整数求解需要取消“忽略整数约束”和“显示迭代结果”。');
    }
    const precision = Number(options.asc_getConstraintPrecision().replace(',', '.'));
    function cells(range, fn) {
      const { r1, c1, r2, c2 } = range.bbox;
      if (range.worksheet !== ws || (r2 - r1 + 1) * (c2 - c1 + 1) > 200) invalid();
      for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) {
        ws._getCell(r, c, cell => { fn(cell, r, c); });
      }
    }
    cells(changing, (cell, r, c) => {
      if (cell.isFormula() || cell.getValueText() !== null) invalid();
      vars.set(cell.getName(), { range: ws.getRange3(r, c, r, c), initial: cell.getValueWithoutFormat(),
        low: solver.getVariablesNonNegative() ? 0 : -Infinity, high: Infinity, discrete: false });
    });

    // Evaluate candidate values in a private token list. Editing the actual
    // cells on every trial would change history and recalculate unrelated data.
    function formula(source) {
      if (!source || source.ws !== ws || !source.parse()) invalid();
      const parser = new ex.parserFormula('', null, ws);
      const refs = [];
      parser.outStack = source.outStack.map(token => {
        if (typeof token === 'number' || [type.number, type.specialFunctionStart, type.specialFunctionEnd].includes(token.type) ||
            (token.type === type.operator && ['+', '-', '*', '/', '^', '%', 'un_minus', 'un_plus', '('].includes(token.name)) ||
            (token.type === type.func && supported.has(token.name))) return token;
        if (token.type !== type.cell && token.type !== type.cellsRange) invalid();
        const range = token.getRange(), rows = [];
        cells(range, (cell, r, c) => {
          const variable = vars.get(cell.getName());
          if (!variable && (cell.isFormula() || !Number.isFinite(cell.getNumberValue()))) invalid();
          const number = new ex.cNumber(cell.getNumberValue() ?? 0);
          if (variable) refs.push({ variable, number });
          (rows[r - range.bbox.r1] ||= [])[c - range.bbox.c1] = number;
        });
        if (token.type === type.cell) return rows[0][0];
        const array = new ex.cArray();
        array.fillFromArray(rows);
        return array;
      });
      let continuousRefs;
      return asPolynomial => {
        for (const { variable, number } of refs) number.value = variable.value;
        if (asPolynomial) {
          continuousRefs ||= new Set(refs.filter(item => !item.variable.discrete).map(item => item.number));
          return polynomial(parser.outStack, continuousRefs);
        }
        const value = parser.calculate();
        if (value?.type !== type.number || !Number.isFinite(value.value)) invalid();
        return value.value;
      };
    }
    const objective = formula(solver.getParsedFormula());
    for (const rule of solver.getConstraints()) {
      const relation = rule.getOperator();
      let rhs = rule.getConstraint();
      if (!discrete(relation)) {
        if (typeof rhs === 'object' && rhs?.isOneCell()) cells(rhs, cell => {
          if (vars.has(cell.getName()) || cell.isFormula()) invalid();
          rhs = cell.getNumberValue();
        });
        if (!Number.isFinite(rhs) || ![op['<='], op['='], op['>=']].includes(relation)) invalid();
      }
      const group = [];
      cells(rule.getCell(), cell => {
        const variable = vars.get(cell.getName());
        if (discrete(relation)) {
          if (!variable) invalid();
          variable.discrete = true;
          if (relation === op.bin) {
            variable.low = Math.max(variable.low, 0);
            variable.high = Math.min(variable.high, 1);
          }
          if (relation === op.diff) group.push(variable);
        } else if (variable) {
          if (relation !== op['<=']) variable.low = Math.max(variable.low, rhs);
          if (relation !== op['>=']) variable.high = Math.min(variable.high, rhs);
        } else {
          checks.push({ read: formula(cell.getFormulaParsed()), relation, rhs });
        }
      });
      if (group.length) {
        distinct.push(group);
        for (const variable of group) {
          variable.low = Math.max(variable.low, 1);
          variable.high = Math.min(variable.high, group.length);
        }
      }
    }
    let count = 1, continuous;
    for (const variable of vars.values()) {
      if (!Number.isFinite(variable.low) || !Number.isFinite(variable.high)) {
        throw Error('请为每个可变单元格指定上下限。非负选项可提供下限 0。');
      }
      if (!variable.discrete) {
        if (continuous) throw Error('混合整数模型最多支持一个有界连续变量。');
        continuous = variable;
        continue;
      }
      variable.low = Math.ceil(variable.low - precision);
      variable.high = Math.floor(variable.high + precision);
      if (!Number.isSafeInteger(variable.low) || !Number.isSafeInteger(variable.high)) invalid();
      variable.value = variable.low;
      count *= Math.max(0, variable.high - variable.low + 1);
    }
    if (continuous) candidates(continuous, objective, checks);
    if (count * (continuous ? 3 + 2 * checks.length : 1) > Math.min(limit, Number(options.asc_getIterations() || limit))) {
      throw Error('候选解过多，请缩小变量范围。最多检查 10000 个候选解，且不能超过设定的迭代次数。');
    }
    return { vars, checks, objective, count, continuous, distinct, precision };
  }

  const proto = ex.CSolver.prototype;
  const { checkModel, prepare, calculate } = proto;
  const plans = new WeakMap();
  proto.checkModel = function () {
    plans.delete(this);
    if (!this.getConstraints().some(rule => discrete(rule.getOperator()))) return checkModel.call(this);
    try {
      plans.set(this, model(this));
      return true;
    } catch {
      this.setResultStatus(status.errorInModel);
      return false;
    }
  };
  proto.prepare = function () {
    if (!plans.has(this)) return prepare.call(this);
    for (const [name, variable] of plans.get(this).vars) this.setStartChangingCells(name, variable.initial);
  };
  proto.calculate = function (...args) {
    if (!plans.has(this)) return calculate.apply(this, args);
    const { vars, checks, objective, count, continuous, distinct, precision } = plans.get(this);
    const minimize = this.getOptimizeResultTo() === ex.c_oAscOptimizeTo.min;
    const timeout = Number(this.getOptions().asc_getMaxTime() || 0) * 1000;
    const start = Date.now();
    let best, score;
    try {
      for (let i = 0; i < count; i++) {
        if (timeout && Date.now() - start > timeout) {
          this.setResultStatus(status.maxTimeReached);
          return true;
        }
        let index = i;
        for (const variable of vars.values()) {
          if (!variable.discrete) continue;
          const size = variable.high - variable.low + 1;
          variable.value = variable.low + index % size;
          index = Math.floor(index / size);
        }
        if (distinct.some(group => new Set(group.map(v => v.value)).size !== group.length)) continue;
        for (const x of continuous ? candidates(continuous, objective, checks) : [null]) {
          if (continuous) continuous.value = x;
          if (!checks.every(({ read, relation, rhs }) => relation === op['<='] ? read() <= rhs + precision :
            relation === op['>='] ? read() >= rhs - precision : Math.abs(read() - rhs) <= precision)) continue;
          const result = objective();
          if (!best || (minimize ? result < score : result > score)) {
            score = result;
            best = Array.from(vars.values(), variable => variable.value);
          }
        }
      }
    } catch {
      this.setResultStatus(status.errorValInObjectiveOrConstraintCell);
      return true;
    }
    if (best) {
      let index = 0;
      try {
        for (const variable of vars.values()) {
          const value = best[index++];
          variable.range.setValue(String(value).replace('.', this.getRegNumDecimalSeparator()));
          let written;
          variable.range._foreachNoEmpty(cell => { written = cell.getNumberValue(); });
          if (!Number.isFinite(written) || Math.abs(written - value) > (variable.discrete ? 0 : precision)) invalid();
        }
      } catch {
        for (const variable of vars.values()) {
          if (!index--) break;
          variable.range.setValue(variable.initial || '');
        }
        this.setResultStatus(status.errorInModel);
        return true;
      }
    }
    this.setResultStatus(best ? status.foundOptimalSolution : status.notFindFeasibleSolution);
    return true;
  };

  const params = ex.asc_CSolverParams.prototype;
  const unsupported = params.isOperatorNotSupported;
  params.isOperatorNotSupported = function (n) { return !discrete(n) && unsupported.call(this, n); };

  // The dialog bundle can finish loading either before or after the SDK.
  function installDialogs() {
    const dialog = window.SSE?.Views?.ConstraintDialog?.prototype;
    const solver = window.SSE?.Views?.SolverDlg?.prototype;
    if (!dialog?.render || !solver?.isRangeValid) return;
    window.document?.removeEventListener?.('click', installDialogs, true);
    const { render, getSettings, isRangeValid } = dialog;
    dialog.render = function (...args) {
      const result = render.apply(this, args);
      this.cmbOperator.setData([op['<='], op['='], op['>='], op.integer, op.bin, op.diff].map(value =>
        ({ value, displayValue: this.constraintOperator[value] })));
      this.cmbOperator.setValue(op['<=']);
      return result;
    };
    dialog.getSettings = function () {
      const settings = getSettings.call(this);
      if (discrete(settings.operator)) settings.constraint = settings.operator === op.integer ? 'integer' :
        settings.operator === op.bin ? 'binary' : 'AllDifferent';
      return settings;
    };
    dialog.isRangeValid = function () {
      if (!discrete(this.cmbOperator.getValue())) return isRangeValid.call(this);
      const previous = this.txtConstraint.getValue();
      this.txtConstraint.setValue('0');
      try { return isRangeValid.call(this); }
      finally { this.txtConstraint.setValue(previous); }
    };
    const valid = solver.isRangeValid;
    solver.isRangeValid = function () {
      if (!valid.call(this)) return false;
      if (![...this.props.asc_getConstraints().values()].some(rule => discrete(rule.operator))) return true;
      try {
        model(new ex.CSolver(this.props, this.api.wbModel.getActiveWs()));
        return true;
      } catch (error) {
        Common.UI.warning({ msg: error.message, buttons: ['ok'] });
        return false;
      }
    };
  }
  window.document?.addEventListener?.('click', installDialogs, true);
  installDialogs();
})();
