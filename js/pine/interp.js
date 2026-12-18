// Выполнение Pine Script по свечам. Покрывает часто используемое подмножество языка;
// всё остальное даёт понятную ошибку «не поддерживается: …».

import { PineError, parse } from "./parse.js";
import { NAMED, normalizeColor, withTransparency, rgb, parseColor, rgbaString } from "./colors.js";

const MAX_STEPS = 60_000_000;
const MAX_DEPTH = 120;

// ───────── значения и среда ─────────

class Var {
  constructor(v) {
    this.v = v;
    this.global = false;
    this.hist = null;
    this.lazy = null;
  }
}

class Env {
  constructor(parent) {
    this.parent = parent;
    this.vars = new Map();
  }
}

const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const truthy = (v) => v !== null && v !== undefined && v !== false && v !== 0 && v !== "" && !(typeof v === "number" && Number.isNaN(v));
const clean = (x) => (typeof x === "number" && !Number.isFinite(x) ? null : x);

const SERIES = new Set(["open", "high", "low", "close", "volume", "time", "bar_index", "hl2", "hlc3", "ohlc4", "hlcc4", "ta.tr", "time_close", "year", "month", "dayofmonth", "dayofweek", "hour", "minute", "second", "weekofyear"]);

const ENUM_RE = /^(extend|xloc|yloc|size|location|shape|plot|display|barmerge|alert|format|text|hline|label|line|position|scale|order|currency|font|adjustment|backadjustment|settlement_as_close|dayofweek|math|strategy|session|splits|dividends|earnings|text_wrap)\./;

export const SOURCES = ["open", "high", "low", "close", "hl2", "hlc3", "ohlc4", "hlcc4", "volume"];

export const INTERVAL_SECONDS = {
  1: 60, 3: 180, 5: 300, 15: 900, 30: 1800, 60: 3600, 120: 7200, 240: 14400, 360: 21600, 720: 43200,
  D: 86400, W: 604800, M: 2592000,
};

/** Таймфрейм Pine («D», «60», «1D», «4h», «W») → код интервала Bybit; "" — текущий; null — не поддерживается. */
export function timeframeCode(text) {
  if (typeof text !== "string") return null;
  const s = text.trim();
  if (s === "") return "";
  if (INTERVAL_SECONDS[s]) return s;
  const m = /^(\d+)([smhdwMDWH]?)$/.exec(s);
  if (!m) return null;
  const k = Number(m[1]);
  const u = m[2];
  let minutes;
  if (u === "") minutes = k;
  else if (u === "h" || u === "H") minutes = k * 60;
  else if (u === "d" || u === "D") return k === 1 ? "D" : null;
  else if (u === "w" || u === "W") return k === 1 ? "W" : null;
  else if (u === "M") return k === 1 ? "M" : null;
  else return null;
  return INTERVAL_SECONDS[minutes] ? String(minutes) : null;
}

const fmtNumber = (x, decimals) => {
  if (!isNum(x)) return "NaN";
  if (Number.isInteger(decimals) && decimals >= 0) return x.toFixed(decimals);
  return String(Math.round(x * 1e10) / 1e10);
};

const str = (x) => {
  if (x === null || x === undefined) return "NaN";
  if (typeof x === "number") return fmtNumber(x);
  if (typeof x === "boolean") return x ? "true" : "false";
  return String(x);
};

// ───────── интерпретатор ─────────

export class Interp {
  /**
   * @param {object} program результат parse()
   * @param {object} data { time[], open[], high[], low[], close[], volume[] } (time в секундах)
   * @param {object} opts { settings, htf, symbol, intervalCode, mintick, fg, bg }
   */
  constructor(program, data, opts = {}) {
    this.program = program;
    this.d = data;
    this.n = data.time.length;
    this.baseD = data;
    this.baseN = this.n;
    this.opts = opts;
    this.settings = opts.settings || {};
    Interp.counter = (Interp.counter || 0) + 1;
    this.runId = Interp.counter;
    this.cur = -1;
    this.off = 0;
    this.flow = null;
    this.steps = 0;
    this.depth = 0;
    this.ctxKey = "";
    this.inHtf = false;
    this.root = new Env(null);
    this.fns = new Map();
    this.nodeId = 0;
    this.info = { title: "", shortTitle: "", overlay: true, maxBoxes: 50, maxLines: 50, maxLabels: 50 };
    this.live = { box: [], line: [], label: [] };
    this.out = {
      plots: [], fills: [], bg: new Array(this.n).fill(null), barcolors: new Map(),
      shapes: [], boxes: [], lines: [], labels: [], error: null,
    };
    this.plotSites = new Map();
    this.intervalSec = INTERVAL_SECONDS[opts.intervalCode] || 60;
    for (const s of program.body) if (s.t === "fn") this.fns.set(s.name, s);
  }

  fail(message, node) { throw new PineError(message, node && node.line); }

  // MARK: Запуск

  run() {
    const body = this.program.body;
    try {
      for (let bar = 0; bar < this.n; bar += 1) {
        this.cur = bar;
        this.off = 0;
        this.execBlock(body, this.root);
        this.flow = null;
        for (const v of this.root.vars.values()) if (v.global) v.hist[bar] = v.v;
      }
    } catch (error) {
      this.out.error = error && error.pine ? error.message : `внутренняя ошибка: ${error && error.message ? error.message : error}`;
      if (!(error && error.pine)) this.out.internal = error;
    }
    this.finish();
    return this.out;
  }

  finish() {
    const out = this.out;
    for (const kind of ["box", "line", "label"]) {
      for (const o of this.live[kind]) {
        if (o.xloc !== "xloc.bar_time") continue;
        if (kind === "line") { o.x1 = this.timeToIndex(o.x1); o.x2 = this.timeToIndex(o.x2); }
        else if (kind === "box") { o.left = this.timeToIndex(o.left); o.right = this.timeToIndex(o.right); }
        else o.x = this.timeToIndex(o.x);
      }
    }
    out.boxes = this.live.box.filter((b) => !b.deleted && [b.left, b.top, b.right, b.bottom].every(isNum));
    out.lines = this.live.line.filter((l) => !l.deleted && [l.x1, l.y1, l.x2, l.y2].every(isNum));
    out.labels = this.live.label.filter((l) => !l.deleted && isNum(l.x) && isNum(l.y));
    for (const p of out.plots) {
      if (!p || !p.offset) continue;
      const shift = (arr) => {
        if (!arr) return arr;
        const moved = new Array(arr.length).fill(null);
        for (let i = 0; i < arr.length; i += 1) {
          const j = i + p.offset;
          if (j >= 0 && j < arr.length) moved[j] = arr[i];
        }
        return moved;
      };
      p.data = shift(p.data);
      p.colors = shift(p.colors);
    }
    out.info = this.info;
    out.steps = this.steps;
  }

