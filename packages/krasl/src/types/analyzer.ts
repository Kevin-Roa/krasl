import type { TokenOf } from '../compiler/ast.js';
import type { BindingInput, Call, CallArg, CallContext, MemberRef, ObjectBinding, Ref, Region } from './contracts.js';

type Span = [number, number];
type PatternBinding = { t: TokenOf<'id' | 'kw'>; path: PathSeg[] };
// Symbol and scope analysis for Krasl documents.
//
// This deliberately does not use the compiler's parser: the parser stops at the first error,
// and editor features have to keep working while code is half typed. Instead the document is
// tokenised with the compiler's own lexer (so strings, interpolation and embedded foreign code
// are split exactly as the compiler splits them), with error recovery, and a single forgiving
// pass over the tokens recognises declarations and builds a scope tree.
import { Lexer } from '../compiler/lexer.js';
import type { LexerPlugins } from '../compiler/lexer.js';
import { LANG_ALIASES, definedNames, freeIdentifiers, scanForeign } from '../compiler/foreign.js';
import { lexerPlugins, pluginHoles, pluginSyntax } from '../compiler/plugin-syntax.js';
import type { Analysis, Sym, SymKind, Scope, Range, Token, Param, PathSeg, Guard } from './index.js';

type TypeParamList = { syms: Sym[], close: number, range: Range };


const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
const CONT_OPS = new Set(['.', '?.', '|>', '&&', '||', '??', '=>']);

function isOp<V extends string>(t: Token | undefined, v: V): t is TokenOf<'op'> & { v: V } {
  return !!t && t.t === 'op' && t.v === v;
}
function isKw<V extends string>(t: Token | undefined, v: V): t is TokenOf<'kw'> & { v: V } {
  return !!t && t.t === 'kw' && t.v === v;
}
function isName(t: Token | undefined): t is TokenOf<'id' | 'kw'> {
  return !!t && (t.t === 'id' || t.t === 'kw');
}

