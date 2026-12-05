// Symbol and scope analysis for Krasl documents.
//
// This deliberately does not use the compiler's parser: the parser stops at the first error,
// and editor features have to keep working while code is half typed. Instead the document is
// tokenised with the compiler's own lexer (so strings, interpolation and embedded foreign code
// are split exactly as the compiler splits them), with error recovery, and a single forgiving
// pass over the tokens recognises declarations and builds a scope tree.
import { Lexer, type Token } from 'krasl-lexer';
import { LANG_ALIASES, definedNames, freeIdentifiers, scanForeign } from '@krasl/krasl/compiler/foreign';

export type SymKind =
  | 'variable' | 'constant' | 'function' | 'class' | 'method' | 'field' | 'property'
  | 'parameter' | 'import' | 'foreign';

export interface Range { start: number; end: number }

/** Where a destructured name sits inside the value: list index, dict key, or the rest. */
export type PathSeg = number | string | { rest: true };

export interface Param {
  name: string;
  /** source text of the parameter, e.g. `sep = " "` */
  label: string;
  /** type annotation text (`a: number[]`) */
  annotation?: string;
  /** default value expression */
  default?: Range;
  rest?: boolean;
}

/** An identifier that refers to a declaration (or to nothing we know: sym = null). */
export interface Ref {
  name: string;
  start: number;
  end: number;
  sym: Sym | null;
  /** assignment target (`x = ...`, `x += ...`) */
  write: boolean;
  /** `x = <rhs>`: the assigned expression */
  rhs?: Range;
  /** inside embedded foreign code */
  foreign?: boolean;
}

/** `obj.name` */
export interface MemberRef {
  name: string;
  start: number;
  end: number;
  /** offset of the `.` */
  dot: number;
  write: boolean;
  /** start of the receiver chain (`a.b(c)[0]` in `a.b(c)[0].name`) */
  objStart: number;
}

export interface CallArg extends Range {
  /** named argument `name=value` */
  name?: string;
  nameStart?: number;
  spread?: boolean;
}

export interface Call {
  /** callee name token (identifier before the paren), if any */
  name: string | null;
  calleeStart: number;
  calleeEnd: number;
  /** callee is `obj.name` */
  dotted: boolean;
  /** start of the receiver chain for dotted callees */
  objStart: number;
  /** `f?.(x)` */
  optional?: boolean;
  open: number;
  close: number;
  args: CallArg[];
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

  // ---- inference inputs
  /** type annotation (`let n: int`, `a: number[]`, the return type of a function) */
  annotation?: string;
  /** initializer expression (let/var, class fields, `self.x = ...`) */
  init?: Range;
  /** position of the name inside a destructured value */
  path?: PathSeg[];
  /** loop variables: the iterable, and which part of each item the name takes */
  iter?: Range & { mode: 'elem' | 'key' | 'value' };
  /** match-arm bindings: the subject expression */
  matchSubject?: Range;
  /** function bodies (for return types) */
  bodyRange?: Range & { kind: 'expr' | 'block' | 'foreign' };
  async?: boolean;
  /** lambda parameters: start of the lambda and the parameter's position */
  lambda?: { at: number; index: number };
  /** parameter position in its function */
  paramIndex?: number;
  /** parameter default value */
  default?: Range;
  /** `catch e` */
  catchVar?: boolean;
  /** fields declared by `init(self.x)`: the parameter */
  paramSym?: Sym;
  /** `use ... { name as alias }`: where `name` is written */
  importedName?: Range;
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
  /** match scopes: the subject expression */
  subject?: Range;
  /** the body of a function or lambda: runs later, so outer names declared after it are visible */
  fn?: boolean;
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
  /** identifier references, member accesses and calls, in source order */
  refs: Ref[];
  members: MemberRef[];
  calls: Call[];
  /** references grouped by declaration (declarations themselves are not included) */
  refsBySym: Map<Sym, Ref[]>;
  /** comments: [start, end, isBlock] */
  comments: Array<[number, number, boolean]>;
  /** type annotation ranges (not code) */
  annotations: Array<[number, number]>;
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
  fn?: boolean;
}

class Builder {
  readonly tokens: Token[];
  readonly root: Scope;
  scope: Scope;
  i = 0;
  brackets: Array<{ ch: string; scope?: Scope; tok: number }> = [];
  pending: Pending | null = null;
  pendingMatch: number | null = null;
  pendingSubject: Range | undefined;
  armSyms: { at: number; start: number; syms: Sym[] } | null = null;
  symbols: Sym[] = [];
  regions: Region[] = [];
  strings: Array<[number, number]> = [];
  interps: Array<[number, number]> = [];
  annotations: Array<[number, number]> = [];
  /** token indices of `(` that open parameter lists (not calls) */
  paramParens = new Set<number>();
  /** `use ...` statements and `export { a as b }` aliases: identifiers there are not references */
  skipRanges: Array<[number, number]> = [];
  /** from interpolations: references not resolved inside the interpolation itself */
  subRefs: Ref[] = [];
  subMembers: MemberRef[] = [];
  subCalls: Call[] = [];
  refs: Ref[] = [];
  members: MemberRef[] = [];
  calls: Call[] = [];

