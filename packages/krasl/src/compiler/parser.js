// Krasl parser: tokens -> AST.
import { Lexer, KraslSyntaxError } from './lexer.js';
import { LANG_ALIASES } from './foreign.js';

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '//=', '??=']);
// operators that may begin a continuation line (they can never start a statement)
const CONT_OPS = new Set(['.', '?.', '|>', '&&', '||', '??', '=>']);
const CONT_KW = new Set(['and', 'or']);

const BINARY_PREC = {
  '??': 3,
  'or': 4, '||': 4,
  'and': 5, '&&': 5,
  // 6: prefix `not`
  '==': 7, '!=': 7, '===': 7, '!==': 7, '<': 7, '>': 7, '<=': 7, '>=': 7, 'is': 7, 'in': 7, 'not in': 7, 'is not': 7,
  '|': 8, '^': 9, '&': 10,
  '..': 11, '..=': 11,
  '+': 12, '-': 12,
  '*': 13, '/': 13, '//': 13, '%': 13,
  '**': 15,
};

export function parse(src, file) {
  return new Parser(src, file).parseProgram();
}

export class Parser {
  constructor(src, file, opts = {}) {
    this.file = file;
    this.lx = new Lexer(src, file);
    this.src = this.lx.src;
    this.parenStack = [false];
    this.posOffset = opts.posOffset || 0;
    this.tok = this.lx.next();
  }

  // ---------- token helpers ----------
  get inParens() { return this.parenStack[this.parenStack.length - 1]; }
  error(msg, tok = this.tok) {
    return new KraslSyntaxError(msg, this.file, tok.line, tok.col, this.src);
  }
  advance() { const t = this.tok; this.tok = this.lx.next(); return t; }
  is(t, v) { return this.tok.t === t && (v === undefined || this.tok.v === v); }
  isOp(v) { return this.tok.t === 'op' && this.tok.v === v; }
  isKw(v) { return this.tok.t === 'kw' && this.tok.v === v; }
  eat(t, v) { if (this.is(t, v)) return this.advance(); return null; }
  eatOp(v) { return this.eat('op', v); }
  eatKw(v) { return this.eat('kw', v); }
  expect(t, v, what) {
    if (this.is(t, v)) return this.advance();
    const got = this.tok.t === 'eof' ? 'end of file' : `'${this.tok.v ?? this.tok.t}'`;
    throw this.error(`expected ${what || `'${v ?? t}'`} but found ${got}`);
  }
  expectOp(v) { return this.expect('op', v); }
  expectIdent(what = 'identifier') {
    if (this.tok.t === 'id') return this.advance().v;
    // allow some keywords as identifiers in safe places
    throw this.error(`expected ${what} but found '${this.tok.v ?? this.tok.t}'`);
  }
  node(type, tok, props) { return { type, line: tok.line, col: tok.col, pos: tok.s, ...props }; }
  save() { return { tok: this.tok, lx: this.lx.save(), ps: this.parenStack.slice() }; }
  restore(s) { this.tok = s.tok; this.lx.restore(s.lx); this.parenStack = s.ps; }

  withParens(val, fn) {
    this.parenStack.push(val);
    try { return fn(); } finally { this.parenStack.pop(); }
  }
  // parse in a context where `ident {` must not be read as a foreign block (if/while/for/match headers)
  condition(fn) {
    const prev = this.lx.noForeignBlock;
    this.lx.noForeignBlock = true;
    try { return this.withParens(false, fn); } finally { this.lx.noForeignBlock = prev; }
  }
  // advance past the current token, lexing the following token with foreign blocks disabled
  advanceIntoCondition() {
    const prev = this.lx.noForeignBlock;
    this.lx.noForeignBlock = true;
    const t = this.advance();
    this.lx.noForeignBlock = prev;
    return t;
  }

  atStmtEnd() {
    return this.tok.t === 'eof' || this.isOp('}') || this.isOp(';') || this.tok.nl;
  }
  endStmt() {
    if (this.eatOp(';')) return;
    if (this.tok.t === 'eof' || this.isOp('}') || this.tok.nl) return;
    throw this.error(`unexpected '${this.tok.v ?? this.tok.t}' (expected end of statement)`);
  }

  // ---------- program & statements ----------
  parseProgram() {
    const body = [];
    while (this.tok.t !== 'eof') {
      if (this.eatOp(';')) continue;
      body.push(this.parseStatement());
    }
    return { type: 'Program', body };
  }

  parseBlock() {
    const open = this.expectOp('{');
    return this.withParens(false, () => {
      const body = [];
      while (!this.isOp('}')) {
        if (this.tok.t === 'eof') throw this.error("unterminated block (missing '}')", open);
        if (this.eatOp(';')) continue;
        body.push(this.parseStatement());
      }
      this.advance();
      return this.node('Block', open, { body });
    });
  }

