// Разбор Pine Script (v5/v6): текст → дерево. Отступы превращаются в блоки.
// Всё, чего движок не умеет, сообщается понятной ошибкой «не поддерживается: …», а не молчаливо игнорируется.

export class PineError extends Error {
  constructor(message, line) {
    super(line ? `строка ${line}: ${message}` : message);
    this.pine = true;
    this.line = line || 0;
    this.plain = message;
  }
}

const OPS = ["=>", ":=", "==", "!=", "<=", ">=", "+=", "-=", "*=", "/=", "%=", "+", "-", "*", "/", "%", "<", ">", "=", "?", ":", ",", ".", "(", ")", "[", "]", "{", "}"];
const CONTINUE_OPS = new Set(["+", "-", "*", "/", "%", "==", "!=", "<", ">", "<=", ">=", "?", ":", ",", "=", "+=", "-=", "*=", "/=", "%=", ":=", ".", "(", "["]);
const CONTINUE_WORDS = new Set(["and", "or", "not"]);

export function lex(src) {
  const toks = [];
  const stack = [0];
  let i = 0;
  let line = 1;
  let depth = 0;
  let lineStart = true;
  let skipIndent = false;
  const n = src.length;
  const push = (t, v) => toks.push({ t, v, line });
  const lastSignificant = () => toks[toks.length - 1];

  while (i < n) {
    if (lineStart) {
      let col = 0;
      let j = i;
      while (j < n && (src[j] === " " || src[j] === "\t")) {
        col += src[j] === "\t" ? 4 : 1;
        j += 1;
      }
      if (j >= n) { i = j; break; }
      if (src[j] === "\r") { i = j + 1; continue; }
      if (src[j] === "\n") { i = j + 1; line += 1; continue; }
      if (src[j] === "/" && src[j + 1] === "/") {
        while (j < n && src[j] !== "\n") j += 1;
        i = j;
        continue;
      }
      i = j;
      lineStart = false;
      if (skipIndent) {
        skipIndent = false;
      } else if (col > stack[stack.length - 1]) {
        stack.push(col);
        push("indent");
      } else {
        while (col < stack[stack.length - 1]) {
          stack.pop();
          push("dedent");
        }
      }
    }
    const c = src[i];
    if (c === "\r") { i += 1; continue; }
    if (c === "\n") {
      i += 1;
      line += 1;
      if (depth > 0) continue;
      const last = lastSignificant();
      if (!last || last.t === "nl" || last.t === "indent" || last.t === "dedent") { lineStart = true; continue; }
      const continues = (last.t === "op" && CONTINUE_OPS.has(last.v)) || (last.t === "id" && CONTINUE_WORDS.has(last.v));
      if (continues) { skipIndent = true; lineStart = true; continue; }
      push("nl");
      lineStart = true;
      continue;
    }
    if (c === " " || c === "\t") { i += 1; continue; }
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let out = "";
      while (j < n && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < n) {
          const e = src[j + 1];
          out += e === "n" ? "\n" : e === "t" ? "\t" : e;
          j += 2;
        } else {
          if (src[j] === "\n") throw new PineError("строка не закрыта кавычкой", line);
          out += src[j];
          j += 1;
        }
      }
      if (j >= n) throw new PineError("строка не закрыта кавычкой", line);
      push("str", out);
      i = j + 1;
      continue;
    }
    if (c === "#") {
      const m = /^#([0-9a-fA-F]{8}|[0-9a-fA-F]{6})\b/.exec(src.slice(i, i + 10));
      if (!m) throw new PineError("неверная запись цвета", line);
      push("col", "#" + m[1]);
      i += m[0].length;
      continue;
    }
    const num = /^(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(src.slice(i, i + 40));
    if (num && (c >= "0" && c <= "9" || c === ".")) {
      push("num", Number(num[1]));
      i += num[1].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(src[j])) j += 1;
      push("id", src.slice(i, j));
      i = j;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new PineError(`непонятный символ «${c}»`, line);
    if (op === "(" || op === "[" || op === "{") depth += 1;
    if (op === ")" || op === "]" || op === "}") depth = Math.max(0, depth - 1);
    push("op", op);
    i += op.length;
  }
  const last = lastSignificant();
  if (last && last.t !== "nl" && last.t !== "dedent") push("nl");
  while (stack.length > 1) {
    stack.pop();
    push("dedent");
  }
  push("eof");
  return toks;
}

const TYPE_WORDS = new Set(["int", "float", "bool", "string", "color", "line", "box", "label", "table", "linefill", "polyline", "chart.point", "array", "matrix", "map", "series", "simple", "const", "input"]);
const GENERIC_TYPES = new Set(["array", "matrix", "map"]);
const ASSIGN_OPS = new Set([":=", "+=", "-=", "*=", "/=", "%="]);
const NAMESPACES_NEW = new Set(["array.new", "matrix.new", "map.new"]);

