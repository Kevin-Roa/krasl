// Symbol and scope analysis for Krasl documents.
//
// This deliberately does not use the compiler's parser: the parser stops at the first error,
// and editor features have to keep working while code is half typed. Instead the document is
// tokenised with the compiler's own lexer (so strings, interpolation and embedded foreign code
// are split exactly as the compiler splits them), with error recovery, and a single forgiving
// pass over the tokens recognises declarations and builds a scope tree.
import { Lexer, type Token } from 'krasl-lexer';
import { LANG_ALIASES, definedNames } from '@krasl/krasl/compiler/foreign';

export type SymKind =
  | 'variable' | 'constant' | 'function' | 'class' | 'method' | 'field' | 'property'
  | 'parameter' | 'import' | 'foreign';

export interface Param {
  name: string;
  /** source text of the parameter, e.g. `sep = " "` */
  label: string;
}

export interface Sym {
  name: string;
  kind: SymKind;
  /** offsets of the name */
  start: number;
  end: number;
  /** offsets of the whole declaration */
  declStart: number;
  declEnd: number;
  /** one-line signature shown in hovers and completion details */
  detail: string;
  params?: Param[];
  /** class members / nested declarations, for the outline */
  children: Sym[];
  scope: Scope | null;
  /** functions and classes are visible in their whole scope */
  hoisted: boolean;
  exported?: boolean;
  isStatic?: boolean;
  /** body scope of a function or class */
  body?: Scope;
  /** class: name of the superclass (`extends X`) */
  superName?: string;
  /** imports: `use <lang> <spec>` and the imported name (null = whole module) */
  use?: { lang: string; spec: string; name: string | null; specStart: number; specEnd: number };
  /** foreign names: the language that defined them */
  lang?: string;
}

export interface Scope {
  kind: 'module' | 'block' | 'class' | 'line' | 'match';
  start: number;
  end: number;
  parent: Scope | null;
  symbols: Sym[];
  children: Scope[];
  owner?: Sym;
  /** line scopes: bracket depth when opened */
  depth?: number;
}

export interface Region {
  /** canonical language: py | r | lua | js | ts */
  lang: string;
  /** tag as written: py, python, jsx, ... */
  tag: string;
  jsx: boolean;
  mode: 'block' | 'line' | 'inline';
  /** offsets of the foreign code itself (between the braces / backticks, after `>`) */
  start: number;
  end: number;
  /** offsets of the whole construct including the tag */
  tokStart: number;
  tokEnd: number;
  /** function bodies: the Krasl parameters, which are locals in the foreign code */
  fn?: { name: string; params: string[] };
}

export interface Analysis {
  /** source with CRLF normalised to LF (offsets refer to this; lines/columns match the document) */
  src: string;
  lineStarts: number[];
  tokens: Token[];
  root: Scope;
  /** every symbol, including class members */
  symbols: Sym[];
  regions: Region[];
  /** string tokens (start, end) and the interpolations inside them */
  strings: Array<[number, number]>;
  interps: Array<[number, number]>;
}

const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
const CONT_OPS = new Set(['.', '?.', '|>', '&&', '||', '??', '=>']);

function isOp(t: Token | undefined, v: string): boolean {
  return !!t && t.t === 'op' && t.v === v;
}
function isKw(t: Token | undefined, v: string): boolean {
  return !!t && t.t === 'kw' && t.v === v;
}
function isName(t: Token | undefined): boolean {
  return !!t && (t.t === 'id' || t.t === 'kw');
}

/** Tokenise with the compiler's lexer, skipping a character whenever it throws. */
export function tokenize(src: string, base = 0): Token[] {
  const out: Token[] = [];
  let lx: Lexer;
  try {
    lx = new Lexer(src, '<krasl>');
  } catch {
    return [{ t: 'eof', v: null, s: base + src.length, e: base + src.length, line: 0, col: 0 }];
  }
  let depth = 0;
  let condDepth: number | null = null; // inside an if/while/for/match header
  let forHeader = false;
  let guard = 0;
  while (guard++ < 1_000_000) {
    // `if r { }`: in a condition header, `ident {` is a body, not a foreign block (as in the parser)
    lx.noForeignBlock = condDepth !== null && depth === condDepth;
    const nl = lx.skipTrivia();
    const p = lx.pos;
    let tok: Token;
    try {
      tok = lx.next();
    } catch {
      // unterminated string / block, stray character...: skip one character and carry on
      lx.pos = Math.min(src.length, p + 1);
      lx.prevType = null;
      lx.prevValue = null;
      continue;
    }
    tok.nl = nl;
    tok.s += base;
    tok.e += base;
    out.push(tok);
    if (tok.t === 'eof') break;
    if (tok.t === 'kw') {
      if (tok.v === 'if' || tok.v === 'elif' || tok.v === 'while' || tok.v === 'match') condDepth = depth;
      else if (tok.v === 'for') forHeader = true;
      else if (tok.v === 'in' && forHeader) { condDepth = depth; forHeader = false; }
    } else if (tok.t === 'op') {
      if (tok.v === '{' && condDepth !== null && depth === condDepth) condDepth = null;
      if (tok.v === '(' || tok.v === '[' || tok.v === '{') depth++;
      else if (tok.v === ')' || tok.v === ']' || tok.v === '}') {
        depth = Math.max(0, depth - 1);
        if (condDepth !== null && depth < condDepth) condDepth = null;
      }
    }
  }
  if (out.length === 0 || out[out.length - 1].t !== 'eof') {
    out.push({ t: 'eof', v: null, s: base + src.length, e: base + src.length, line: 0, col: 0 });
  }
  return out;
}