  parseStatement() {
    const t = this.tok;
    if (t.t === 'kw') {
      switch (t.v) {
        case 'let': case 'var': { const s = this.parseLet(); this.endStmt(); return s; }
        case 'fn': if (this.peekIsNamedFn()) return this.parseFnDecl(); break;
        case 'async': {
          const s = this.save();
          this.advance();
          if (this.isKw('fn') && this.peekIsNamedFn()) return this.parseFnDecl(true);
          this.restore(s);
          break;
        }
        case 'class': return this.parseClass();
        case 'return': {
          this.advance();
          const value = this.atStmtEnd() ? null : this.parseExpr();
          this.endStmt();
          return this.node('Return', t, { value });
        }
        case 'if': return this.parseIf();
        case 'match': { const m = this.parseMatch(); this.endStmtOpt(); return { ...m, type: 'Match', stmt: true }; }
        case 'for': return this.parseFor();
        case 'while': {
          this.advanceIntoCondition();
          const test = this.condition(() => this.parseExpr());
          const body = this.parseBlock();
          return this.node('While', t, { test, body });
        }
        case 'loop': { this.advance(); const body = this.parseBlock(); return this.node('Loop', t, { body }); }
        case 'break': { this.advance(); this.endStmt(); return this.node('Break', t, {}); }
        case 'continue': { this.advance(); this.endStmt(); return this.node('Continue', t, {}); }
        case 'throw': { this.advance(); const value = this.parseExpr(); this.endStmt(); return this.node('Throw', t, { value }); }
        case 'try': return this.parseTry();
        case 'use': { const u = this.parseUse(); this.endStmt(); return u; }
        case 'export': return this.parseExport();
        case 'defer': {
          this.advance();
          const body = this.isOp('{') ? this.parseBlock() : this.parseExpr();
          this.endStmtOpt();
          return this.node('Defer', t, { body });
        }
      }
    }
    if (t.t === 'foreign' && (t.v.mode === 'block' || t.v.mode === 'line')) {
      // statement-level foreign code, unless it's used as the head of an expression (e.g. `py`x` + 1`)
      if (t.v.mode === 'line' || !this.foreignContinuesAsExpr()) {
        this.advance();
        this.endStmtOpt();
        return this.node('ForeignStmt', t, { lang: t.v.lang, jsx: t.v.jsx, mode: t.v.mode, code: t.v.code, line0: t.v.line0 });
      }
    }
    // expression or assignment
    const expr = this.parseExpr();
    if (this.tok.t === 'op' && ASSIGN_OPS.has(this.tok.v)) {
      const op = this.advance().v;
      this.checkAssignTarget(expr, op);
      const value = this.parseExpr();
      this.endStmt();
      return this.node('Assign', t, { target: expr, op, value });
    }
    this.endStmt();
    return this.node('ExprStmt', t, { expr });
  }

  endStmtOpt() { this.eatOp(';'); }

  foreignContinuesAsExpr() {
    // after a block foreign token, check whether an operator follows on the same line
    const s = this.save();
    this.advance();
    const cont = !this.tok.nl && this.tok.t === 'op' && !['}', ';', ')'].includes(this.tok.v);
    this.restore(s);
    return cont;
  }

  checkAssignTarget(expr, op) {
    const ok = expr.type === 'Ident' || expr.type === 'Member' || expr.type === 'Index' ||
      (op === '=' && (expr.type === 'List' || expr.type === 'Dict'));
    if (!ok) throw this.error('invalid assignment target');
  }

  peekIsNamedFn() {
    // `fn name(` vs `fn(` (anonymous function expression)
    const s = this.save();
    this.advance();
    const named = this.tok.t === 'id';
    this.restore(s);
    return named;
  }

  parseLet() {
    const kw = this.advance();
    const target = this.parseBindingPattern();
    let typeAnn = null;
    if (this.eatOp(':')) typeAnn = this.parseType();
    let value = null;
    if (this.eatOp('=')) value = this.parseExpr();
    else if (target.type !== 'Ident') throw this.error('destructuring declaration needs a value');
    return this.node('Let', kw, { kind: kw.v, target, value, typeAnn });
  }

  // binding patterns: ident | [a, b, ...rest] | {a, b: c, ...rest} with defaults
  parseBindingPattern() {
    const t = this.tok;
    if (this.isOp('[')) {
      this.advance();
      return this.withParens(true, () => {
        const elements = [];
        while (!this.isOp(']')) {
          if (this.eatOp('...')) elements.push(this.node('Rest', t, { arg: this.parseBindingPattern() }));
          else if (this.isOp(',')) elements.push(null);
          else elements.push(this.parseBindingElement());
          if (!this.eatOp(',')) break;
        }
        this.expectOp(']');
        return this.node('ListPattern', t, { elements });
      });
    }
    if (this.isOp('{')) {
      this.advance();
      return this.withParens(true, () => {
        const props = [];
        while (!this.isOp('}')) {
          if (this.eatOp('...')) { props.push({ rest: true, value: this.parseBindingPattern() }); }
          else {
            const keyTok = this.tok;
            const key = keyTok.t === 'str' ? this.advance().v : this.expectIdentOrKw('property name');
            let value = this.node('Ident', keyTok, { name: key });
            if (this.eatOp(':')) value = this.parseBindingPattern();
            if (this.eatOp('=')) value = this.node('DefaultPattern', keyTok, { target: value, value: this.parseExpr() });
            props.push({ key, value });
          }
          if (!this.eatOp(',')) break;
        }
        this.expectOp('}');
        return this.node('DictPattern', t, { props });
      });
    }
    const name = this.expectIdent('variable name');
    return this.node('Ident', t, { name });
  }