class Parser {
  constructor(toks) {
    this.toks = toks;
    this.p = 0;
  }

  peek(k = 0) { return this.toks[Math.min(this.p + k, this.toks.length - 1)]; }
  next() { return this.toks[this.p++]; }
  isOp(v, k = 0) { const t = this.peek(k); return t.t === "op" && t.v === v; }
  isId(v, k = 0) { const t = this.peek(k); return t.t === "id" && t.v === v; }
  fail(message, tok = this.peek()) { throw new PineError(message, tok.line); }
  expectOp(v) {
    if (!this.isOp(v)) this.fail(`ожидалось «${v}»`);
    return this.next();
  }
  skipNl() { while (this.peek().t === "nl") this.p += 1; }

  program() {
    const body = [];
    this.skipNl();
    while (this.peek().t !== "eof") {
      if (this.peek().t === "indent") this.fail("лишний отступ");
      body.push(this.statement());
      this.skipNl();
    }
    return body;
  }

  block() {
    this.skipNl();
    if (this.peek().t !== "indent") this.fail("ожидался блок с отступом");
    this.next();
    const body = [];
    this.skipNl();
    while (this.peek().t !== "dedent" && this.peek().t !== "eof") {
      body.push(this.statement());
      this.skipNl();
    }
    if (this.peek().t === "dedent") this.next();
    return body;
  }

  /** Тело после «=>», «if …» и т.п.: блок с отступом либо одно выражение в той же строке. */
  bodyAfter() {
    if (this.peek().t === "nl") return this.block();
    return [this.statement()];
  }

  endStatement() {
    const t = this.peek();
    if (t.t === "nl") { this.next(); return; }
    if (t.t === "dedent" || t.t === "eof") return;
    this.fail(`неожиданно «${t.v === undefined ? t.t : t.v}»`);
  }

  matchingClose(from) {
    let depth = 0;
    for (let k = from; k < this.toks.length; k += 1) {
      const t = this.toks[k];
      if (t.t === "op" && (t.v === "(" || t.v === "[")) depth += 1;
      if (t.t === "op" && (t.v === ")" || t.v === "]")) {
        depth -= 1;
        if (depth === 0) return k;
      }
      if (t.t === "eof") break;
    }
    return -1;
  }

  skipGeneric() {
    // «<float>», «<map<string, int>>»
    let depth = 0;
    do {
      const t = this.next();
      if (t.t === "op" && t.v === "<") depth += 1;
      else if (t.t === "op" && t.v === ">") depth -= 1;
      else if (t.t === "eof" || t.t === "nl") this.fail("не закрыто <…>");
    } while (depth > 0);
  }

  statement() {
    const t = this.peek();
    const line = t.line;
    if (t.t === "id") {
      switch (t.v) {
        case "if": return this.ifStatement();
        case "for": return this.forStatement();
        case "while": return this.whileStatement();
        case "switch": return this.switchStatement();
        case "break": this.next(); this.endStatement(); return { t: "break", line };
        case "continue": this.next(); this.endStatement(); return { t: "continue", line };
        case "import": this.fail("не поддерживается: import (библиотеки)");
        // eslint-disable-next-line no-fallthrough
        case "export": case "method": this.fail(`не поддерживается: ${t.v}`);
        // eslint-disable-next-line no-fallthrough
        case "type": if (this.peek(1).t === "id" && this.peek(2).t === "nl") this.fail("не поддерживается: type (пользовательские типы)"); break;
        case "enum": if (this.peek(1).t === "id") this.fail("не поддерживается: enum"); break;
        default: break;
      }
    }
    const decl = this.tryDeclaration();
    if (decl) return decl;
    const fn = this.tryFunction();
    if (fn) return fn;
    const e = this.expression();
    const at = this.peek();
    if (at.t === "op" && ASSIGN_OPS.has(at.v)) {
      this.next();
      const value = this.expression();
      this.endStatement();
      if (e.t !== "id" && e.t !== "idx") this.fail("слева от присваивания должна быть переменная", at);
      return { t: "asg", target: e, op: at.v, e: value, line };
    }
    this.endStatement();
    return { t: "expr", e, line };
  }