  constructor(readonly src: string, readonly isSub = false) {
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
    if (s.owner) {
      s.owner.declEnd = Math.max(s.owner.declEnd, end);
      if ((s.kind === 'line' || s.kind === 'block') && !s.owner.bodyRange) s.owner.bodyRange = { start: s.start, end, kind: s.kind === 'line' ? 'expr' : 'block' };
    }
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

  /** Offset where the expression starting at token k ends (end of statement, or of an argument). */
  exprEnd(k: number, stopAtComma = false): number {
    const toks = this.tokens;
    let depth = 0;
    let last = k - 1;
    for (let j = k; j < toks.length; j++) {
      const t = toks[j];
      if (t.t === 'eof') break;
      if (j > k && depth === 0 && t.nl) {
        const prev = toks[j - 1];
        const cont = (t.t === 'op' && CONT_OPS.has(t.v)) || isKw(t, 'and') || isKw(t, 'or') || isKw(t, 'else') || isKw(t, 'elif') ||
          (prev.t === 'op' && !(prev.v in CLOSERS) && prev.v !== ',' && prev.v !== ';');
        if (!cont) break;
      }
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v in CLOSERS) { if (depth === 0) break; depth--; }
        else if (depth === 0 && (t.v === ';' || (stopAtComma && t.v === ','))) break;
      }
      last = j;
    }
    return last >= k ? toks[last].e : (toks[k]?.s ?? this.src.length);
  }

  /** Skip a type annotation starting at token k; returns the index after it. */
  skipAnnotation(k: number, stops: string[]): { end: number; text: string } {
    const toks = this.tokens;
    let depth = 0;
    let j = k;
    for (; j < toks.length; j++) {
      const t = toks[j];
      if (t.t === 'eof' || (j > k && t.nl && depth === 0)) break;
      if (t.t === 'foreign') break;
      if (t.t === 'op') {
        if (depth === 0 && stops.includes(t.v) && !(j === k && t.v === '{')) break; // `-> {a: int} {`: dict type first
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v in CLOSERS) { if (depth === 0) break; depth--; }
      }
    }
    if (j > k) this.annotations.push([toks[k].s, toks[j - 1].e]);
    return { end: j, text: j > k ? this.text(toks[k].s, toks[j - 1].e) : '' };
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
              const at = toks[top.tok].s;
              syms.forEach((s) => { s.lambda = { at, index: s.paramIndex ?? 0 }; });
              this.arrowBody(syms);
            }
            return;
          }
          case '=>': {
            const prev = toks[this.i - 1];
            let syms: Sym[] = [];
            if (this.armSyms && this.armSyms.at === this.i) {
              // arm bindings are visible from the pattern on (guards use them)
              const arm = this.pushScope('line', this.armSyms.start, undefined, this.armSyms.syms);
              arm.depth = this.brackets.length;
              this.armSyms = null;
              this.i++;
              return;
            } else if (prev && prev.t === 'id' && !isOp(toks[this.i - 2], '.') && !(this.scope.kind === 'match' && prev.v === '_')) {
              syms.push(this.mkSym(prev.v, 'parameter', prev, prev.s, `(parameter) ${prev.v}`, { lambda: { at: prev.s, index: 0 }, paramIndex: 0 }));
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
          case 'match': {
            this.pendingMatch = this.brackets.length;
            // the subject runs up to the `{` of the arms
            let j = this.i + 1, depth = 0;
            while (j < toks.length && toks[j].t !== 'eof') {
              const x = toks[j];
              if (x.t === 'op' && x.v === '{' && depth === 0) break;
              if (x.t === 'op' && (x.v === '(' || x.v === '[' || x.v === '{')) depth++;
              else if (x.t === 'op' && x.v in CLOSERS) { if (depth === 0) break; depth--; }
              j++;
            }
            this.pendingSubject = j > this.i + 1 ? { start: toks[this.i + 1].s, end: toks[j - 1].e } : undefined;
            this.i++;
            return;
          }
          case 'catch': {
            let j = this.i + 1;
            if (isOp(toks[j], '(')) j++;
            const p = toks[j];
            if (p && p.t === 'id') {
              this.pending = { syms: [this.mkSym(p.v, 'variable', p, t.s, `(catch) ${p.v}`, { catchVar: true })], kind: 'block', depth: this.brackets.length };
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
              const f = this.mkSym(name.v, 'field', name, t.s, `(field) ${cls.name}.${name.v}`, { init: { start: toks[this.i + 4]?.s ?? eq.e, end: this.exprEnd(this.i + 4) } });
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
    const subject = this.scope.subject;
    // structured info for the common pattern shapes
    const info = new Map<Token, Partial<Sym>>();
    const first = toks[this.i];
    if (isOp(first, '[') || isOp(first, '{')) {
      for (const n of this.readPatternP(this.i).names) info.set(n.t, { path: n.path });
    } else if (first?.t === 'id' && isOp(toks[this.i + 1], '{') && /^[A-Z]/.test(first.v)) {
      for (const n of this.readPatternP(this.i + 1).names) info.set(n.t, { path: n.path });
    } else if (first?.t === 'id' && isOp(toks[this.i + 1], ':') && isName(toks[this.i + 2])) {
      this.annotations.push([toks[this.i + 2].s, toks[this.i + 2].e]);
      info.set(first, { annotation: String(toks[this.i + 2].v) });
    } else if (first?.t === 'id' && (isOp(toks[this.i + 1], '=>') || isKw(toks[this.i + 1], 'if'))) {
      info.set(first, { path: [] });
    }
    for (let j = this.i; j < toks.length && j < this.i + 200; j++) {
      const t = toks[j];
      if (t.t === 'eof' || (j > this.i && t.nl && depth === 0)) return;
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v in CLOSERS) { if (depth === 0) return; depth--; }
        else if (t.v === '=>' && depth === 0) {
          const syms = names.map((n) => this.mkSym(n.v, 'variable', n, n.s, `(match) ${n.v}`, { matchSubject: subject, ...(info.get(n) ?? {}) }));
          this.armSyms = { at: j, start: toks[this.i].s, syms };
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
    if (p) this.pending = null; // a brace nested deeper (a dict in a for-iterable) leaves it pending
    let kind: Scope['kind'] = p ? p.kind : 'block';
    let subject: Range | undefined;
    if (!p && this.pendingMatch === this.brackets.length) { kind = 'match'; this.pendingMatch = null; subject = this.pendingSubject; this.pendingSubject = undefined; }
    const scope = this.pushScope(kind, t.s, p?.owner, p?.syms);
    if (subject) scope.subject = subject;
    if (p?.fn) scope.fn = true;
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
      this.pending = { syms: params, owner, kind: 'block', depth: this.brackets.length, fn: true };
      this.i++;
      return;
    }
    const arrow = toks[this.i];
    const s = this.pushScope('line', arrow.e, owner, params);
    s.depth = this.brackets.length;
    s.fn = true;
    this.i++;
  }

  // ---------------------------------------------------------------- patterns
  /** Read a binding pattern starting at token k; returns the names it binds and the next index. */
  readPattern(k: number, stop = this.tokens.length): { names: Token[]; next: number } {
    const r = this.readPatternP(k, stop);
    return { names: r.names.map((n) => n.t), next: r.next };
  }

  /** Like readPattern, with the path of each name inside the destructured value. */
  readPatternP(k: number, stop = this.tokens.length, path: PathSeg[] = []): { names: Array<{ t: Token; path: PathSeg[]; default?: Range }>; next: number } {
    const toks = this.tokens;
    const names: Array<{ t: Token; path: PathSeg[]; default?: Range }> = [];
    const t = toks[k];
    if (!t || k >= stop) return { names, next: k };
    if (t.t === 'id') return { names: [{ t, path }], next: k + 1 };
    if (isOp(t, '[') || isOp(t, '{')) {
      const close = Math.min(this.matchClose(k), stop);
      const dict = t.v === '{';
      let j = k + 1;
      let index = 0;
      while (j < close) {
        const e = toks[j];
        if (isOp(e, ',')) { j++; index++; continue; }
        if (isOp(e, '...')) { const r = this.readPatternP(j + 1, close, [...path, { rest: true }]); names.push(...r.names); j = r.next; }
        else if (dict && (isName(e) || e.t === 'str') && isOp(toks[j + 1], ':')) {
          const r = this.readPatternP(j + 2, close, [...path, String(e.v)]); names.push(...r.names); j = r.next;
        } else if (dict && isName(e)) { if (e.t === 'id') names.push({ t: e, path: [...path, e.v] }); j++; }
        else { const r = this.readPatternP(j, close, [...path, index]); names.push(...r.names); j = Math.max(r.next, j + 1); }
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
    this.paramParens.add(open);
    let segStart = open + 1;
    let depth = 0;
    const flush = (end: number) => {
      if (end <= segStart) return;
      const a = toks[segStart], b = toks[end - 1];
      const label = this.text(a.s, b.e);
      let names: Array<{ t: Token; path: PathSeg[] }> = [];
      let after = segStart;
      const rest = isOp(a, '...');
      if (rest) { const n = toks[segStart + 1]; if (n && n.t === 'id') names = [{ t: n, path: [] }]; after = segStart + 2; }
      else if (isKw(a, 'self') && isOp(toks[segStart + 1], '.') && isName(toks[segStart + 2])) { names = [{ t: toks[segStart + 2], path: [] }]; after = segStart + 3; }
      else { const r = this.readPatternP(segStart, end); names = r.names; after = r.next; }
      let annotation: string | undefined;
      let def: Range | undefined;
      if (isOp(toks[after], ':') && after < end) {
        const ann = this.skipAnnotation(after + 1, ['=', ',', ')']);
        annotation = ann.text || undefined;
        after = ann.end;
      }
      if (isOp(toks[after], '=') && after + 1 < end) def = { start: toks[after + 1].s, end: toks[end - 1].e };
      const single = names.length === 1 && !isOp(a, '[') && !isOp(a, '{');
      const index = params.length;
      params.push({ name: single ? names[0].t.v : label, label, annotation, default: def, rest: rest || undefined });
      for (const n of names) {
        syms.push(this.mkSym(n.t.v, 'parameter', n.t, n.t.s, `(parameter) ${single ? label : n.t.v}`, {
          paramIndex: index, annotation: single ? annotation : undefined, default: single ? def : undefined, path: single ? undefined : n.path,
        }));
      }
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
    const { names, next } = this.readPatternP(this.i + 1);
    let j = next;
    let annotation: string | undefined;
    if (isOp(toks[j], ':')) {
      const ann = this.skipAnnotation(j + 1, ['=']);
      annotation = ann.text || undefined;
      j = ann.end;
    }
    let init: Range | undefined;
    let stmtEnd = this.lineEnd(kw.s);
    if (isOp(toks[j], '=') && toks[j + 1] && toks[j + 1].t !== 'eof') {
      init = { start: toks[j + 1].s, end: this.exprEnd(j + 1) };
      stmtEnd = Math.max(stmtEnd, init.end);
    }
    const detail = this.text(kw.s, this.lineEnd(kw.s)).slice(0, 120);
    const single = names.length === 1 && names[0].path.length === 0;
    for (const n of names) {
      this.addSym(this.mkSym(n.t.v, kw.v === 'let' ? 'constant' : 'variable', n.t, exported ? toks[this.i - 1].s : kw.s, detail, {
        exported, declEnd: stmtEnd, init, annotation: single ? annotation : undefined, path: single ? undefined : n.path,
      }));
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
      const isAsync = isKw(toks[this.i - 1], 'async');
      sym = this.addSym(this.mkSym(nameTok.v, 'function', nameTok, declStart, `${isAsync ? 'async ' : ''}fn ${sig}`, { params, exported, async: isAsync || undefined }));
    }
    this.functionBody(close + 1, sym, syms, params);
  }

  /** After a parameter list: optional return type, then `=> expr`, `{ block }` or a foreign block. */
  functionBody(j: number, sym: Sym | undefined, syms: Sym[], params: Param[]): void {
    const toks = this.tokens;
    if (isOp(toks[j], ':') || isOp(toks[j], '->')) {
      const ann = this.skipAnnotation(j + 1, ['=>', '{']);
      if (sym && ann.text) { sym.detail += ` -> ${ann.text}`; sym.annotation = ann.text; }
      j = ann.end;
    }
    const body = toks[j];
    if (isOp(body, '=>')) {
      this.i = j;
      this.arrowBody(syms, sym);
    } else if (isOp(body, '{')) {
      this.pending = { syms, owner: sym, kind: 'block', depth: this.brackets.length, fn: true };
      this.i = j;
    } else if (body && body.t === 'foreign') {
      if (sym) {
        sym.declEnd = body.e;
        sym.detail += ` ${body.v.jsx ? (body.v.lang === 'ts' ? 'tsx' : 'jsx') : body.v.lang} { … }`;
        sym.bodyRange = { start: body.s, end: body.e, kind: 'foreign' };
      }
      // the Krasl parameters are locals of the foreign body
      this.pushScope('block', body.s, undefined, syms).fn = true;
      this.foreign(body, false, { name: sym ? sym.name : 'f', params: params.map((p) => p.name) });
      this.popScope(body.e);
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
      accessor = toks[j].v; this.skipRanges.push([toks[j].s, toks[j].e]); j++;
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
            const f = this.mkSym(p.name, 'field', { s: p.start, e: p.end }, p.start, `(field) ${owner}.${p.name}`, { paramSym: p });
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
      let k = j + 1;
      let annotation: string | undefined;
      if (isOp(toks[k], ':')) { const ann = this.skipAnnotation(k + 1, ['=']); annotation = ann.text || undefined; k = ann.end; }
      const init = isOp(toks[k], '=') && toks[k + 1] && toks[k + 1].t !== 'eof' ? { start: toks[k + 1].s, end: this.exprEnd(k + 1) } : undefined;
      const sym = this.mkSym(nameTok.v, 'field', nameTok, start.s, `${isStatic ? 'static ' : ''}${owner}.${this.text(nameTok.s, this.lineEnd(nameTok.s))}`.slice(0, 120), { isStatic, hoisted: true, annotation, init });
      cls.children.push(sym);
      this.symbols.push(sym);
      this.i = isOp(toks[k], '=') ? k + 1 : k;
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
          this.addSym(this.mkSym(String(local.v), 'import', local, kw.s, `use ${lang === 'krasl' ? '' : lang + ' '}${JSON.stringify(spec)} { ${imported}${local !== n ? ` as ${local.v}` : ''} }`, { use: use(imported), declEnd: stmtEnd, importedName: { start: n.s, end: n.e } }));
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
    this.skipRanges.push([kw.s, toks[Math.max(this.i, j - 1)]?.e ?? kw.e]);
    this.i = Math.max(j, this.i + 1);
  }

  forDecl(): void {
    const toks = this.tokens;
    const kw = toks[this.i];
    const r1 = this.readPatternP(this.i + 1);
    let names = r1.names.map((n) => ({ ...n, mode: 'elem' as 'elem' | 'key' | 'value' }));
    let j = r1.next;
    if (isOp(toks[j], ',')) {
      const r2 = this.readPatternP(j + 1);
      names = [...names.map((n) => ({ ...n, mode: 'key' as const })), ...r2.names.map((n) => ({ ...n, mode: 'value' as const }))];
      j = r2.next;
    }
    if (!isKw(toks[j], 'in')) { this.i = Math.max(j, this.i + 1); return; }
    // the iterable: up to the body brace (or the end of a comprehension clause)
    let e = j + 1, depth = 0;
    while (e < toks.length && toks[e].t !== 'eof') {
      const x = toks[e];
      if (x.t === 'op' && (x.v === '{' && depth === 0)) break;
      if (isKw(x, 'if') && depth === 0) break;
      if (isKw(x, 'for') && depth === 0) break;
      if (x.t === 'op' && (x.v === '(' || x.v === '[' || x.v === '{')) depth++;
      else if (x.t === 'op' && x.v in CLOSERS) { if (depth === 0) break; depth--; }
      e++;
    }
    const iterRange = e > j + 1 ? { start: toks[j + 1].s, end: toks[e - 1].e } : undefined;
    const syms = names.map((n) => this.mkSym(n.t.v, 'variable', n.t, kw.s, `(loop) ${n.t.v}`, {
      iter: iterRange ? { ...iterRange, mode: n.mode } : undefined, path: n.path.length ? n.path : undefined,
    }));
    // `for` that does not start a statement belongs to a list/dict comprehension
    const top = this.brackets[this.brackets.length - 1];
    const inComprehension = !!top && (top.ch !== '{' || !this.atStmtStart(this.i));
    // comprehension variables are used before their `for` clause: visible in the whole bracket
    if (inComprehension) for (const s of syms) { s.hoisted = true; this.addSym(s); }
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
      const sub = new Builder(stripFormatSpec(part.expr), true);
      sub.run();
      sub.collect();
      const p = part.pos;
      for (const r of sub.regions) {
        this.regions.push({ ...r, start: r.start + p, end: r.end + p, tokStart: r.tokStart + p, tokEnd: r.tokEnd + p });
      }
      for (const [a, b] of sub.interps) this.interps.push([a + p, b + p]);
      for (const [a, b] of sub.strings) this.strings.push([a + p, b + p]);
      for (const r of sub.refs) {
        if (r.sym) continue; // bound inside the interpolation (a lambda parameter)
        this.subRefs.push({ ...r, start: r.start + p, end: r.end + p, rhs: undefined });
      }
      for (const m of sub.members) this.subMembers.push({ ...m, start: m.start + p, end: m.end + p, dot: m.dot + p, objStart: m.objStart + p });
      for (const c of sub.calls) {
        this.subCalls.push({
          ...c, calleeStart: c.calleeStart + p, calleeEnd: c.calleeEnd + p, objStart: c.objStart + p, open: c.open + p, close: c.close + p,
          args: c.args.map((x) => ({ ...x, start: x.start + p, end: x.end + p, nameStart: x.nameStart === undefined ? undefined : x.nameStart + p })),
        });
      }
    }
  }

  // ---------------------------------------------------------------- post-pass: references, calls, comments

  /** Index of the bracket that opens the one closing at token k. */
  matchOpenBack(k: number): number { return matchOpenBackIn(this.tokens, k); }

  /** Start offset of the postfix chain whose last token is at index j (`a.b(c)[0]`). */
  chainStart(j: number): number { return chainStartIn(this.tokens, j); }

  collect(): void {
    const toks = this.tokens;
    const declAt = new Set<number>();
    for (const s of this.symbols) declAt.add(s.start);
    for (const s of this.symbols) if (s.importedName) declAt.add(s.importedName.start);
    const skip = [...this.annotations, ...this.skipRanges].sort((x, y) => x[0] - y[0]);
    const skipped = (off: number) => {
      let lo = 0, hi = skip.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (skip[mid][1] <= off) lo = mid + 1;
        else if (skip[mid][0] > off) hi = mid - 1;
        else return true;
      }
      return skip.some(([a, b]) => a <= off && off < b);
    };
    const stack: Array<{ ch: string; call: boolean }> = [];
    let lastEnd = 0;
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (!this.isSub) this.comments(lastEnd, t.s);
      lastEnd = t.e;
      if (t.t === 'eof') break;
      const prev = toks[k - 1];
      const next = toks[k + 1];
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') {
          const call = t.v === '(' && !!prev && !t.nl && !this.paramParens.has(k) && !isKw(toks[k - 2], 'fn') &&
            (prev.t === 'id' || isOp(prev, ')') || isOp(prev, ']') || isKw(prev, 'super') || isKw(prev, 'self') || (isOp(prev, '?.') && !!toks[k - 2] && (toks[k - 2].t === 'id' || isOp(toks[k - 2], ')') || isOp(toks[k - 2], ']'))));
          stack.push({ ch: t.v, call });
          if (call) this.recordCall(k);
        } else if (t.v in CLOSERS) {
          stack.pop();
        }
        continue;
      }
      if (t.t !== 'id') continue;
      if (prev && prev.t === 'op' && (prev.v === '.' || prev.v === '?.')) {
        this.members.push({
          name: t.v, start: t.s, end: t.e, dot: prev.s, objStart: this.chainStart(k - 2),
          write: !!next && next.t === 'op' && ASSIGN_OPS.has(next.v),
        });
        continue;
      }
      if (declAt.has(t.s) || skipped(t.s) || t.v === '_') continue;
      const top = stack[stack.length - 1];
      if (isOp(next, ':') && top && top.ch === '{' && (isOp(prev, '{') || isOp(prev, ','))) continue; // dict key
      if (isOp(next, '=') && top && top.ch === '(' && top.call) continue; // named argument
      if (isOp(next, '=') && top && top.ch === '(' && this.paramParens.has(this.matchOpenBack(k))) continue;
      const write = !!next && next.t === 'op' && ASSIGN_OPS.has(next.v) && !(top && top.ch !== '{');
      const rhs = write && next.v === '=' && toks[k + 2] && toks[k + 2].t !== 'eof' ? { start: toks[k + 2].s, end: this.exprEnd(k + 2) } : undefined;
      this.refs.push({ name: t.v, start: t.s, end: t.e, sym: null, write, rhs });
    }
    // Krasl names read by embedded foreign code
    if (!this.isSub) {
      for (const r of this.regions) {
        const code = this.src.slice(r.start, r.end);
        let free: Set<string>;
        let ftoks: Array<{ t: string; v: string; s: number; depth?: number }>;
        try {
          // freeIdentifiers() has no JSX mode; for JSX the JSX-aware token stream is used as is
          // (only names that resolve to Krasl declarations are kept anyway)
          free = r.jsx ? new Set() : new Set(freeIdentifiers(r.lang, code));
          ftoks = scanForeign(r.jsx ? (r.lang === 'ts' ? 'tsx' : 'jsx') : r.lang, code, 0).tokens as typeof ftoks;
        } catch { continue; }
        if (r.jsx) {
          // components used as tags: <Header />, <Icons.Play />
          const tagRe = /<\/?\s*([A-Z][\w$]*)/g;
          let tm: RegExpExecArray | null;
          while ((tm = tagRe.exec(code))) {
            const off = r.start + tm.index + tm[0].length - tm[1].length;
            this.refs.push({ name: tm[1], start: off, end: off + tm[1].length, sym: null, write: false, foreign: true });
          }
        }
        for (let q = 0; q < ftoks.length; q++) {
          const ft = ftoks[q];
          if (ft.t !== 'id' || (!r.jsx && !free.has(ft.v))) continue;
          const p = ftoks[q - 1];
          if (p && p.t === 'op' && ['.', '?.', '$', '@', '::', ':::'].includes(p.v)) continue;
          if (p && p.t === 'op' && p.v === ':' && r.lang === 'lua') continue;
          const n = ftoks[q + 1];
          if (n && n.t === 'op' && n.v === '=' && (ft.depth ?? 0) > 0 && (r.lang === 'py' || r.lang === 'r')) continue;
          const off = r.start + ft.s;
          if (declAt.has(off)) continue;
          this.refs.push({ name: ft.v, start: off, end: off + ft.v.length, sym: null, write: false, foreign: true });
        }
      }
    }
    this.refs.push(...this.subRefs);
    this.members.push(...this.subMembers);
    this.calls.push(...this.subCalls);
    // resolve
    for (const r of this.refs) r.sym = resolveFrom(this.root, r.name, r.start);
    this.refs = this.refs.filter((r) => r.sym || !r.foreign).sort((x, y) => x.start - y.start);
    this.members.sort((x, y) => x.start - y.start);
    this.calls.sort((x, y) => x.open - y.open);
  }

  commentList: Array<[number, number, boolean]> = [];
  comments(a: number, b: number): void {
    const s = this.src;
    let i = a;
    while (i < b) {
      if (s[i] === '#' && s[i + 1] === '[') {
        const start = i;
        let depth = 1; i += 2;
        while (i < s.length && depth > 0) {
          if (s[i] === '#' && s[i + 1] === '[') { depth++; i += 2; }
          else if (s[i] === ']' && s[i + 1] === '#') { depth--; i += 2; }
          else i++;
        }
        this.commentList.push([start, i, true]);
      } else if (s[i] === '#' && !(i === 0 && s[1] === '!')) {
        const start = i;
        while (i < b && s[i] !== '\n') i++;
        this.commentList.push([start, i, false]);
      } else i++;
    }
  }

  recordCall(k: number): void {
    const toks = this.tokens;
    // `f?.(x)`: the callee is the token before `?.`
    const ci = isOp(toks[k - 1], '?.') ? k - 2 : k - 1;
    const prev = toks[ci];
    const close = this.matchClose(k);
    const args: CallArg[] = [];
    let segStart = k + 1, depth = 0;
    const flush = (end: number) => {
      if (end <= segStart) return;
      const a = toks[segStart], b = toks[end - 1];
      const arg: CallArg = { start: a.s, end: b.e };
      if (a.t === 'id' && isOp(toks[segStart + 1], '=') && segStart + 1 < end) { arg.name = a.v; arg.nameStart = a.s; }
      if (isOp(a, '...')) arg.spread = true;
      args.push(arg);
    };
    for (let j = k + 1; j < close; j++) {
      const t = toks[j];
      if (t.t !== 'op') continue;
      if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
      else if (t.v in CLOSERS) depth--;
      else if (t.v === ',' && depth === 0) { flush(j); segStart = j + 1; }
    }
    flush(close);
    const dotted = prev.t === 'id' && !!toks[ci - 1] && toks[ci - 1].t === 'op' && (toks[ci - 1].v === '.' || toks[ci - 1].v === '?.');
    this.calls.push({
      name: prev.t === 'id' ? prev.v : null,
      calleeStart: prev.t === 'id' ? prev.s : this.chainStart(ci),
      calleeEnd: prev.e,
      dotted,
      objStart: dotted ? this.chainStart(ci - 2) : prev.s,
      optional: ci === k - 2 || undefined,
      open: toks[k].s,
      close: toks[close].e,
      args,
    });
  }
}

export function matchOpenBackIn(toks: Token[], k: number): number {
  let depth = 0;
  for (let j = k; j >= 0; j--) {
    const t = toks[j];
    if (t.t !== 'op') continue;
    if (t.v in CLOSERS) depth++;
    else if (t.v === '(' || t.v === '[' || t.v === '{') { depth--; if (depth === 0) return j; }
  }
  return 0;
}

/** Start offset of the postfix chain whose last token is at index j (`a.b(c)[0]`). */
export function chainStartIn(toks: Token[], j: number): number {
  let k = j;
  for (let guard = 0; k >= 0 && guard < 500; guard++) {
    const t = toks[k];
    if (t.t === 'op' && (t.v === ')' || t.v === ']')) {
      const o = matchOpenBackIn(toks, k);
      const p = toks[o - 1];
      const chained = !!p && !toks[o].nl && (p.t === 'id' || p.t === 'str' || p.t === 'tmpl' || isKw(p, 'self') || isKw(p, 'super') || isOp(p, ')') || isOp(p, ']'));
      if (!chained) return toks[o].s;
      k = o - 1;
      continue;
    }
    const p = toks[k - 1];
    if (p && p.t === 'op' && (p.v === '.' || p.v === '?.') && k >= 2) { k -= 2; continue; }
    return t.s;
  }
  return toks[Math.max(0, k)].s;
}


const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '//=', '??=']);
const FORMAT_SPEC = /^(?:.?[<>=^])?[+\- ]?#?0?\d*[,_]?(?:\.\d+)?[bcdeEfFgGnosxX%]?$/;