  parseBindingElement() {
    const t = this.tok;
    const target = this.parseBindingPattern();
    if (this.eatOp('=')) return this.node('DefaultPattern', t, { target, value: this.parseExpr() });
    return target;
  }

  expectIdentOrKw(what) {
    if (this.tok.t === 'id' || this.tok.t === 'kw') return this.advance().v;
    throw this.error(`expected ${what}`);
  }

  // loose type annotations (ignored at runtime): Name, Name[T, U], A | B, T?, fn(a) -> b, [T], {k: T}
  parseType() {
    const parseOne = () => {
      if (this.eatOp('[')) { this.withParens(true, () => { while (!this.isOp(']')) { this.parseType(); if (!this.eatOp(',')) break; } this.expectOp(']'); }); }
      else if (this.eatOp('{')) { this.withParens(true, () => { while (!this.isOp('}')) { this.expectIdentOrKw('key'); if (this.eatOp(':')) this.parseType(); if (!this.eatOp(',')) break; } this.expectOp('}'); }); }
      else if (this.eatOp('(')) { this.withParens(true, () => { while (!this.isOp(')')) { this.parseType(); if (!this.eatOp(',')) break; } this.expectOp(')'); }); if (this.eatOp('->')) this.parseType(); }
      else if (this.isKw('fn')) { this.advance(); this.expectOp('('); this.withParens(true, () => { while (!this.isOp(')')) { this.parseType(); if (!this.eatOp(',')) break; } this.expectOp(')'); }); if (this.eatOp('->')) this.parseType(); }
      else if (this.tok.t === 'str' || this.tok.t === 'num') this.advance();
      else {
        this.expectIdentOrKw('type');
        while (this.eatOp('.')) this.expectIdentOrKw('type');
        if (this.isOp('[') && !this.tok.nl) { this.advance(); this.withParens(true, () => { while (!this.isOp(']')) { this.parseType(); if (!this.eatOp(',')) break; } this.expectOp(']'); }); }
      }
      this.eatOp('?');
    };
    const start = this.tok.s;
    parseOne();
    while (this.isOp('|') && !this.tok.nl) { this.advance(); parseOne(); }
    return this.src.slice(start, this.tok.s).trim();
  }

  parseParams() {
    this.expectOp('(');
    return this.withParens(true, () => {
      const params = [];
      while (!this.isOp(')')) {
        const t = this.tok;
        if (this.eatOp('...')) {
          const name = this.expectIdent('rest parameter name');
          if (this.eatOp(':')) this.parseType();
          params.push({ name, rest: true, line: t.line });
        } else if (this.isKw('self') ) {
          // init(self.x, self.y) shorthand: assigns the argument to the field
          this.advance(); this.expectOp('.');
          const name = this.expectIdentOrKw('field name');
          let def = null;
          if (this.eatOp(':')) this.parseType();
          if (this.eatOp('=')) def = this.parseExpr();
          params.push({ name, selfAssign: true, default: def, line: t.line });
        } else {
          const pattern = this.parseBindingPattern();
          if (this.eatOp(':')) this.parseType();
          let def = null;
          if (this.eatOp('=')) def = this.parseExpr();
          params.push({ name: pattern.type === 'Ident' ? pattern.name : null, pattern, default: def, line: t.line });
        }
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')');
      return params;
    });
  }

  // fn body: `=> expr`, `{ block }` or a foreign block (`py { ... }`, `r { ... }`)
  parseFnBody() {
    if (this.eatOp('=>')) return { expr: this.parseExpr() };
    if (this.tok.t === 'foreign' && this.tok.v.mode === 'block') {
      const t = this.advance();
      return { foreign: { lang: t.v.lang, jsx: t.v.jsx, code: t.v.code, line: t.line, line0: t.v.line0 } };
    }
    if (this.tok.t === 'id' && LANG_ALIASES[this.tok.v]) {
      throw this.error(`expected '{' after language tag '${this.tok.v}'`);
    }
    return { block: this.parseBlock() };
  }

  parseFnDecl(isAsync = false) {
    const kw = this.expect('kw', 'fn');
    const name = this.expectIdent('function name');
    const params = this.parseParams();
    let ret = null;
    if (this.eatOp(':') || this.eatOp('->')) ret = this.parseType();
    const body = this.parseFnBody();
    if (body.expr) this.endStmtOpt();
    return this.node('FnDecl', kw, { name, params, body, async: isAsync, ret });
  }

  parseClass() {
    const kw = this.advance();
    const name = this.expectIdent('class name');
    let superClass = null;
    if (this.eatKw('extends')) superClass = this.condition(() => this.parsePostfix(this.parsePrimary()));
    const open = this.expectOp('{');
    const members = [];
    this.withParens(false, () => {
      while (!this.isOp('}')) {
        if (this.tok.t === 'eof') throw this.error('unterminated class body', open);
        if (this.eatOp(';')) continue;
        members.push(this.parseClassMember());
      }
    });
    this.advance();
    return this.node('Class', kw, { name, superClass, members });
  }