  timeToIndex(ms) {
    if (!isNum(ms)) return null;
    const t = ms / 1000;
    const times = this.baseD.time;
    const n = this.baseN;
    if (!n) return null;
    if (t >= times[n - 1]) return n - 1 + (t - times[n - 1]) / this.intervalSec;
    if (t <= times[0]) return (t - times[0]) / this.intervalSec;
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) lo = mid;
      else hi = mid;
    }
    return lo + (t - times[lo]) / Math.max(1, times[hi] - times[lo]);
  }

  tick() {
    this.steps += 1;
    if (this.steps > MAX_STEPS) this.fail("скрипт слишком тяжёлый для телефона: выполнение остановлено");
  }

  // MARK: Операторы

  execBlock(body, env) {
    let last = null;
    for (let i = 0; i < body.length; i += 1) {
      last = this.exec(body[i], env);
      if (this.flow) break;
    }
    return last;
  }

  exec(s, env) {
    switch (s.t) {
      case "expr": return this.ev(s.e, env);
      case "decl": return this.execDecl(s, env);
      case "asg": return this.execAssign(s, env);
      case "fn": return null;
      case "if": return this.execIf(s, env);
      case "for": return this.execFor(s, env);
      case "forin": return this.execForIn(s, env);
      case "while": return this.execWhile(s, env);
      case "switch": return this.execSwitch(s, env);
      case "break": this.flow = "b"; return null;
      case "continue": this.flow = "c"; return null;
      default: return this.fail(`не поддерживается: ${s.t}`, s);
    }
  }

  setVar(env, name, value) {
    let rec = env.vars.get(name);
    if (!rec || env !== this.root) {
      rec = new Var(value);
      if (env === this.root) {
        rec.global = true;
        rec.hist = [];
      }
      env.vars.set(name, rec);
    } else {
      rec.v = value;
    }
    return rec;
  }

  execDecl(s, env) {
    if (s.names) {
      const value = this.ev(s.init, env);
      if (!Array.isArray(value)) this.fail("справа от [a, b] = ожидался кортеж", s);
      s.names.forEach((name, i) => this.setVar(env, name === "_" ? `_${i}` : name, clean(value[i] === undefined ? null : value[i])));
      return null;
    }
    if (s.isVar) {
      if (s.runId !== this.runId) {
        s.runId = this.runId;
        const rec = new Var(this.ev(s.init, env));
        if (env === this.root) {
          rec.global = true;
          rec.hist = [];
        }
        s.store = rec;
      }
      env.vars.set(s.name, s.store);
      return s.store.v;
    }
    const value = this.ev(s.init, env);
    this.setVar(env, s.name, value);
    return value;
  }

  findVar(env, name) {
    for (let e = env; e; e = e.parent) {
      const v = e.vars.get(name);
      if (v !== undefined) return v;
    }
    return null;
  }

  execAssign(s, env) {
    if (s.target.t !== "id") this.fail("не поддерживается: присваивание элементу через [ ]", s);
    const rec = this.findVar(env, s.target.name);
    if (!rec) this.fail(`переменная «${s.target.name}» не объявлена`, s);
    let value = this.ev(s.e, env);
    if (s.op !== ":=") {
      const a = rec.v;
      const b = value;
      if (s.op === "+=" && (typeof a === "string" || typeof b === "string")) value = str(a) + str(b);
      else if (a === null || b === null) value = null;
      else if (s.op === "+=") value = a + b;
      else if (s.op === "-=") value = a - b;
      else if (s.op === "*=") value = a * b;
      else if (s.op === "/=") value = b === 0 ? null : a / b;
      else value = a % b;
    }
    rec.lazy = null;
    rec.v = clean(value);
    return rec.v;
  }

  execIf(s, env) {
    if (truthy(this.ev(s.cond, env))) return this.execBlock(s.body, new Env(env));
    if (s.orelse) return this.execBlock(s.orelse, new Env(env));
    return null;
  }

  loopFlow() {
    if (this.flow === "b") { this.flow = null; return true; }
    if (this.flow === "c") this.flow = null;
    return Boolean(this.flow);
  }

  execFor(s, env) {
    const from = this.ev(s.from, env);
    const to = this.ev(s.to, env);
    if (!isNum(from) || !isNum(to)) return null;
    let by = s.by ? this.ev(s.by, env) : from <= to ? 1 : -1;
    if (!isNum(by) || by === 0) by = from <= to ? 1 : -1;
    let last = null;
    for (let i = from; by > 0 ? i <= to : i >= to; i += by) {
      this.tick();
      const scope = new Env(env);
      scope.vars.set(s.name, new Var(i));
      last = this.execBlock(s.body, scope);
      if (this.loopFlow()) break;
    }
    return last;
  }

  execForIn(s, env) {
    const arr = this.ev(s.arr, env);
    if (!Array.isArray(arr)) this.fail("for … in: ожидался массив", s);
    let last = null;
    for (let i = 0; i < arr.length; i += 1) {
      this.tick();
      const scope = new Env(env);
      if (s.names.length === 2) {
        scope.vars.set(s.names[0], new Var(i));
        scope.vars.set(s.names[1], new Var(arr[i]));
      } else {
        scope.vars.set(s.names[0], new Var(arr[i]));
      }
      last = this.execBlock(s.body, scope);
      if (this.loopFlow()) break;
    }
    return last;
  }

  execWhile(s, env) {
    let last = null;
    while (truthy(this.ev(s.cond, env))) {
      this.tick();
      last = this.execBlock(s.body, new Env(env));
      if (this.loopFlow()) break;
    }
    return last;
  }

  execSwitch(s, env) {
    const subject = s.subject ? this.ev(s.subject, env) : undefined;
    for (const c of s.cases) {
      if (c.cond === null) return this.execBlock(c.body, new Env(env));
      const v = this.ev(c.cond, env);
      if (s.subject ? v === subject : truthy(v)) return this.execBlock(c.body, new Env(env));
    }
    return null;
  }

  // MARK: Выражения

  ev(node, env) {
    switch (node.t) {
      case "num": return node.v;
      case "str": return node.v;
      case "bool": return node.v;
      case "col": return normalizeColor(node.v);
      case "id": return this.readId(node.name, env, node);
      case "bin": return this.evBin(node, env);
      case "un": return this.evUn(node, env);
      case "tern": return truthy(this.ev(node.c, env)) ? this.ev(node.a, env) : this.ev(node.b, env);
      case "idx": return this.evIdx(node, env);
      case "call": return this.evCall(node, env);
      case "tuple": return node.items.map((x) => this.ev(x, env));
      case "if": return this.execIf(node, env);
      case "for": return this.execFor(node, env);
      case "forin": return this.execForIn(node, env);
      case "while": return this.execWhile(node, env);
      case "switch": return this.execSwitch(node, env);
      default: return this.fail(`не поддерживается: ${node.t}`, node);
    }
  }

  evBin(node, env) {
    const op = node.op;
    if (op === "and") return truthy(this.ev(node.l, env)) && truthy(this.ev(node.r, env));
    if (op === "or") return truthy(this.ev(node.l, env)) || truthy(this.ev(node.r, env));
    const a = this.ev(node.l, env);
    const b = this.ev(node.r, env);
    switch (op) {
      case "+":
        if (typeof a === "string" || typeof b === "string") return str(a) + str(b);
        return a === null || b === null ? null : clean(a + b);
      case "-": return a === null || b === null ? null : clean(a - b);
      case "*": return a === null || b === null ? null : clean(a * b);
      case "/": return a === null || b === null || b === 0 ? null : clean(a / b);
      case "%": return a === null || b === null || b === 0 ? null : clean(a % b);
      case "==": return a === null || b === null ? false : a === b;
      case "!=": return a === null || b === null ? true : a !== b;
      case "<": return a === null || b === null ? false : a < b;
      case ">": return a === null || b === null ? false : a > b;
      case "<=": return a === null || b === null ? false : a <= b;
      case ">=": return a === null || b === null ? false : a >= b;
      default: return this.fail(`не поддерживается: оператор ${op}`, node);
    }
  }

  evUn(node, env) {
    const v = this.ev(node.e, env);
    if (node.op === "not") return !truthy(v);
    if (v === null) return null;
    return node.op === "-" ? -v : +v;
  }

  evIdx(node, env) {
    const k = this.ev(node.idx, env);
    if (!isNum(k)) return null;
    const obj = node.obj;
    if (obj.t === "id") {
      const rec = this.findVar(env, obj.name);
      if (rec && !rec.global && !rec.lazy && !(rec.v && rec.v.__src)) {
        this.fail(`не поддерживается: [ ] у локальной переменной «${obj.name}»`, node);
      }
    }
    if (k < 0) return null;
    this.off += k;
    try {
      return this.ev(obj, env);
    } finally {
      this.off -= k;
    }
  }

  // MARK: Имена

  readId(name, env, node) {
    for (let e = env; e; e = e.parent) {
      const v = e.vars.get(name);
      if (v !== undefined) return this.readVar(v, node);
    }
    return this.builtinName(name, node);
  }

  readVar(v, node) {
    if (v.lazy) return this.ev(v.lazy.node, v.lazy.env);
    let val = v.v;
    if (v.global) {
      if (this.inHtf) this.fail("не поддерживается: переменные скрипта внутри request.security", node);
      if (this.off !== 0) {
        val = v.hist[this.cur - this.off];
        if (val === undefined) val = null;
      }
    }
    if (val && val.__src) return this.series(val.__src, this.cur - this.off);
    return val;
  }

  series(name, abs) {
    const d = this.d;
    if (abs < 0 || abs >= this.n) return null;
    switch (name) {
      case "open": case "high": case "low": case "close": case "volume": return d[name][abs];
      case "time": return d.time[abs] * 1000;
      case "bar_index": return abs;
      case "hl2": return (d.high[abs] + d.low[abs]) / 2;
      case "hlc3": return (d.high[abs] + d.low[abs] + d.close[abs]) / 3;
      case "ohlc4": return (d.open[abs] + d.high[abs] + d.low[abs] + d.close[abs]) / 4;
      case "hlcc4": return (d.high[abs] + d.low[abs] + 2 * d.close[abs]) / 4;
      case "ta.tr": return this.trueRange(abs);
      case "time_close": return (d.time[abs] + (this.inHtf ? 0 : this.intervalSec)) * 1000;
      default: break;
    }
    const date = new Date(d.time[abs] * 1000);
    switch (name) {
      case "year": return date.getUTCFullYear();
      case "month": return date.getUTCMonth() + 1;
      case "dayofmonth": return date.getUTCDate();
      case "dayofweek": return date.getUTCDay() + 1;
      case "hour": return date.getUTCHours();
      case "minute": return date.getUTCMinutes();
      case "second": return date.getUTCSeconds();
      case "weekofyear": return Math.ceil(((date - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
      default: return null;
    }
  }

  trueRange(abs) {
    const d = this.d;
    if (abs < 0 || abs >= this.n) return null;
    if (abs === 0) return d.high[0] - d.low[0];
    const pc = d.close[abs - 1];
    return Math.max(d.high[abs] - d.low[abs], Math.abs(d.high[abs] - pc), Math.abs(d.low[abs] - pc));
  }

  builtinName(name, node) {
    if (SERIES.has(name)) return this.series(name, this.cur - this.off);
    switch (name) {
      case "na": return null;
      case "last_bar_index": return this.baseN - 1;
      case "barstate.islast": case "barstate.isrealtime": return this.cur === this.n - 1;
      case "barstate.isfirst": return this.cur === 0;
      case "barstate.ishistory": return this.cur < this.n - 1;
      case "barstate.isconfirmed": return this.cur < this.n - 1 || this.opts.lastConfirmed === true;
      case "barstate.islastconfirmedhistory": return this.cur === this.n - 2;
      case "barstate.isnew": return true;
      case "syminfo.tickerid": case "syminfo.ticker": return this.opts.symbol || "";
      case "syminfo.mintick": return this.opts.mintick || 0.01;
      case "syminfo.pointvalue": return 1;
      case "syminfo.currency": return "USDT";
      case "syminfo.type": return "crypto";
      case "timeframe.period": return this.opts.intervalCode || "";
      case "timeframe.multiplier": return this.intervalSec >= 86400 ? 1 : this.intervalSec / 60;
      case "timeframe.isdaily": return this.opts.intervalCode === "D";
      case "timeframe.isweekly": return this.opts.intervalCode === "W";
      case "timeframe.ismonthly": return this.opts.intervalCode === "M";
      case "timeframe.isintraday": return this.intervalSec < 86400;
      case "chart.fg_color": return normalizeColor(this.opts.fg || "#EBEBF0");
      case "chart.bg_color": return normalizeColor(this.opts.bg || "#1A1A1A");
      case "timenow": return Date.now();
      case "math.pi": return Math.PI;
      case "math.e": return Math.E;
      case "math.phi": return (1 + Math.sqrt(5)) / 2;
      case "math.rphi": return (Math.sqrt(5) - 1) / 2;
      case "session.ismarket": case "session.isregular": return true;
      default: break;
    }
    if (name.startsWith("color.")) {
      const c = NAMED[name.slice(6)];
      if (c) return c;
    }
    if (ENUM_RE.test(name)) return name;
    return this.fail(`неизвестное имя «${name}»`, node);
  }

  // MARK: Вызовы

  evCall(node, env) {
    const name = node.name;
    const fn = this.fns.get(name);
    if (fn) return this.callUser(fn, node, env);
    const sf = SF[name];
    if (sf) return sf.call(this, node, env);
    const bi = BI[name];
    if (bi) {
      const a = this.bindArgs(node, bi.p, env);
      return clean(bi.f.call(this, a, node));
    }
    const dot = name.indexOf(".");
    if (dot > 0) {
      const rec = this.findVar(env, name.slice(0, dot));
      if (rec) {
        const obj = this.readVar(rec, node);
        const method = name.slice(dot + 1);
        const ns = Array.isArray(obj) ? "array" : obj && obj.kind ? obj.kind : typeof obj === "string" ? "str" : null;
        const target = ns && BI[`${ns}.${method}`];
        if (target) {
          const a = this.bindArgs(node, target.p.slice(1), env);
          a[target.p[0]] = obj;
          return clean(target.f.call(this, a, node));
        }
      }
    }
    return this.fail(`не поддерживается: ${name}()`, node);
  }

  bindArgs(node, params, env) {
    const a = { _: [] };
    let i = 0;
    for (const arg of node.args) {
      const v = this.ev(arg.e, env);
      if (arg.name) a[arg.name] = v;
      else {
        a._.push(v);
        if (params && i < params.length) a[params[i]] = v;
        i += 1;
      }
    }
    return a;
  }

  /** Узлы аргументов по именам параметров (для «особых форм», где выражение считается для разных баров). */
  argNodes(node, params) {
    const m = {};
    let i = 0;
    for (const arg of node.args) {
      if (arg.name) m[arg.name] = arg.e;
      else {
        if (i < params.length) m[params[i]] = arg.e;
        i += 1;
      }
    }
    m._count = node.args.filter((x) => !x.name).length;
    return m;
  }

  isPure(node) {
    switch (node.t) {
      case "num": case "str": case "bool": case "col": case "id": return true;
      case "bin": return this.isPure(node.l) && this.isPure(node.r);
      case "un": return this.isPure(node.e);
      case "tern": return this.isPure(node.c) && this.isPure(node.a) && this.isPure(node.b);
      case "idx": return this.isPure(node.obj) && this.isPure(node.idx);
      case "call": return (node.name.startsWith("ta.") || node.name.startsWith("math.") || node.name === "nz" || node.name === "na") && node.args.every((x) => this.isPure(x.e));
      default: return false;
    }
  }

  callUser(fn, node, env) {
    if (this.depth > MAX_DEPTH) this.fail("слишком глубокая вложенность функций", node);
    this.tick();
    const scope = new Env(this.root);
    const bound = new Set();
    let i = 0;
    for (const arg of node.args) {
      let p = null;
      if (arg.name) p = fn.params.find((x) => x.name === arg.name);
      else {
        p = fn.params[i];
        i += 1;
      }
      if (!p) this.fail(`у функции ${fn.name} нет такого параметра`, node);
      const rec = new Var(null);
      const literal = arg.e.t === "num" || arg.e.t === "str" || arg.e.t === "bool" || arg.e.t === "col";
      if (!literal && this.isPure(arg.e)) rec.lazy = { node: arg.e, env };
      else rec.v = this.ev(arg.e, env);
      scope.vars.set(p.name, rec);
      bound.add(p.name);
    }
    for (const p of fn.params) {
      if (bound.has(p.name)) continue;
      scope.vars.set(p.name, new Var(p.def ? this.ev(p.def, scope) : null));
    }
    if (node._id === undefined) node._id = (this.nodeId += 1);
    const savedKey = this.ctxKey;
    this.ctxKey = `${savedKey}/${node._id}`;
    this.depth += 1;
    try {
      const value = this.execBlock(fn.body, scope);
      this.flow = null;
      return value;
    } finally {
      this.depth -= 1;
      this.ctxKey = savedKey;
    }
  }

  // MARK: Помощники для рядов

  /** Значение выражения на баре abs (абсолютный индекс). */
  valAt(node, env, abs) {
    if (abs < 0 || abs >= this.n) return null;
    const saved = this.off;
    this.off = this.cur - abs;
    try {
      return this.ev(node, env);
    } finally {
      this.off = saved;
    }
  }

  /** Значение выражения на i баров раньше «текущего» (с учётом уже заданного смещения). */
  sv(node, env, i) {
    if (this.cur - this.off - i < 0) return null;
    this.off += i;
    try {
      return this.ev(node, env);
    } finally {
      this.off -= i;
    }
  }

  base() { return this.cur - this.off; }

  site(node, k = 0) {
    if (!node._sites) node._sites = new Map();
    const key = `${this.ctxKey}|${k}`;
    let s = node._sites.get(key);
    if (!s || s.run !== this.runId) {
      s = { run: this.runId, map: new Map(), extra: new Map() };
      node._sites.set(key, s);
    }
    return s;
  }

  recur(site, b, step) {
    const m = site.map;
    if (m.has(b)) return m.get(b);
    let s = b;
    while (s > 0 && !m.has(s - 1)) s -= 1;
    let prev = s > 0 ? m.get(s - 1) : null;
    for (let i = s; i <= b; i += 1) {
      prev = step(i, prev);
      if (prev === undefined) prev = null;
      m.set(i, prev);
    }
    return prev;
  }

  num(node, env) {
    const v = this.ev(node, env);
    return isNum(v) ? v : null;
  }
}

// ───────── Особые формы: ta.*, input.*, plot*, request.security ─────────

const idNode = (name) => ({ t: "id", name });

function emaStep(getter, len) {
  const alpha = 2 / (len + 1);
  return (bar, prev) => {
    const x = getter(bar);
    if (x === null) return null;
    return prev === null ? x : alpha * x + (1 - alpha) * prev;
  };
}

function rmaStep(getter, len) {
  return (bar, prev) => {
    const x = getter(bar);
    if (x === null) return null;
    if (prev === null) {
      if (bar < len - 1) return null;
      let s = 0;
      for (let k = 0; k < len; k += 1) {
        const y = getter(bar - k);
        if (y === null) return null;
        s += y;
      }
      return s / len;
    }
    return (x + (len - 1) * prev) / len;
  };
}

function windowOf(ctx, src, env, len, b) {
  const out = [];
  for (let k = 0; k < len; k += 1) {
    const v = ctx.valAt(src, env, b - k);
    if (v === null) return null;
    out.push(v);
  }
  return out;
}

const lenOf = (ctx, node, env, fallback = null) => {
  const v = node ? ctx.num(node, env) : fallback;
  return v === null ? null : Math.max(1, Math.round(v));
};

const SF = {};
const defSF = (names, f) => { for (const n of names) SF[n] = f; };

const hlSF = (isMax) => function hl(node, env) {
  const m = this.argNodes(node, ["source", "length"]);
  let src = m.source;
  let lenNode = m.length;
  if (m._count === 1 && !node.args[0].name) {
    lenNode = node.args[0].e;
    src = idNode(isMax ? "high" : "low");
  }
  if (!src) src = idNode(isMax ? "high" : "low");
  const len = lenOf(this, lenNode, env, 14);
  const b = this.base();
  if (len === null || b < len - 1) return null;
  let best = null;
  for (let k = 0; k < len; k += 1) {
    const v = this.valAt(src, env, b - k);
    if (v === null) continue;
    if (best === null || (isMax ? v > best : v < best)) best = v;
  }
  return best;
};
defSF(["ta.highest"], hlSF(true));
defSF(["ta.lowest"], hlSF(false));

const hlBarsSF = (isMax) => function hlb(node, env) {
  const m = this.argNodes(node, ["source", "length"]);
  let src = m.source;
  let lenNode = m.length;
  if (m._count === 1 && !node.args[0].name) {
    lenNode = node.args[0].e;
    src = idNode(isMax ? "high" : "low");
  }
  if (!src) src = idNode(isMax ? "high" : "low");
  const len = lenOf(this, lenNode, env, 14);
  const b = this.base();
  if (len === null || b < len - 1) return null;
  let best = null;
  let at = null;
  for (let k = 0; k < len; k += 1) {
    const v = this.valAt(src, env, b - k);
    if (v === null) continue;
    if (best === null || (isMax ? v > best : v < best)) { best = v; at = -k; }
  }
  return at;
};
defSF(["ta.highestbars"], hlBarsSF(true));
defSF(["ta.lowestbars"], hlBarsSF(false));

defSF(["ta.sma"], function sma(node, env) {
  const m = this.argNodes(node, ["source", "length"]);
  const len = lenOf(this, m.length, env);
  const b = this.base();
  if (len === null || b < len - 1) return null;
  const w = windowOf(this, m.source, env, len, b);
  return w ? w.reduce((x, y) => x + y, 0) / len : null;
});

defSF(["ta.wma"], function wma(node, env) {
  const m = this.argNodes(node, ["source", "length"]);
  const len = lenOf(this, m.length, env);
  const b = this.base();
  if (len === null || b < len - 1) return null;
  const w = windowOf(this, m.source, env, len, b);
  if (!w) return null;
  let s = 0;
  let norm = 0;
  for (let k = 0; k < len; k += 1) {
    const weight = len - k;
    s += w[k] * weight;
    norm += weight;
  }
  return s / norm;
});

defSF(["ta.stdev"], function stdev(node, env) {
  const m = this.argNodes(node, ["source", "length", "biased"]);
  const len = lenOf(this, m.length, env);
  const b = this.base();
  if (len === null || b < len - 1) return null;
  const w = windowOf(this, m.source, env, len, b);
  if (!w) return null;
  const mean = w.reduce((x, y) => x + y, 0) / len;
  return Math.sqrt(w.reduce((x, y) => x + (y - mean) ** 2, 0) / len);
});

defSF(["ta.ema"], function ema(node, env) {
  const m = this.argNodes(node, ["source", "length"]);
  const len = lenOf(this, m.length, env);
  if (len === null) return null;
  return this.recur(this.site(node), this.base(), emaStep((bar) => this.valAt(m.source, env, bar), len));
});

defSF(["ta.rma"], function rma(node, env) {
  const m = this.argNodes(node, ["source", "length"]);
  const len = lenOf(this, m.length, env);
  if (len === null) return null;
  return this.recur(this.site(node), this.base(), rmaStep((bar) => this.valAt(m.source, env, bar), len));
});

defSF(["ta.atr"], function atr(node, env) {
  const m = this.argNodes(node, ["length"]);
  const len = lenOf(this, m.length, env);
  if (len === null) return null;
  return this.recur(this.site(node), this.base(), rmaStep((bar) => this.trueRange(bar), len));
});

defSF(["ta.rsi"], function rsi(node, env) {
  const m = this.argNodes(node, ["source", "length"]);
  const len = lenOf(this, m.length, env);
  if (len === null) return null;
  const change = (bar) => {
    const a = this.valAt(m.source, env, bar);
    const p = this.valAt(m.source, env, bar - 1);
    return a === null || p === null ? null : a - p;
  };
  const b = this.base();
  const up = this.recur(this.site(node, 0), b, rmaStep((bar) => { const c = change(bar); return c === null ? null : Math.max(c, 0); }, len));
  const down = this.recur(this.site(node, 1), b, rmaStep((bar) => { const c = change(bar); return c === null ? null : Math.max(-c, 0); }, len));
  if (up === null || down === null) return null;
  if (down === 0) return up === 0 ? 50 : 100;
  return 100 - 100 / (1 + up / down);
});

defSF(["ta.macd"], function macd(node, env) {
  const m = this.argNodes(node, ["source", "fastlen", "slowlen", "siglen"]);
  const fast = lenOf(this, m.fastlen, env, 12);
  const slow = lenOf(this, m.slowlen, env, 26);
  const sig = lenOf(this, m.siglen, env, 9);
  const b = this.base();
  const src = (bar) => this.valAt(m.source, env, bar);
  const sf = this.site(node, 0);
  const ss = this.site(node, 1);
  const sg = this.site(node, 2);
  const line = (bar) => {
    const f = this.recur(sf, bar, emaStep(src, fast));
    const s = this.recur(ss, bar, emaStep(src, slow));
    return f === null || s === null ? null : f - s;
  };
  const macdNow = line(b);
  const signal = this.recur(sg, b, emaStep(line, sig));
  return [macdNow, signal, macdNow === null || signal === null ? null : macdNow - signal];
});

defSF(["ta.bb"], function bb(node, env) {
  const m = this.argNodes(node, ["series", "length", "mult"]);
  const len = lenOf(this, m.length, env, 20);
  const mult = m.mult ? this.num(m.mult, env) : 2;
  const b = this.base();
  if (b < len - 1) return [null, null, null];
  const w = windowOf(this, m.series, env, len, b);
  if (!w) return [null, null, null];
  const mean = w.reduce((x, y) => x + y, 0) / len;
  const dev = Math.sqrt(w.reduce((x, y) => x + (y - mean) ** 2, 0) / len) * mult;
  return [mean, mean + dev, mean - dev];
});

defSF(["ta.change", "ta.mom"], function change(node, env) {
  const m = this.argNodes(node, ["source", "length"]);
  const len = m.length ? lenOf(this, m.length, env) : 1;
  const a = this.sv(m.source, env, 0);
  const p = this.sv(m.source, env, len);
  return a === null || p === null ? null : a - p;
});

defSF(["ta.roc"], function roc(node, env) {
  const m = this.argNodes(node, ["source", "length"]);
  const len = lenOf(this, m.length, env);
  const a = this.sv(m.source, env, 0);
  const p = this.sv(m.source, env, len);
  return a === null || p === null || p === 0 ? null : (100 * (a - p)) / p;
});

const crossSF = (mode) => function cross(node, env) {
  const m = this.argNodes(node, ["source1", "source2"]);
  const a0 = this.sv(m.source1, env, 0);
  const b0 = this.sv(m.source2, env, 0);
  const a1 = this.sv(m.source1, env, 1);
  const b1 = this.sv(m.source2, env, 1);
  if ([a0, b0, a1, b1].some((x) => x === null)) return false;
  const over = a0 > b0 && a1 <= b1;
  const under = a0 < b0 && a1 >= b1;
  return mode === "over" ? over : mode === "under" ? under : over || under;
};
defSF(["ta.crossover"], crossSF("over"));
defSF(["ta.crossunder"], crossSF("under"));
defSF(["ta.cross"], crossSF("both"));

defSF(["ta.cum"], function cum(node, env) {
  const m = this.argNodes(node, ["source"]);
  return this.recur(this.site(node), this.base(), (bar, prev) => {
    const x = this.valAt(m.source, env, bar);
    return x === null ? prev : (prev === null ? 0 : prev) + x;
  });
});

defSF(["ta.barssince"], function barssince(node, env) {
  const m = this.argNodes(node, ["condition"]);
  return this.recur(this.site(node), this.base(), (bar, prev) => (truthy(this.valAt(m.condition, env, bar)) ? 0 : prev === null ? null : prev + 1));
});

defSF(["ta.valuewhen"], function valuewhen(node, env) {
  const m = this.argNodes(node, ["condition", "source", "occurrence"]);
  const occ = m.occurrence ? this.num(m.occurrence, env) || 0 : 0;
  let seen = 0;
  for (let bar = this.base(); bar >= 0; bar -= 1) {
    this.tick();
    if (truthy(this.valAt(m.condition, env, bar))) {
      if (seen === occ) return this.valAt(m.source, env, bar);
      seen += 1;
    }
  }
  return null;
});

defSF(["fixnan"], function fixnan(node, env) {
  const m = this.argNodes(node, ["source"]);
  return this.recur(this.site(node), this.base(), (bar, prev) => {
    const x = this.valAt(m.source, env, bar);
    return x === null ? prev : x;
  });
});

defSF(["ta.stoch"], function stoch(node, env) {
  const m = this.argNodes(node, ["source", "high", "low", "length"]);
  const len = lenOf(this, m.length, env);
  const b = this.base();
  if (len === null || b < len - 1) return null;
  let hh = null;
  let ll = null;
  for (let k = 0; k < len; k += 1) {
    const h = this.valAt(m.high, env, b - k);
    const l = this.valAt(m.low, env, b - k);
    if (h === null || l === null) return null;
    hh = hh === null ? h : Math.max(hh, h);
    ll = ll === null ? l : Math.min(ll, l);
  }
  const s = this.valAt(m.source, env, b);
  return s === null || hh === ll ? null : (100 * (s - ll)) / (hh - ll);
});

const pivotSF = (isHigh) => function pivot(node, env) {
  let src;
  let leftNode;
  let rightNode;
  const positional = node.args.filter((a) => !a.name);
  if (positional.length === 2) {
    src = idNode(isHigh ? "high" : "low");
    leftNode = positional[0].e;
    rightNode = positional[1].e;
  } else {
    const m = this.argNodes(node, ["source", "leftbars", "rightbars"]);
    src = m.source || idNode(isHigh ? "high" : "low");
    leftNode = m.leftbars;
    rightNode = m.rightbars;
  }
  const left = lenOf(this, leftNode, env);
  const right = lenOf(this, rightNode, env);
  if (left === null || right === null) return null;
  const c = this.base() - right;
  if (c - left < 0) return null;
  const cv = this.valAt(src, env, c);
  if (cv === null) return null;
  for (let k = 1; k <= left; k += 1) {
    const v = this.valAt(src, env, c - k);
    if (v === null || (isHigh ? v >= cv : v <= cv)) return null;
  }
  for (let k = 1; k <= right; k += 1) {
    const v = this.valAt(src, env, c + k);
    if (v === null || (isHigh ? v > cv : v < cv)) return null;
  }
  return cv;
};
defSF(["ta.pivothigh"], pivotSF(true));
defSF(["ta.pivotlow"], pivotSF(false));

// ───────── request.security ─────────

defSF(["request.security"], function security(node, env) {
  const m = this.argNodes(node, ["symbol", "timeframe", "expression", "gaps", "lookahead"]);
  if (!m.symbol || !m.timeframe || !m.expression) this.fail("request.security: не хватает аргументов", node);
  const symbol = this.ev(m.symbol, env);
  if (symbol !== "" && symbol !== this.opts.symbol) this.fail("не поддерживается: request.security для другого инструмента", node);
  const tfText = this.ev(m.timeframe, env);
  const code = timeframeCode(String(tfText));
  if (code === null) this.fail(`не поддерживается: таймфрейм «${tfText}»`, node);
  const look = m.lookahead ? this.ev(m.lookahead, env) === "barmerge.lookahead_on" : false;
  if (this.inHtf) this.fail("не поддерживается: request.security внутри request.security", node);
  if (code === "" || code === this.opts.intervalCode) return this.ev(m.expression, env);
  const ds = this.htfDataset(code, node);
  const bar = this.base();
  const j = ds.index[bar];
  if (j === undefined || j < 0) return null;
  const last = bar === this.n - 1 || ds.index[bar + 1] !== j;
  const use = look || last ? j : j - 1;
  if (use < 0) return null;
  const site = this.site(node, 0);
  const key = `${code}|${use}`;
  if (site.extra.has(key)) return site.extra.get(key);
  const saved = { d: this.d, n: this.n, cur: this.cur, off: this.off, inHtf: this.inHtf };
  this.d = ds.d;
  this.n = ds.n;
  this.cur = use;
  this.off = 0;
  this.inHtf = true;
  let value;
  try {
    value = this.ev(m.expression, env);
  } finally {
    Object.assign(this, saved);
  }
  site.extra.set(key, value);
  return value;
});

Interp.prototype.htfDataset = function htfDataset(code, node) {
  if (!this._htf) this._htf = new Map();
  if (this._htf.has(code)) return this._htf.get(code);
  const bars = this.opts.htf && this.opts.htf[code];
  if (!bars || !bars.length) this.fail(`нет данных таймфрейма «${code}» для request.security`, node);
  if ((INTERVAL_SECONDS[code] || 0) < this.intervalSec) this.fail("не поддерживается: request.security с меньшим таймфреймом", node);
  const d = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  for (const b of bars) {
    d.time.push(b.time); d.open.push(b.open); d.high.push(b.high); d.low.push(b.low); d.close.push(b.close); d.volume.push(b.volume);
  }
  const index = new Array(this.baseN);
  let j = -1;
  for (let i = 0; i < this.baseN; i += 1) {
    while (j + 1 < d.time.length && d.time[j + 1] <= this.baseD.time[i]) j += 1;
    index[i] = j;
  }
  const ds = { d, n: d.time.length, index };
  this._htf.set(code, ds);
  return ds;
};

// ───────── input.* ─────────

const INPUT_PARAMS = {
  "input.int": ["defval", "title", "minval", "maxval", "step", "tooltip", "inline", "group", "confirm", "options"],
  "input.float": ["defval", "title", "minval", "maxval", "step", "tooltip", "inline", "group", "confirm", "options"],
  "input.bool": ["defval", "title", "tooltip", "inline", "group", "confirm"],
  "input.string": ["defval", "title", "options", "tooltip", "inline", "group", "confirm"],
  "input.color": ["defval", "title", "tooltip", "inline", "group", "confirm"],
  "input.source": ["defval", "title", "tooltip", "inline", "group", "confirm"],
  "input.timeframe": ["defval", "title", "options", "tooltip", "inline", "group", "confirm"],
  "input.symbol": ["defval", "title", "options", "tooltip", "inline", "group", "confirm"],
  "input.session": ["defval", "title", "options", "tooltip", "inline", "group", "confirm"],
  "input.text_area": ["defval", "title", "tooltip", "group", "confirm"],
  "input.price": ["defval", "title", "tooltip", "inline", "group", "confirm"],
  input: ["defval", "title", "tooltip", "inline", "group", "confirm"],
};

function kindOfInput(name, def) {
  if (name === "input.int") return "int";
  if (name === "input.float" || name === "input.price") return "float";
  if (name === "input.bool") return "bool";
  if (name === "input.color") return "color";
  if (name === "input.source") return "source";
  if (name === "input") {
    if (typeof def === "boolean") return "bool";
    if (typeof def === "number") return Number.isInteger(def) ? "int" : "float";
    if (typeof def === "string" && parseColor(def)) return "color";
    return "string";
  }
  return "string";
}

for (const name of Object.keys(INPUT_PARAMS)) {
  SF[name] = function inputCall(node) {
    const def = node.inputDef;
    if (!def) this.fail("input: параметры не определены", node);
    const saved = this.settings[def.key];
    return coerceInput(def, saved === undefined ? def.def : saved);
  };
}

export function coerceInput(def, value) {
  switch (def.kind) {
    case "int": {
      let v = Math.round(Number(value));
      if (!Number.isFinite(v)) v = def.def;
      if (isNum(def.min)) v = Math.max(def.min, v);
      if (isNum(def.max)) v = Math.min(def.max, v);
      return v;
    }
    case "float": {
      let v = Number(value);
      if (!Number.isFinite(v)) v = def.def;
      if (isNum(def.min)) v = Math.max(def.min, v);
      if (isNum(def.max)) v = Math.min(def.max, v);
      return v;
    }
    case "bool": return value === true || value === "true";
    case "color": return normalizeColor(value) || normalizeColor(def.def);
    case "source": return { __src: SOURCES.includes(value) ? value : def.def };
    default: return value === undefined || value === null ? def.def : String(value);
  }
}

// ───────── Графические вызовы ─────────

const PLOT_P = ["series", "title", "color", "linewidth", "style", "trackprice", "histbase", "offset", "join", "editable", "show_last", "display"];

const hiddenDisplay = (v) => v === "display.none" || v === "display.data_window" || v === "display.status_line";

Interp.prototype.plotIndex = function plotIndex(node, make) {
  let idx = this.plotSites.get(node);
  if (idx === undefined) {
    idx = this.out.plots.length;
    this.plotSites.set(node, idx);
    this.out.plots.push(make(idx));
  }
  return idx;
};

SF.plot = function plot(node, env) {
  const m = this.argNodes(node, PLOT_P);
  const val = m.series ? this.ev(m.series, env) : null;
  const idx = this.plotIndex(node, (i) => ({
    title: m.title ? str(this.ev(m.title, env)) : `Plot ${i + 1}`,
    width: m.linewidth ? this.num(m.linewidth, env) || 1 : 1,
    style: m.style ? String(this.ev(m.style, env)) : "plot.style_line",
    offset: m.offset ? this.num(m.offset, env) || 0 : 0,
    histbase: m.histbase ? this.num(m.histbase, env) || 0 : 0,
    hidden: hiddenDisplay(m.display ? this.ev(m.display, env) : null),
    data: new Array(this.n).fill(null),
    colors: null,
  }));
  const p = this.out.plots[idx];
  const bar = this.base();
  p.data[bar] = isNum(val) ? val : null;
  if (m.color) {
    const c = this.ev(m.color, env);
    if (typeof c === "string") {
      if (!p.colors) p.colors = new Array(this.n).fill(null);
      p.colors[bar] = c;
    }
  }
  return { __plot: idx };
};

SF.hline = function hline(node, env) {
  const m = this.argNodes(node, ["price", "title", "color", "linestyle", "linewidth", "editable", "display"]);
  const price = m.price ? this.num(m.price, env) : null;
  const idx = this.plotIndex(node, () => ({ hline: true, price: null, color: null, style: "hline.style_dashed", width: 1, title: "", data: [], colors: null }));
  const h = this.out.plots[idx];
  h.price = price;
  if (m.color) h.color = this.ev(m.color, env);
  if (m.linestyle) h.style = String(this.ev(m.linestyle, env));
  if (m.linewidth) h.width = this.num(m.linewidth, env) || 1;
  if (m.title) h.title = str(this.ev(m.title, env));
  return { __plot: idx };
};

SF.fill = function fill(node, env) {
  const m = this.argNodes(node, ["plot1", "plot2", "color", "title", "editable", "show_last", "fillgaps", "display"]);
  const a = m.plot1 ? this.ev(m.plot1, env) : null;
  const b = m.plot2 ? this.ev(m.plot2, env) : null;
  if (!a || !b || a.__plot === undefined || b.__plot === undefined) this.fail("fill: нужны результаты plot() или hline()", node);
  let idx = this.plotSites.get(node);
  if (idx === undefined) {
    idx = this.out.fills.length;
    this.plotSites.set(node, idx);
    this.out.fills.push({ a: a.__plot, b: b.__plot, colors: new Array(this.n).fill(null) });
  }
  const c = m.color ? this.ev(m.color, env) : null;
  this.out.fills[idx].colors[this.base()] = typeof c === "string" ? c : null;
  return null;
};

SF.bgcolor = function bgcolor(node, env) {
  const m = this.argNodes(node, ["color", "offset", "editable", "show_last", "title", "display"]);
  const c = m.color ? this.ev(m.color, env) : null;
  const off = m.offset ? this.num(m.offset, env) || 0 : 0;
  const bar = this.base() + off;
  if (typeof c === "string" && bar >= 0 && bar < this.n) this.out.bg[bar] = c;
  return null;
};

SF.barcolor = function barcolor(node, env) {
  const m = this.argNodes(node, ["color", "offset", "editable", "show_last", "title", "display"]);
  const c = m.color ? this.ev(m.color, env) : null;
  const off = m.offset ? this.num(m.offset, env) || 0 : 0;
  const bar = this.base() + off;
  if (typeof c === "string" && bar >= 0 && bar < this.n) this.out.barcolors.set(bar, c);
  return null;
};

const shapeSF = (isChar) => function shape(node, env) {
  const m = this.argNodes(node, isChar
    ? ["series", "title", "char", "location", "color", "offset", "text", "textcolor", "editable", "size", "show_last", "display"]
    : ["series", "title", "style", "location", "color", "offset", "text", "textcolor", "editable", "size", "show_last", "display"]);
  const v = m.series ? this.ev(m.series, env) : null;
  if (!truthy(v)) return null;
  const off = m.offset ? this.num(m.offset, env) || 0 : 0;
  const bar = this.base() + off;
  if (bar < 0 || bar >= this.n) return null;
  const d = this.baseD;
  const loc = m.location ? String(this.ev(m.location, env)) : "location.abovebar";
  this.out.shapes.push({
    bar,
    shape: isChar ? "shape.char" : m.style ? String(this.ev(m.style, env)) : "shape.xcross",
    loc,
    price: loc === "location.absolute" && isNum(v) ? v : null,
    color: m.color ? this.ev(m.color, env) : null,
    textcolor: m.textcolor ? this.ev(m.textcolor, env) : null,
    text: isChar && m.char ? str(this.ev(m.char, env)) : m.text ? str(this.ev(m.text, env)) : "",
    size: m.size ? String(this.ev(m.size, env)) : "size.small",
    hi: d.high[bar],
    lo: d.low[bar],
  });
  return null;
};
SF.plotshape = shapeSF(false);
SF.plotchar = shapeSF(true);

SF.plotarrow = function plotarrow(node, env) {
  const m = this.argNodes(node, ["series", "title", "colorup", "colordown", "offset", "minheight", "maxheight", "editable", "show_last", "display"]);
  const v = m.series ? this.num(m.series, env) : null;
  if (v === null || v === 0) return null;
  const bar = this.base();
  const d = this.baseD;
  const up = v > 0;
  this.out.shapes.push({
    bar, shape: up ? "shape.arrowup" : "shape.arrowdown", loc: up ? "location.belowbar" : "location.abovebar", price: null,
    color: (up ? (m.colorup ? this.ev(m.colorup, env) : null) : (m.colordown ? this.ev(m.colordown, env) : null)) || null,
    textcolor: null, text: "", size: "size.small", hi: d.high[bar], lo: d.low[bar],
  });
  return null;
};

defSF(["indicator", "strategy", "library"], function declaration(node) {
  if (node.name !== "indicator") this.fail(`не поддерживается: ${node.name}() — нужен индикатор`, node);
  return null;
});

// ───────── Обычные функции ─────────

const BI = {};
const defBI = (names, params, f) => {
  for (const n of Array.isArray(names) ? names : [names]) BI[n] = { p: params, f };
};

const needArray = (a, node, ctx) => {
  if (!Array.isArray(a.id)) ctx.fail("ожидался массив", node);
  return a.id;
};

// математика
defBI("na", ["x"], (a) => a.x === null || a.x === undefined || (typeof a.x === "number" && Number.isNaN(a.x)));
defBI("nz", ["x", "y"], (a) => (a.x === null || a.x === undefined || Number.isNaN(a.x) ? (a.y === undefined ? 0 : a.y) : a.x));
defBI("int", ["x"], (a) => (isNum(a.x) ? Math.trunc(a.x) : null));
defBI("float", ["x"], (a) => (isNum(a.x) ? a.x : null));
defBI("bool", ["x"], (a) => truthy(a.x));
defBI("math.abs", ["x"], (a) => (isNum(a.x) ? Math.abs(a.x) : null));
defBI("math.max", [], (a) => (a._.some((x) => !isNum(x)) ? null : Math.max(...a._)));
defBI("math.min", [], (a) => (a._.some((x) => !isNum(x)) ? null : Math.min(...a._)));
defBI("math.avg", [], (a) => (a._.some((x) => !isNum(x)) ? null : a._.reduce((x, y) => x + y, 0) / a._.length));
defBI("math.round", ["x", "precision"], (a) => {
  if (!isNum(a.x)) return null;
  if (isNum(a.precision)) { const k = 10 ** a.precision; return Math.round(a.x * k) / k; }
  return Math.round(a.x);
});
defBI("math.floor", ["x"], (a) => (isNum(a.x) ? Math.floor(a.x) : null));
defBI("math.ceil", ["x"], (a) => (isNum(a.x) ? Math.ceil(a.x) : null));
defBI("math.sqrt", ["x"], (a) => (isNum(a.x) && a.x >= 0 ? Math.sqrt(a.x) : null));
defBI("math.pow", ["base", "exp"], (a) => (isNum(a.base) && isNum(a.exp) ? a.base ** a.exp : null));
defBI("math.log", ["x"], (a) => (isNum(a.x) && a.x > 0 ? Math.log(a.x) : null));
defBI("math.log10", ["x"], (a) => (isNum(a.x) && a.x > 0 ? Math.log10(a.x) : null));
defBI("math.exp", ["x"], (a) => (isNum(a.x) ? Math.exp(a.x) : null));
defBI("math.sign", ["x"], (a) => (isNum(a.x) ? Math.sign(a.x) : null));
defBI("math.sin", ["x"], (a) => (isNum(a.x) ? Math.sin(a.x) : null));
defBI("math.cos", ["x"], (a) => (isNum(a.x) ? Math.cos(a.x) : null));
defBI("math.tan", ["x"], (a) => (isNum(a.x) ? Math.tan(a.x) : null));
defBI("math.atan", ["x"], (a) => (isNum(a.x) ? Math.atan(a.x) : null));
defBI("math.toradians", ["x"], (a) => (isNum(a.x) ? (a.x * Math.PI) / 180 : null));
defBI("math.todegrees", ["x"], (a) => (isNum(a.x) ? (a.x * 180) / Math.PI : null));
defBI("math.random", ["min", "max"], (a) => (isNum(a.min) ? a.min : 0) + Math.random() * ((isNum(a.max) ? a.max : 1) - (isNum(a.min) ? a.min : 0)));
defBI("math.round_to_mintick", ["x"], function roundTick(a) {
  const t = this.opts.mintick || 0.01;
  return isNum(a.x) ? Math.round(a.x / t) * t : null;
});

// строки
defBI("str.tostring", ["x", "format"], (a) => {
  if (!isNum(a.x)) return str(a.x);
  if (typeof a.format === "string") {
    const m = /\.(#+|0+)/.exec(a.format);
    return fmtNumber(a.x, m ? m[1].length : 0);
  }
  return fmtNumber(a.x);
});
defBI("str.tonumber", ["s"], (a) => {
  const v = Number(a.s);
  return Number.isFinite(v) ? v : null;
});
defBI("str.length", ["s"], (a) => String(a.s).length);
defBI("str.upper", ["s"], (a) => String(a.s).toUpperCase());
defBI("str.lower", ["s"], (a) => String(a.s).toLowerCase());
defBI("str.contains", ["s", "sub"], (a) => String(a.s).includes(String(a.sub)));
defBI("str.startswith", ["s", "sub"], (a) => String(a.s).startsWith(String(a.sub)));
defBI("str.endswith", ["s", "sub"], (a) => String(a.s).endsWith(String(a.sub)));
defBI("str.substring", ["s", "from", "to"], (a) => String(a.s).substring(a.from, a.to === undefined ? undefined : a.to));
defBI("str.replace_all", ["s", "target", "repl"], (a) => String(a.s).split(String(a.target)).join(String(a.repl)));
defBI("str.trim", ["s"], (a) => String(a.s).trim());
defBI("str.format", ["fmt"], (a) => String(a.fmt).replace(/\{(\d+)(?:,[^}]*)?\}/g, (_, i) => str(a._[Number(i) + 1])));

// цвета
defBI("color.new", ["color", "transp"], (a) => withTransparency(a.color, a.transp));
defBI("color.rgb", ["red", "green", "blue", "transp"], (a) => rgb(a.red, a.green, a.blue, a.transp));
defBI("color.r", ["c"], (a) => (parseColor(a.c) || [null])[0]);
defBI("color.g", ["c"], (a) => (parseColor(a.c) || [0, null])[1]);
defBI("color.b", ["c"], (a) => (parseColor(a.c) || [0, 0, null])[2]);
defBI("color.t", ["c"], (a) => { const c = parseColor(a.c); return c ? (1 - c[3]) * 100 : null; });

// тревоги и журнал: на телефоне без сервера не работают, вызовы просто пропускаются
defBI(["alert", "alertcondition", "log.info", "log.warning", "log.error"], [], () => null);
defBI("runtime.error", ["message"], function runtimeError(a, node) { return this.fail(`ошибка скрипта: ${a.message}`, node); });

// время
defBI("timeframe.in_seconds", ["tf"], function inSeconds(a) {
  const code = timeframeCode(String(a.tf === undefined ? this.opts.intervalCode : a.tf));
  return INTERVAL_SECONDS[code === "" ? this.opts.intervalCode : code] || null;
});
defBI("timeframe.change", ["tf"], function tfChange(a) {
  const code = timeframeCode(String(a.tf));
  const t = this.d.time;
  const b = this.cur - this.off;
  if (b <= 0 || b >= this.n) return b === 0;
  const period = (s) => {
    if (code === "W") return Math.floor((s - 4 * 86400) / 604800);
    if (code === "M") { const d = new Date(s * 1000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); }
    return Math.floor(s / (INTERVAL_SECONDS[code] || 60));
  };
  return period(t[b]) !== period(t[b - 1]);
});

// массивы
const arrNew = (a) => {
  const size = isNum(a.size) ? Math.max(0, Math.floor(a.size)) : 0;
  return new Array(size).fill(a.initial === undefined ? null : a.initial);
};
defBI(["array.new", "array.new_float", "array.new_int", "array.new_bool", "array.new_string", "array.new_color", "array.new_box", "array.new_line", "array.new_label"], ["size", "initial"], arrNew);
defBI("array.from", [], (a) => [...a._]);
const arrayIndex = (ctx, arr, a, node, what) => {
  let i = a.index;
  if (!isNum(i)) ctx.fail(`${what}: индекс не число`, node);
  if (i < 0) i += arr.length;
  if (i < 0 || i >= arr.length) ctx.fail(`индекс ${a.index} вне массива (размер ${arr.length})`, node);
  return i;
};
defBI("array.size", ["id"], function f(a, node) { return needArray(a, node, this).length; });
defBI("array.push", ["id", "value"], function f(a, node) { needArray(a, node, this).push(a.value === undefined ? null : a.value); return null; });
defBI("array.unshift", ["id", "value"], function f(a, node) { needArray(a, node, this).unshift(a.value); return null; });
defBI("array.pop", ["id"], function f(a, node) { const x = needArray(a, node, this).pop(); return x === undefined ? null : x; });
defBI("array.shift", ["id"], function f(a, node) { const x = needArray(a, node, this).shift(); return x === undefined ? null : x; });
defBI("array.get", ["id", "index"], function f(a, node) {
  const arr = needArray(a, node, this);
  return arr[arrayIndex(this, arr, a, node, "array.get")];
});
defBI("array.set", ["id", "index", "value"], function f(a, node) {
  const arr = needArray(a, node, this);
  arr[arrayIndex(this, arr, a, node, "array.set")] = a.value === undefined ? null : a.value;
  return null;
});
defBI("array.remove", ["id", "index"], function f(a, node) {
  const arr = needArray(a, node, this);
  return arr.splice(arrayIndex(this, arr, a, node, "array.remove"), 1)[0];
});
defBI("array.insert", ["id", "index", "value"], function f(a, node) { needArray(a, node, this).splice(a.index, 0, a.value); return null; });
defBI("array.clear", ["id"], function f(a, node) { needArray(a, node, this).length = 0; return null; });
defBI("array.first", ["id"], function f(a, node) { const x = needArray(a, node, this)[0]; return x === undefined ? null : x; });
defBI("array.last", ["id"], function f(a, node) { const arr = needArray(a, node, this); return arr.length ? arr[arr.length - 1] : null; });
defBI("array.includes", ["id", "value"], function f(a, node) { return needArray(a, node, this).includes(a.value); });
defBI("array.indexof", ["id", "value"], function f(a, node) { return needArray(a, node, this).indexOf(a.value); });
defBI("array.copy", ["id"], function f(a, node) { return [...needArray(a, node, this)]; });
defBI("array.reverse", ["id"], function f(a, node) { needArray(a, node, this).reverse(); return null; });
defBI("array.slice", ["id", "from", "to"], function f(a, node) { return needArray(a, node, this).slice(a.from, a.to); });
defBI("array.concat", ["id", "other"], function f(a, node) { needArray(a, node, this).push(...a.other); return a.id; });
defBI("array.sum", ["id"], function f(a, node) { return needArray(a, node, this).reduce((x, y) => x + (isNum(y) ? y : 0), 0); });
defBI("array.avg", ["id"], function f(a, node) { const arr = needArray(a, node, this); return arr.length ? arr.reduce((x, y) => x + y, 0) / arr.length : null; });
defBI("array.max", ["id"], function f(a, node) { const arr = needArray(a, node, this).filter(isNum); return arr.length ? Math.max(...arr) : null; });
defBI("array.min", ["id"], function f(a, node) { const arr = needArray(a, node, this).filter(isNum); return arr.length ? Math.min(...arr) : null; });
defBI("array.sort", ["id", "order"], function f(a, node) {
  const arr = needArray(a, node, this);
  arr.sort((x, y) => x - y);
  if (a.order === "order.descending") arr.reverse();
  return null;
});
defBI("array.join", ["id", "sep"], function f(a, node) { return needArray(a, node, this).map(str).join(a.sep === undefined ? "," : a.sep); });

// ───────── Коробки, линии, подписи ─────────

const BLUE = NAMED.blue;
const BOX_P = ["left", "top", "right", "bottom", "border_color", "border_width", "border_style", "extend", "xloc", "bgcolor", "text", "text_size", "text_color", "text_halign", "text_valign", "text_wrap", "text_font_family", "force_overlay"];
const LINE_P = ["x1", "y1", "x2", "y2", "xloc", "extend", "color", "style", "width", "force_overlay"];
const LABEL_P = ["x", "y", "text", "xloc", "yloc", "color", "style", "textcolor", "size", "textalign", "tooltip", "text_font_family", "force_overlay"];

function register(ctx, kind, obj) {
  const list = ctx.live[kind];
  list.push(obj);
  const max = kind === "box" ? ctx.info.maxBoxes : kind === "line" ? ctx.info.maxLines : ctx.info.maxLabels;
  while (list.length > max) list.shift().deleted = true;
  return obj;
}

defBI("box.new", BOX_P, function boxNew(a) {
  return register(this, "box", {
    kind: "box",
    left: a.left, top: a.top, right: a.right, bottom: a.bottom,
    border_color: a.border_color === undefined ? BLUE : a.border_color,
    border_width: isNum(a.border_width) ? a.border_width : 1,
    border_style: a.border_style || "line.style_solid",
    extend: a.extend || "extend.none",
    xloc: a.xloc || "xloc.bar_index",
    bgcolor: a.bgcolor === undefined ? withTransparency(BLUE, 80) : a.bgcolor,
    text: a.text === undefined ? "" : String(a.text),
    text_color: a.text_color || null,
    deleted: false,
  });
});
defBI("line.new", LINE_P, function lineNew(a) {
  return register(this, "line", {
    kind: "line",
    x1: a.x1, y1: a.y1, x2: a.x2, y2: a.y2,
    xloc: a.xloc || "xloc.bar_index",
    extend: a.extend || "extend.none",
    color: a.color === undefined ? BLUE : a.color,
    style: a.style || "line.style_solid",
    width: isNum(a.width) ? a.width : 1,
    deleted: false,
  });
});
defBI("label.new", LABEL_P, function labelNew(a) {
  return register(this, "label", {
    kind: "label",
    x: a.x, y: a.y, text: a.text === undefined ? "" : String(a.text),
    xloc: a.xloc || "xloc.bar_index",
    yloc: a.yloc || "yloc.price",
    color: a.color === undefined ? BLUE : a.color,
    style: a.style || "label.style_label_down",
    textcolor: a.textcolor === undefined ? "rgba(255,255,255,1)" : a.textcolor,
    size: a.size || "size.normal",
    deleted: false,
  });
});

for (const kind of ["box", "line", "label"]) {
  defBI(`${kind}.delete`, ["id"], function del(a) {
    const o = a.id;
    if (!o || o.deleted) return null;
    o.deleted = true;
    const list = this.live[o.kind];
    const i = list.indexOf(o);
    if (i >= 0) list.splice(i, 1);
    return null;
  });
}
const setter = (fn, field, alias) => defBI(fn, ["id", alias], (a) => { if (a.id) a.id[field] = a[alias]; return null; });
setter("box.set_left", "left", "left"); setter("box.set_top", "top", "top");
setter("box.set_right", "right", "right"); setter("box.set_bottom", "bottom", "bottom");
setter("box.set_bgcolor", "bgcolor", "color"); setter("box.set_border_color", "border_color", "color");
setter("box.set_border_width", "border_width", "width"); setter("box.set_extend", "extend", "extend");
setter("box.set_text", "text", "text"); setter("box.set_text_color", "text_color", "color");
defBI("box.set_lefttop", ["id", "left", "top"], (a) => { a.id.left = a.left; a.id.top = a.top; return null; });
defBI("box.set_rightbottom", ["id", "right", "bottom"], (a) => { a.id.right = a.right; a.id.bottom = a.bottom; return null; });
for (const f of ["left", "top", "right", "bottom"]) defBI(`box.get_${f}`, ["id"], (a) => (a.id ? a.id[f] : null));

setter("line.set_x1", "x1", "x"); setter("line.set_y1", "y1", "y");
setter("line.set_x2", "x2", "x"); setter("line.set_y2", "y2", "y");
setter("line.set_color", "color", "color"); setter("line.set_width", "width", "width");
setter("line.set_style", "style", "style"); setter("line.set_extend", "extend", "extend");
defBI("line.set_xy1", ["id", "x", "y"], (a) => { a.id.x1 = a.x; a.id.y1 = a.y; return null; });
defBI("line.set_xy2", ["id", "x", "y"], (a) => { a.id.x2 = a.x; a.id.y2 = a.y; return null; });
for (const f of ["x1", "y1", "x2", "y2"]) defBI(`line.get_${f}`, ["id"], (a) => (a.id ? a.id[f] : null));
defBI("line.get_price", ["id", "x"], (a) => {
  const l = a.id;
  if (!l || l.x2 === l.x1) return null;
  return l.y1 + ((l.y2 - l.y1) / (l.x2 - l.x1)) * (a.x - l.x1);
});

setter("label.set_x", "x", "x"); setter("label.set_y", "y", "y");
setter("label.set_text", "text", "text"); setter("label.set_color", "color", "color");
setter("label.set_textcolor", "textcolor", "color"); setter("label.set_style", "style", "style");
setter("label.set_size", "size", "size");
defBI("label.set_xy", ["id", "x", "y"], (a) => { a.id.x = a.x; a.id.y = a.y; return null; });
for (const f of ["x", "y", "text"]) defBI(`label.get_${f}`, ["id"], (a) => (a.id ? a.id[f] : null));

// ───────── Компиляция: параметры индикатора и список настроек ─────────

function walk(root, visit) {
  const go = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { n.forEach(go); return; }
    if (n.t) visit(n);
    for (const k of Object.keys(n)) {
      if (k === "store" || k === "_sites" || k === "inputDef") continue;
      const v = n[k];
      if (v && typeof v === "object") go(v);
    }
  };
  go(root);
}

/** Разбирает скрипт: заголовок, настройки (input.*), нужные таймфреймы. Бросает PineError при ошибке разбора. */
export function compile(source) {
  const program = parse(source);
  const scan = new Interp(program, { time: [], open: [], high: [], low: [], close: [], volume: [] }, {});
  const info = scan.info;
  const inputs = [];
  const timeframes = new Set();
  const warnings = [];
  const used = new Map();
  let hasIndicator = false;

  walk(program.body, (n) => {
    if (n.t !== "call") return;
    if (n.name === "indicator") {
      hasIndicator = true;
      const m = scan.argNodes(n, ["title", "shorttitle", "overlay", "format", "precision", "scale", "max_bars_back", "timeframe", "timeframe_gaps", "explicit_plot_zorder", "max_lines_count", "max_labels_count", "max_boxes_count"]);
      const env = scan.root;
      if (m.title) info.title = str(scan.ev(m.title, env));
      info.shortTitle = m.shorttitle ? str(scan.ev(m.shorttitle, env)) : info.title;
      info.overlay = m.overlay ? truthy(scan.ev(m.overlay, env)) : false;
      if (m.max_boxes_count) info.maxBoxes = Math.min(500, scan.num(m.max_boxes_count, env) || 50);
      if (m.max_lines_count) info.maxLines = Math.min(500, scan.num(m.max_lines_count, env) || 50);
      if (m.max_labels_count) info.maxLabels = Math.min(500, scan.num(m.max_labels_count, env) || 50);
    } else if (n.name === "strategy" || n.name === "library") {
      throw new PineError(`не поддерживается: ${n.name}() — нужен индикатор (indicator)`, n.line);
    } else if (INPUT_PARAMS[n.name]) {
      const m = scan.argNodes(n, INPUT_PARAMS[n.name]);
      if (!m.defval) throw new PineError("input без значения по умолчанию", n.line);
      const sourceLike = m.defval.t === "id" && SOURCES.includes(m.defval.name);
      let def;
      if (n.name === "input.source" || (n.name === "input" && sourceLike)) {
        def = m.defval.t === "id" && SOURCES.includes(m.defval.name) ? m.defval.name : "close";
      } else {
        def = scan.ev(m.defval, scan.root);
      }
      const kind = n.name === "input" && sourceLike ? "source" : kindOfInput(n.name, def);
      const title = m.title ? str(scan.ev(m.title, scan.root)) : "";
      let key = title || `input_${inputs.length + 1}`;
      const seen = used.get(key) || 0;
      used.set(key, seen + 1);
      if (seen) key = `${key} #${seen + 1}`;
      const options = m.options ? scan.ev(m.options, scan.root) : null;
      const defn = {
        key, kind, title: title || key, def,
        min: m.minval ? scan.num(m.minval, scan.root) : null,
        max: m.maxval ? scan.num(m.maxval, scan.root) : null,
        step: m.step ? scan.num(m.step, scan.root) : null,
        options: Array.isArray(options) ? options.map(String) : null,
        group: m.group ? str(scan.ev(m.group, scan.root)) : "",
        tooltip: m.tooltip ? str(scan.ev(m.tooltip, scan.root)) : "",
      };
      n.inputDef = defn;
      inputs.push(defn);
    } else if (n.name === "request.security") {
      const m = scan.argNodes(n, ["symbol", "timeframe", "expression"]);
      if (m.timeframe && m.timeframe.t === "str") {
        const code = timeframeCode(m.timeframe.v);
        if (code === null) warnings.push(`не поддерживается: таймфрейм «${m.timeframe.v}»`);
        else if (code !== "") timeframes.add(code);
      } else if (m.timeframe && !(m.timeframe.t === "id" && m.timeframe.name === "timeframe.period")) {
        warnings.push("не поддерживается: таймфрейм в request.security должен быть строкой");
      }
    }
  });
  if (!hasIndicator) warnings.push("в скрипте нет indicator(…)");
  return { program, info: { ...info }, inputs, timeframes: [...timeframes], warnings };
}

/** Выполняет скрипт. bars — свечи по возрастанию времени. */
export function execute(compiled, bars, opts = {}) {
  const data = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  for (const b of bars) {
    data.time.push(b.time); data.open.push(b.open); data.high.push(b.high); data.low.push(b.low); data.close.push(b.close); data.volume.push(b.volume);
  }
  const it = new Interp(compiled.program, data, opts);
  Object.assign(it.info, compiled.info);
  return it.run();
}

export { rgbaString };
