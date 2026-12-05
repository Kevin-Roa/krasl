// Type inference for Krasl.
//
// Krasl is dynamically typed; these types are a best-effort, local inference used for hovers,
// member completion, signature help, inlay hints and (conservative) type checks. Expressions are
// parsed on demand with the compiler's own parser, one expression or function body at a time, so
// one broken statement does not affect the others. Names are resolved through the analyzer's
// scope tree. Anything uncertain becomes `unknown`, and checks only act on certain types.
import { Parser, type Node } from 'krasl-parser';
import {
  type Analysis, type Sym, type Range, type PathSeg, type Call, resolve, enclosingClassAt, classMembers,
} from './analyzer';
import { BUILTINS } from './builtins';
import { jsGlobal, jsMembers, jsType, splitSig, splitTop, type JsMember } from './jsglobals';

// ------------------------------------------------------------------ types

export interface ParamInfo {
  name: string;
  label: string;
  optional?: boolean;
  rest?: boolean;
  type?: Type;
}

export type Type =
  | { k: 'any' }
  | { k: 'unknown' }
  | { k: 'int' } | { k: 'float' } | { k: 'num' } | { k: 'str' } | { k: 'bool' } | { k: 'nil' } | { k: 'bigint' } | { k: 'range' }
  | { k: 'list'; of: Type }
  | { k: 'set'; of: Type }
  | { k: 'dict'; fields: Map<string, Type> | null; value?: Type; open?: boolean }
  | { k: 'fn'; name?: string; params: ParamInfo[] | null; ret: () => Type; sym?: Sym; a?: Analysis; doc?: string; builtin?: string; async?: boolean }
  | { k: 'class'; sym: Sym; a: Analysis }
  | { k: 'instance'; sym: Sym; a: Analysis }
  | { k: 'js'; name: string; args?: Type[] }
  | { k: 'jsfn'; name: string; sigs: string[]; subst?: Record<string, Type>; doc?: string; ctor?: boolean }
  | { k: 'module'; lang: string; spec: string; file?: string; a?: Analysis }
  | { k: 'foreign'; lang: string }
  | { k: 'union'; of: Type[] };

export const ANY: Type = { k: 'any' };
export const UNKNOWN: Type = { k: 'unknown' };
export const INT: Type = { k: 'int' };
export const FLOAT: Type = { k: 'float' };
export const NUM: Type = { k: 'num' };
export const STR: Type = { k: 'str' };
export const BOOL: Type = { k: 'bool' };
export const NIL: Type = { k: 'nil' };
const list = (of: Type): Type => ({ k: 'list', of });
const dictOf = (value: Type = UNKNOWN): Type => ({ k: 'dict', fields: null, value, open: true });

export function isNumeric(t: Type): boolean { return t.k === 'int' || t.k === 'float' || t.k === 'num'; }
/** No `any`/`unknown`/foreign part: safe to base a diagnostic on. */
export function isCertain(t: Type): boolean {
  if (t.k === 'any' || t.k === 'unknown' || t.k === 'foreign' || t.k === 'module') return false;
  if (t.k === 'union') return t.of.every(isCertain);
  return true;
}