  parseClassMember() {
    const t = this.tok;
    let isStatic = false, isAsync = false;
    if (this.isKw('static')) { isStatic = true; this.advance(); }
    if (this.isKw('async')) { isAsync = true; this.advance(); }
    if ((this.tok.t === 'id') && (this.tok.v === 'get' || this.tok.v === 'set')) {
      const s = this.save();
      const kind = this.advance().v;
      if (this.tok.t === 'id' || this.tok.t === 'kw') {
        const name = this.advance().v;
        let params = [];
        if (this.isOp('(')) params = this.parseParams();
        if (this.eatOp(':')) this.parseType();
        const body = this.parseFnBody();
        if (body.expr) this.endStmtOpt();
        return { kind, name, params, body, static: isStatic, line: t.line };
      }
      this.restore(s);
    }
    if (this.isKw('fn')) this.advance();
    const nameTok = this.tok;
    const name = this.expectIdentOrKw('member name');
    if (this.isOp('(')) {
      const params = this.parseParams();
      if (this.eatOp(':') || this.eatOp('->')) this.parseType();
      const body = this.parseFnBody();
      if (body.expr) this.endStmtOpt();
      const kind = name === 'init' && !isStatic ? 'init' : 'method';
      return { kind, name, params, body, static: isStatic, async: isAsync, line: nameTok.line };
    }
    // field
    if (this.eatOp(':')) this.parseType();
    let value = null;
    if (this.eatOp('=')) value = this.parseExpr();
    this.endStmt();
    return { kind: 'field', name, value, static: isStatic, line: nameTok.line };
  }

  parseIf() {
    const kw = this.tok;
    this.advanceIntoCondition();
    const test = this.condition(() => this.parseExpr());
    const cons = this.parseBlock();
    let alt = null;
    if (this.isKw('elif')) alt = this.parseIf();
    else if (this.isKw('else')) {
      this.advance();
      alt = this.isKw('if') ? this.parseIf() : this.parseBlock();
    }
    return this.node('If', kw, { test, cons, alt });
  }

  parseMatch() {
    const kw = this.tok;
    this.advanceIntoCondition();
    const subject = this.condition(() => this.parseExpr());
    const open = this.expectOp('{');
    const arms = [];
    this.withParens(false, () => {
      while (!this.isOp('}')) {
        if (this.tok.t === 'eof') throw this.error('unterminated match', open);
        if (this.eatOp(',') || this.eatOp(';')) continue;
        const at = this.tok;
        const pattern = this.withParens(true, () => this.parseMatchPattern());
        let guard = null;
        if (this.isKw('if')) { this.advance(); guard = this.withParens(true, () => this.parseExpr()); }
        this.expectOp('=>');
        let body;
        if (this.isOp('{') ) body = this.parseBlockOrDictExpr();
        else body = this.parseExpr();
        arms.push({ pattern, guard, body, line: at.line });
      }
    });
    this.advance();
    return this.node('MatchExpr', kw, { subject, arms });
  }

  // in a match arm `=> { ... }` is a block unless it clearly looks like a dict literal
  parseBlockOrDictExpr() {
    const s = this.save();
    this.advance();
    let isDict = false;
    if (this.isOp('}')) isDict = false;
    else if ((this.tok.t === 'id' || this.tok.t === 'str') ) {
      this.advance();
      isDict = this.isOp(':') || this.isOp(',') ;
      if (this.isOp('}')) isDict = false;
    } else if (this.isOp('...')) isDict = true;
    this.restore(s);
    if (isDict) return this.parseExpr();
    const b = this.parseBlock();
    return this.node('DoExpr', b, { body: b });
  }

  parseMatchPattern() {
    const t = this.tok;
    const first = this.parseMatchPatternPrimary();
    if (this.isOp('|')) {
      const alts = [first];
      while (this.eatOp('|')) alts.push(this.parseMatchPatternPrimary());
      return this.node('OrPattern', t, { alts });
    }
    return first;
  }

  parseMatchPatternPrimary() {
    const t = this.tok;
    const literal = () => {
      if (this.isOp('-') ) { this.advance(); const n = this.expect('num'); return this.node('Num', n, { value: -n.v }); }
      if (this.tok.t === 'num') return this.node('Num', t, { value: this.advance().v });
      if (this.tok.t === 'bigint') return this.node('BigInt', t, { value: this.advance().v });
      if (this.tok.t === 'str') return this.node('Str', t, { value: this.advance().v });
      if (this.isKw('true') || this.isKw('false')) return this.node('Bool', t, { value: this.advance().v === 'true' });
      if (this.isKw('nil')) { this.advance(); return this.node('Nil', t, {}); }
      return null;
    };
    const lit = literal();
    if (lit) {
      if (this.isOp('..') || this.isOp('..=')) {
        const inclusive = this.advance().v === '..=';
        const hi = literal();
        if (!hi) throw this.error('expected literal range end in pattern');
        return this.node('RangePattern', t, { lo: lit, hi, inclusive });
      }
      return this.node('LitPattern', t, { value: lit });
    }
    if (this.isOp('[')) {
      this.advance();
      const elements = []; let rest = null; let restIndex = -1;
      while (!this.isOp(']')) {
        if (this.eatOp('...')) {
          restIndex = elements.length;
          rest = this.tok.t === 'id' ? this.advance().v : '_';
        } else elements.push(this.parseMatchPattern());
        if (!this.eatOp(',')) break;
      }
      this.expectOp(']');
      return this.node('ListMatch', t, { elements, rest, restIndex });
    }
    if (this.isOp('{')) return this.parseDictMatch(null);
    if (this.tok.t === 'id') {
      const name = this.advance().v;
      if (this.isOp('{')) return this.parseDictMatch(name);
      if (this.isOp('.')) {
        // qualified constant pattern: Color.Red
        let expr = this.node('Ident', t, { name });
        while (this.eatOp('.')) expr = this.node('Member', t, { object: expr, prop: this.expectIdentOrKw('name') });
        return this.node('ValuePattern', t, { value: expr });
      }
      if (this.isOp(':')) {
        this.advance();
        const typeTok = this.tok;
        const typeName = this.expectIdentOrKw('type name');
        return this.node('TypePattern', t, { name, typeExpr: this.node('Ident', typeTok, { name: typeName }) });
      }
      if (name === '_') return this.node('Wildcard', t, {});
      if (/^[A-Z]/.test(name) && !this.isOp('=>') && !this.isKw('if') && !this.isOp('|')) { /* fallthrough */ }
      return this.node('BindPattern', t, { name });
    }
    if (this.isOp('(')) { this.advance(); const p = this.parseMatchPattern(); this.expectOp(')'); return p; }
    throw this.error(`invalid pattern '${this.tok.v ?? this.tok.t}'`);
  }