/** `price:.2f` -> `price` (same rule as the parser), keeping offsets of what remains. */
export function stripFormatSpec(expr: string): string {
  const trimmed = expr.trim();
  const ci = trimmed.lastIndexOf(':');
  if (ci <= 0) return expr;
  const head = trimmed.slice(0, ci), spec = trimmed.slice(ci + 1);
  if (spec !== '' && FORMAT_SPEC.test(spec) && !/[:=!<>]$/.test(head) && !/[?]/.test(head) && !/^\s/.test(spec)) {
    return expr.slice(0, expr.lastIndexOf(':'));
  }
  return expr;
}

function scopeAtRoot(root: Scope, off: number): Scope {
  let s = root;
  for (;;) {
    const child = s.children.find((c) => c.start <= off && off <= c.end && !(c.kind !== 'line' && off === c.start));
    if (!child) return s;
    s = child;
  }
}

function resolveFrom(root: Scope, name: string, off: number): Sym | null {
  let crossed = false; // inside a function body: outer names declared later are visible too
  for (let s: Scope | null = scopeAtRoot(root, off); s; s = s.parent) {
    for (let k = s.symbols.length - 1; k >= 0; k--) {
      const sym = s.symbols[k];
      if (sym.name === name && (crossed || sym.hoisted || sym.kind === 'parameter' || sym.start <= off)) return sym;
    }
    if (s.fn) crossed = true;
  }
  return null;
}