  tryDeclaration() {
    const start = this.p;
    const line = this.peek().line;
    let isVar = false;
    if (this.isId("var") || this.isId("varip")) { isVar = true; this.next(); }
    // [a, b] = ...
    if (this.isOp("[")) {
      const close = this.matchingClose(this.p);
      const after = close > 0 ? this.toks[close + 1] : null;
      if (after && after.t === "op" && after.v === "=") {
        this.next();
        const names = [];
        while (!this.isOp("]")) {
          if (this.peek().t !== "id") this.fail("в [..] ожидались имена");
          names.push(this.next().v);
          if (this.isOp(",")) this.next();
        }
        this.next();
        this.next();
        const init = this.expression();
        this.endStatement();
        return { t: "decl", names, init, isVar, line };
      }
      this.p = start;
      return null;
    }
    let sawType = false;
    while (this.peek().t === "id" && TYPE_WORDS.has(this.peek().v) && !this.isOp(".", 1) && !this.isOp("(", 1)) {
      sawType = true;
      const word = this.next().v;
      if (GENERIC_TYPES.has(word) && this.isOp("<")) this.skipGeneric();
      if (this.isOp("[") && this.isOp("]", 1)) { this.next(); this.next(); }
    }
    const nameTok = this.peek();
    if (nameTok.t === "id" && this.isOp("=", 1) && !this.isOp("==", 1)) {
      this.next();
      this.next();
      const init = this.expression();
      this.endStatement();
      return { t: "decl", name: nameTok.v, init, isVar, line };
    }
    if (isVar || sawType) this.fail("не удалось разобрать объявление переменной");
    this.p = start;
    return null;
  }

  tryFunction() {
    const t = this.peek();
    if (t.t !== "id" || !this.isOp("(", 1)) return null;
    const close = this.matchingClose(this.p + 1);
    if (close < 0) return null;
    const after = this.toks[close + 1];
    if (!(after && after.t === "op" && after.v === "=>")) return null;
    const line = t.line;
    this.next();
    this.next();
    const params = [];
    while (!this.isOp(")")) {
      while (this.peek().t === "id" && TYPE_WORDS.has(this.peek().v) && this.peek(1).t === "id") {
        const word = this.next().v;
        if (GENERIC_TYPES.has(word) && this.isOp("<")) this.skipGeneric();
      }
      if (this.peek().t === "id" && GENERIC_TYPES.has(this.peek().v) && this.isOp("<", 1)) {
        this.next();
        this.skipGeneric();
      }
      const nameTok = this.next();
      if (nameTok.t !== "id") this.fail("в параметрах ожидалось имя", nameTok);
      let def = null;
      if (this.isOp("=")) {
        this.next();
        def = this.expression();
      }
      params.push({ name: nameTok.v, def });
      if (this.isOp(",")) this.next();
    }
    this.next();
    this.next(); // =>
    const body = this.bodyAfter();
    return { t: "fn", name: t.v, params, body, line };
  }

  ifStatement() {
    const line = this.next().line;
    const cond = this.expression();
    const body = this.block();
    let orelse = null;
    this.skipNl();
    if (this.isId("else")) {
      this.next();
      if (this.isId("if")) orelse = [this.ifStatement()];
      else orelse = this.block();
    }
    return { t: "if", cond, body, orelse, line };
  }

  forStatement() {
    const line = this.next().line;
    if (this.isOp("[")) {
      this.next();
      const names = [];
      while (!this.isOp("]")) {
        names.push(this.next().v);
        if (this.isOp(",")) this.next();
      }
      this.next();
      if (!this.isId("in")) this.fail("ожидалось in");
      this.next();
      const arr = this.expression();
      return { t: "forin", names, arr, body: this.block(), line };
    }
    const name = this.next();
    if (name.t !== "id") this.fail("в for ожидалось имя", name);
    if (this.isId("in")) {
      this.next();
      const arr = this.expression();
      return { t: "forin", names: [name.v], arr, body: this.block(), line };
    }
    this.expectOp("=");
    const from = this.expression();
    if (!this.isId("to")) this.fail("ожидалось to");
    this.next();
    const to = this.expression();
    let by = null;
    if (this.isId("by")) {
      this.next();
      by = this.expression();
    }
    return { t: "for", name: name.v, from, to, by, body: this.block(), line };
  }

  whileStatement() {
    const line = this.next().line;
    const cond = this.expression();
    return { t: "while", cond, body: this.block(), line };
  }

  switchStatement() {
    const line = this.next().line;
    let subject = null;
    if (this.peek().t !== "nl") subject = this.expression();
    this.skipNl();
    if (this.peek().t !== "indent") this.fail("ожидался блок switch");
    this.next();
    const cases = [];
    this.skipNl();
    while (this.peek().t !== "dedent" && this.peek().t !== "eof") {
      let cond = null;
      if (!this.isOp("=>")) cond = this.expression();
      this.expectOp("=>");
      cases.push({ cond, body: this.bodyAfter() });
      this.skipNl();
    }
    if (this.peek().t === "dedent") this.next();
    return { t: "switch", subject, cases, line };
  }

  // MARK: Выражения

  expression() { return this.ternary(); }

  ternary() {
    const c = this.orExpr();
    if (this.isOp("?")) {
      const line = this.next().line;
      const a = this.ternary();
      this.expectOp(":");
      const b = this.ternary();
      return { t: "tern", c, a, b, line };
    }
    return c;
  }