  parseDictMatch(className) {
    const t = this.expectOp('{');
    const props = [];
    while (!this.isOp('}')) {
      const keyTok = this.tok;
      const key = keyTok.t === 'str' ? this.advance().v : this.expectIdentOrKw('key');
      let value = this.node('BindPattern', keyTok, { name: key });
      if (this.eatOp(':')) value = this.parseMatchPattern();
      props.push({ key, value });
      if (!this.eatOp(',')) break;
    }
    this.expectOp('}');
    return this.node('DictMatch', t, { props, className });
  }

  parseFor() {
    const kw = this.advance();
    // for x in xs / for i, x in xs / for [a, b] in xs / for k, v in dict
    let first = this.parseBindingPattern();
    let second = null;
    if (this.eatOp(',')) second = this.parseBindingPattern();
    if (!this.isKw('in')) throw this.error("expected 'in' in for loop");
    this.advanceIntoCondition();
    const iter = this.condition(() => this.parseExpr());
    const body = this.parseBlock();
    return this.node('For', kw, { first, second, iter, body });
  }

  parseTry() {
    const kw = this.advance();
    const block = this.parseBlock();
    let param = null, handler = null, finalizer = null;
    if (this.isKw('catch')) {
      this.advance();
      if (this.tok.t === 'id') param = this.advance().v;
      else if (this.isOp('(')) { this.advance(); param = this.expectIdent(); this.expectOp(')'); }
      handler = this.parseBlock();
    }
    if (this.eatKw('finally')) finalizer = this.parseBlock();
    if (!handler && !finalizer) throw this.error("try needs 'catch' or 'finally'", kw);
    return this.node('Try', kw, { block, param, handler, finalizer });
  }

  parseUse() {
    const kw = this.advance();
    let lang = 'krasl';
    if ((this.tok.t === 'id') && LANG_ALIASES[this.tok.v]) {
      // `use py numpy` — but `use r` alone could be a krasl module name; require something after it
      const s = this.save();
      const l = this.advance().v;
      if (this.tok.t === 'str' || this.tok.t === 'id' || this.tok.t === 'kw') lang = LANG_ALIASES[l];
      else this.restore(s);
    }
    let spec, specTok = this.tok;
    if (this.tok.t === 'str') spec = this.advance().v;
    else {
      spec = this.expectIdentOrKw('module name');
      while (this.isOp('.') || this.isOp('/') || this.isOp('-') || this.isOp(':') || this.isOp('@')) {
        // allow dotted python modules and bare npm-style names like lodash/fp, node:fs
        const sep = this.advance().v;
        spec += sep + this.expectIdentOrKw('module name');
      }
    }
    let alias = null;
    /** @type {Array<{ name: any, as: any }> | null} */
    let names = null;
    if (this.eatKw('as')) alias = this.expectIdent('alias');
    if (this.isOp('{') && !this.tok.nl) {
      this.advance();
      names = [];
      this.withParens(true, () => {
        while (!this.isOp('}')) {
          const name = this.tok.t === 'str' ? this.advance().v : this.expectIdentOrKw('imported name');
          let as = name;
          if (this.eatKw('as')) as = this.expectIdent('alias');
          /** @type {Array<{ name: any, as: any }>} */ (names).push({ name, as });
          if (!this.eatOp(',')) break;
        }
        this.expectOp('}');
      });
    }
    void specTok;
    return this.node('Use', kw, { lang, spec, alias, names });
  }

  parseExport() {
    const kw = this.advance();
    let decl;
    if (this.isKw('let') || this.isKw('var')) { decl = this.parseLet(); this.endStmt(); }
    else if (this.isKw('fn')) decl = this.parseFnDecl();
    else if (this.isKw('async')) { this.advance(); decl = this.parseFnDecl(true); }
    else if (this.isKw('class')) decl = this.parseClass();
    else if (this.isOp('{')) {
      this.advance();
      const names = [];
      while (!this.isOp('}')) {
        const name = this.expectIdent();
        let as = name;
        if (this.eatKw('as')) as = this.expectIdentOrKw('export name');
        names.push({ name, as });
        if (!this.eatOp(',')) break;
      }
      this.expectOp('}');
      this.endStmt();
      return this.node('ExportNames', kw, { names });
    } else throw this.error('expected declaration after export');
    decl.exported = true;
    return decl;
  }