export function union(...types: Type[]): Type {
  const flat: Type[] = [];
  for (const t of types) {
    if (t.k === 'union') flat.push(...t.of); else flat.push(t);
  }
  if (flat.some((t) => t.k === 'any')) return ANY;
  const out: Type[] = [];
  const seen = new Set<string>();
  for (const t of flat) {
    const key = t.k === 'list' || t.k === 'set' || t.k === 'dict' || t.k === 'instance' || t.k === 'class' || t.k === 'js' || t.k === 'fn' || t.k === 'jsfn' ? show(t) : t.k;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  // int | float -> num
  const nums = out.filter(isNumeric);
  if (nums.length > 1) {
    const rest = out.filter((t) => !isNumeric(t));
    rest.unshift(NUM);
    return rest.length === 1 ? NUM : { k: 'union', of: rest };
  }
  if (out.length === 0) return UNKNOWN;
  if (out.length === 1) return out[0];
  if (out.length > 5) return UNKNOWN;
  return { k: 'union', of: out };
}

/** Remove nil from a type (`x ?? y`, after a nil check). */
function nonNil(t: Type): Type {
  if (t.k === 'union') return union(...t.of.filter((x) => x.k !== 'nil'));
  return t.k === 'nil' ? UNKNOWN : t;
}

// ------------------------------------------------------------------ display

export function show(t: Type, depth = 0): string {
  switch (t.k) {
    case 'any': return 'any';
    case 'unknown': return 'unknown';
    case 'list': return t.of.k === 'unknown' ? 'list' : `list[${show(t.of, depth + 1)}]`;
    case 'set': return t.of.k === 'unknown' ? 'set' : `set[${show(t.of, depth + 1)}]`;
    case 'dict': {
      if (!t.fields || t.fields.size === 0) return t.value && t.value.k !== 'unknown' && depth < 2 ? `dict[str, ${show(t.value, depth + 1)}]` : 'dict';
      if (depth > 1) return '{…}';
      const entries = [...t.fields].slice(0, 6).map(([k, v]) => `${/^[A-Za-z_]\w*$/.test(k) ? k : JSON.stringify(k)}: ${show(v, depth + 1)}`);
      return `{${entries.join(', ')}${t.fields.size > 6 ? ', …' : ''}}`;
    }
    case 'fn': {
      if (depth > 1) return 'fn';
      const ps = t.params ? t.params.map((p) => p.label).join(', ') : '…';
      let ret: Type = UNKNOWN;
      try { ret = t.ret(); } catch { ret = UNKNOWN; }
      return `fn(${ps})${ret.k !== 'unknown' ? ` -> ${show(ret, depth + 1)}` : ''}`;
    }
    case 'class': return `class ${t.sym.name}`;
    case 'instance': return t.sym.name;
    case 'js': {
      const base = t.name.replace(/\$(Type|Namespace)$/, '').replace(/Constructor$/, (m) => (jsType(t.name)?.new ? '' : m));
      const isCtor = /Constructor$/.test(t.name) || /\$Type$/.test(t.name);
      if (isCtor) return `typeof ${base.replace(/Constructor$/, '')}`;
      return t.args && t.args.length && depth < 2 ? `${base}<${t.args.map((a) => show(a, depth + 1)).join(', ')}>` : base;
    }
    case 'jsfn': return t.ctor ? `typeof ${t.name}` : `fn${simplifySig(t.sigs[0] ?? '()')}`;
    case 'module': return t.lang === 'krasl' ? `module "${t.spec}"` : `${t.lang} module "${t.spec}"`;
    case 'foreign': return `${t.lang} value`;
    case 'union': {
      const parts = t.of.filter((x) => x.k !== 'unknown').map((x) => show(x, depth + 1));
      return parts.length ? parts.join(' | ') : 'unknown';
    }
    default: return t.k;
  }
}

function simplifySig(sig: string): string {
  return sig.replace(/\s+/g, ' ').slice(0, 120);
}

// ------------------------------------------------------------------ TypeScript type text -> Type

export function tsToType(text: string | undefined, subst: Record<string, Type> = {}): Type {
  if (!text) return ANY;
  let s = text.trim().replace(/^readonly\s+/, '');
  if (!s) return ANY;
  const parts = splitTop(s, '|').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) return union(...parts.map((p) => tsToType(p, subst)));
  const inter = splitTop(s, '&');
  if (inter.length > 1) s = inter[0].trim();
  if (s.startsWith('(') && s.endsWith(')') && !s.includes('=>')) return tsToType(s.slice(1, -1), subst);
  if (/^\(.*\)\s*=>/.test(s) || /^<.*>\s*\(.*\)\s*=>/.test(s)) {
    const arrow = s.lastIndexOf('=>');
    return { k: 'jsfn', name: 'fn', sigs: [`${s.slice(0, arrow).trim()}: ${s.slice(arrow + 2).trim()}`], subst };
  }
  if (s.endsWith('[]')) return list(tsToType(s.slice(0, -2), subst));
  if (/^["'`]/.test(s)) return STR;
  if (/^-?\d/.test(s)) return NUM;
  switch (s) {
    case 'number': return NUM;
    case 'string': return STR;
    case 'boolean': case 'true': case 'false': return BOOL;
    case 'bigint': return { k: 'bigint' };
    case 'void': case 'undefined': case 'null': case 'never': return NIL;
    case 'any': case 'unknown': case 'object': case '{}': case 'this': return ANY;
  }
  if (Object.prototype.hasOwnProperty.call(subst, s)) return subst[s];
  const g = /^([\w$.]+)\s*<([\s\S]*)>$/.exec(s);
  const name = g ? g[1] : s;
  const args = g ? splitTop(g[2], ',').map((x) => tsToType(x, subst)) : undefined;
  if (name === 'Array' || name === 'ReadonlyArray') return list(args?.[0] ?? ANY);
  if (name === 'Record') return dictOf(args?.[1] ?? ANY);
  if (name === 'typeof') return ANY;
  if (jsType(name)) return { k: 'js', name, args };
  return ANY;
}

// ------------------------------------------------------------------ annotations (`let n: int`, `a: number[]`)

const ANNOTATION_NAMES: Record<string, Type> = {
  int: INT, float: FLOAT, num: NUM, number: NUM, str: STR, string: STR, bool: BOOL, boolean: BOOL,
  nil: NIL, None: NIL, null: NIL, void: NIL, any: ANY, bigint: { k: 'bigint' }, range: { k: 'range' },
};

export function fromAnnotation(text: string, a?: Analysis, at = 0): Type {
  let s = text.trim();
  if (!s) return UNKNOWN;
  const parts = splitTop(s, '|').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) return union(...parts.map((p) => fromAnnotation(p, a, at)));
  if (s.endsWith('?')) return union(fromAnnotation(s.slice(0, -1), a, at), NIL);
  if (s.endsWith('[]')) return list(fromAnnotation(s.slice(0, -2), a, at));
  if (s.startsWith('[') && s.endsWith(']')) return list(fromAnnotation(s.slice(1, -1), a, at));
  if (s.startsWith('{') && s.endsWith('}')) {
    const fields = new Map<string, Type>();
    for (const f of splitTop(s.slice(1, -1), ',')) {
      const m = /^\s*([\w$]+)\s*:\s*([\s\S]+)$/.exec(f);
      if (m) fields.set(m[1], fromAnnotation(m[2], a, at));
    }
    return { k: 'dict', fields };
  }
  if (/^(fn|function|Function)\b/.test(s) || s.startsWith('(')) return { k: 'fn', params: null, ret: () => UNKNOWN };
  const g = /^([\w$.]+)\s*\[([\s\S]*)\]$/.exec(s) ?? /^([\w$.]+)\s*<([\s\S]*)>$/.exec(s);
  const name = g ? g[1] : s;
  const args = g ? splitTop(g[2], ',').map((x) => fromAnnotation(x, a, at)) : [];
  if (Object.prototype.hasOwnProperty.call(ANNOTATION_NAMES, name)) return ANNOTATION_NAMES[name];
  switch (name) {
    case 'list': case 'List': case 'Array': return list(args[0] ?? UNKNOWN);
    case 'set': case 'Set': return { k: 'set', of: args[0] ?? UNKNOWN };
    case 'dict': case 'Dict': case 'Record': case 'object': return dictOf(args[1] ?? UNKNOWN);
  }
  if (a) {
    const cls = resolve(a, name, at);
    if (cls && cls.kind === 'class') return { k: 'instance', sym: cls, a };
  }
  if (jsType(name)) return { k: 'js', name, args: args.length ? args : undefined };
  return UNKNOWN;
}

// ------------------------------------------------------------------ members

export interface MemberInfo {
  name: string;
  kind: 'field' | 'method' | 'property';
  detail: string;
  doc?: string;
  type: () => Type;
  sym?: Sym;
  a?: Analysis;
  /** JS catalog signatures (methods) */
  sigs?: string[];
  subst?: Record<string, Type>;
}

/** Python-style string methods Krasl adds to strings (runtime/core.js installStringMethods). */
const KRASL_STR_METHODS: Record<string, [string, Type, string]> = {
  upper: ['()', STR, 'Upper-case copy.'], lower: ['()', STR, 'Lower-case copy.'],
  strip: ['(chars?)', STR, 'Remove leading and trailing whitespace (or `chars`).'],
  lstrip: ['(chars?)', STR, 'Remove leading whitespace (or `chars`).'], rstrip: ['(chars?)', STR, 'Remove trailing whitespace (or `chars`).'],
  startswith: ['(prefix)', BOOL, 'True if the string starts with `prefix`.'], endswith: ['(suffix)', BOOL, 'True if the string ends with `suffix`.'],
  title: ['()', STR, 'Capitalize the first letter of every word.'], capitalize: ['()', STR, 'Capitalize the first letter, lower-case the rest.'],
  isdigit: ['()', BOOL, 'True if the string is all digits.'], isalpha: ['()', BOOL, 'True if the string is all ASCII letters.'],
  isspace: ['()', BOOL, 'True if the string is all whitespace.'],
  lines: ['()', list(STR), 'Split into lines.'], words: ['()', list(STR), 'Split into words on whitespace.'],
  join: ['(items)', STR, 'Join `items` with this string as the separator.'],
  count: ['(sub)', INT, 'Number of non-overlapping occurrences of `sub`.'], find: ['(sub, start = 0)', INT, 'Index of `sub`, or -1.'],
  zfill: ['(width)', STR, 'Pad with zeros on the left.'], ljust: ['(width, fill = " ")', STR, 'Pad on the right.'],
  rjust: ['(width, fill = " ")', STR, 'Pad on the left.'], center: ['(width, fill = " ")', STR, 'Center in `width` characters.'],
};

/** Array methods whose result depends on the element type more precisely than the .d.ts says. */
function listMethodReturn(name: string, elem: Type): Type | undefined {
  switch (name) {
    case 'filter': case 'slice': case 'concat': case 'reverse': case 'sort': case 'toSorted': case 'toReversed': case 'toSpliced': case 'splice': case 'fill': case 'copyWithin': case 'with': return list(elem);
    case 'find': case 'findLast': case 'at': case 'pop': case 'shift': return union(elem, NIL);
    case 'join': case 'toString': case 'toLocaleString': return STR;
    case 'includes': case 'some': case 'every': return BOOL;
    case 'indexOf': case 'lastIndexOf': case 'findIndex': case 'findLastIndex': case 'push': case 'unshift': return INT;
    case 'forEach': return NIL;
    case 'flat': return list(UNKNOWN);
  }
  return undefined;
}

// ------------------------------------------------------------------ builtins

const B = (ret: Type) => () => ret;

/** Return type of a call to a prelude function, given the argument types. */
function builtinReturn(name: string, args: Type[], named: Map<string, Type>): Type {
  const a0 = args[0] ?? UNKNOWN;
  const e0 = elemType(a0);
  switch (name) {
    case 'print': case 'eprint': case 'exit': case 'writefile': case 'assert': return NIL;
    case 'len': case 'int': case 'ord': case 'hash': case 'randint': case 'count': return INT;
    case 'str': case 'repr': case 'chr': case 'hex': case 'bin': case 'format': case 'input': case 'readfile': case 'join': case 'type': case 'fn_name': return STR;
    case 'float': case 'sqrt': case 'exp': case 'log': case 'sin': case 'cos': case 'tan': case 'atan2': case 'random': case 'now': case 'time': case 'lerp': return FLOAT;
    case 'num': return NUM;
    case 'floor': case 'ceil': return INT;
    case 'round': return args.length > 1 ? FLOAT : INT;
    case 'abs': case 'clamp': return isNumeric(a0) ? a0 : NUM;
    case 'pow': return NUM;
    case 'bool': case 'any': case 'all': case 'is_nil': return BOOL;
    case 'list': return list(args.length ? e0 : UNKNOWN);
    case 'set': return { k: 'set', of: args.length ? e0 : UNKNOWN };
    case 'dict': return dictOf();
    case 'keys': return list(STR);
    case 'values': return list(valueType(a0));
    case 'entries': case 'items': return list(list(UNKNOWN));
    case 'filter': case 'sorted': case 'reversed': case 'shuffle': case 'unique': case 'sort_by': return a0.k === 'str' && name === 'reversed' ? STR : list(e0);
    case 'first': case 'last': return args.length > 1 ? list(e0) : e0;
    case 'choice': return e0;
    case 'min': case 'max': return args.length === 1 ? e0 : union(...args);
    case 'sum': return e0.k === 'int' ? INT : e0.k === 'float' ? FLOAT : NUM;
    case 'range': return { k: 'range' };
    case 'split': case 'chars': return list(STR);
    case 'zip': case 'enumerate': return list(list(UNKNOWN));
    case 'chunk': return list(list(e0));
    case 'flatten': return list(UNKNOWN);
    case 'group_by': return dictOf(list(e0));
    case 'divmod': return list(INT);
    case 'sleep': return { k: 'js', name: 'Promise', args: [NIL] };
    case 'copy': case 'deepcopy': case 'freeze': return a0;
    case 'map': {
      const f = args[1];
      if (f && f.k === 'fn') { try { return list(f.ret()); } catch { return list(UNKNOWN); } }
      return list(UNKNOWN);
    }
    case 'reduce': return args[2] ?? UNKNOWN;
    case 'pyimport': return { k: 'foreign', lang: 'py' };
    case 'rlib': return { k: 'foreign', lang: 'r' };
    case 'luareq': return { k: 'foreign', lang: 'lua' };
  }
  void named;
  return UNKNOWN;
}

/** Type of a prelude name used as a value. */
function builtinValue(name: string): Type | undefined {
  const b = BUILTINS.get(name);
  if (!b) return undefined;
  switch (name) {
    case 'pi': case 'inf': case 'nan': return FLOAT;
    case 'args': return list(STR);
    case 'env': return dictOf(STR);
    case 'json': return {
      k: 'dict', fields: new Map<string, Type>([
        ['parse', { k: 'fn', name: 'parse', params: [{ name: 's', label: 's' }], ret: B(ANY), doc: 'Parse a JSON string.' }],
        ['stringify', { k: 'fn', name: 'stringify', params: [{ name: 'x', label: 'x' }, { name: 'indent', label: 'indent', optional: true }], ret: B(STR), doc: 'Serialize to JSON.' }],
      ]),
    };
    case 'polyglot': return {
      k: 'dict', fields: new Map<string, Type>(['py', 'r', 'lua', 'js'].map((l) => [l, { k: 'fn', name: l, params: [{ name: 'code', label: 'code' }], ret: B({ k: 'foreign', lang: l }) } as Type])),
    };
  }
  const params = builtinParams(b.sig);
  return { k: 'fn', name, params, ret: () => builtinReturn(name, [], new Map()), builtin: name, doc: b.doc };
}

export function builtinParams(sig: string): ParamInfo[] {
  const inner = sig.slice(sig.indexOf('(') + 1, sig.lastIndexOf(')'));
  if (!inner.trim()) return [];
  return splitTop(inner, ',').map((p) => p.trim()).filter(Boolean).map((label) => ({
    name: label.replace(/^\.\.\./, '').replace(/[=\s:].*$/, ''),
    label,
    rest: label.startsWith('...'),
    optional: /=/.test(label),
  }));
}

// ------------------------------------------------------------------ element helpers

export function elemType(t: Type): Type {
  switch (t.k) {
    case 'list': case 'set': return t.of;
    case 'range': return INT;
    case 'str': return STR;
    case 'js': if ((t.name === 'Set' || t.name === 'Array' || t.name === 'Generator' || t.name === 'IterableIterator') && t.args?.[0]) return t.args[0]; return UNKNOWN;
    case 'union': return union(...t.of.map(elemType));
    default: return UNKNOWN;
  }
}

function keyType(t: Type): Type {
  if (t.k === 'list' || t.k === 'str' || t.k === 'range') return INT;
  if (t.k === 'dict') return STR;
  return UNKNOWN;
}

function valueType(t: Type): Type {
  if (t.k === 'dict') {
    if (t.fields && t.fields.size) return union(...t.fields.values(), ...(t.value ? [t.value] : []));
    return t.value ?? UNKNOWN;
  }
  return elemType(t);
}

// ------------------------------------------------------------------ the engine

export interface InferHost {
  /** Follow a Krasl `use` import to the declaration in the other file (null name = whole module). */
  followImport(a: Analysis, sym: Sym): { analysis: Analysis; sym: Sym | null; file: string } | null;
}
let host: InferHost = { followImport: () => null };
export function setInferHost(h: InferHost): void { host = h; }

const engines = new WeakMap<Analysis, Infer>();
export function inferFor(a: Analysis): Infer {
  let e = engines.get(a);
  if (!e) { e = new Infer(a); engines.set(a, e); }
  return e;
}

const MAX_DEPTH = 40;

export class Infer {
  private memo = new Map<Sym, Type>();
  private busy = new Set<Sym>();
  private retMemo = new Map<Sym, Type>();
  private exprCache = new Map<string, Node | null>();
  private depth = 0;

  constructor(readonly a: Analysis) {}

  // ---- parsing
  parseExpr(r: Range): Node | null {
    const key = `${r.start}:${r.end}`;
    if (this.exprCache.has(key)) return this.exprCache.get(key)!;
    let node: Node | null = null;
    try {
      const text = this.a.src.slice(r.start, r.end);
      if (text.trim()) {
        const p = new Parser(text, '<expr>');
        p.parenStack = [true];
        node = p.parseExpr();
      }
    } catch { node = null; }
    this.exprCache.set(key, node);
    return node;
  }

  /** Type of the source text in `r`. */
  typeAt(r: Range): Type {
    const node = this.parseExpr(r);
    return node ? this.typeOf(node, r.start) : UNKNOWN;
  }

  // ---- symbols
  typeOfSym(sym: Sym): Type {
    const hit = this.memo.get(sym);
    if (hit) return hit;
    if (this.busy.has(sym) || this.depth > MAX_DEPTH) return UNKNOWN;
    this.busy.add(sym);
    this.depth++;
    let t: Type = UNKNOWN;
    try { t = this.computeSym(sym); } catch { t = UNKNOWN; }
    this.depth--;
    this.busy.delete(sym);
    this.memo.set(sym, t);
    return t;
  }

  private computeSym(sym: Sym): Type {
    const a = this.a;
    if (sym.annotation && sym.kind !== 'function' && sym.kind !== 'method') {
      const t = fromAnnotation(sym.annotation, a, sym.start);
      if (t.k !== 'unknown') return t;
    }
    switch (sym.kind) {
      case 'function': case 'method': return this.fnType(sym);
      case 'property': return this.returnType(sym);
      case 'class': return { k: 'class', sym, a };
      case 'foreign': return { k: 'foreign', lang: sym.lang ?? 'py' };
      case 'import': {
        const u = sym.use!;
        if (u.lang === 'krasl') {
          const target = host.followImport(a, sym);
          if (target) {
            if (target.sym) return inferFor(target.analysis).typeOfSym(target.sym);
            if (u.name === null) return { k: 'module', lang: 'krasl', spec: u.spec, file: target.file, a: target.analysis };
          }
          return u.name === null ? { k: 'module', lang: 'krasl', spec: u.spec } : UNKNOWN;
        }
        if (u.lang === 'js' || u.lang === 'ts') return ANY;
        return u.name === null ? { k: 'module', lang: u.lang, spec: u.spec } : { k: 'foreign', lang: u.lang };
      }
      case 'field': {
        if (sym.init) return this.typeAt(sym.init);
        if (sym.paramSym) return this.typeOfSym(sym.paramSym);
        return UNKNOWN;
      }
      case 'parameter': {
        let t: Type = UNKNOWN;
        if (sym.default) t = widenLiteral(this.typeAt(sym.default));
        if (t.k === 'unknown' && sym.lambda) t = this.contextualParam(sym);
        if (t.k === 'nil') t = UNKNOWN;
        return t;
      }
      case 'variable': case 'constant': {
        if (sym.catchVar) return { k: 'js', name: 'Error' };
        if (sym.iter) {
          const it = this.typeAt(sym.iter);
          const base = sym.iter.mode === 'key' ? keyType(it) : sym.iter.mode === 'value' ? valueType(it) : elemType(it);
          return sym.path ? applyPath(this, base, sym.path) : base;
        }
        if (sym.matchSubject) {
          const subj = this.typeAt(sym.matchSubject);
          return sym.path ? applyPath(this, subj, sym.path) : UNKNOWN;
        }
        if (sym.init) {
          let t = this.typeAt(sym.init);
          if (sym.path) t = applyPath(this, t, sym.path);
          if (sym.kind === 'variable') {
            // a `var` takes every value assigned to it
            const writes = (a.refsBySym.get(sym) ?? []).filter((r) => r.write && r.rhs);
            const assigned = writes.map((r) => this.typeAt(r.rhs!));
            if ((a.refsBySym.get(sym) ?? []).some((r) => r.write && !r.rhs)) {
              // compound assignment (`x += 1`) keeps a numeric/string type; anything else is unknown
              if (!isNumeric(t) && t.k !== 'str') assigned.push(UNKNOWN);
            }
            if (t.k === 'nil') t = UNKNOWN;
            if (assigned.length) t = union(widenLiteral(t), ...assigned.map(widenLiteral));
          }
          return t;
        }
        return UNKNOWN;
      }
    }
    return UNKNOWN;
  }

  fnType(sym: Sym, a: Analysis = this.a): Type {
    const params: ParamInfo[] = (sym.params ?? []).map((p) => ({
      name: p.name, label: p.label, optional: !!p.default, rest: !!p.rest,
      type: p.annotation ? fromAnnotation(p.annotation, a, sym.start) : undefined,
    }));
    return { k: 'fn', name: sym.name, params, ret: () => inferFor(a).returnType(sym), sym, a, async: sym.async };
  }

  /** Return type of a function or method (from its annotation or its body). */
  returnType(sym: Sym): Type {
    const hit = this.retMemo.get(sym);
    if (hit) return hit;
    if (this.busy.has(sym) || this.depth > MAX_DEPTH) return UNKNOWN;
    this.busy.add(sym);
    this.depth++;
    let t: Type = UNKNOWN;
    try {
      if (sym.annotation) t = fromAnnotation(sym.annotation, this.a, sym.start);
      else if (sym.bodyRange?.kind === 'expr') t = this.typeAt(sym.bodyRange);
      else if (sym.bodyRange?.kind === 'block') t = this.blockValue(sym.bodyRange);
      else if (sym.bodyRange?.kind === 'foreign') {
        const m = /^\s*(\w+)/.exec(this.a.src.slice(sym.bodyRange.start, sym.bodyRange.start + 12));
        t = m && (m[1] === 'js' || m[1] === 'ts' || m[1] === 'jsx' || m[1] === 'tsx' || m[1] === 'javascript' || m[1] === 'typescript') ? ANY : { k: 'foreign', lang: m?.[1] === 'python' ? 'py' : m?.[1] ?? 'py' };
      }
      if (sym.async && !(t.k === 'js' && t.name === 'Promise')) t = { k: 'js', name: 'Promise', args: [t] };
    } catch { t = UNKNOWN; }
    this.depth--;
    this.busy.delete(sym);
    this.retMemo.set(sym, t);
    return t;
  }

  /** Union of what a `{ block }` gives back: `return` values and the last expression. */
  blockValue(r: Range): Type {
    const text = this.a.src.slice(r.start + 1, Math.max(r.start + 1, r.end - 1));
    let prog: { body: Node[] };
    try { prog = new Parser(text, '<body>').parseProgram(); } catch { return UNKNOWN; }
    const base = r.start + 1;
    const out: Type[] = [];
    const visit = (stmts: Node[], tail: boolean) => {
      stmts.forEach((s, k) => {
        const last = tail && k === stmts.length - 1;
        this.collectReturns(s, base, out, last);
      });
      if (tail && stmts.length === 0) out.push(NIL);
    };
    visit(prog.body, true);
    return out.length ? union(...out) : NIL;
  }

  private collectReturns(s: Node, base: number, out: Type[], last: boolean): void {
    if (!s || typeof s !== 'object') return;
    switch (s.type) {
      case 'Return': out.push(s.value ? this.typeOf(s.value, base) : NIL); return;
      case 'ExprStmt': if (last) out.push(this.typeOf(s.expr, base)); return;
      case 'If': {
        const branch = (b: Node | null) => {
          if (!b) { if (last) out.push(NIL); return; }
          if (b.type === 'If') { this.collectReturns(b, base, out, last); return; }
          const body: Node[] = b.body ?? [];
          body.forEach((x, k) => this.collectReturns(x, base, out, last && k === body.length - 1));
          if (last && body.length === 0) out.push(NIL);
        };
        branch(s.cons); branch(s.alt);
        return;
      }
      case 'Match': case 'MatchExpr':
        for (const arm of s.arms ?? []) {
          if (arm.body?.type === 'DoExpr') { const body: Node[] = arm.body.body?.body ?? []; body.forEach((x, k) => this.collectReturns(x, base, out, last && k === body.length - 1)); }
          else if (last && arm.body) out.push(this.typeOf(arm.body, base));
        }
        return;
      case 'For': case 'While': case 'Loop': case 'Try': {
        for (const key of ['body', 'block', 'handler', 'finalizer']) {
          const b = s[key];
          if (b && Array.isArray(b.body)) for (const x of b.body) this.collectReturns(x, base, out, false);
        }
        if (last) out.push(s.type === 'Try' ? UNKNOWN : NIL);
        return;
      }
      default:
        if (last && !['FnDecl', 'Class', 'Let', 'Use'].includes(s.type)) out.push(UNKNOWN);
        else if (last) out.push(NIL);
    }
  }

  /** `xs.map(x => ...)`, `filter(xs, x => ...)`: the parameter takes the element type. */
  private contextualParam(sym: Sym): Type {
    const at = sym.lambda!.at;
    const index = sym.lambda!.index;
    let call: Call | undefined;
    let argIndex = -1;
    for (const c of this.a.calls) {
      if (c.open > at || c.close < at) continue;
      const k = c.args.findIndex((x) => x.start === at || (x.name && x.start <= at && at < x.end && this.a.src.slice(x.start, at).replace(/^[\w$]+\s*=\s*/, '') === ''));
      if (k >= 0 && (!call || c.open > call.open)) { call = c; argIndex = k; }
    }
    if (!call || !call.name) return UNKNOWN;
    const arg = call.args[argIndex];
    if (call.dotted) {
      const recv = this.receiverType(call.objStart, call.calleeStart);
      const elem = elemType(recv);
      if (recv.k === 'list' || (recv.k === 'js' && recv.name === 'Set')) {
        const m = call.name;
        if (m === 'reduce' || m === 'reduceRight') return index === 1 ? elem : index === 2 ? INT : UNKNOWN;
        if (m === 'sort' || m === 'toSorted') return index <= 1 ? elem : UNKNOWN;
        if (['map', 'filter', 'forEach', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'flatMap'].includes(m)) return index === 0 ? elem : index === 1 ? INT : UNKNOWN;
      }
      return UNKNOWN;
    }
    const named = arg.name;
    if (['map', 'filter', 'any', 'all', 'sort_by', 'group_by', 'count', 'first', 'last'].includes(call.name) && argIndex === 1 && call.args[0]) {
      return index === 0 ? elemType(this.typeAt(call.args[0])) : UNKNOWN;
    }
    if (call.name === 'reduce' && argIndex === 1 && call.args[0]) return index === 1 ? elemType(this.typeAt(call.args[0])) : UNKNOWN;
    if ((call.name === 'sorted' || call.name === 'min' || call.name === 'max') && (named === 'key' || argIndex === 1) && call.args[0]) {
      return index === 0 ? elemType(this.typeAt(call.args[0])) : UNKNOWN;
    }
    return UNKNOWN;
  }

  /** Type of the receiver chain `src[objStart, dot)` (`a.b(c)` in `a.b(c).name`). */
  receiverType(objStart: number, memberStart: number): Type {
    let end = memberStart;
    while (end > objStart && /[\s.?]/.test(this.a.src[end - 1])) end--;
    if (end <= objStart) return UNKNOWN;
    return this.typeAt({ start: objStart, end });
  }

  // ---- expressions
  typeOf(n: Node, base: number): Type {
    if (!n || typeof n !== 'object') return UNKNOWN;
    if (this.depth > MAX_DEPTH) return UNKNOWN;
    this.depth++;
    try { return this.typeOfInner(n, base); } catch { return UNKNOWN; } finally { this.depth--; }
  }

  private typeOfInner(n: Node, base: number): Type {
    const abs = base + (n.pos ?? 0);
    switch (n.type) {
      case 'Num': {
        const raw = /^[0-9_.eExXbBoOa-fA-F]+/.exec(this.a.src.slice(abs, abs + 40))?.[0] ?? '';
        return /^0[xXbBoO]/.test(raw) || (!/[.eE]/.test(raw) && Number.isInteger(n.value)) ? INT : FLOAT;
      }
      case 'BigInt': return { k: 'bigint' };
      case 'Str': case 'Template': return STR;
      case 'Bool': return BOOL;
      case 'Nil': return NIL;
      case 'Paren': return this.typeOf(n.expr, base);
      case 'List': {
        const items: Type[] = [];
        for (const e of n.elements ?? []) items.push(e.spread ? elemType(this.typeOf(e.value, base)) : widenLiteral(this.typeOf(e.value, base)));
        return list(items.length ? union(...items) : UNKNOWN);
      }
      case 'ListComp': return list(widenLiteral(this.typeOf(n.expr, base)));
      case 'DictComp': return dictOf(this.typeOf(n.value, base));
      case 'Dict': {
        const fields = new Map<string, Type>();
        let open = false;
        for (const p of n.props ?? []) {
          if (p.spread) {
            const t = this.typeOf(p.value, base);
            if (t.k === 'dict' && t.fields) for (const [k, v] of t.fields) fields.set(k, v);
            else open = true;
            if (t.k === 'dict' && t.open) open = true;
          } else if (p.computed) open = true;
          else fields.set(String(p.key), this.typeOf(p.value, base));
        }
        return { k: 'dict', fields, open: open || undefined };
      }
      case 'Range': return { k: 'range' };
      case 'Ident': return this.identType(n.name, abs);
      case 'Self': {
        const cls = enclosingClassAt(this.a, abs);
        return cls ? { k: 'instance', sym: cls, a: this.a } : UNKNOWN;
      }
      case 'Super': {
        const cls = enclosingClassAt(this.a, abs);
        const sup = cls?.superName ? resolve(this.a, cls.superName, cls.start) : undefined;
        return sup && sup.kind === 'class' ? { k: 'instance', sym: sup, a: this.a } : UNKNOWN;
      }
      case 'Member': {
        if (n.object?.type === 'PipeHole') return UNKNOWN;
        const obj = this.typeOf(n.object, base);
        const m = this.member(obj, String(n.prop));
        const t = m ? m.type() : UNKNOWN;
        return n.optional ? union(t, NIL) : t;
      }
      case 'Index': {
        const obj = this.typeOf(n.object, base);
        if (obj.k === 'str') return STR;
        if (obj.k === 'list') return obj.of;
        if (obj.k === 'dict') {
          if (n.index?.type === 'Str' && obj.fields?.has(n.index.value)) return obj.fields.get(n.index.value)!;
          return valueType(obj);
        }
        return UNKNOWN;
      }
      case 'Slice': {
        const obj = this.typeOf(n.object, base);
        return obj.k === 'str' || obj.k === 'list' ? obj : UNKNOWN;
      }
      case 'Call': return this.callType(n, base);
      case 'New': {
        const c = this.typeOf(n.callee, base);
        return this.construct(c);
      }
      case 'Binary': return this.binaryType(n.op, this.typeOf(n.left, base), this.typeOf(n.right, base));
      case 'Unary': {
        if (n.op === '!') return BOOL;
        const t = this.typeOf(n.arg, base);
        return isNumeric(t) ? t : t.k === 'bigint' ? t : NUM;
      }
      case 'Await': {
        const t = this.typeOf(n.arg, base);
        if (t.k === 'js' && t.name === 'Promise') return t.args?.[0] ?? UNKNOWN;
        return t;
      }
      case 'Cond': return union(this.typeOf(n.cons, base), this.typeOf(n.alt, base));
      case 'Pipe': {
        const left = this.typeOf(n.left, base);
        const r = n.right;
        if (r?.type === 'Ident') {
          const f = this.identType(r.name, base + r.pos);
          return this.applyCallable(f, [left], new Map(), null, base);
        }
        if (r?.type === 'Call' && r.callee?.type === 'Ident') {
          const f = this.identType(r.callee.name, base + r.callee.pos);
          const args = (r.args ?? []).filter((x: Node) => !x.name).map((x: Node) => this.typeOf(x.value, base));
          const hole = (r.args ?? []).findIndex((x: Node) => x.value?.type === 'Ident' && x.value.name === '_');
          if (hole >= 0) args[hole] = left; else args.unshift(left);
          return this.applyCallable(f, args, new Map(), null, base);
        }
        if (r?.type === 'Call' && r.callee?.type === 'Member' && r.callee.object?.type === 'PipeHole') {
          const m = this.member(left, String(r.callee.prop));
          return m ? this.applyCallable(m.type(), [], new Map(), null, base, String(r.callee.prop), left) : UNKNOWN;
        }
        return UNKNOWN;
      }
      case 'Lambda': {
        const params: ParamInfo[] = (n.params ?? []).map((p: Node) => ({ name: p.name ?? '…', label: p.name ?? '…', rest: !!p.rest }));
        const body = n.body;
        const self = this;
        return {
          k: 'fn', params, ret: () => {
            if (!body) return UNKNOWN;
            if (body.type) return self.typeOf(body, base);
            if (body.expr) return self.typeOf(body.expr, base);
            return UNKNOWN;
          },
        };
      }
      case 'If': case 'IfExpr': {
        const val = (b: Node | null): Type => {
          if (!b) return NIL;
          if (b.type === 'If' || b.type === 'IfExpr') return this.typeOf(b, base);
          const body: Node[] = b.body ?? [];
          const last = body[body.length - 1];
          return last && last.type === 'ExprStmt' ? this.typeOf(last.expr, base) : last ? UNKNOWN : NIL;
        };
        return union(val(n.cons), val(n.alt));
      }
      case 'MatchExpr': {
        const out: Type[] = [];
        for (const arm of n.arms ?? []) {
          if (arm.body?.type === 'DoExpr') {
            const body: Node[] = arm.body.body?.body ?? [];
            const last = body[body.length - 1];
            out.push(last && last.type === 'ExprStmt' ? this.typeOf(last.expr, base) : UNKNOWN);
          } else out.push(this.typeOf(arm.body, base));
        }
        return out.length ? union(...out) : UNKNOWN;
      }
      case 'DoExpr': {
        const body: Node[] = n.body?.body ?? [];
        const last = body[body.length - 1];
        return last && last.type === 'ExprStmt' ? this.typeOf(last.expr, base) : UNKNOWN;
      }
      case 'ForeignExpr': return n.lang === 'js' || n.lang === 'ts' ? ANY : { k: 'foreign', lang: n.lang };
      case 'Yield': return UNKNOWN;
    }
    return UNKNOWN;
  }

  identType(name: string, abs: number): Type {
    const sym = resolve(this.a, name, abs);
    if (sym) return this.typeOfSym(sym);
    const b = builtinValue(name);
    if (b) return b;
    return jsGlobalType(name) ?? UNKNOWN;
  }

  private binaryType(op: string, l: Type, r: Type): Type {
    switch (op) {
      case '==': case '!=': case '===': case '!==': case '<': case '>': case '<=': case '>=': case 'in': case 'not in': case 'is': case 'is not': return BOOL;
      case 'and': case '&&': case 'or': case '||': return union(l, r);
      case '??': return union(nonNil(l), r);
      case '+':
        if (l.k === 'str' || r.k === 'str') return STR;
        if (l.k === 'list' && r.k === 'list') return list(union(l.of, r.of));
        if (l.k === 'dict' && r.k === 'dict') {
          const fields = new Map([...(l.fields ?? []), ...(r.fields ?? [])]);
          return { k: 'dict', fields, open: l.open || r.open || undefined };
        }
        return arith(l, r);
      case '*':
        if (l.k === 'str' || r.k === 'str') return STR;
        if (l.k === 'list') return l;
        return arith(l, r);
      case '-': case '%': case '**': return arith(l, r);
      case '/': return isNumeric(l) && isNumeric(r) ? FLOAT : (l.k === 'unknown' || r.k === 'unknown' ? UNKNOWN : NUM);
      case '//': return isNumeric(l) && isNumeric(r) ? INT : (l.k === 'unknown' || r.k === 'unknown' ? UNKNOWN : NUM);
      case '|': case '&': case '^': return INT;
    }
    return UNKNOWN;
  }

  private callType(n: Node, base: number): Type {
    const callee = n.callee;
    const args: Type[] = [];
    const named = new Map<string, Type>();
    for (const x of n.args ?? []) {
      if (x.name) named.set(x.name, this.typeOf(x.value, base));
      else if (!x.spread && !x.kwspread) args.push(this.typeOf(x.value, base));
    }
    if (callee?.type === 'Member') {
      const recv = this.typeOf(callee.object, base);
      const m = this.member(recv, String(callee.prop));
      if (!m) return UNKNOWN;
      const r = this.applyCallable(m.type(), args, named, n, base, String(callee.prop), recv);
      return n.optional ? union(r, NIL) : r;
    }
    const f = this.typeOf(callee, base);
    return this.applyCallable(f, args, named, n, base);
  }

  /** Result of calling a value of type `f`. */
  applyCallable(f: Type, args: Type[], named: Map<string, Type>, node: Node | null, base: number, method?: string, recv?: Type): Type {
    switch (f.k) {
      case 'fn':
        if (f.builtin) return builtinReturn(f.builtin, args, named);
        try { return f.ret(); } catch { return UNKNOWN; }
      case 'class': return { k: 'instance', sym: f.sym, a: f.a };
      case 'jsfn': {
        if (method && recv && recv.k === 'list') {
          if (method === 'map' || method === 'flatMap') {
            const cb = node?.args?.[0]?.value;
            if (cb && cb.type === 'Lambda') {
              const t = this.typeOf(cb, base);
              if (t.k === 'fn') { const r = t.ret(); return method === 'flatMap' ? list(elemType(r)) : list(r); }
            }
            return list(UNKNOWN);
          }
          const special = listMethodReturn(method, recv.of);
          if (special) return special;
        }
        if (f.ctor) return this.construct(f);
        const sig = f.sigs[0];
        if (!sig) return UNKNOWN;
        return tsToType(splitSig(sig).ret, f.subst);
      }
      case 'js': {
        // calling a constructor object without `new` (Date(), Error("x"), Number("3"))
        const t = jsType(f.name);
        if (t?.call?.length) return tsToType(splitSig(t.call[0]).ret);
        if (t?.new?.length) return tsToType(splitSig(t.new[0]).ret);
        return UNKNOWN;
      }
      case 'foreign': case 'module': return { k: 'foreign', lang: f.lang };
      case 'any': return ANY;
      case 'union': return union(...f.of.map((x) => this.applyCallable(x, args, named, node, base, method, recv)));
    }
    return UNKNOWN;
  }

  private construct(c: Type): Type {
    if (c.k === 'class') return { k: 'instance', sym: c.sym, a: c.a };
    if (c.k === 'js') {
      const t = jsType(c.name);
      if (t?.new?.length) return tsToType(splitSig(t.new[0]).ret);
      return UNKNOWN;
    }
    if (c.k === 'jsfn' && c.ctor) return { k: 'js', name: c.name };
    if (c.k === 'any') return ANY;
    return UNKNOWN;
  }

  // ---- members
  members(t: Type): MemberInfo[] {
    const out: MemberInfo[] = [];
    const seen = new Set<string>();
    const add = (m: MemberInfo) => { if (!seen.has(m.name)) { seen.add(m.name); out.push(m); } };
    switch (t.k) {
      case 'dict':
        for (const [name, ft] of t.fields ?? []) add({ name, kind: ft.k === 'fn' ? 'method' : 'field', detail: `${name}: ${show(ft)}`, type: () => ft });
        break;
      case 'instance': {
        const eng = inferFor(t.a);
        for (const s of classMembers(t.a, t.sym)) {
          if (s.isStatic) continue;
          add(symMember(eng, s, t.a));
        }
        const jsBase = this.jsSuper(t.sym, t.a);
        if (jsBase && jsBase.k === 'js') for (const m of jsTypeMembers(jsBase)) add(m);
        break;
      }
      case 'class': {
        const eng = inferFor(t.a);
        for (const s of classMembers(t.a, t.sym)) if (s.isStatic) add(symMember(eng, s, t.a));
        add({ name: 'name', kind: 'property', detail: 'name: str', type: () => STR });
        break;
      }
      case 'module':
        if (t.a) {
          const eng = inferFor(t.a);
          for (const s of t.a.root.symbols) if (s.exported) add(symMember(eng, s, t.a));
        }
        break;
      case 'str':
        for (const [name, [sig, ret, doc]] of Object.entries(KRASL_STR_METHODS)) {
          add({ name, kind: 'method', detail: `${name}${sig} -> ${show(ret)}`, doc: `${doc} *(Krasl string method)*`, type: () => ({ k: 'fn', name, params: builtinParams(`f${sig}`), ret: () => ret }) });
        }
        for (const m of jsTypeMembers({ k: 'js', name: 'String' })) add(m);
        break;
      case 'list': for (const m of jsTypeMembers({ k: 'js', name: 'Array', args: [t.of] })) add(m); break;
      case 'set': for (const m of jsTypeMembers({ k: 'js', name: 'Set', args: [t.of] })) add(m); break;
      case 'int': case 'float': case 'num': for (const m of jsTypeMembers({ k: 'js', name: 'Number' })) add(m); break;
      case 'bool': for (const m of jsTypeMembers({ k: 'js', name: 'Boolean' })) add(m); break;
      case 'range':
        add({ name: 'step', kind: 'method', detail: 'step(n) -> range', doc: 'The same range with another step: `(0..100).step(5)`.', type: () => ({ k: 'fn', name: 'step', params: [{ name: 'n', label: 'n' }], ret: () => ({ k: 'range' }) }) });
        add({ name: 'length', kind: 'property', detail: 'length: int', type: () => INT });
        add({ name: 'start', kind: 'field', detail: 'start: num', type: () => NUM });
        add({ name: 'end', kind: 'field', detail: 'end: num', type: () => NUM });
        break;
      case 'fn': case 'jsfn': for (const m of jsTypeMembers({ k: 'js', name: 'Function' })) add(m); break;
      case 'js': for (const m of jsTypeMembers(t)) add(m); break;
      case 'union': {
        // members every non-nil part has
        const parts = t.of.filter((x) => x.k !== 'nil');
        if (parts.length === 1) return this.members(parts[0]);
        break;
      }
    }
    return out;
  }

  member(t: Type, name: string): MemberInfo | undefined {
    if (t.k === 'union') {
      const parts = t.of.filter((x) => x.k !== 'nil');
      const found = parts.map((p) => this.member(p, name));
      if (found.every(Boolean)) {
        const types = found.map((f) => f!.type);
        return { ...found[0]!, type: () => union(...types.map((x) => x())) };
      }
      return undefined;
    }
    return this.members(t).find((m) => m.name === name);
  }

  /** A Krasl class that extends a JavaScript class (Error, Map, ...): that class's instance type. */
  private jsSuper(cls: Sym, a: Analysis, seen = new Set<Sym>()): Type | null {
    if (seen.has(cls) || !cls.superName) return null;
    seen.add(cls);
    const local = resolve(a, cls.superName, cls.start);
    if (local && local.kind === 'class') return this.jsSuper(local, a, seen);
    const g = jsGlobal(cls.superName);
    if (!g?.t) return null;
    const ctor = jsType(g.t);
    if (ctor?.new?.length) {
      const inst = tsToType(splitSig(ctor.new[0]).ret);
      return inst.k === 'js' ? inst : null;
    }
    return null;
  }
}

function arith(l: Type, r: Type): Type {
  if (l.k === 'int' && r.k === 'int') return INT;
  if (isNumeric(l) && isNumeric(r)) return l.k === 'float' || r.k === 'float' ? FLOAT : NUM;
  if (l.k === 'bigint' && r.k === 'bigint') return l;
  if (l.k === 'unknown' || r.k === 'unknown' || l.k === 'any' || r.k === 'any') return UNKNOWN;
  if (l.k === 'instance' || r.k === 'instance' || l.k === 'foreign' || r.k === 'foreign') return UNKNOWN; // operator overloading / foreign arithmetic
  return isNumeric(l) || isNumeric(r) ? NUM : UNKNOWN;
}

/** `[1, 2]` and `x = 0` describe a list of ints and an int, not a constant. */
function widenLiteral(t: Type): Type {
  return t;
}

function applyPath(eng: Infer, t: Type, path: PathSeg[]): Type {
  let cur = t;
  for (const seg of path) {
    if (typeof seg === 'number') cur = cur.k === 'list' ? cur.of : cur.k === 'str' ? STR : UNKNOWN;
    else if (typeof seg === 'string') {
      if (cur.k === 'dict') cur = cur.fields?.get(seg) ?? (cur.value ?? UNKNOWN);
      else { const m = eng.member(cur, seg); cur = m ? m.type() : UNKNOWN; }
    } else cur = cur.k === 'list' ? cur : cur.k === 'dict' ? dictOf(valueType(cur)) : UNKNOWN;
  }
  return cur;
}

function symMember(eng: Infer, s: Sym, a: Analysis): MemberInfo {
  const kind: MemberInfo['kind'] = s.kind === 'method' || s.kind === 'function' ? 'method' : s.kind === 'property' ? 'property' : 'field';
  return {
    name: s.name, kind, sym: s, a,
    detail: kind === 'field' ? `${s.name}: ${show(eng.typeOfSym(s))}` : s.detail,
    type: () => eng.typeOfSym(s),
  };
}

export function jsTypeMembers(t: Extract<Type, { k: 'js' }>): MemberInfo[] {
  const out: MemberInfo[] = [];
  const def = jsType(t.name);
  const subst: Record<string, Type> = {};
  def?.g?.forEach((g, k) => { subst[g] = t.args?.[k] ?? ANY; });
  for (const [name, { m }] of jsMembers(t.name)) out.push(jsMemberInfo(name, m, subst));
  return out;
}

export function jsMemberInfo(name: string, m: JsMember, subst: Record<string, Type> = {}): MemberInfo {
  if (m.k === 'm') {
    const sigs = m.s ?? ['(): any'];
    return {
      name, kind: 'method', detail: `${name}${simplifySig(sigs[0])}`, doc: m.d, sigs, subst,
      type: () => ({ k: 'jsfn', name, sigs, subst, doc: m.d }),
    };
  }
  return { name, kind: 'property', detail: `${name}: ${m.t ?? 'any'}`, doc: m.d, type: () => tsToType(m.t, subst) };
}

/** Type of a JavaScript global (`Math`, `console`, `setTimeout`, `Date`, ...). */
export function jsGlobalType(name: string): Type | undefined {
  const g = jsGlobal(name);
  if (!g) return undefined;
  if (g.f) return { k: 'jsfn', name, sigs: g.f, doc: g.d };
  const text = (g.t ?? 'any').split('&')[0].trim();
  if (jsType(text)) return { k: 'js', name: text };
  return tsToType(text);
}

/** Parameters of a callable type, for signature help and inlay hints. */
export function callableParams(t: Type): { label: string; params: ParamInfo[]; doc?: string } | null {
  switch (t.k) {
    case 'fn': {
      if (!t.params) return null;
      const name = t.name ?? 'fn';
      return { label: `${name}(${t.params.map((p) => p.label).join(', ')})`, params: t.params, doc: t.doc };
    }
    case 'jsfn': {
      const sig = t.sigs[0];
      if (!sig) return null;
      const s = splitSig(sig);
      return {
        label: `${t.name}(${s.paramsText})${s.ret ? `: ${s.ret}` : ''}`,
        params: s.params.map((p) => ({ name: p.name, label: p.label, optional: p.optional, rest: p.rest })),
        doc: t.doc,
      };
    }
    case 'class': {
      const init = classMembers(t.a, t.sym).find((m) => m.name === 'init');
      const ps = (init?.params ?? []).map((p) => ({ name: p.name, label: p.label, optional: !!p.default, rest: !!p.rest }));
      return { label: `${t.sym.name}(${ps.map((p) => p.label).join(', ')})`, params: ps, doc: `*class* ${t.sym.name}` };
    }
    case 'js': {
      const def = jsType(t.name);
      const sig = def?.new?.[0] ?? def?.call?.[0];
      if (!sig) return null;
      const s = splitSig(sig);
      return { label: `${t.name.replace(/Constructor$|\$Type$/, '')}(${s.paramsText})`, params: s.params.map((p) => ({ name: p.name, label: p.label, optional: p.optional, rest: p.rest })) };
    }
  }
  return null;
}