  orExpr() {
    let l = this.andExpr();
    while (this.isId("or")) {
      const line = this.next().line;
      l = { t: "bin", op: "or", l, r: this.andExpr(), line };
    }
    return l;
  }

  andExpr() {
    let l = this.eqExpr();
    while (this.isId("and")) {
      const line = this.next().line;
      l = { t: "bin", op: "and", l, r: this.eqExpr(), line };
    }
    return l;
  }

  eqExpr() {
    let l = this.cmpExpr();
    while (this.isOp("==") || this.isOp("!=")) {
      const o = this.next();
      l = { t: "bin", op: o.v, l, r: this.cmpExpr(), line: o.line };
    }
    return l;
  }

  cmpExpr() {
    let l = this.addExpr();
    while (this.isOp("<") || this.isOp(">") || this.isOp("<=") || this.isOp(">=")) {
      const o = this.next();
      l = { t: "bin", op: o.v, l, r: this.addExpr(), line: o.line };
    }
    return l;
  }

  addExpr() {
    let l = this.mulExpr();
    while (this.isOp("+") || this.isOp("-")) {
      const o = this.next();
      l = { t: "bin", op: o.v, l, r: this.mulExpr(), line: o.line };
    }
    return l;
  }

  mulExpr() {
    let l = this.unary();
    while (this.isOp("*") || this.isOp("/") || this.isOp("%")) {
      const o = this.next();
      l = { t: "bin", op: o.v, l, r: this.unary(), line: o.line };
    }
    return l;
  }

  unary() {
    if (this.isOp("-") || this.isOp("+")) {
      const o = this.next();
      const e = this.unary();
      if (o.v === "-" && e.t === "num") return { t: "num", v: -e.v };
      return { t: "un", op: o.v, e, line: o.line };
    }
    if (this.isId("not")) {
      const o = this.next();
      return { t: "un", op: "not", e: this.unary(), line: o.line };
    }
    return this.postfix();
  }

  postfix() {
    let e = this.primary();
    for (;;) {
      if (this.isOp("(") && (e.t === "id")) {
        const line = this.next().line;
        const args = [];
        while (!this.isOp(")")) {
          let name = null;
          if (this.peek().t === "id" && this.isOp("=", 1)) {
            name = this.next().v;
            this.next();
          }
          args.push({ name, e: this.expression() });
          if (this.isOp(",")) this.next();
          else if (!this.isOp(")")) this.fail("в вызове ожидалось «,» или «)»");
        }
        this.next();
        e = { t: "call", name: e.name, args, line };
      } else if (this.isOp("[") && e.t !== "tuple") {
        const line = this.next().line;
        const idx = this.expression();
        this.expectOp("]");
        e = { t: "idx", obj: e, idx, line };
      } else if (this.isOp(".") && e.t === "id" && this.peek(1).t === "id") {
        this.next();
        e = { t: "id", name: `${e.name}.${this.next().v}`, line: e.line };
        if (NAMESPACES_NEW.has(e.name) && this.isOp("<")) this.skipGeneric();
      } else if (this.isOp(".") && (e.t === "call" || e.t === "idx")) {
        this.fail("не поддерживается: обращение к полю результата");
      } else {
        return e;
      }
    }
  }

  primary() {
    const t = this.next();
    switch (t.t) {
      case "num": return { t: "num", v: t.v };
      case "str": return { t: "str", v: t.v };
      case "col": return { t: "col", v: t.v, line: t.line };
      case "id":
        if (t.v === "true") return { t: "bool", v: true };
        if (t.v === "false") return { t: "bool", v: false };
        if (t.v === "if") { this.p -= 1; return this.ifStatement(); }
        if (t.v === "for") { this.p -= 1; return this.forStatement(); }
        if (t.v === "while") { this.p -= 1; return this.whileStatement(); }
        if (t.v === "switch") { this.p -= 1; return this.switchStatement(); }
        return { t: "id", name: t.v, line: t.line };
      case "op":
        if (t.v === "(") {
          const e = this.expression();
          this.expectOp(")");
          return e;
        }
        if (t.v === "[") {
          const items = [];
          while (!this.isOp("]")) {
            items.push(this.expression());
            if (this.isOp(",")) this.next();
          }
          this.next();
          return { t: "tuple", items, line: t.line };
        }
        break;
      default: break;
    }
    this.p -= 1;
    return this.fail(`неожиданно «${t.v === undefined ? t.t : t.v}»`, t);
  }
}

export function parse(source) {
  const toks = lex(String(source).replace(/^\uFEFF/, ""));
  const body = new Parser(toks).program();
  let version = 0;
  const m = /\/\/\s*@version\s*=\s*(\d+)/.exec(source);
  if (m) version = Number(m[1]);
  return { body, version };
}