  // ---------- expressions ----------
  parseExpr() { return this.parsePipe(); }

  parsePipe() {
    let left = this.parseTernary();
    while (this.isOp('|>') && (!this.tok.nl || true)) {
      const t = this.advance();
      let right;
      if (this.isOp('.')) {
        // method pipe: xs |> .map(f)
        this.advance();
        const name = this.expectIdentOrKw('method name');
        right = this.node('Member', t, { object: this.node('PipeHole', t, {}), prop: name });
        right = this.parsePostfix(right);
      } else right = this.parseTernary();
      left = this.node('Pipe', t, { left, right });
    }
    return left;
  }

  parseTernary() {
    const test = this.parseBinary(0);
    if (this.isOp('?') && (!this.tok.nl || this.inParens)) {
      const t = this.advance();
      const cons = this.withParens(true, () => this.parseTernary());
      this.expectOp(':');
      const alt = this.parseTernary();
      return this.node('Cond', t, { test, cons, alt });
    }
    return test;
  }

  binaryOp() {
    const t = this.tok;
    if (t.nl && !this.inParens) {
      const cont = (t.t === 'op' && CONT_OPS.has(t.v)) || (t.t === 'kw' && CONT_KW.has(t.v));
      if (!cont) return null;
    }
    if (t.t === 'op' && BINARY_PREC[t.v] !== undefined) return t.v;
    if (t.t === 'kw') {
      if (t.v === 'and' || t.v === 'or' || t.v === 'in') return t.v;
      if (t.v === 'is') return 'is';
      if (t.v === 'not') {
        // `not in`
        const s = this.save();
        this.advance();
        const isNotIn = this.isKw('in');
        this.restore(s);
        if (isNotIn) return 'not in';
      }
    }
    return null;
  }

  parseBinary(minPrec) {
    let left = this.parseUnary();
    while (true) {
      let op = this.binaryOp();
      if (!op) break;
      const prec = BINARY_PREC[op];
      if (prec < minPrec) break;
      const t = this.advance();
      if (op === 'not in') this.advance();
      if (op === 'is' && this.isKw('not')) { this.advance(); op = 'is not'; }
      const rightAssoc = op === '**';
      if (op === '..' || op === '..=') {
        // open-ended range `a..` is allowed inside slices/patterns only via parseSlice
        const right = this.parseBinary(prec + 1);
        left = this.node('Range', t, { start: left, end: right, inclusive: op === '..=' });
        continue;
      }
      const right = this.parseBinary(rightAssoc ? prec : prec + 1);
      left = this.node('Binary', t, { op, left, right });
    }
    return left;
  }

  parseUnary() {
    const t = this.tok;
    if (this.isKw('not')) { this.advance(); return this.node('Unary', t, { op: '!', arg: this.parseBinary(6) }); }
    if (this.isOp('!') || this.isOp('-') || this.isOp('+') || this.isOp('~')) {
      this.advance();
      return this.node('Unary', t, { op: t.v, arg: this.parseUnary() });
    }
    if (this.isKw('await')) { this.advance(); return this.node('Await', t, { arg: this.parseUnary() }); }
    if (this.isKw('yield')) {
      this.advance();
      let delegate = false;
      if (this.isOp('*')) { this.advance(); delegate = true; }
      const arg = this.atStmtEnd() || this.isOp(')') || this.isOp(']') ? null : this.parseExpr();
      return this.node('Yield', t, { arg, delegate });
    }
    const expr = this.parsePostfix(this.parsePrimary());
    if (this.isOp('**')) {
      const op = this.advance();
      return this.node('Binary', op, { op: '**', left: expr, right: this.parseUnary() });
    }
    return expr;
  }

  parsePostfix(expr) {
    while (true) {
      const t = this.tok;
      if (this.isOp('.') ) {
        this.advance();
        if (this.tok.t === 'num') { // tuple-ish numeric member a.0 -> a[0]
          const n = this.advance();
          expr = this.node('Index', t, { object: expr, index: this.node('Num', n, { value: n.v }) });
          continue;
        }
        const name = this.expectIdentOrKw('property name');
        expr = this.node('Member', t, { object: expr, prop: name });
      } else if (this.isOp('?.')) {
        this.advance();
        if (this.isOp('(')) { const args = this.parseArgs(); expr = this.node('Call', t, { callee: expr, args, optional: true }); }
        else if (this.isOp('[')) { this.advance(); const index = this.withParens(true, () => this.parseExpr()); this.expectOp(']'); expr = this.node('Index', t, { object: expr, index, optional: true }); }
        else expr = this.node('Member', t, { object: expr, prop: this.expectIdentOrKw('property name'), optional: true });
      } else if (this.isOp('(') && (!t.nl || this.inParens)) {
        const args = this.parseArgs();
        expr = this.node('Call', t, { callee: expr, args });
      } else if (this.isOp('[') && (!t.nl || this.inParens)) {
        this.advance();
        expr = this.withParens(true, () => this.parseIndexOrSlice(expr, t));
      } else if (this.isOp('!') && !t.nl && false) {
        break;
      } else break;
    }
    return expr;
  }