export function analyze(text: string): Analysis {
  const src = text.replace(/\r\n/g, '\n');
  const b = new Builder(src);
  b.run();
  try { b.collect(); } catch { /* references are a bonus; never fail the analysis */ }
  const lineStarts = [0];
  for (let k = 0; k < src.length; k++) if (src.charCodeAt(k) === 10) lineStarts.push(k + 1);
  b.strings.sort((x, y) => x[0] - y[0]);
  b.interps.sort((x, y) => x[0] - y[0]);
  b.regions.sort((x, y) => x.start - y.start);
  const refsBySym = new Map<Sym, Ref[]>();
  for (const r of b.refs) {
    if (!r.sym) continue;
    let list = refsBySym.get(r.sym);
    if (!list) refsBySym.set(r.sym, (list = []));
    list.push(r);
  }
  return {
    src, lineStarts, tokens: b.tokens, root: b.root, symbols: b.symbols, regions: b.regions, strings: b.strings, interps: b.interps,
    refs: b.refs, members: b.members, calls: b.calls, refsBySym, comments: b.commentList, annotations: b.annotations,
  };
}

/** The declaration whose name is at `off`, or the declaration referenced there. */
export function symbolAt(a: Analysis, off: number): { sym: Sym; ref?: Ref } | undefined {
  for (const s of a.symbols) if (s.start <= off && off <= s.end && s.end > s.start && a.src.slice(s.start, s.end) === s.name) return { sym: s };
  const r = refAt(a, off);
  if (r && r.sym) return { sym: r.sym, ref: r };
  return undefined;
}

export function refAt(a: Analysis, off: number): Ref | undefined {
  let lo = 0, hi = a.refs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = a.refs[mid];
    if (r.end < off) lo = mid + 1;
    else if (r.start > off) hi = mid - 1;
    else return r;
  }
  return undefined;
}

export function memberAt(a: Analysis, off: number): MemberRef | undefined {
  return a.members.find((m) => m.start <= off && off <= m.end);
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
  let crossed = false;
  for (let s: Scope | null = scopeAt(a, off); s; s = s.parent) {
    for (let k = s.symbols.length - 1; k >= 0; k--) {
      const sym = s.symbols[k];
      if (seen.has(sym.name)) continue;
      if (!(crossed || sym.hoisted || sym.kind === 'parameter' || sym.start <= off)) continue;
      seen.add(sym.name);
      out.push(sym);
    }
    if (s.fn) crossed = true;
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