/** Tokenise with the compiler's lexer, skipping a character whenever it throws. */
export function tokenize(src: string, base = 0, plugins?: LexerPlugins): Token[] {
  const out: Token[] = [];
  let lx;
  try {
    lx = new Lexer(src, '<krasl>', plugins);
    lx.allowUnterminatedEmbeds = true;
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
    let tok;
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
export function defaultAlias(lang: string, spec: string) {
  if (lang === 'py' && !/[/\\]|\.py$/.test(spec)) return spec.split('.')[0];
  let base = spec.replace(/^node:/, '').replace(/^@[^/]+\//, '');
  base = base.split(/[/\\]/).pop() ?? base;
  base = base.replace(/\.(krasl|kr|js|mjs|cjs|ts|mts|jsx|tsx|py|pyi|R|r|lua|json|ya?ml|toml|s?css|html|svg|mdx?|markdown)$/i, '');
  base = base.replace(/[-.](\w)/g, (_, c) => c.toUpperCase()).replace(/[^\w$]/g, '_');
  if (/^\d/.test(base)) base = '_' + base;
  return base;
}

class Builder {
  src: string;
  isSub: boolean;
  registry: import('../language.js').LanguageRegistry | undefined;

  tokens: Token[];
  root: Scope;
  scope: Scope;
  i = 0;
  brackets: Array<{ ch: string, scope?: Scope, tok: number }> = [];
  pending: { syms: Sym[], owner?: Sym, kind: Scope['kind'], depth: number, fn?: boolean } | null = null;
  pendingMatch: number | null = null;
  pendingSubject: Range | undefined;
  armSyms: { at: number, start: number, syms: Sym[] } | null = null;
  symbols: Sym[] = [];
  regions: Region[] = [];
  strings: Span[] = [];
  interps: Span[] = [];
  annotations: Span[] = [];
  /** Annotation ranges extended to include the space where a type is expected. */
  typePositions: Span[] = [];
  objectBindings: import('./index.js').ObjectBinding[] = [];
  importLists: Array<Range & { module: Sym }> = [];
  /** token indices of `(` that open parameter lists (not calls) */
  paramParens = new Set<number>();
  /** `use ...` statements and `export { a as b }` aliases: identifiers there are not references */
  skipRanges: Span[] = [];
  /** from interpolations: references not resolved inside the interpolation itself */
  subRefs: Ref[] = [];
  subMembers: MemberRef[] = [];
  subCalls: Call[] = [];
  refs: Ref[] = [];
  members: MemberRef[] = [];
  calls: Call[] = [];

  /** `if` / `elif` / `while` condition waiting for its body brace */
  pendingGuard: Guard | null = null;
  /** per bracket depth: the conditions of the last if/elif chain that closed there */
  ifChains = new Map<number, { conds: Range[]; chain: number }>();
  /** type parameter lists, wrapped in their own scopes after the walk */
  tparamScopes: Array<{ start: number, owner: Sym | null, syms: Sym[] }> = [];

  constructor(src: string, isSub = false, registry?: import('../language.js').LanguageRegistry) {
    this.src = src;
    this.isSub = isSub;
    this.registry = registry;
    this.tokens = tokenize(src, 0, lexerPlugins(registry));
    this.root = { kind: 'module', start: 0, end: src.length, parent: null, symbols: [], children: [] };
    this.scope = this.root;
  }

  run() {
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
    const groups = new Map<Scope, Map<string, Sym[]>>();
    for (const sym of this.symbols) {
      if (sym.kind !== 'function' && sym.kind !== 'method') continue;
      const scope = sym.scope ?? scopeAtRoot(this.root, sym.start);
      let group = groups.get(scope);
      if (!group) groups.set(scope, group = new Map());
      const key = `${sym.isStatic ? 'static ' : ''}${sym.name}`;
      if (sym.overloadSignature) {
        if (!group.has(key)) group.set(key, []);
        group.get(key)?.push(sym);
      } else if (group.has(key)) {
        sym.overloads = group.get(key);
        group.delete(key);
      }
    }
    this.wrapTypeParamScopes();
  }

  /**
   * Give each type parameter list its own scope, spanning from the `[` to the end of the
   * declaration, so `T` resolves in the parameters, the return type and the body.
   */
  wrapTypeParamScopes() {
    for (const tp of this.tparamScopes) {
      const end = tp.owner ? Math.max(tp.owner.declEnd, tp.start) : tp.start;
      const container = scopeAtRoot(this.root, tp.start);
      const s: Scope = { kind: 'block', start: tp.start, end, parent: container, symbols: [], children: [], typeParams: true };
      const moved = container.children.filter((c) => c.start >= tp.start && c.end <= end);
      container.children = container.children.filter((c) => !moved.includes(c));
      for (const c of moved) c.parent = s;
      s.children = moved;
      const at = container.children.findIndex((c) => c.start > tp.start);
      container.children.splice(at < 0 ? container.children.length : at, 0, s);
      for (const sym of tp.syms) { sym.scope = s; s.symbols.push(sym); this.symbols.push(sym); }
    }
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

  popScope(end: number) {
    const s = this.scope;
    if (!s.parent) return;
    s.end = end;
    if (s.guard) {
      // does the block always leave (its last statement returns, throws, breaks or exits)?
      const k = s.lastStmt;
      const last = k === undefined ? undefined : this.tokens[k];
      s.guard.exits = !!last && (isKw(last, 'return') || isKw(last, 'throw') || isKw(last, 'break') || isKw(last, 'continue') ||
        (last.t === 'id' && last.v === 'exit' && isOp(this.tokens[(k ?? 0) + 1], '(')));
      if (s.guard.kind !== 'while') {
        this.ifChains.set(s.guard.depth, { conds: [...s.guard.prev, ...(s.guard.cond ? [s.guard.cond] : [])], chain: s.guard.chain });
      }
    }
    if (s.owner) {
      s.owner.declEnd = Math.max(s.owner.declEnd, end);
      if ((s.kind === 'line' || s.kind === 'block') && !s.owner.bodyRange) s.owner.bodyRange = { start: s.start, end, kind: s.kind === 'line' ? 'expr' : 'block' };
    }
    this.scope = s.parent;
  }

  closeLineScopes(t: Token) {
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

  addSym(sym: Sym) {
    sym.scope = this.scope;
    this.scope.symbols.push(sym);
    this.symbols.push(sym);
    return sym;
  }

  mkSym(name: string, kind: SymKind, nameTok: Pick<Token, 's' | 'e'>, declStart: number, detail: string, extra: Partial<Sym> = {}): Sym {
    return {
      name, kind, start: nameTok.s, end: nameTok.e, declStart, declEnd: this.lineEnd(nameTok.e),
      detail, children: [], scope: null, hoisted: kind === 'function' || kind === 'class', ...extra,
    };
  }

  lineEnd(off: number) {
    const k = this.src.indexOf('\n', off);
    return k < 0 ? this.src.length : k;
  }

  text(a: number, b: number) {
    return this.src.slice(a, b).replace(/\s+/g, ' ').trim();
  }

  atStmtStart(k: number) {
    if (k === 0) return true;
    const t = this.tokens[k];
    const p = this.tokens[k - 1];
    return !!t.nl || isOp(p, '{') || isOp(p, '}') || isOp(p, ';');
  }

  /** Index of the token closing the bracket opened at `k` (or the last token). */
  matchClose(k: number) {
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
  exprEnd(k: number, stopAtComma = false) {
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
  skipAnnotation(k: number, stops: string[], kwStops?: string[]) {
    const toks = this.tokens;
    let depth = 0;
    let j = k;
    for (; j < toks.length; j++) {
      const t = toks[j];
      if (t.t === 'eof') break;
      if (t.nl && depth === 0) {
        const nextDeclaration = t.t === 'kw' && ['let', 'var', 'class', 'export', 'use', 'return'].includes(t.v) ||
          t.t === 'id' && (t.v === 'type' || t.v === 'interface') && this.isTypeDecl(j);
        if (j > k || nextDeclaration) break;
      }
      if (t.t === 'foreign') break;
      if (kwStops && depth === 0 && t.t === 'kw' && kwStops.includes(t.v)) break;
      if (t.t === 'op') {
        if (depth === 0 && stops.includes(t.v) && !(j === k && t.v === '{')) break; // `-> {a: int} {`: dict type first
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v in CLOSERS) { if (depth === 0) break; depth--; }
      }
    }
    this.annotationRange(k, j);
    return { end: j, text: j > k ? this.text(toks[k].s, toks[j - 1].e) : '', start: toks[k]?.s ?? 0 };
  }

  annotationRange(first: number, after: number) {
    const start = this.tokens[first - 1].e;
    const last = this.tokens[after - 1].e;
    const next = this.tokens[after];
    const end = next && !next.nl ? next.s : this.lineEnd(last);
    this.typePositions.push([start, end]);
    if (after > first) this.annotations.push([this.tokens[first].s, last]);
  }

  /** Token index just past a type expression starting at k (`type X = <type>`). */
  typeExprEnd(k: number) {
    const toks = this.tokens;
    let depth = 0, j = k;
    for (; j < toks.length; j++) {
      const t = toks[j];
      if (t.t === 'eof' || t.t === 'foreign') break;
      if (j > k && t.nl && depth === 0 && !isOp(t, '|') && !isOp(t, '&')) {
        // a line ending in an operator continues: `type X =` / `A |` / `fn() ->`
        const prev = toks[j - 1];
        if (!(prev.t === 'op' && ['|', '&', '=', '->', ','].includes(prev.v))) break;
      }
      if (t.t === 'op') {
        if (depth === 0 && t.v === ';') break;
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v in CLOSERS) { if (depth === 0) break; depth--; }
      }
    }
    return j;
  }

  /** `[T, U: Bound = Default]` at token `open`: type parameter symbols. */
  parseTypeParamsAt(open: number): TypeParamList {
    const toks = this.tokens;
    const close = this.matchClose(open);
    const syms: Sym[] = [];
    let depth = 0, expectName = true;
    for (let j = open + 1; j < close; j++) {
      const t = toks[j];
      if (expectName && t.t === 'id' && depth === 0) {
        // the constraint / default text, for the detail
        let e = j + 1, d = 0;
        while (e < close) { const x = toks[e]; if (x.t === 'op' && (x.v === '(' || x.v === '[' || x.v === '{')) d++; else if (x.t === 'op' && x.v in CLOSERS) d--; else if (d === 0 && isOp(x, ',')) break; e++; }
        const rest = e > j + 1 ? this.text(toks[j + 1].s, toks[e - 1].e) : '';
        const bound = rest.startsWith(':') ? `: ${rest.slice(1).trim()}` : rest ? ` ${rest}` : '';
        syms.push(this.mkSym(t.v, 'typeParam', t, t.s, `(type parameter) ${t.v}${bound}`, { hoisted: true, paramIndex: syms.length }));
        expectName = false;
        continue;
      }
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v in CLOSERS) depth--;
        else if (t.v === ',' && depth === 0) expectName = true;
      }
    }
    this.annotations.push([toks[open].s, toks[close].e]);
    const range = { start: toks[open].s, end: toks[close].e };
    for (const s of syms) s.typeParamsRange = range; // where to find the constraint and default
    return { syms, close, range };
  }

  /** `type Name[T] = ...` / `interface Name[T] extends A { ... }` starting at token k? */
  isTypeDecl(k: number) {
    const toks = this.tokens;
    const n = toks[k + 1], after = toks[k + 2];
    if (!n || n.t !== 'id' || n.nl || !after) return false;
    if (toks[k].v === 'type') return isOp(after, '=') || (isOp(after, '[') && !after.nl);
    return isOp(after, '{') || isKw(after, 'extends') || (isOp(after, '[') && !after.nl);
  }

  typeDecl() {
    const toks = this.tokens;
    const kw = toks[this.i];
    const kind = kw.v === 'type' ? 'type' : 'interface';
    const exported = isKw(toks[this.i - 1], 'export');
    const nameTok = toks[this.i + 1];
    if (!isName(nameTok)) return;
    let j = this.i + 2;
    let tp: TypeParamList | null = null;
    if (isOp(toks[j], '[')) { tp = this.parseTypeParamsAt(j); j = tp.close + 1; }
    let end, open = -1, close = -1;
    if (kind === 'type') {
      if (!isOp(toks[j], '=')) { this.i = j; return; }
      end = this.typeExprEnd(j + 1);
      this.annotationRange(j + 1, end);
    } else {
      let k = j;
      while (k < toks.length && toks[k].t !== 'eof' && !isOp(toks[k], '{')) k++;
      if (isKw(toks[j], 'extends')) this.annotationRange(j + 1, k);
      if (!isOp(toks[k], '{')) { this.i = k; return; }
      open = k;
      close = this.matchClose(k);
      this.annotations.push([toks[open].s, toks[close].e]);
      end = close + 1;
    }
    const declEnd = toks[Math.max(this.i, end - 1)].e;
    const detail = this.text(kw.s, Math.min(declEnd, this.lineEnd(kw.s))).replace(/\s*\{$/, '');
    const sym = this.addSym(this.mkSym(nameTok.v, kind, nameTok, exported ? toks[this.i - 1].s : kw.s, detail.slice(0, 120), {
      exported, declEnd, hoisted: true, typeParams: tp ? tp.syms : undefined, typeParamsRange: tp ? tp.range : undefined,
    }));
    this.skipRanges.push([kw.s, kw.e]);
    if (tp) this.tparamScopes.push({ start: tp.range.start, owner: sym, syms: tp.syms });
    if (kind === 'interface') this.interfaceMembers(sym, open, close);
    this.i = Math.max(end, this.i + 1);
  }

  /** Members of an interface body, as children (outline, hover, completion). */
  interfaceMembers(sym: Sym, open: number, close: number) {
    const toks = this.tokens;
    let depth = 0, start = true;
    for (let j = open + 1; j < close; j++) {
      const t = toks[j];
      if (depth === 0 && (start || t.nl)) {
        let k = j;
        if (toks[k].t === 'id' && toks[k].v === 'readonly' && (isName(toks[k + 1]) || toks[k + 1]?.t === 'str') && !isOp(toks[k + 1], ':')) k++;
        if (isKw(toks[k], 'fn') && isName(toks[k + 1])) k++;
        const n = toks[k];
        if (n && (isName(n) || n.t === 'str')) {
          let q = k + 1;
          if (isOp(toks[q], '?')) q++;
          const method = isOp(toks[q], '(') || isOp(toks[q], '[');
          if (method || isOp(toks[q], ':')) {
            let e = q, d = 0;
            while (e < close) {
              const x = toks[e];
              if (d === 0 && (isOp(x, ',') || isOp(x, ';') || (x.nl && e > q))) break;
              if (x.t === 'op' && (x.v === '(' || x.v === '[' || x.v === '{')) d++; else if (x.t === 'op' && x.v in CLOSERS) d--;
              e++;
            }
            const ro = k > j && toks[j].v === 'readonly' ? 'readonly ' : '';
            const m = this.mkSym(String(n.v), method ? 'method' : 'field', n, toks[j].s, `${ro}${sym.name}.${this.text(n.s, toks[e - 1].e)}`.slice(0, 120), { hoisted: true, memberOf: sym });
            m.scope = null;
            sym.children.push(m);
            this.symbols.push(m);
          }
        }
      }
      start = false;
      if (t.t === 'op') {
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v in CLOSERS) depth--;
        else if (depth === 0 && (t.v === ',' || t.v === ';')) start = true;
      }
    }
  }

  /** `if` / `elif` / `while` header: remember the condition for the body's scope (narrowing). */
  guardHeader(t: TokenOf<'kw'>) {
    const toks = this.tokens;
    let j = this.i + 1, depth = 0;
    while (j < toks.length && toks[j].t !== 'eof') {
      const x = toks[j];
      if (depth === 0 && x.nl && j > this.i + 1) return; // comprehension clause or match guard
      if (x.t === 'op' && x.v === '{' && depth === 0) break;
      if (x.t === 'op' && (x.v === '(' || x.v === '[' || x.v === '{')) depth++;
      else if (x.t === 'op' && x.v in CLOSERS) { if (depth === 0) return; depth--; }
      else if (depth === 0 && isOp(x, '=>')) return;
      j++;
    }
    if (j >= toks.length || toks[j].t === 'eof' || j === this.i + 1) return;
    const cond = { start: toks[this.i + 1].s, end: toks[j - 1].e };
    const d = this.brackets.length;
    const chained = t.v === 'elif' || (t.v === 'if' && isKw(toks[this.i - 1], 'else'));
    const prev = chained ? this.ifChains.get(d) : undefined;
    this.pendingGuard = {
      cond, kind: t.v === 'while' ? 'while' : chained ? 'elif' : 'if', prev: prev ? prev.conds.slice() : [],
      chain: prev ? prev.chain : cond.start, depth: d, exits: false,
    };
  }

  /** Is the `as` / `satisfies` at token k a type assertion (`x as T`)? */
  isCastAt(k: number) {
    const prev = this.tokens[k - 1];
    if (!prev || this.tokens[k].nl) return false;
    const top = this.brackets[this.brackets.length - 1];
    if (top && isKw(this.tokens[top.tok - 1], 'export')) return false; // export { a as b }
    return prev.t === 'id' || prev.t === 'num' || prev.t === 'str' || prev.t === 'tmpl' || prev.t === 'bigint' ||
      isOp(prev, ')') || isOp(prev, ']') || isOp(prev, '}') || isOp(prev, '!') ||
      isKw(prev, 'self') || isKw(prev, 'true') || isKw(prev, 'false') || isKw(prev, 'nil');
  }

  enclosingClass() {
    for (let s =  (this.scope as Scope | null); s; s = s.parent) if (s.kind === 'class') return s.owner;
    return undefined;
  }

  // ---------------------------------------------------------------- main step
  step(t: Token) {
    const toks = this.tokens;
    // a pending body that never got its brace expires at the next line at the same depth
    if (this.pending && t.nl && this.brackets.length === this.pending.depth && !isOp(t, '{')) this.pending = null;
    const topB = this.brackets[this.brackets.length - 1];
    if (topB && topB.ch === '{' && topB.scope === this.scope && !isOp(t, '}') && this.atStmtStart(this.i)) this.scope.lastStmt = this.i;
    if (t.t === 'id' && (t.v === 'type' || t.v === 'interface') && (this.atStmtStart(this.i) || isKw(toks[this.i - 1], 'export')) && this.isTypeDecl(this.i)) {
      this.typeDecl();
      return;
    }
    if (t.t === 'id' && (t.v === 'enum' || t.v === 'namespace') &&
        (this.atStmtStart(this.i) || isKw(toks[this.i - 1], 'export')) &&
        toks[this.i + 1]?.t === 'id' && !toks[this.i + 1].nl && isOp(toks[this.i + 2], '{')) {
      this.namedBlock(t);
      return;
    }
    if ((isKw(t, 'as') || (t.t === 'id' && t.v === 'satisfies')) && this.isCastAt(this.i)) {
      const ann = this.skipAnnotation(this.i + 1, CAST_STOPS, CAST_KW_STOPS);
      this.i = Math.max(ann.end, this.i + 1);
      return;
    }

    if (this.scope.kind === 'class' && this.atStmtStart(this.i) && isName(t)) {
      if (this.classMember()) return;
    }
    if (this.scope.kind === 'match' && this.atStmtStart(this.i) && !isOp(t, '}')) this.matchArm();

    switch (t.t) {
      case 'op':
        switch (t.v) {
          case '::': {
            if (!isOp(toks[this.i + 1], '[')) break;
            const close = this.matchClose(this.i + 1);
            if (close <= this.i + 1) break;
            const next = isOp(toks[close + 1], '?.') ? close + 2 : close + 1;
            if (isOp(toks[close], ']') && toks[next]?.t === 'op' && ['[', ']', ':'].includes(toks[next].v)) break;
            this.typePositions.push([toks[this.i + 1].e, toks[close].s]);
            if (!isOp(toks[close], ']') || isOp(toks[next], '(')) this.annotations.push([toks[this.i + 1].s, toks[close].e]);
            this.i = close + 1;
            return;
          }
          case '{': this.openBrace(t); this.i++; return;
          case '}': this.closeBrace(t); this.i++; return;
          case '(': case '[': this.brackets.push({ ch: t.v, tok: this.i }); this.i++; return;
          case ')': case ']': {
            const top = this.brackets[this.brackets.length - 1];
            if (top && top.ch === CLOSERS[t.v]) this.brackets.pop();
            this.i++;
            // `(a, b) => ...`
            if (t.v === ')' && top?.ch === '(' && (isOp(toks[this.i], '=>') || isOp(toks[this.i], '->'))) {
              const { syms } = this.parseParams(top.tok, this.i - 1, toks[top.tok].s);
              if (isOp(toks[this.i], '->')) this.i = this.skipAnnotation(this.i + 1, ['=>', ';']).end;
              if (!isOp(toks[this.i], '=>')) return;
              this.arrowBody(syms);
            }
            return;
          }
          case '=>': {
            const prev = toks[this.i - 1];
            let syms = [];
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
          case 'export': if (isOp(toks[this.i + 1], '{')) { this.exportList(); return; } break;
          case 'let': case 'var': this.letDecl(t); return;
          case 'if': case 'elif': case 'while': this.guardHeader(t); break;
          case 'else': {
            const prev = this.ifChains.get(this.brackets.length);
            if (prev && isOp(toks[this.i + 1], '{')) {
              this.pendingGuard = { cond: null, kind: 'else', prev: prev.conds.slice(), chain: prev.chain, depth: this.brackets.length, exits: false };
            }
            break;
          }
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
      case 'languageEmbed': {
        const start = this.src.indexOf('\n', t.s) + 1;
        this.regions.push({ lang: t.v.tag, tag: t.v.tag, jsx: false, mode: 'plugin', start, end: start + t.v.source.length, tokStart: t.s, tokEnd: t.e });
        this.strings.push([t.s, t.e]); this.i++; return;
      }
      case 'str': this.strings.push([t.s, t.e]); this.i++; return;
    }
    this.i++;
  }

  namedBlock(t: TokenOf<'id'>) {
    const toks = this.tokens;
    const name = toks[this.i + 1];
    if (!isName(name)) return;
    const open = this.i + 2;
    const exported = isKw(toks[this.i - 1], 'export');
    const sym = this.addSym(this.mkSym(name.v, t.v === 'enum' ? 'enum' : 'namespace', name, t.s, `${t.v} ${name.v}`, { exported }));
    this.skipRanges.push([t.s, t.e]);
    if (t.v === 'namespace') {
      this.pending = { syms: [], owner: sym, kind: 'block', depth: this.brackets.length };
      this.i = open;
      return;
    }
    const close = this.matchClose(open);
    let value: string | number = 0;
    for (let j = open + 1; j < close;) {
      const member = toks[j++];
      if (!isName(member)) continue;
      if (isOp(toks[j], '=')) {
        j++;
        const negative = isOp(toks[j], '-');
        if (negative) j++;
        const literal = toks[j++];
        if (literal?.t === 'num') value = (negative ? -1 : 1) * literal.v;
        else if (!negative && literal?.t === 'str') value = literal.v;
        else continue;
      }
      if (typeof value === 'string' || Number.isSafeInteger(value)) {
        const child = this.mkSym(member.v, 'enumMember', member, member.s, `${sym.name}.${member.v}`, { enumValue: value });
        sym.children.push(child);
        this.symbols.push(child);
      }
      value = typeof value === 'number' ? value + 1 : NaN;
    }
    sym.declEnd = toks[close].e;
    this.i = close + 1;
  }

  exportList() {
    const toks = this.tokens;
    const close = this.matchClose(this.i + 1);
    const exports = this.scope.exportNames ??= new Map();
    for (let j = this.i + 2; j < close; j++) {
      const name = toks[j];
      if (name.t !== 'id') continue;
      if (isKw(toks[j + 1], 'as') && isName(toks[j + 2])) {
        const alias = toks[j + 2];
        exports.set(alias.v, name.v);
        this.skipRanges.push([toks[j + 1].s, alias.e]);
        j += 2;
      } else exports.set(name.v, name.v);
    }
    this.i = close + 1;
  }

  /**
   * At the start of a match arm: names bound by the pattern (`n: int if n < 0 =>`,
   * `[first, ...rest] =>`, `{kind: "circle", r} =>`, `Point{x, y} =>`) for the arm body.
   */
  matchArm() {
    const toks = this.tokens;
    if (this.armSyms && this.armSyms.at >= this.i) return; // already scanned this arm
    const TYPES = new Set(['int', 'str', 'num', 'float', 'bool', 'list', 'dict', 'set', 'fn', 'nil']);
    const names: TokenOf<'id'>[] = [];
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

  openBrace(t: Token) {
    const p = this.pending && this.pending.depth === this.brackets.length ? this.pending : null;
    if (p) this.pending = null; // a brace nested deeper (a dict in a for-iterable) leaves it pending
    let kind = p ? p.kind : 'block';
    let subject;
    if (!p && this.pendingMatch === this.brackets.length) { kind = 'match'; this.pendingMatch = null; subject = this.pendingSubject; this.pendingSubject = undefined; }
    const scope = this.pushScope(kind, t.s, p?.owner, p?.syms);
    if (subject) scope.subject = subject;
    if (!p && kind === 'block' && this.pendingGuard && this.pendingGuard.depth === this.brackets.length) {
      scope.guard = this.pendingGuard;
      this.pendingGuard = null;
    }
    if (p?.fn) scope.fn = true;
    this.brackets.push({ ch: '{', scope, tok: this.i });
  }

  closeBrace(t: Token) {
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
  arrowBody(params: Sym[], owner?: Sym) {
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
  readPattern(k: number, stop = this.tokens.length) {
    const r = this.readPatternP(k, stop);
    return { names: r.names.map((n) => n.t), next: r.next };
  }

  /** Like readPattern, with paths to the bindings and optional key completion positions. */
  readPatternP(k: number, stop: number = this.tokens.length, path: PathSeg[] = [], objects?: Array<Omit<ObjectBinding, 'input'>>): { names: PatternBinding[]; next: number } {
    const toks = this.tokens;
    const names: PatternBinding[] = [];
    const t = toks[k];
    if (!t || k >= stop) return { names, next: k };
    if (t.t === 'id') return { names: [{ t, path }], next: k + 1 };
    if (isOp(t, '[') || isOp(t, '{')) {
      const close = Math.min(this.matchClose(k), stop);
      const dict = t.v === '{';
      const keys = [];
      const slots: import('./index.js').BindingKeySlot[] = [];
      if (dict && objects) objects.push({ path, slots });
      let slotStart = dict && objects ? t.e : undefined;
      let hasRest = false;
      let j = k + 1;
      let index = 0;
      while (j < close) {
        const e = toks[j];
        if (isOp(e, ',')) {
          if (slotStart !== undefined) slots.push({ start: slotStart, end: e.s });
          slotStart = dict && objects && !hasRest ? e.e : undefined;
          j++;
          index++;
          continue;
        }
        if (slotStart !== undefined && (isName(e) || e.t === 'str')) {
          slots.push({ start: slotStart, end: e.e, key: { start: e.s, end: e.e, name: String(e.v) }, aliased: isOp(toks[j + 1], ':') });
        }
        slotStart = undefined;
        const firstName = names.length;
        const firstObject = objects?.length ?? 0;
        if (isOp(e, '...')) {
          hasRest = true;
          const rest = dict ? { rest: true, omit: keys.slice() } : { rest: true, from: index };
          const r = this.readPatternP(j + 1, close, [...path,  (rest as PathSeg)], objects);
          names.push(...r.names);
          j = r.next;
        }
        else if (dict && (isName(e) || e.t === 'str') && isOp(toks[j + 1], ':')) {
          const key = String(e.v);
          keys.push(key);
          const r = this.readPatternP(j + 2, close, [...path, key], objects);
          names.push(...r.names);
          j = r.next;
        } else if (dict && isName(e)) {
          keys.push(String(e.v));
          if (e.t === 'id') names.push({ t: e, path: [...path, e.v] });
          j++;
        }
        else { const r = this.readPatternP(j, close, [...path, index], objects); names.push(...r.names); j = Math.max(r.next, j + 1); }
        // skip a default value up to the next comma at this level
        if (isOp(toks[j], '=')) {
          const start = j + 1;
          let depth = 0;
          while (j < close) {
            const d = toks[j];
            if (d.t === 'op' && (d.v === '(' || d.v === '[' || d.v === '{')) depth++;
            else if (d.t === 'op' && d.v in CLOSERS) depth--;
            else if (depth === 0 && isOp(d, ',')) break;
            j++;
          }
          if (start < j) {
            const fallback = { start: toks[start].s, end: toks[j - 1].e };
            for (const binding of [...names.slice(firstName), ...(objects?.slice(firstObject) ?? [])]) {
              const key = binding.path[path.length];
              if (typeof key === 'string' || typeof key === 'number') binding.path[path.length] = { key, default: fallback };
            }
          }
        }
      }
      if (slotStart !== undefined) slots.push({ start: slotStart, end: toks[close]?.s ?? this.src.length });
      return { names, next: close + 1 };
    }
    return { names, next: k + 1 };
  }

  /** Parameters between the parens at `open` and `close`. */
  parseParams(open: number, close: number, lambdaAt?: number) {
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
      let names: PatternBinding[] = [];
      const objects: Omit<ObjectBinding, 'input'>[] = [];
      let after = segStart;
      const rest = isOp(a, '...');
      const selfField = toks[segStart + 2];
      if (rest) { const n = toks[segStart + 1]; if (n && n.t === 'id') names = [{ t: n, path: [] }]; after = segStart + 2; }
      else if (isKw(a, 'self') && isOp(toks[segStart + 1], '.') && isName(selfField)) { names = [{ t: selfField, path: [] }]; after = segStart + 3; }
      else { const r = this.readPatternP(segStart, end, [], objects); names = r.names; after = r.next; }
      const pattern = (isOp(a, '[') || isOp(a, '{')) && after > segStart ? this.text(a.s, toks[after - 1].e) : undefined;
      let annotation, annotationStart;
      let def;
      if (isOp(toks[after], ':') && after < end) {
        const ann = this.skipAnnotation(after + 1, ['=', ',', ')']);
        annotation = ann.text || undefined;
        annotationStart = annotation ? ann.start : undefined;
        after = ann.end;
      }
      if (isOp(toks[after], '=') && after + 1 < end) def = { start: toks[after + 1].s, end: toks[end - 1].e };
      const single = names.length === 1 && !pattern;
      const index = params.length;
      const lambda = lambdaAt === undefined ? undefined : { at: lambdaAt, index };
      const param = { name: single ? names[0].t.v : pattern ?? label, label, annotation, annotationStart, default: def, rest: rest || undefined, pattern };
      params.push(param);
      const input: BindingInput = { annotation, annotationStart, value: def, lambda };
      for (const object of objects) this.objectBindings.push({ ...object, input });
      for (const n of names) {
        syms.push(this.mkSym(n.t.v, 'parameter', n.t, n.t.s, `(parameter) ${single ? label : n.t.v}`, {
          paramIndex: index, lambda, annotation, annotationStart, default: single ? def : undefined,
          path: single ? undefined : n.path, param: single ? undefined : param, rest: rest || undefined,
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
    if (syms.length && toks[close]) {
      const start = toks[open].e, end = toks[close].s;
      const children = this.scope.children;
      const nested = children.filter((child) => child.start >= start && child.end <= end);
      const header: Scope = { kind: 'params', start, end, parent: this.scope, symbols: syms, children: nested };
      for (const child of nested) child.parent = header;
      this.scope.children = children.filter((child) => !nested.includes(child));
      this.scope.children.push(header);
    }
    return { params, syms };
  }

  // ---------------------------------------------------------------- declarations
  letDecl(kw: TokenOf<'kw'>) {
    const toks = this.tokens;
    const exported = isKw(toks[this.i - 1], 'export');
    const objects: Omit<ObjectBinding, 'input'>[] = [];
    const { names, next } = this.readPatternP(this.i + 1, undefined, [], objects);
    let j = next;
    let annotation, annotationStart;
    if (isOp(toks[j], ':')) {
      const ann = this.skipAnnotation(j + 1, ['=']);
      annotation = ann.text || undefined;
      annotationStart = annotation ? ann.start : undefined;
      j = ann.end;
    }
    let init;
    let stmtEnd = this.lineEnd(kw.s);
    if (isOp(toks[j], '=') && toks[j + 1] && toks[j + 1].t !== 'eof') {
      init = { start: toks[j + 1].s, end: this.exprEnd(j + 1) };
      stmtEnd = Math.max(stmtEnd, init.end);
    }
    const detail = this.text(kw.s, this.lineEnd(kw.s)).slice(0, 120);
    const input = { annotation, annotationStart, value: init, immutable: kw.v === 'let' };
    for (const object of objects) this.objectBindings.push({ ...object, input });
    for (const n of names) {
      this.addSym(this.mkSym(n.t.v, kw.v === 'let' ? 'constant' : 'variable', n.t, exported ? toks[this.i - 1].s : kw.s, detail, {
        exported, declEnd: stmtEnd, init, annotation, annotationStart, path: n.path.length ? n.path : undefined,
      }));
    }
    this.i = Math.max(j, this.i + 1);
  }

  fnDecl() {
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
    const token = toks[j];
    const nameTok = token?.t === 'id' ? token : null;
    if (nameTok) j++;
    let tp: TypeParamList | null = null;
    if (isOp(toks[j], '[') && !toks[j].nl) { tp = this.parseTypeParamsAt(j); j = tp.close + 1; }
    if (!isOp(toks[j], '(')) {
      if (nameTok) this.addSym(this.mkSym(nameTok.v, 'function', nameTok, declStart, `fn ${nameTok.v}`, { exported }));
      this.i = j;
      return;
    }
    const close = this.matchClose(j);
    const { params, syms } = this.parseParams(j, close, nameTok ? undefined : kw.s);
    const tpText = tp ? this.text(tp.range.start, tp.range.end) : '';
    const sig = `${nameTok ? nameTok.v : 'fn'}${tpText}(${params.map((p) => p.label).join(', ')})`;
    let sym;
    if (nameTok) {
      const isAsync = isKw(toks[this.i - 1], 'async');
      sym = this.addSym(this.mkSym(nameTok.v, 'function', nameTok, declStart, `${isAsync ? 'async ' : ''}fn ${sig}`, {
        params, exported, async: isAsync || undefined, typeParams: tp ? tp.syms : undefined, typeParamsRange: tp ? tp.range : undefined,
      }));
      if (tp) this.tparamScopes.push({ start: tp.range.start, owner: sym, syms: tp.syms });
    } else if (tp) {
      for (const t of tp.syms) syms.push(t); // anonymous `fn[T](...)`: visible in the body
    }
    this.functionBody(close + 1, sym, syms);
  }

  /** After a parameter list: optional return type, then `=> expr`, `{ block }` or a foreign block. */
  functionBody(j: number, sym: Sym | undefined, syms: Sym[]) {
    const toks = this.tokens;
    if (isOp(toks[j], ':') || isOp(toks[j], '->')) {
      const ann = this.skipAnnotation(j + 1, ['=>', '{', ';']);
      if (sym && ann.text) { sym.detail += ` -> ${ann.text}`; sym.annotation = ann.text; sym.annotationStart = ann.start; }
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
      this.foreign(body, false, { name: sym ? sym.name : 'f', params: syms.filter((s) => s.kind === 'parameter').map((s) => s.name) });
      this.popScope(body.e);
      this.i = j + 1;
    } else {
      if (sym && sym.annotation && isOp(body, ';')) {
        sym.overloadSignature = true;
        sym.declEnd = body.e;
        this.symbols.push(...syms);
      }
      this.i = j;
    }
  }

  classDecl() {
    const toks = this.tokens;
    const kw = toks[this.i];
    const exported = isKw(toks[this.i - 1], 'export');
    const nameTok = toks[this.i + 1];
    if (!nameTok || nameTok.t !== 'id') { this.i++; return; }
    let j = this.i + 2;
    let tp: TypeParamList | null = null;
    if (isOp(toks[j], '[') && !toks[j].nl) { tp = this.parseTypeParamsAt(j); j = tp.close + 1; }
    let superName, superArgsRange, implementsRange;
    if (isKw(toks[j], 'extends')) {
      const a = toks[j + 1];
      j++;
      let depth = 0;
      while (j < toks.length && toks[j].t !== 'eof') {
        const x = toks[j];
        if (depth === 0 && (isOp(x, '{') || isOp(x, '[') || (x.t === 'id' && x.v === 'implements'))) break;
        if (x.nl && j > this.i + 3 && depth === 0) break;
        if (isOp(x, '(')) depth++; else if (isOp(x, ')')) depth--;
        j++;
      }
      if (a && j > 0) superName = this.text(a.s, toks[j - 1].e);
      if (isOp(toks[j], '[') && !toks[j].nl) {
        // `extends Box[int]`: the base class's type arguments
        const close = this.matchClose(j);
        superArgsRange = { start: toks[j].s, end: toks[close].e };
        this.annotations.push([superArgsRange.start, superArgsRange.end]);
        j = close + 1;
      }
    }
    if (toks[j]?.t === 'id' && toks[j].v === 'implements' && !toks[j].nl) {
      const ann = this.skipAnnotation(j + 1, ['{']);
      if (ann.text) implementsRange = { start: ann.start, end: toks[ann.end - 1].e };
      j = ann.end;
    }
    const tpText = tp ? this.text(tp.range.start, tp.range.end) : '';
    const detail = `class ${nameTok.v}${tpText}${superName ? ` extends ${superName}${superArgsRange ? this.text(superArgsRange.start, superArgsRange.end) : ''}` : ''}${implementsRange ? ` implements ${this.text(implementsRange.start, implementsRange.end)}` : ''}`;
    const sym = this.addSym(this.mkSym(nameTok.v, 'class', nameTok, exported ? toks[this.i - 1].s : kw.s, detail, {
      exported, superName, superArgsRange, implementsRange, typeParams: tp ? tp.syms : undefined, typeParamsRange: tp ? tp.range : undefined,
    }));
    if (tp) this.tparamScopes.push({ start: tp.range.start, owner: sym, syms: tp.syms });
    if (isOp(toks[j], '{')) this.pending = { syms: [], owner: sym, kind: 'class', depth: this.brackets.length };
    this.i = j;
  }

  /** A member at the start of a statement in a class body. Returns false if not recognised. */
  classMember() {
    const toks = this.tokens;
    const cls = this.scope.owner;
    if (!cls) return false;
    const start = toks[this.i];
    let j = this.i;
    let isStatic = false;
    if (isKw(toks[j], 'static')) { isStatic = true; j++; }
    if (isKw(toks[j], 'async')) j++;
    let accessor = null;
    if (toks[j]?.t === 'id' && (toks[j].v === 'get' || toks[j].v === 'set') && isName(toks[j + 1]) && !isOp(toks[j + 1], '(')) {
      accessor = toks[j].v; this.skipRanges.push([toks[j].s, toks[j].e]); j++;
    }
    if (isKw(toks[j], 'fn')) j++;
    const nameTok = toks[j];
    if (!isName(nameTok)) return false;
    const owner = cls.name;
    let pj = j + 1;
    let tp: TypeParamList | null = null;
    if (!accessor && isOp(toks[pj], '[') && !toks[pj].nl) {
      const close = this.matchClose(pj);
      if (isOp(toks[close + 1], '(')) { tp = this.parseTypeParamsAt(pj); pj = close + 1; }
    }
    if (isOp(toks[pj], '(')) {
      const close = this.matchClose(pj);
      const { params, syms } = this.parseParams(pj, close);
      const kind = accessor ? 'property' : 'method';
      const prefix = accessor ? `${accessor} ` : isStatic ? 'static fn ' : nameTok.v === 'init' ? '' : 'fn ';
      const tpText = tp ? this.text(tp.range.start, tp.range.end) : '';
      const sym = this.mkSym(nameTok.v, kind, nameTok, start.s, `${prefix}${owner}.${nameTok.v}${tpText}(${params.map((p) => p.label).join(', ')})`, {
        params, isStatic, hoisted: true, typeParams: tp ? tp.syms : undefined, typeParamsRange: tp ? tp.range : undefined,
      });
      if (tp) this.tparamScopes.push({ start: tp.range.start, owner: sym, syms: tp.syms });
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
      this.functionBody(close + 1, sym, syms);
      return true;
    }
    if (accessor) {
      const sym = this.mkSym(nameTok.v, 'property', nameTok, start.s, `${accessor} ${owner}.${nameTok.v}`, { isStatic, hoisted: true });
      cls.children.push(sym);
      this.symbols.push(sym);
      this.functionBody(j + 1, sym, []);
      return true;
    }
    const after = toks[j + 1];
    if (isOp(after, '=') || isOp(after, ':') || !after || after.nl || after.t === 'eof' || isOp(after, '}') || isOp(after, ';')) {
      let k = j + 1;
      let annotation, annotationStart;
      if (isOp(toks[k], ':')) { const ann = this.skipAnnotation(k + 1, ['=']); annotation = ann.text || undefined; annotationStart = annotation ? ann.start : undefined; k = ann.end; }
      const init = isOp(toks[k], '=') && toks[k + 1] && toks[k + 1].t !== 'eof' ? { start: toks[k + 1].s, end: this.exprEnd(k + 1) } : undefined;
      const sym = this.mkSym(nameTok.v, 'field', nameTok, start.s, `${isStatic ? 'static ' : ''}${owner}.${this.text(nameTok.s, this.lineEnd(nameTok.s))}`.slice(0, 120), { isStatic, hoisted: true, annotation, annotationStart, init });
      cls.children.push(sym);
      this.symbols.push(sym);
      this.i = isOp(toks[k], '=') ? k + 1 : k;
      return true;
    }
    return false;
  }

  useDecl() {
    const toks = this.tokens;
    const kw = toks[this.i];
    let j = this.i + 1;
    let lang = 'krasl';
    const l = toks[j];
    const written = l?.t === 'id' ? l.v : undefined;
    const alias = written ? LANG_ALIASES[written] : undefined;
    const pluginTag = written && !alias && this.registry?.get(written) ? written : undefined;
    if ((alias || pluginTag) && toks[j + 1] && !toks[j + 1].nl && (toks[j + 1].t === 'str' || isName(toks[j + 1]))) {
      lang = alias || pluginTag || lang;
      j++;
    }
    const specTok = toks[j];
    if (!specTok || specTok.nl && j > this.i + 1) { this.i = j; return; }
    let spec = '';
    let specEnd = specTok.e;
    if (specTok.t === 'str') { spec = String(specTok.v); j++; }
    else if (isName(specTok)) {
      spec = specTok.v; j++;
      while (true) {
        const sep = toks[j], next = toks[j + 1];
        if (sep?.t !== 'op' || sep.nl || !['.', '/', '-', ':', '@'].includes(sep.v) || !isName(next) || next.nl) break;
        spec += sep.v + next.v;
        specEnd = toks[j + 1].e;
        j += 2;
      }
    } else { this.i = j; return; }
    const stmtEnd = this.lineEnd(kw.s);
    const detail = this.text(kw.s, stmtEnd).slice(0, 120);
    const use = (name: string | null) => ({ lang, spec, name, specStart: specTok.s, specEnd });
    let bound = false;
    const aliasTok = toks[j + 1];
    if (isKw(toks[j], 'as') && aliasTok?.t === 'id') {
      const a = aliasTok;
      this.addSym(this.mkSym(a.v, 'import', a, kw.s, detail, { use: use(null), declEnd: stmtEnd }));
      bound = true;
      j += 2;
    }
    if (isOp(toks[j], '{') && !toks[j].nl) {
      const close = this.matchClose(j);
      const module = this.mkSym(spec, 'import', { s: specTok.s, e: specEnd }, kw.s, detail, { use: use(null) });
      this.importLists.push({ start: toks[j].e, end: toks[close].s, module });
      let k = j + 1;
      while (k < close) {
        const n = toks[k];
        if (isName(n) || n.t === 'str') {
          // `{ type Point }`: a type-only import
          const typeOnly = n.t === 'id' && n.v === 'type' && (isName(toks[k + 1]) || toks[k + 1]?.t === 'str') && !isKw(toks[k + 1], 'as') && k + 1 < close;
          const nm = typeOnly ? toks[++k] : n;
          let local = nm;
          if (isKw(toks[k + 1], 'as') && toks[k + 2]?.t === 'id') { local = toks[k + 2]; k += 2; }
          const imported = String(nm.v);
          this.addSym(this.mkSym(String(local.v), 'import', local, kw.s, `use ${lang === 'krasl' ? '' : lang + ' '}${JSON.stringify(spec)} { ${typeOnly ? 'type ' : ''}${imported}${local !== nm ? ` as ${local.v}` : ''} }`, {
            use: { ...use(imported), typeOnly: typeOnly || undefined }, declEnd: stmtEnd, importedName: { start: nm.s, end: nm.e },
          }));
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

  forDecl() {
    const toks = this.tokens;
    const kw = toks[this.i];
    const firstObjects: Omit<ObjectBinding, 'input'>[] = [], secondObjects: Omit<ObjectBinding, 'input'>[] = [];
    const r1 = this.readPatternP(this.i + 1, undefined, [], firstObjects);
    let names: (PatternBinding & { mode: 'elem' | 'key' | 'value' })[] = r1.names.map((n) => ({ ...n, mode: 'elem'  }));
    let j = r1.next;
    const paired = isOp(toks[j], ',');
    if (paired) {
      const r2 = this.readPatternP(j + 1, undefined, [], secondObjects);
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
    if (iterRange) {
      const mode = paired ? 'key' : 'elem';
      for (const object of firstObjects) this.objectBindings.push({ ...object, input: { iter: { ...iterRange, mode } } });
      for (const object of secondObjects) this.objectBindings.push({ ...object, input: { iter: { ...iterRange, mode: 'value' as const } } });
    }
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
  foreign(t: TokenOf<'foreign'>, statement: boolean, fn?: Region['fn']) {
    const tag = t.v.plugin ? t.v.lang : (/^[A-Za-z]+/.exec(this.src.slice(t.s, t.s + 12))?.[0] ?? String(t.v.lang));
    const writtenMode = t.v.mode ;
    let start, end;
    if (writtenMode === 'block') { start = this.src.indexOf('{', t.s + tag.length) + 1; end = t.e - 1; }
    else if (writtenMode === 'line') { start = t.s + tag.length + 1; end = t.e; }
    else { start = t.s + tag.length + 1; end = Math.max(start, t.e - 1); }
    const mode = t.v.plugin ? 'plugin' as const : writtenMode;
    const region: Region = { lang: t.v.lang, tag, jsx: !!t.v.jsx, mode, start, end, tokStart: t.s, tokEnd: t.e, fn };
    this.regions.push(region);
    if (t.v.plugin || !statement || writtenMode === 'inline' || fn) return;
    // names defined at the top level of a statement-level block flow back into Krasl
    let names = new Set<string>();
    try { names = new Set(definedNames(t.v.lang, t.v.code)); } catch { /* malformed native code */ }
    const body = this.src.slice(start, end);
    for (const name of names) {
      const m = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`).exec(body);
      const at = m ? start + m.index : t.s;
      this.addSym(this.mkSym(name, 'foreign', { s: at, e: at + name.length }, t.s, `(${t.v.lang}) ${name}`, { lang: t.v.lang, foreignRegion: region, declEnd: t.e }));
    }
    const addType = (name: string, offset: number) => {
      if (names.has(name)) return;
      names.add(name);
      const at = start + offset;
      this.addSym(this.mkSym(name, 'foreign', { s: at, e: at + name.length }, t.s, `(${region.lang} type) ${name}`, {
        lang: region.lang, foreignRegion: region, declEnd: t.e, hoisted: true,
      }));
    };
    if (region.lang === 'ts' || region.lang === 'py') {
      const { tokens } = scanForeign(region.lang, body, 0, { jsx: region.jsx });
      for (let i = 0; i + 2 < tokens.length; i++) {
        const [keyword, name, after] = tokens.slice(i, i + 3);
        if (after.v === undefined) continue;
        const type = keyword.v === 'type' && ['=', '[', '<'].includes(after.v);
        const iface = region.lang === 'ts' && keyword.v === 'interface' && ['{', '<', 'extends'].includes(after.v);
        if (!keyword.depth && !keyword.interp && name.t === 'id' && (type || iface)) addType(name.v, name.s);
      }
    } else if (region.lang === 'lua') {
      for (const match of body.matchAll(/^[ \t]*---[ \t]*@(?:alias|class)[ \t]+([A-Za-z_]\w*)/gm)) {
        addType(match[1], match.index + match[0].length - match[1].length);
      }
    }
  }

  template(t: TokenOf<'tmpl'>) {
    if (!Array.isArray(t.v)) return;
    for (const part of t.v ) {
      if (!part || typeof part !== 'object' || typeof part.expr !== 'string') continue;
      this.interps.push([part.pos, part.pos + part.expr.length]);
      // foreign code inside an interpolation: "{js`new Date().getFullYear()`}"
      const sub = new Builder(stripFormatSpec(part.expr), true, this.registry);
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
  matchOpenBack(k: number) { return matchOpenBackIn(this.tokens, k); }

  /** Start offset of the postfix chain whose last token is at index j (`a.b(c)[0]`). */
  chainStart(j: number) { return chainStartIn(this.tokens, j); }

  collect() {
    const toks = this.tokens;
    const declAt = new Set<number>();
    for (const s of this.symbols) declAt.add(s.start);
    for (const s of this.symbols) if (s.importedName) declAt.add(s.importedName.start);
    const within = (ranges: Span[]) => {
      const sorted = [...ranges].sort((x, y) => x[0] - y[0]);
      return (off: number) => {
        let lo = 0, hi = sorted.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (sorted[mid][1] <= off) lo = mid + 1;
          else if (sorted[mid][0] > off) hi = mid - 1;
          else return true;
        }
        return sorted.some(([a, b]) => a <= off && off < b);
      };
    };
    const inAnnotation = within(this.annotations);
    const skipped = within(this.skipRanges);
    // names bound inside a type shadow outer ones: `{[K in keyof T]: T[K]}`, `infer R`
    const binders: (Range & { name: string })[] = [];
    for (let k = 1; k + 1 < toks.length; k++) {
      const t = toks[k];
      if (t.t !== 'id' || !inAnnotation(t.s)) continue;
      if (isOp(toks[k - 1], '[') && isKw(toks[k + 1], 'in')) {
        let o = k - 2;
        while (o >= 0 && !isOp(toks[o], '{')) o--;
        if (o >= 0) binders.push({ name: t.v, start: toks[o].s, end: toks[this.matchClose(o)].e });
      } else if (toks[k - 1]?.t === 'id' && toks[k - 1].v === 'infer') {
        const ann = this.annotations.find(([x, y]) => x <= t.s && t.s < y);
        if (ann) binders.push({ name: t.v, start: ann[0], end: ann[1] });
      }
    }
    const boundLocally = (name: string, off: number) => binders.some((b) => b.name === name && b.start <= off && off < b.end);
    const stack = [];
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
          const call = t.v === '(' && !!prev && !t.nl && !inAnnotation(t.s) && !this.paramParens.has(k) && !isKw(toks[k - 2], 'fn') &&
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
          type: inAnnotation(t.s) || undefined,
        });
        continue;
      }
      if (declAt.has(t.s) || t.v === '_') continue;
      if (inAnnotation(t.s)) {
        // names in types refer to classes, type aliases, interfaces and type parameters
        if (isTypeNameToken(toks, k) && !boundLocally(t.v, t.s)) this.refs.push({ name: t.v, start: t.s, end: t.e, sym: null, write: false, type: true });
        continue;
      }
      if (skipped(t.s)) continue;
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
        if (r.mode === 'plugin') {
          const plugin = this.registry?.get(r.tag);
          if (!plugin) continue;
          let holes;
          try { holes = pluginHoles(pluginSyntax(plugin).scan, this.src.slice(r.start, r.end)); } catch { continue; }
          for (const hole of holes) this.refs.push({ name: hole.name, start: r.start + hole.start, end: r.start + hole.end, sym: null, write: false, foreign: true });
          continue;
        }
        const code = this.src.slice(r.start, r.end);
        let free;
        let ftoks;
        try {
          // freeIdentifiers() has no JSX mode; for JSX the JSX-aware token stream is used as is
          // (only names that resolve to Krasl declarations are kept anyway)
          free = r.jsx ? new Set<string>() : freeIdentifiers(r.lang, code);
          ftoks = scanForeign(r.jsx ? (r.lang === 'ts' ? 'tsx' : 'jsx') : r.lang, code, 0).tokens ;
        } catch { continue; }
        if (r.jsx) {
          // components used as tags: <Header />, <Icons.Play />
          const tagRe = /<\/?\s*([A-Z][\w$]*)/g;
          let tm;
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
    for (const r of this.refs) r.sym = resolveFrom(this.root, r.name, r.start, !!r.type) ?? null;
    // unresolved names inside foreign code and types (builtin types, platform types) are not references
    this.refs = this.refs.filter((r) => r.sym || (!r.foreign && !r.type)).sort((x, y) => x.start - y.start);
    this.members.sort((x, y) => x.start - y.start);
    this.calls.sort((x, y) => x.open - y.open);
  }

  commentList: [number, number, boolean][] = [];
  comments(a: number, b: number) {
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

  recordCall(k: number) {
    const toks = this.tokens;
    // `f?.(x)`: the callee is the token before `?.`
    const { ci, optional, typeArgs } = callHead(toks, k);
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
      optional: optional || undefined,
      typeArgs,
      open: toks[k].s,
      close: toks[close].e,
      args,
    });
  }
}

const TYPE_WORDS = new Set(['keyof', 'typeof', 'readonly', 'infer']);
// a type assertion ends at these (`x as int ?? 0`, `f(x as T, y)`, `c ? x as T : y`)
const CAST_STOPS = [',', ')', ']', '}', '=', '?', '??', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '+', '-', '*', '/', '%', '|>', '=>', ':', ';', '..', '..='];
const CAST_KW_STOPS = ['and', 'or', 'if', 'else', 'for', 'in', 'is', 'not', 'as'];

/** Is the identifier token at k, inside a type, a reference to a type (not a key or a binder)? */
function isTypeNameToken(toks: Token[], k: number) {
  const t = toks[k], prev = toks[k - 1], next = toks[k + 1];
  if (typeof t.v === 'string' && TYPE_WORDS.has(t.v) && next && (next.t === 'id' || isOp(next, '(') || isOp(next, '[') || isOp(next, '{'))) return false;
  if (isOp(next, ':') || isOp(next, '(')) return false; // object-type key, named parameter, method
  if (isOp(next, '?') && isOp(toks[k + 2], ':')) return false; // optional key
  if (isOp(next, '?') && isOp(toks[k + 2], '(')) return false; // optional method
  if (isOp(prev, '[') && isKw(next, 'in')) return false; // mapped-type key
  if (prev && prev.t === 'id' && prev.v === 'infer') return false;
  return true;
}

export function matchOpenBackIn(toks: Token[], k: number) {
  let depth = 0;
  for (let j = k; j >= 0; j--) {
    const t = toks[j];
    if (t.t !== 'op') continue;
    if (t.v in CLOSERS) depth++;
    else if (t.v === '(' || t.v === '[' || t.v === '{') { depth--; if (depth === 0) return j; }
  }
  return 0;
}

function callHead(toks: Token[], open: number) {
  const optional = isOp(toks[open - 1], '?.');
  let ci = open - (optional ? 2 : 1);
  let typeArgs;
  if (isOp(toks[ci], ']')) {
    const start = matchOpenBackIn(toks, ci);
    if (isOp(toks[start - 1], '::')) {
      typeArgs = { start: toks[start].s, end: toks[ci].e };
      ci = start - 2;
    }
  }
  return { ci, optional, typeArgs };
}

/** Start offset of the postfix chain whose last token is at index j (`a.b(c)[0]`). */
export function chainStartIn(toks: Token[], j: number) {
  let k = j;
  for (let guard = 0; k >= 0 && guard < 500; guard++) {
    const t = toks[k];
    if (t.t === 'op' && (t.v === ')' || t.v === ']')) {
      const o = matchOpenBackIn(toks, k);
      const h = t.v === ')' ? callHead(toks, o).ci : o - 1;
      const p = toks[h];
      const chained = !!p && !toks[o].nl && (p.t === 'id' || p.t === 'str' || p.t === 'tmpl' || isKw(p, 'self') || isKw(p, 'super') || isOp(p, ')') || isOp(p, ']'));
      if (!chained) return toks[o].s;
      k = h;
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
export function stripFormatSpec(expr: string) {
  const trimmed = expr.trim();
  const ci = trimmed.lastIndexOf(':');
  if (ci <= 0) return expr;
  const head = trimmed.slice(0, ci), spec = trimmed.slice(ci + 1);
  if (spec !== '' && FORMAT_SPEC.test(spec) && !/[:=!<>]$/.test(head) && !/[?]/.test(head) && !/^\s/.test(spec)) {
    return expr.slice(0, expr.lastIndexOf(':'));
  }
  return expr;
}

function scopeAtRoot(root: Scope, off: number) {
  let s = root;
  for (;;) {
    const child = s.children.find((c) => c.start <= off && off <= c.end && !(c.kind !== 'line' && off === c.start));
    if (!child) return s;
    s = child;
  }
}

/** `anyOrder`: types are hoisted, so a name in a type sees every declaration of its scopes. */
function resolveFrom(root: Scope, name: string, off: number, anyOrder = false) {
  let crossed = anyOrder; // inside a function body: outer names declared later are visible too
  for (let s: Scope | null = scopeAtRoot(root, off); s; s = s.parent) {
    // Parameter bindings are visible in default expressions. The annotations
    // continue to resolve their type names in the enclosing scope.
    if (anyOrder && s.kind === 'params') continue;
    for (let k = s.symbols.length - 1; k >= 0; k--) {
      const sym = s.symbols[k];
      if (!sym.overloadSignature && sym.name === name && (crossed || sym.hoisted || sym.kind === 'parameter' || sym.start <= off)) return sym;
    }
    if (s.fn) crossed = true;
  }
  return null;
}

/** The declaration a name in a type refers to (any declaration order). */
export function resolveType(a: Analysis, name: string, off: number) {
  return resolveFrom(a.root, name, off, true) ?? undefined;
}

export function exportedSymbols(scope: Scope): Map<string, Sym> {
  const symbols = new Map<string, Sym>();
  for (const s of scope.symbols) if (s.exported && !s.overloadSignature) symbols.set(s.name, s);
  for (const [as, name] of scope.exportNames ?? []) {
    const sym = scope.symbols.find((s) => s.name === name && !s.overloadSignature);
    if (sym) symbols.set(as, sym);
  }
  return symbols;
}

export function namespaceSymbols(sym: Sym): Map<string, Sym> {
  if (sym.kind === 'enum') return new Map(sym.children.map((s) => [s.name, s]));
  return sym.kind === 'namespace' && sym.body ? exportedSymbols(sym.body) : new Map();
}

export function analyze(text: string, { languageRegistry }: { languageRegistry?: import('../language.js').LanguageRegistry } = {}): Analysis {
  const src = text.replace(/\r\n/g, '\n');
  const b = new Builder(src, false, languageRegistry);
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
    src, languageRegistry, lineStarts, tokens: b.tokens, root: b.root, symbols: b.symbols, regions: b.regions, strings: b.strings, interps: b.interps,
    refs: b.refs, members: b.members, calls: b.calls, refsBySym, comments: b.commentList, annotations: b.annotations,
    typePositions: b.typePositions, objectBindings: b.objectBindings, importLists: b.importLists,
  };
}

/** The declaration whose name is at `off`, or the declaration referenced there. */
export function symbolAt(a: Analysis, off: number): { sym: Sym; ref?: Ref } | undefined {
  for (const s of a.symbols) if (s.start <= off && off <= s.end && s.end > s.start && a.src.slice(s.start, s.end) === s.name) return { sym: s };
  for (const s of a.symbols) if (s.importedName && s.importedName.start <= off && off <= s.importedName.end) return { sym: s };
  const r = refAt(a, off);
  if (r && r.sym) return { sym: r.sym, ref: r };
  return undefined;
}

export function refAt(a: Analysis, off: number) {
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

export function memberAt(a: Analysis, off: number) {
  return a.members.find((m) => m.start <= off && off <= m.end);
}

// ------------------------------------------------------------------ queries

export function offsetAt(a: Analysis, line: number, character: number) {
  if (line >= a.lineStarts.length) return a.src.length;
  const ls = a.lineStarts[Math.max(0, line)];
  const le = line + 1 < a.lineStarts.length ? a.lineStarts[line + 1] - 1 : a.src.length;
  return Math.min(ls + Math.max(0, character), le);
}

export function positionAt(a: Analysis, off: number) {
  let lo = 0, hi = a.lineStarts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (a.lineStarts[mid] <= off) lo = mid; else hi = mid - 1; }
  return { line: lo, character: off - a.lineStarts[lo] };
}

export function scopeAt(a: Analysis, off: number) {
  let s = a.root;
  for (;;) {
    const child = s.children.find((c) => c.start <= off && off <= c.end && !(c.kind !== 'line' && off === c.start));
    if (!child) return s;
    s = child;
  }
}

/** Symbols visible at `off`, innermost first (later declarations shadow earlier ones). */
export function visibleSymbols(a: Analysis, off: number) {
  const seen = new Set<string>();
  const out = [];
  let crossed = false;
  for (let s: Scope | null = scopeAt(a, off); s; s = s.parent) {
    for (let k = s.symbols.length - 1; k >= 0; k--) {
      const sym = s.symbols[k];
      if (sym.overloadSignature || seen.has(sym.name)) continue;
      if (!(crossed || sym.hoisted || sym.kind === 'parameter' || sym.start <= off)) continue;
      seen.add(sym.name);
      out.push(sym);
    }
    if (s.fn) crossed = true;
  }
  return out;
}

export function resolve(a: Analysis, name: string, off: number) {
  return visibleSymbols(a, off).find((s) => s.name === name);
}

export function regionAt(a: Analysis, off: number) {
  // innermost (regions inside interpolations are pushed after their string)
  let best;
  for (const r of a.regions) {
    if (r.mode === 'plugin' && off === r.end && r.end < r.tokEnd) continue;
    if (r.start <= off && off <= r.end && (!best || r.end - r.start < best.end - best.start)) best = r;
  }
  return best;
}

export function inInterpolation(a: Analysis, off: number) {
  return a.interps.some(([s, e]) => s <= off && off <= e);
}

/** Is `off` inside string text (not inside an interpolation of that string)? */
export function inString(a: Analysis, off: number) {
  let inner;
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
export function tokenIndexBefore(a: Analysis, off: number) {
  let lo = 0, hi = a.tokens.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (a.tokens[mid].s < off) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

export function tokenAt(a: Analysis, off: number) {
  const k = tokenIndexBefore(a, off + 1);
  const t = a.tokens[k];
  return t && t.s <= off && off < t.e ? t : undefined;
}

export function inComment(a: Analysis, off: number) {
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

export function wordAt(a: Analysis, off: number) {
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
  const out = cls.children.filter((s) => !s.overloadSignature);
  if (cls.superName) {
    const sup = a.symbols.find((s) => s.kind === 'class' && s.name === cls.superName);
    if (sup) for (const m of classMembers(a, sup, seen)) if (!out.some((o) => o.name === m.name)) out.push(m);
  }
  return out;
}

export function enclosingClassAt(a: Analysis, off: number) {
  for (let s: Scope | null = scopeAt(a, off); s; s = s.parent) if (s.kind === 'class' && s.owner) return s.owner;
  return undefined;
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
        const { ci } = callHead(toks, k);
        const callee = toks[ci];
        if (!callee || callee.t !== 'id') return undefined;
        let object;
        if (isOp(toks[ci - 1], '.') && isName(toks[ci - 2])) object = String(toks[ci - 2].v);
        // named argument in the current segment: `f(a, sep=|`
        let namedArg;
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