  parseIndexOrSlice(object, t) {
    let start = null, end = null, step = null, isSlice = false;
    if (!this.isOp(':') && !this.isOp('::')) start = this.parseExpr();
    if (this.eatOp('::')) {
      // a[::step] / a[s::step]
      if (!this.isOp(']')) step = this.parseExpr();
      this.expectOp(']');
      return this.node('Slice', t, { object, start, end: null, step });
    }
    if (this.eatOp(':')) {
      isSlice = true;
      if (!this.isOp(']') && !this.isOp(':')) end = this.parseExpr();
      if (this.eatOp(':')) { if (!this.isOp(']')) step = this.parseExpr(); }
    }
    this.expectOp(']');
    if (isSlice) return this.node('Slice', t, { object, start, end, step });
    return this.node('Index', t, { object, index: start });
  }

  parseArgs() {
    this.expectOp('(');
    return this.withParens(true, () => {
      const args = [];
      while (!this.isOp(')')) {
        const t = this.tok;
        if (this.eatOp('...')) args.push({ spread: true, value: this.parseExpr() });
        else if (this.isOp('**')) { this.advance(); args.push({ kwspread: true, value: this.parseExpr() }); }
        else if ((t.t === 'id' || t.t === 'kw') && this.peekNamedArg()) {
          const name = this.advance().v; this.advance();
          args.push({ name, value: this.parseExpr() });
        } else args.push({ value: this.parseExpr() });
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')');
      return args;
    });
  }

  peekNamedArg() {
    const s = this.save();
    this.advance();
    const yes = this.isOp('=');
    this.restore(s);
    return yes;
  }

  parsePrimary() {
    const t = this.tok;
    switch (t.t) {
      case 'num': this.advance(); return this.node('Num', t, { value: t.v, raw: t.raw });
      case 'bigint': this.advance(); return this.node('BigInt', t, { value: t.v });
      case 'str': this.advance(); return this.node('Str', t, { value: t.v, ...(t.lang ? { lang: t.lang } : {}) });
      case 'tmpl': this.advance(); return this.parseTemplate(t);
      case 'foreign': this.advance(); return this.node('ForeignExpr', t, { lang: t.v.lang, jsx: t.v.jsx, mode: t.v.mode, code: t.v.code, line0: t.v.line0 });
      case 'id': {
        // arrow lambda: x => ...
        const s = this.save();
        this.advance();
        if (this.isOp('=>') && !this.tok.nl) {
          this.advance();
          const body = this.parseLambdaBody();
          return this.node('Lambda', t, { params: [{ name: t.v, pattern: this.node('Ident', t, { name: t.v }) }], body });
        }
        this.restore(s);
        this.advance();
        return this.node('Ident', t, { name: t.v });
      }
      case 'kw':
        switch (t.v) {
          case 'true': case 'false': this.advance(); return this.node('Bool', t, { value: t.v === 'true' });
          case 'nil': this.advance(); return this.node('Nil', t, {});
          case 'self': this.advance(); return this.node('Self', t, {});
          case 'super': this.advance(); return this.node('Super', t, {});
          case 'if': return this.parseIfExpr();
          case 'match': return this.parseMatch();
          case 'do': { this.advance(); const body = this.parseBlock(); return this.node('DoExpr', t, { body }); }
          case 'fn': return this.parseFnExpr(false);
          case 'async': {
            this.advance();
            if (this.isKw('fn')) return this.parseFnExpr(true);
            const lam = this.parsePrimary();
            if (lam.type !== 'Lambda') throw this.error("expected function after 'async'", t);
            lam.async = true;
            return lam;
          }
          case 'new': {
            this.advance();
            let callee = this.parsePrimary();
            while (this.isOp('.')) { this.advance(); callee = this.node('Member', t, { object: callee, prop: this.expectIdentOrKw('name') }); }
            const args = this.isOp('(') ? this.parseArgs() : [];
            return this.node('New', t, { callee, args });
          }
        }
        break;
      case 'op':
        if (t.v === '(') return this.parseParenOrLambda();
        if (t.v === '[') return this.parseList();
        if (t.v === '{') return this.parseDict();
        break;
    }
    if (t.t === 'eof') throw this.error('unexpected end of file');
    throw this.error(`unexpected '${t.v ?? t.t}'`);
  }

  parseTemplate(t) {
    const parts = t.v.map((p) => {
      if (typeof p === 'string') return p;
      let src = p.expr;
      let fmt = null;
      // format spec: "{value:.2f}" / "{n:>8}"
      // Python format-spec mini-language: [[fill]align][sign][#][0][width][,|_][.precision][type]
      const SPEC = /^(?:.?[<>=^])?[+\- ]?#?0?\d*[,_]?(?:\.\d+)?[bcdeEfFgGnosxX%]?$/;
      const ci = src.trim().lastIndexOf(':');
      if (ci > 0) {
        const head = src.trim().slice(0, ci), spec = src.trim().slice(ci + 1);
        if (spec !== '' && SPEC.test(spec) && !/[:=!<>]$/.test(head) && !/[?]/.test(head) && !/^\s/.test(spec)) { src = head; fmt = spec; }
      }
      let expr;
      try {
        const sub = new Parser(src, this.file);
        sub.parenStack = [true];
        expr = sub.parseExpr();
        if (sub.tok.t !== 'eof') throw new Error('trailing tokens');
      } catch (e) {
        const hint = src.trim() === '' ? " (use \\{ for a literal brace, or a single-quoted string)" : '';
        throw this.error(`invalid interpolation '{${p.expr}}' in string${hint}`, t);
      }
      return { expr, fmt };
    });
    return this.node('Template', t, { parts, ...(t.lang ? { lang: t.lang } : {}) });
  }