/** The alias `use` gives a module when no `as` is written (mirrors the compiler's defaultAlias). */
export function defaultAlias(lang: string, spec: string): string {
  if (lang === 'py' && !/[/\\]|\.py$/.test(spec)) return spec.split('.')[0];
  let base = spec.replace(/^node:/, '').replace(/^@[^/]+\//, '');
  base = base.split(/[/\\]/).pop() ?? base;
  base = base.replace(/\.(krasl|kr|js|mjs|cjs|ts|mts|py|R|r|lua)$/, '');
  base = base.replace(/[-.](\w)/g, (_, c: string) => c.toUpperCase()).replace(/[^\w$]/g, '_');
  if (/^\d/.test(base)) base = '_' + base;
  return base;
}

interface Pending {
  syms: Sym[];
  owner?: Sym;
  kind: Scope['kind'];
  /** bracket depth the body brace must open at */
  depth: number;
}

class Builder {
  readonly tokens: Token[];
  readonly root: Scope;
  scope: Scope;
  i = 0;
  brackets: Array<{ ch: string; scope?: Scope; tok: number }> = [];
  pending: Pending | null = null;
  pendingMatch: number | null = null;
  armSyms: { at: number; syms: Sym[] } | null = null;
  symbols: Sym[] = [];
  regions: Region[] = [];
  strings: Array<[number, number]> = [];
  interps: Array<[number, number]> = [];

  constructor(readonly src: string) {
    this.tokens = tokenize(src);
    this.root = { kind: 'module', start: 0, end: src.length, parent: null, symbols: [], children: [] };
    this.scope = this.root;
  }

  run(): void {
    const toks = this.tokens;
    let guard = 0;
    while (this.i < toks.length && guard++ < 5_000_000) {
      const t = toks[this.i];
      this.closeLineScopes(t);
      if (t.t === 'eof') break;
      const before = this.i;
      try {
        this.step(t);
      } catch {
        // never let a surprising token sequence take the server down
      }
      if (this.i <= before) this.i = before + 1;
    }
    // close whatever is still open at end of file
    while (this.scope !== this.root) this.popScope(this.src.length);
  }

  // ---------------------------------------------------------------- scopes
  pushScope(kind: Scope['kind'], start: number, owner?: Sym, syms: Sym[] = []): Scope {
    const s: Scope = { kind, start, end: this.src.length, parent: this.scope, symbols: [], children: [], owner };
    this.scope.children.push(s);
    this.scope = s;
    if (owner) owner.body = s;
    for (const sym of syms) this.addSym(sym);
    return s;
  }

  popScope(end: number): void {
    const s = this.scope;
    if (!s.parent) return;
    s.end = end;
    if (s.owner) s.owner.declEnd = Math.max(s.owner.declEnd, end);
    this.scope = s.parent;
  }

  closeLineScopes(t: Token): void {
    while (this.scope.kind === 'line') {
      const d = this.scope.depth ?? 0;
      const atDepth = this.brackets.length === d;
      const prev = this.tokens[this.i - 1];
      const continued = (t.t === 'op' && CONT_OPS.has(t.v)) || isKw(t, 'and') || isKw(t, 'or') ||
        (!!prev && prev.t === 'op' && !(prev.v in CLOSERS) && prev.v !== ',' && prev.v !== ';');
      const ends = t.t === 'eof' ||
        (atDepth && t.nl && !continued) ||
        (atDepth && t.t === 'op' && (t.v in CLOSERS || t.v === ',' || t.v === ';')) ||
        this.brackets.length < d;
      if (!ends) break;
      this.popScope(prev ? prev.e : t.s);
    }
  }

  addSym(sym: Sym): Sym {
    sym.scope = this.scope;
    this.scope.symbols.push(sym);
    this.symbols.push(sym);
    return sym;
  }

  mkSym(name: string, kind: SymKind, nameTok: { s: number; e: number }, declStart: number, detail: string, extra: Partial<Sym> = {}): Sym {
    return {
      name, kind, start: nameTok.s, end: nameTok.e, declStart, declEnd: this.lineEnd(nameTok.e),
      detail, children: [], scope: null, hoisted: kind === 'function' || kind === 'class', ...extra,
    };
  }

  lineEnd(off: number): number {
    const k = this.src.indexOf('\n', off);
    return k < 0 ? this.src.length : k;
  }

  text(a: number, b: number): string {
    return this.src.slice(a, b).replace(/\s+/g, ' ').trim();
  }

  atStmtStart(k: number): boolean {
    if (k === 0) return true;
    const t = this.tokens[k];
    const p = this.tokens[k - 1];
    return !!t.nl || isOp(p, '{') || isOp(p, '}') || isOp(p, ';');
  }

  /** Index of the token closing the bracket opened at `k` (or the last token). */
  matchClose(k: number): number {
    let depth = 0;
    for (let j = k; j < this.tokens.length; j++) {
      const t = this.tokens[j];
      if (t.t === 'eof') return j;
      if (t.t !== 'op') continue;
      if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
      else if (t.v in CLOSERS) { depth--; if (depth === 0) return j; }
    }
    return this.tokens.length - 1;
  }

  enclosingClass(): Sym | undefined {
    for (let s: Scope | null = this.scope; s; s = s.parent) if (s.kind === 'class') return s.owner;
    return undefined;
  }

  // ---------------------------------------------------------------- main step
  step(t: Token): void {
    const toks = this.tokens;
    // a pending body that never got its brace expires at the next line at the same depth
    if (this.pending && t.nl && this.brackets.length === this.pending.depth && !isOp(t, '{')) this.pending = null;

    if (this.scope.kind === 'class' && this.atStmtStart(this.i) && isName(t)) {
      if (this.classMember()) return;
    }
    if (this.scope.kind === 'match' && this.atStmtStart(this.i) && !isOp(t, '}')) this.matchArm();

    switch (t.t) {
      case 'op':
        switch (t.v) {
          case '{': this.openBrace(t); this.i++; return;
          case '}': this.closeBrace(t); this.i++; return;
          case '(': case '[': this.brackets.push({ ch: t.v, tok: this.i }); this.i++; return;
          case ')': case ']': {
            const top = this.brackets[this.brackets.length - 1];
            if (top && top.ch === CLOSERS[t.v]) this.brackets.pop();
            this.i++;
            // `(a, b) => ...`
            if (t.v === ')' && top && isOp(toks[this.i], '=>')) {
              const { syms } = this.parseParams(top.tok, this.i - 1);
              this.arrowBody(syms);
            }
            return;
          }
          case '=>': {
            const prev = toks[this.i - 1];
            let syms: Sym[] = [];
            if (this.armSyms && this.armSyms.at === this.i) {
              syms = this.armSyms.syms;
              this.armSyms = null;
            } else if (prev && prev.t === 'id' && !isOp(toks[this.i - 2], '.') && !(this.scope.kind === 'match' && prev.v === '_')) {
              syms.push(this.mkSym(prev.v, 'parameter', prev, prev.s, `(parameter) ${prev.v}`));
            }
            this.arrowBody(syms);
            return;
          }
        }
        break;
      case 'kw':
        switch (t.v) {
          case 'let': case 'var': this.letDecl(t); return;
          case 'fn': this.fnDecl(); return;
          case 'class': this.classDecl(); return;
          case 'use': this.useDecl(); return;
          case 'for': this.forDecl(); return;
          case 'match': this.pendingMatch = this.brackets.length; this.i++; return;
          case 'catch': {
            let j = this.i + 1;
            if (isOp(toks[j], '(')) j++;
            const p = toks[j];
            if (p && p.t === 'id') {
              this.pending = { syms: [this.mkSym(p.v, 'variable', p, t.s, `(catch) ${p.v}`)], kind: 'block', depth: this.brackets.length };
              this.i = j + 1;
              if (isOp(toks[this.i], ')')) this.i++;
              return;
            }
            break;
          }
          case 'self': {
            // `self.name = value` inside a class declares a field
            const cls = this.enclosingClass();
            const dot = toks[this.i + 1], name = toks[this.i + 2], eq = toks[this.i + 3];
            if (cls && isOp(dot, '.') && isName(name) && isOp(eq, '=') && !cls.children.some((c) => c.name === name.v)) {
              const f = this.mkSym(name.v, 'field', name, t.s, `(field) ${cls.name}.${name.v}`);
              f.scope = null;
              cls.children.push(f);
              this.symbols.push(f);
            }
            break;
          }
        }
        break;
      case 'foreign': this.foreign(t, this.atStmtStart(this.i)); this.i++; return;
      case 'tmpl': this.template(t); this.strings.push([t.s, t.e]); this.i++; return;
      case 'str': this.strings.push([t.s, t.e]); this.i++; return;
    }
    this.i++;
  }

  /**
   * At the start of a match arm: names bound by the pattern (`n: int if n < 0 =>`,
   * `[first, ...rest] =>`, `{kind: "circle", r} =>`, `Point{x, y} =>`) for the arm body.
   */
  matchArm(): void {
    const toks = this.tokens;
    if (this.armSyms && this.armSyms.at >= this.i) return; // already scanned this arm
    const TYPES = new Set(['int', 'str', 'num', 'float', 'bool', 'list', 'dict', 'set', 'fn', 'nil']);
    const names: Token[] = [];
    let depth = 0;
    let guard = false;
    for (let j = this.i; j < toks.length && j < this.i + 200; j++) {
      const t = toks[j];
      if (t.t === 'eof' || (j > this.i && t.nl && depth === 0)) return;
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v in CLOSERS) { if (depth === 0) return; depth--; }
        else if (t.v === '=>' && depth === 0) {
          const syms = names.map((n) => this.mkSym(n.v, 'variable', n, n.s, `(match) ${n.v}`));
          this.armSyms = { at: j, syms };
          return;
        }
        continue;
      }
      if (isKw(t, 'if')) guard = true;
      if (guard || t.t !== 'id' || t.v === '_') continue;
      const prev = toks[j - 1], next = toks[j + 1];
      if (isOp(prev, '.') || isOp(next, '.') || isOp(next, '{') || isOp(next, '(')) continue;
      if (isOp(next, ':') && depth > 0) continue; // dict-pattern key `{kind: ...}` (`n: int` binds n)
      if (isOp(prev, ':') && (TYPES.has(t.v) || /^[A-Z]/.test(t.v))) continue; // type of a type pattern
      if (/^[A-Z]/.test(t.v) && depth === 0) continue; // constant / class name
      names.push(t);
    }
  }

  openBrace(t: Token): void {
    const p = this.pending && this.pending.depth === this.brackets.length ? this.pending : null;
    this.pending = null;
    let kind: Scope['kind'] = p ? p.kind : 'block';
    if (!p && this.pendingMatch === this.brackets.length) { kind = 'match'; this.pendingMatch = null; }
    const scope = this.pushScope(kind, t.s, p?.owner, p?.syms);
    this.brackets.push({ ch: '{', scope, tok: this.i });
  }

  closeBrace(t: Token): void {
    // pop to the nearest open brace (tolerates unbalanced parens inside)
    let k = this.brackets.length - 1;
    while (k >= 0 && this.brackets[k].ch !== '{') k--;
    if (k < 0) return;
    const target = this.brackets[k].scope;
    this.brackets.length = k;
    while (target && this.scope !== this.root) {
      const s = this.scope;
      this.popScope(t.e);
      if (s === target) break;
    }
  }

  /** At a `=>`: the body is either a `{ block }` or the rest of the expression. */
  arrowBody(params: Sym[], owner?: Sym): void {
    const toks = this.tokens;
    const next = toks[this.i + 1];
    if (isOp(next, '{')) {
      this.pending = { syms: params, owner, kind: 'block', depth: this.brackets.length };
      this.i++;
      return;
    }
    const arrow = toks[this.i];
    const s = this.pushScope('line', arrow.e, owner, params);
    s.depth = this.brackets.length;
    this.i++;
  }

  // ---------------------------------------------------------------- patterns
  /** Read a binding pattern starting at token k; returns the names it binds and the next index. */
  readPattern(k: number, stop = this.tokens.length): { names: Token[]; next: number } {
    const toks = this.tokens;
    const names: Token[] = [];
    const t = toks[k];
    if (!t || k >= stop) return { names, next: k };
    if (t.t === 'id') return { names: [t], next: k + 1 };
    if (isOp(t, '[') || isOp(t, '{')) {
      const close = Math.min(this.matchClose(k), stop);
      const dict = t.v === '{';
      let j = k + 1;
      while (j < close) {
        const e = toks[j];
        if (isOp(e, ',')) { j++; continue; }
        if (isOp(e, '...')) { const r = this.readPattern(j + 1, close); names.push(...r.names); j = r.next; }
        else if (dict && (isName(e) || e.t === 'str') && isOp(toks[j + 1], ':')) {
          const r = this.readPattern(j + 2, close); names.push(...r.names); j = r.next;
        } else if (dict && isName(e)) { if (e.t === 'id') names.push(e); j++; }
        else { const r = this.readPattern(j, close); names.push(...r.names); j = Math.max(r.next, j + 1); }
        // skip a default value up to the next comma at this level
        if (isOp(toks[j], '=')) {
          let depth = 0;
          while (j < close) {
            const d = toks[j];
            if (d.t === 'op' && (d.v === '(' || d.v === '[' || d.v === '{')) depth++;
            else if (d.t === 'op' && d.v in CLOSERS) depth--;
            else if (depth === 0 && isOp(d, ',')) break;
            j++;
          }
        }
      }
      return { names, next: close + 1 };
    }
    return { names, next: k + 1 };
  }

  /** Parameters between the parens at `open` and `close`. */
  parseParams(open: number, close: number): { params: Param[]; syms: Sym[] } {
    const toks = this.tokens;
    const params: Param[] = [];
    const syms: Sym[] = [];
    let segStart = open + 1;
    let depth = 0;
    const flush = (end: number) => {
      if (end <= segStart) return;
      const a = toks[segStart], b = toks[end - 1];
      const label = this.text(a.s, b.e);
      let names: Token[] = [];
      if (isOp(a, '...')) { const n = toks[segStart + 1]; if (n && n.t === 'id') names = [n]; }
      else if (isKw(a, 'self') && isOp(toks[segStart + 1], '.') && isName(toks[segStart + 2])) names = [toks[segStart + 2]];
      else names = this.readPattern(segStart, end).names;
      const single = names.length === 1 && !isOp(a, '[') && !isOp(a, '{');
      params.push({ name: single ? names[0].v : label, label });
      for (const n of names) syms.push(this.mkSym(n.v, 'parameter', n, n.s, `(parameter) ${single ? label : n.v}`));
    };
    for (let j = open + 1; j < close; j++) {
      const t = toks[j];
      if (t.t !== 'op') continue;
      if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
      else if (t.v in CLOSERS) depth--;
      else if (t.v === ',' && depth === 0) { flush(j); segStart = j + 1; }
    }
    flush(close);
    return { params, syms };
  }

  // ---------------------------------------------------------------- declarations
  letDecl(kw: Token): void {
    const toks = this.tokens;
    const exported = isKw(toks[this.i - 1], 'export');
    const { names, next } = this.readPattern(this.i + 1);
    const stmtEnd = this.lineEnd(kw.s);
    const detail = this.text(kw.s, stmtEnd).slice(0, 120);
    for (const n of names) {
      this.addSym(this.mkSym(n.v, kw.v === 'let' ? 'constant' : 'variable', n, exported ? toks[this.i - 1].s : kw.s, detail, { exported, declEnd: stmtEnd }));
    }
    this.i = Math.max(next, this.i + 1);
  }

  fnDecl(): void {
    const toks = this.tokens;
    const kw = toks[this.i];
    let declStart = kw.s;
    let exported = false;
    for (let k = this.i - 1; k >= 0 && k >= this.i - 2; k--) {
      if (isKw(toks[k], 'async')) declStart = toks[k].s;
      else if (isKw(toks[k], 'export')) { declStart = toks[k].s; exported = true; }
      else break;
    }
    let j = this.i + 1;
    const nameTok = toks[j] && toks[j].t === 'id' ? toks[j] : null;
    if (nameTok) j++;
    if (!isOp(toks[j], '(')) {
      if (nameTok) this.addSym(this.mkSym(nameTok.v, 'function', nameTok, declStart, `fn ${nameTok.v}`, { exported }));
      this.i = j;
      return;
    }
    const close = this.matchClose(j);
    const { params, syms } = this.parseParams(j, close);
    const sig = `${nameTok ? nameTok.v : 'fn'}(${params.map((p) => p.label).join(', ')})`;
    let sym: Sym | undefined;
    if (nameTok) {
      sym = this.addSym(this.mkSym(nameTok.v, 'function', nameTok, declStart, `${isKw(toks[this.i - 1], 'async') ? 'async ' : ''}fn ${sig}`, { params, exported }));
    }
    this.functionBody(close + 1, sym, syms, params);
  }

  /** After a parameter list: optional return type, then `=> expr`, `{ block }` or a foreign block. */
  functionBody(j: number, sym: Sym | undefined, syms: Sym[], params: Param[]): void {
    const toks = this.tokens;
    if (isOp(toks[j], ':') || isOp(toks[j], '->')) {
      const retStart = toks[j + 1];
      j++;
      while (j < toks.length && toks[j].t !== 'eof' && !isOp(toks[j], '=>') && !isOp(toks[j], '{') && toks[j].t !== 'foreign' && !toks[j].nl) j++;
      if (sym && retStart && j > 0) sym.detail += ` -> ${this.text(retStart.s, toks[j - 1].e)}`;
    }
    const body = toks[j];
    if (isOp(body, '=>')) {
      this.i = j;
      this.arrowBody(syms, sym);
    } else if (isOp(body, '{')) {
      this.pending = { syms, owner: sym, kind: 'block', depth: this.brackets.length };
      this.i = j;
    } else if (body && body.t === 'foreign') {
      if (sym) { sym.declEnd = body.e; sym.detail += ` ${body.v.jsx ? (body.v.lang === 'ts' ? 'tsx' : 'jsx') : body.v.lang} { … }`; }
      this.foreign(body, false, { name: sym ? sym.name : 'f', params: params.map((p) => p.name) });
      this.i = j + 1;
    } else {
      this.i = j;
    }
  }

  classDecl(): void {
    const toks = this.tokens;
    const kw = toks[this.i];
    const exported = isKw(toks[this.i - 1], 'export');
    const nameTok = toks[this.i + 1];
    if (!nameTok || nameTok.t !== 'id') { this.i++; return; }
    let j = this.i + 2;
    let superName: string | undefined;
    if (isKw(toks[j], 'extends')) {
      const a = toks[j + 1];
      j++;
      while (j < toks.length && toks[j].t !== 'eof' && !isOp(toks[j], '{') && !(toks[j].nl && j > this.i + 3)) j++;
      if (a && j > 0) superName = this.text(a.s, toks[j - 1].e);
    }
    const detail = `class ${nameTok.v}${superName ? ` extends ${superName}` : ''}`;
    const sym = this.addSym(this.mkSym(nameTok.v, 'class', nameTok, exported ? toks[this.i - 1].s : kw.s, detail, { exported, superName }));
    if (isOp(toks[j], '{')) this.pending = { syms: [], owner: sym, kind: 'class', depth: this.brackets.length };
    this.i = j;
  }

  /** A member at the start of a statement in a class body. Returns false if not recognised. */
  classMember(): boolean {
    const toks = this.tokens;
    const cls = this.scope.owner;
    if (!cls) return false;
    const start = toks[this.i];
    let j = this.i;
    let isStatic = false;
    if (isKw(toks[j], 'static')) { isStatic = true; j++; }
    if (isKw(toks[j], 'async')) j++;
    let accessor: string | null = null;
    if (toks[j]?.t === 'id' && (toks[j].v === 'get' || toks[j].v === 'set') && isName(toks[j + 1]) && !isOp(toks[j + 1], '(')) {
      accessor = toks[j].v; j++;
    }
    if (isKw(toks[j], 'fn')) j++;
    const nameTok = toks[j];
    if (!isName(nameTok)) return false;
    const owner = cls.name;
    if (isOp(toks[j + 1], '(')) {
      const close = this.matchClose(j + 1);
      const { params, syms } = this.parseParams(j + 1, close);
      const kind: SymKind = accessor ? 'property' : 'method';
      const prefix = accessor ? `${accessor} ` : isStatic ? 'static fn ' : nameTok.v === 'init' ? '' : 'fn ';
      const sym = this.mkSym(nameTok.v, kind, nameTok, start.s, `${prefix}${owner}.${nameTok.v}(${params.map((p) => p.label).join(', ')})`, { params, isStatic, hoisted: true });
      cls.children.push(sym);
      this.symbols.push(sym);
      if (nameTok.v === 'init') {
        // init(self.name, self.age = 1) declares fields
        for (const p of syms) {
          const at = this.src.lastIndexOf('self', p.start);
          if (at >= 0 && /^self\s*\.\s*$/.test(this.src.slice(at, p.start)) && !cls.children.some((c) => c.name === p.name)) {
            const f = this.mkSym(p.name, 'field', { s: p.start, e: p.end }, p.start, `(field) ${owner}.${p.name}`);
            cls.children.push(f);
            this.symbols.push(f);
          }
        }
      }
      this.functionBody(close + 1, sym, syms, params);
      return true;
    }
    if (accessor) {
      const sym = this.mkSym(nameTok.v, 'property', nameTok, start.s, `${accessor} ${owner}.${nameTok.v}`, { isStatic, hoisted: true });
      cls.children.push(sym);
      this.symbols.push(sym);
      this.functionBody(j + 1, sym, [], []);
      return true;
    }
    const after = toks[j + 1];
    if (isOp(after, '=') || isOp(after, ':') || !after || after.nl || after.t === 'eof' || isOp(after, '}') || isOp(after, ';')) {
      const sym = this.mkSym(nameTok.v, 'field', nameTok, start.s, `${isStatic ? 'static ' : ''}${owner}.${this.text(nameTok.s, this.lineEnd(nameTok.s))}`.slice(0, 120), { isStatic, hoisted: true });
      cls.children.push(sym);
      this.symbols.push(sym);
      this.i = j + 1;
      return true;
    }
    return false;
  }

  useDecl(): void {
    const toks = this.tokens;
    const kw = toks[this.i];
    let j = this.i + 1;
    let lang = 'krasl';
    const l = toks[j];
    if (l && l.t === 'id' && LANG_ALIASES[l.v] && toks[j + 1] && !toks[j + 1].nl && (toks[j + 1].t === 'str' || isName(toks[j + 1]))) {
      lang = LANG_ALIASES[l.v];
      j++;
    }
    const specTok = toks[j];
    if (!specTok || specTok.nl && j > this.i + 1) { this.i = j; return; }
    let spec = '';
    let specEnd = specTok.e;
    if (specTok.t === 'str') { spec = String(specTok.v); j++; }
    else if (isName(specTok)) {
      spec = specTok.v; j++;
      while (toks[j] && !toks[j].nl && toks[j].t === 'op' && ['.', '/', '-', ':', '@'].includes(toks[j].v) && isName(toks[j + 1]) && !toks[j + 1].nl) {
        spec += toks[j].v + toks[j + 1].v;
        specEnd = toks[j + 1].e;
        j += 2;
      }
    } else { this.i = j; return; }
    const stmtEnd = this.lineEnd(kw.s);
    const detail = this.text(kw.s, stmtEnd).slice(0, 120);
    const use = (name: string | null) => ({ lang, spec, name, specStart: specTok.s, specEnd });
    let bound = false;
    if (isKw(toks[j], 'as') && toks[j + 1]?.t === 'id') {
      const a = toks[j + 1];
      this.addSym(this.mkSym(a.v, 'import', a, kw.s, detail, { use: use(null), declEnd: stmtEnd }));
      bound = true;
      j += 2;
    }
    if (isOp(toks[j], '{') && !toks[j].nl) {
      const close = this.matchClose(j);
      let k = j + 1;
      while (k < close) {
        const n = toks[k];
        if (isName(n) || n.t === 'str') {
          let local = n;
          if (isKw(toks[k + 1], 'as') && toks[k + 2]?.t === 'id') { local = toks[k + 2]; k += 2; }
          const imported = String(n.v);
          this.addSym(this.mkSym(String(local.v), 'import', local, kw.s, `use ${lang === 'krasl' ? '' : lang + ' '}${JSON.stringify(spec)} { ${imported}${local !== n ? ` as ${local.v}` : ''} }`, { use: use(imported), declEnd: stmtEnd }));
        }
        k++;
      }
      bound = true;
      j = close + 1;
    }
    if (!bound) {
      const alias = defaultAlias(lang, spec);
      if (alias) this.addSym(this.mkSym(alias, 'import', { s: specTok.s, e: specEnd }, kw.s, detail, { use: use(null), declEnd: stmtEnd }));
    }
    this.i = Math.max(j, this.i + 1);
  }

  forDecl(): void {
    const toks = this.tokens;
    const kw = toks[this.i];
    const r1 = this.readPattern(this.i + 1);
    let names = r1.names;
    let j = r1.next;
    if (isOp(toks[j], ',')) { const r2 = this.readPattern(j + 1); names = names.concat(r2.names); j = r2.next; }
    if (!isKw(toks[j], 'in')) { this.i = Math.max(j, this.i + 1); return; }
    const syms = names.map((n) => this.mkSym(n.v, 'variable', n, kw.s, `(loop) ${n.v}`));
    const inComprehension = this.brackets.length > 0 && this.brackets[this.brackets.length - 1].ch !== '{';
    if (inComprehension) for (const s of syms) this.addSym(s);
    else this.pending = { syms, kind: 'block', depth: this.brackets.length };
    this.i = j + 1;
  }

  // ---------------------------------------------------------------- foreign code & strings
  foreign(t: Token, statement: boolean, fn?: Region['fn']): void {
    const tag = /^[A-Za-z]+/.exec(this.src.slice(t.s, t.s + 12))?.[0] ?? String(t.v.lang);
    const mode = t.v.mode as Region['mode'];
    let start: number, end: number;
    if (mode === 'block') { start = this.src.indexOf('{', t.s + tag.length) + 1; end = t.e - 1; }
    else if (mode === 'line') { start = t.s + tag.length + 1; end = t.e; }
    else { start = t.s + tag.length + 1; end = Math.max(start, t.e - 1); }
    this.regions.push({ lang: t.v.lang, tag, jsx: !!t.v.jsx, mode, start, end, tokStart: t.s, tokEnd: t.e, fn });
    if (!statement || mode === 'inline' || fn) return;
    // names defined at the top level of a statement-level block flow back into Krasl
    let names: string[] = [];
    try { names = [...definedNames(t.v.lang, t.v.code)]; } catch { names = []; }
    const body = this.src.slice(start, end);
    for (const name of names) {
      const m = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`).exec(body);
      const at = m ? start + m.index : t.s;
      this.addSym(this.mkSym(name, 'foreign', { s: at, e: at + name.length }, t.s, `(${t.v.lang}) ${name}`, { lang: t.v.lang, declEnd: t.e }));
    }
  }

  template(t: Token): void {
    if (!Array.isArray(t.v)) return;
    for (const part of t.v as Array<string | { expr: string; pos: number }>) {
      if (!part || typeof part !== 'object' || typeof part.expr !== 'string') continue;
      this.interps.push([part.pos, part.pos + part.expr.length]);
      // foreign code inside an interpolation: "{js`new Date().getFullYear()`}"
      const sub = new Builder(part.expr);
      sub.run();
      for (const r of sub.regions) {
        this.regions.push({ ...r, start: r.start + part.pos, end: r.end + part.pos, tokStart: r.tokStart + part.pos, tokEnd: r.tokEnd + part.pos });
      }
      for (const [a, b] of sub.interps) this.interps.push([a + part.pos, b + part.pos]);
      for (const [a, b] of sub.strings) this.strings.push([a + part.pos, b + part.pos]);
    }
  }
}

export function analyze(text: string): Analysis {
  const src = text.replace(/\r\n/g, '\n');
  const b = new Builder(src);
  b.run();
  const lineStarts = [0];
  for (let k = 0; k < src.length; k++) if (src.charCodeAt(k) === 10) lineStarts.push(k + 1);
  b.strings.sort((x, y) => x[0] - y[0]);
  b.interps.sort((x, y) => x[0] - y[0]);
  b.regions.sort((x, y) => x.start - y.start);
  return { src, lineStarts, tokens: b.tokens, root: b.root, symbols: b.symbols, regions: b.regions, strings: b.strings, interps: b.interps };
}

// ------------------------------------------------------------------ queries

export function offsetAt(a: Analysis, line: number, character: number): number {
  if (line >= a.lineStarts.length) return a.src.length;
  const ls = a.lineStarts[Math.max(0, line)];
  const le = line + 1 < a.lineStarts.length ? a.lineStarts[line + 1] - 1 : a.src.length;
  return Math.min(ls + Math.max(0, character), le);
}

export function positionAt(a: Analysis, off: number): { line: number; character: number } {
  let lo = 0, hi = a.lineStarts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (a.lineStarts[mid] <= off) lo = mid; else hi = mid - 1; }
  return { line: lo, character: off - a.lineStarts[lo] };
}

export function scopeAt(a: Analysis, off: number): Scope {
  let s = a.root;
  for (;;) {
    const child = s.children.find((c) => c.start <= off && off <= c.end && !(c.kind !== 'line' && off === c.start));
    if (!child) return s;
    s = child;
  }
}

/** Symbols visible at `off`, innermost first (later declarations shadow earlier ones). */
export function visibleSymbols(a: Analysis, off: number): Sym[] {
  const seen = new Set<string>();
  const out: Sym[] = [];
  for (let s: Scope | null = scopeAt(a, off); s; s = s.parent) {
    for (let k = s.symbols.length - 1; k >= 0; k--) {
      const sym = s.symbols[k];
      if (seen.has(sym.name)) continue;
      if (!(sym.hoisted || sym.kind === 'parameter' || sym.start <= off)) continue;
      // a binding is not visible inside its own initializer name position
      seen.add(sym.name);
      out.push(sym);
    }
  }
  return out;
}

export function resolve(a: Analysis, name: string, off: number): Sym | undefined {
  return visibleSymbols(a, off).find((s) => s.name === name);
}

export function regionAt(a: Analysis, off: number): Region | undefined {
  // innermost (regions inside interpolations are pushed after their string)
  let best: Region | undefined;
  for (const r of a.regions) if (r.start <= off && off <= r.end && (!best || r.end - r.start < best.end - best.start)) best = r;
  return best;
}

export function inInterpolation(a: Analysis, off: number): boolean {
  return a.interps.some(([s, e]) => s <= off && off <= e);
}

/** Is `off` inside string text (not inside an interpolation of that string)? */
export function inString(a: Analysis, off: number): boolean {
  let inner: [number, number] | undefined;
  for (const r of a.strings) if (r[0] < off && off < r[1] && (!inner || r[1] - r[0] < inner[1] - inner[0])) inner = r;
  if (inner) {
    const [s, e] = inner;
    return !a.interps.some(([is, ie]) => s < is && ie < e && is <= off && off <= ie);
  }
  // an unterminated string being typed on this line (the lexer skipped its opening quote)
  const ls = a.lineStarts[positionAt(a, off).line];
  const before = a.src.slice(ls, off).replace(/\\./g, '');
  if (before.includes('#')) return false;
  const quotes = before.match(/["']/g) ?? [];
  if (quotes.length % 2 === 0) return false;
  const lastQuote = Math.max(before.lastIndexOf('"'), before.lastIndexOf("'"));
  const tail = before.slice(lastQuote);
  return !(tail.startsWith('"') && /\{[^}]*$/.test(tail));
}

/** Index of the last token that starts before `off`. */
export function tokenIndexBefore(a: Analysis, off: number): number {
  let lo = 0, hi = a.tokens.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (a.tokens[mid].s < off) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

export function tokenAt(a: Analysis, off: number): Token | undefined {
  const k = tokenIndexBefore(a, off + 1);
  const t = a.tokens[k];
  return t && t.s <= off && off < t.e ? t : undefined;
}

export function inComment(a: Analysis, off: number): boolean {
  const k = tokenIndexBefore(a, off);
  const prev = a.tokens[k];
  if (prev && prev.e > off) return false; // inside a token
  const gapStart = prev ? prev.e : 0;
  const gap = a.src.slice(gapStart, off);
  const opens = gap.split('#[').length - 1;
  const closes = gap.split(']#').length - 1;
  if (opens > closes) return true;
  const lastLine = gap.slice(gap.lastIndexOf('\n') + 1);
  return /#(?!\[)/.test(lastLine.replace(/#\[[\s\S]*?\]#/g, ''));
}

export function wordAt(a: Analysis, off: number): { word: string; start: number; end: number } | undefined {
  const re = /[A-Za-z0-9_$À-￿]/;
  let s = off, e = off;
  while (s > 0 && re.test(a.src[s - 1])) s--;
  while (e < a.src.length && re.test(a.src[e])) e++;
  if (s === e || /[0-9]/.test(a.src[s])) return undefined;
  return { word: a.src.slice(s, e), start: s, end: e };
}

/** Members of a class, including inherited ones from classes in the same document. */
export function classMembers(a: Analysis, cls: Sym, seen = new Set<Sym>()): Sym[] {
  if (seen.has(cls)) return [];
  seen.add(cls);
  const out = [...cls.children];
  if (cls.superName) {
    const sup = a.symbols.find((s) => s.kind === 'class' && s.name === cls.superName);
    if (sup) for (const m of classMembers(a, sup, seen)) if (!out.some((o) => o.name === m.name)) out.push(m);
  }
  return out;
}

export function enclosingClassAt(a: Analysis, off: number): Sym | undefined {
  for (let s: Scope | null = scopeAt(a, off); s; s = s.parent) if (s.kind === 'class' && s.owner) return s.owner;
  return undefined;
}

export interface CallContext {
  callee: string;
  /** object of a method call (`self`, a module alias), if any */
  object?: string;
  activeParameter: number;
  namedArg?: string;
  openOffset: number;
}

/** The call whose argument list contains `off`, if any. */
export function callContext(a: Analysis, off: number): CallContext | undefined {
  const toks = a.tokens;
  let k = tokenIndexBefore(a, off);
  let depth = 0;
  let commas = 0;
  let segStart = -1;
  for (let steps = 0; k >= 0 && steps < 2000; k--, steps++) {
    const t = toks[k];
    if (t.t !== 'op') continue;
    if (t.v === ')' || t.v === ']' || t.v === '}') depth++;
    else if (t.v === '(' || t.v === '[' || t.v === '{') {
      if (depth === 0) {
        if (t.v !== '(') return undefined;
        const callee = toks[k - 1];
        if (!callee || callee.t !== 'id') return undefined;
        let object: string | undefined;
        if (isOp(toks[k - 2], '.') && isName(toks[k - 3])) object = String(toks[k - 3].v);
        // named argument in the current segment: `f(a, sep=|`
        let namedArg: string | undefined;
        const first = toks[(segStart >= 0 ? segStart : k) + 1];
        const eq = toks[(segStart >= 0 ? segStart : k) + 2];
        if (first && first.t === 'id' && isOp(eq, '=') && eq.e <= off) namedArg = first.v;
        return { callee: callee.v, object, activeParameter: commas, namedArg, openOffset: t.s };
      }
      depth--;
    } else if (t.v === ',' && depth === 0) {
      if (segStart < 0) segStart = k;
      commas++;
    }
    if (t.nl && depth === 0 && steps > 200) return undefined;
  }
  return undefined;
}