  parseIfExpr() {
    const n = this.parseIf();
    return { ...n, type: 'IfExpr' };
  }

  parseFnExpr(isAsync) {
    const t = this.advance(); // fn
    const params = this.parseParams();
    if (this.eatOp(':') || this.eatOp('->')) this.parseType();
    const body = this.parseFnBody();
    return this.node('Lambda', t, { params, body: body.expr ? { expr: body.expr } : body, async: isAsync, named: false });
  }

  parseLambdaBody() {
    if (this.isOp('{')) {
      // `x => { ... }` is a block body unless it parses as a dict literal followed by nothing
      const s = this.save();
      try {
        const b = this.parseBlock();
        return { block: b };
      } catch (e) {
        this.restore(s);
        return { expr: this.parseExpr() };
      }
    }
    return { expr: this.parseExpr() };
  }

  parseParenOrLambda() {
    const t = this.tok;
    // try lambda params
    const s = this.save();
    try {
      const prevNF = this.lx.noForeignBlock;
      this.lx.noForeignBlock = false;
      let params;
      try { params = this.parseParams(); } finally { this.lx.noForeignBlock = prevNF; }
      if (this.isOp('=>') && !this.tok.nl) {
        this.advance();
        const body = this.parseLambdaBody();
        return this.node('Lambda', t, { params, body });
      }
    } catch (e) {
      if (!(e instanceof KraslSyntaxError)) throw e;
    }
    this.restore(s);
    const prevNF = this.lx.noForeignBlock;
    this.lx.noForeignBlock = false;
    this.advance();
    const expr = this.withParens(true, () => this.parseExpr());
    this.lx.noForeignBlock = prevNF;
    this.expectOp(')');
    return this.node('Paren', t, { expr });
  }

  parseList() {
    const t = this.advance();
    return this.withParens(true, () => {
      const elements = [];
      if (this.eatOp(']')) return this.node('List', t, { elements });
      const first = this.isOp('...') ? (this.advance(), { spread: true, value: this.parseExpr() }) : { value: this.parseExpr() };
      if (this.isKw('for') && !first.spread) {
        const comp = this.parseComprehensionTail();
        this.expectOp(']');
        return this.node('ListComp', t, { expr: first.value, ...comp });
      }
      elements.push(first);
      while (this.eatOp(',')) {
        if (this.isOp(']')) break;
        if (this.eatOp('...')) elements.push({ spread: true, value: this.parseExpr() });
        else elements.push({ value: this.parseExpr() });
      }
      this.expectOp(']');
      return this.node('List', t, { elements });
    });
  }

  parseComprehensionTail() {
    const clauses = [];
    while (this.isKw('for') || this.isKw('if')) {
      if (this.eatKw('for')) {
        const first = this.parseBindingPattern();
        let second = null;
        if (this.eatOp(',')) second = this.parseBindingPattern();
        this.expect('kw', 'in');
        const iter = this.parseBinary(0);
        clauses.push({ kind: 'for', first, second, iter });
      } else {
        this.advance();
        clauses.push({ kind: 'if', test: this.parseBinary(0) });
      }
    }
    return { clauses };
  }

  parseDict() {
    const t = this.advance();
    return this.withParens(true, () => {
      const props = [];
      while (!this.isOp('}')) {
        const kt = this.tok;
        if (this.eatOp('...')) { props.push({ spread: true, value: this.parseExpr() }); }
        else {
          let key, computed = false, keyExpr = null;
          if (this.isOp('[')) { this.advance(); keyExpr = this.parseExpr(); this.expectOp(']'); computed = true; }
          else if (kt.t === 'str') { key = this.advance().v; }
          else if (kt.t === 'num') { key = String(this.advance().v); }
          else if (kt.t === 'tmpl') { keyExpr = this.parseTemplate(this.advance()); computed = true; }
          else key = this.expectIdentOrKw('key');
          if (this.isKw('for') && props.length === 0 && false) { /* unreachable */ }
          if (this.eatOp(':')) {
            const value = this.parseExpr();
            if (this.isKw('for') && props.length === 0) {
              const comp = this.parseComprehensionTail();
              this.expectOp('}');
              const k = computed ? keyExpr : (kt.t === 'id' ? this.node('Ident', kt, { name: key }) : this.node('Str', kt, { value: key }));
              return this.node('DictComp', t, { key: k, value, ...comp });
            }
            props.push({ key, computed, keyExpr, value });
          } else if (this.isOp('(')) {
            // method shorthand: { greet(x) { ... } }
            const params = this.parseParams();
            const body = this.parseFnBody();
            props.push({ key, value: this.node('Lambda', kt, { params, body, method: true }) });
          } else {
            if (kt.t !== 'id') throw this.error("expected ':' after key", kt);
            props.push({ key, value: this.node('Ident', kt, { name: key }), shorthand: true });
          }
        }
        if (!this.eatOp(',')) break;
      }
      this.expectOp('}');
      return this.node('Dict', t, { props });
    });
  }
}
