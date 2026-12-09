import type { Block, Expression, IfStatement, Statement, TypeNode } from '../compiler/ast.js';
import type { Scope } from './contracts.js';
type NodeOf<K extends Expression['type']> = Extract<Expression, { type: K }>;
type Node = Expression | IfStatement;
type CallExpr = NodeOf<'Call' | 'New'>;
// Type inference for Krasl.
//
// Declared types come from annotations (parsed by the compiler's parser into a type AST and
// resolved by typeexpr.js); everything else is inferred, locally and lazily. Expressions are
// parsed on demand with the compiler's parser, one expression or function body at a time, so one
// broken statement does not affect the others. Names are resolved through the analyzer's scope
// tree, and narrowed by the conditions that guard them (`if x != nil`, `x is str`, early
// returns, `and` / `or` / `?:`). Anything uncertain is `unknown`, which checks never act on.
import { Parser } from '../compiler/parser.js';
import { resolve, resolveType, enclosingClassAt, classMembers, scopeAt, exportedSymbols, namespaceSymbols } from './analyzer.js';
import { BUILTINS } from './builtins.js';
import { foreignCall } from './foreign-call.js';
import { jsxElement, jsxValue } from './jsx-values.js';
import { isPluginLang, pluginFileType, pluginModuleExport, pluginSourceType } from './plugin-types.js';
import { jsGlobal, jsMembers, jsType, splitSig, splitTop } from './jsglobals.js';
import {
  ANY, UNKNOWN, NEVER, INT, FLOAT, NUM, STR, BOOL, NIL, BIGINT, RANGE,
  list, dictOf, lit, deref, isNumeric, isLoose, widen, widenFor, union, intersect, nonNil, parts, subst, show, idOf,
} from './model.js';
import { assignable, inferArgs, solveArgs, narrowTo, narrowExclude, narrowIs } from './relate.js';
import { resolveTypeNode, parseTypeText, parseTypeParamsText, parseTypeDecl, makeEnv, checkTypeArgs } from './typeexpr.js';
import type { Type, ParamInfo, FunctionType, MemberInfo, Analysis, Sym, Range, Call, PathSeg, InferHost, TypeDeclaration, TypedExport, JsMember } from './index.js';

type Facts = Map<string, (t: Type) => Type>;
type TParam = Extract<Type, { k: 'tparam' }>;
type BindingMember = (type: Type, name: string) => Pick<MemberInfo, 'type' | 'optional'> | undefined;


// ------------------------------------------------------------------ TypeScript type text -> Type

/** A type written in TypeScript syntax (the JavaScript catalog) as a Krasl type. */
export function tsToType(text: string | undefined, sub: Record<string, Type> = {}): Type {
  if (!text) return ANY;
  let s = text.trim().replace(/^readonly\s+/, '');
  if (!s) return ANY;
  const ps = splitTop(s, '|').map((p) => p.trim()).filter(Boolean);
  if (ps.length > 1) return union(...ps.map((p) => tsToType(p, sub)));
  const inter = splitTop(s, '&');
  if (inter.length > 1) s = inter[0].trim();
  if (s.startsWith('(') && s.endsWith(')') && !s.includes('=>')) return tsToType(s.slice(1, -1), sub);
  if (/^\(.*\)\s*=>/.test(s) || /^<.*>\s*\(.*\)\s*=>/.test(s)) {
    const arrow = s.lastIndexOf('=>');
    return { k: 'jsfn', name: 'fn', sigs: [`${s.slice(0, arrow).trim()}: ${s.slice(arrow + 2).trim()}`], subst: sub };
  }
  if (s.endsWith('[]')) return list(tsToType(s.slice(0, -2), sub));
  if (/^["'`]/.test(s)) return STR;
  if (/^-?\d/.test(s)) return NUM;
  switch (s) {
    case 'number': return NUM;
    case 'string': return STR;
    case 'boolean': case 'true': case 'false': return BOOL;
    case 'bigint': return BIGINT;
    case 'void': case 'undefined': case 'null': case 'never': return NIL;
    case 'any': case 'unknown': case 'object': case '{}': case 'this': return ANY;
  }
  if (Object.prototype.hasOwnProperty.call(sub, s)) return sub[s];
  const g = /^([\w$.]+)\s*<([\s\S]*)>$/.exec(s);
  const name = g ? g[1] : s;
  const args = g ? splitTop(g[2], ',').map((x) => tsToType(x, sub)) : undefined;
  if (name === 'Array' || name === 'ReadonlyArray') return list(args?.[0] ?? ANY);
  if (name === 'Record') return dictOf(args?.[1] ?? ANY);
  if (name === 'typeof') return ANY;
  if (jsType(name)) return { k: 'js', name, args };
  return ANY;
}

// ------------------------------------------------------------------ builtins

/** Python-style string methods Krasl adds to strings (runtime/core.js installStringMethods). */
const KRASL_STR_METHODS =  ({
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
} as Record<string, [string, Type, string]>);

/** Array methods whose result depends on the element type more precisely than the .d.ts says. */
function listMethodReturn(name: string, elem: Type) {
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

const B = (ret: Type) => () => ret;

/** Return type of a call to a prelude function, given the argument types. */
function builtinReturn(name: string, args0: Type[]): Type {
  const args = args0.map(widen);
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
    case 'abs': case 'clamp': return isNumeric(a0) ? a0 : isLoose(a0) ? UNKNOWN : NUM;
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
    case 'sum': return e0.k === 'int' ? INT : e0.k === 'float' ? FLOAT : isLoose(e0) ? UNKNOWN : NUM;
    case 'range': return RANGE;
    case 'split': case 'chars': return list(STR);
    case 'zip': case 'enumerate': return list(list(UNKNOWN));
    case 'chunk': return list(list(e0));
    case 'flatten': return list(UNKNOWN);
    case 'group_by': return dictOf(list(e0));
    case 'divmod': return list(INT);
    case 'sleep': return { k: 'js', name: 'Promise', args: [NIL] };
    case 'copy': case 'deepcopy': case 'freeze': return a0;
    case 'map': {
      const f = deref(args[1] ?? UNKNOWN);
      if (f.k === 'fn') { try { return list(widen(f.ret())); } catch { return list(UNKNOWN); } }
      return list(UNKNOWN);
    }
    case 'reduce': return args[2] ?? UNKNOWN;
    case 'pyimport': return { k: 'foreign', lang: 'py' };
    case 'rlib': return { k: 'foreign', lang: 'r' };
    case 'luareq': return { k: 'foreign', lang: 'lua' };
  }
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
      k: 'dict', fields: new Map([
        ['parse', { k: 'fn', name: 'parse', params: [{ name: 's', label: 's' }], ret: B(ANY), doc: 'Parse a JSON string.' }],
        ['stringify', { k: 'fn', name: 'stringify', params: [{ name: 'x', label: 'x' }, { name: 'indent', label: 'indent', optional: true }], ret: B(STR), doc: 'Serialize to JSON.' }],
      ]),
    };
    case 'polyglot': return {
      k: 'dict', fields: new Map(['py', 'r', 'lua', 'js'].map((l) => [l,  ({ k: 'fn', name: l, params: [{ name: 'code', label: 'code' }], ret: B({ k: 'foreign', lang: l }) } as Type)])),
    };
  }
  const params = builtinParams(b.sig);
  return { k: 'fn', name, params, ret: () => builtinReturn(name, []), builtin: name, doc: b.doc };
}

/** Parameters from a builtin signature (`print(...args, sep=" ")`). */
export function builtinParams(sig: string): ParamInfo[] {
  const inner = sig.slice(sig.indexOf('(') + 1, sig.lastIndexOf(')'));
  if (!inner.trim()) return [];
  return splitTop(inner, ',').map((p) => p.trim()).filter(Boolean).map((label) => ({
    name: label.replace(/^\.\.\./, '').replace(/[=\s:?].*$/, ''),
    label,
    rest: label.startsWith('...'),
    optional: /[=?]/.test(label),
  }));
}

// ------------------------------------------------------------------ element helpers

/** Element type of an iterable. */
export function elemType(t0: Type): Type {
  const t = widen(deref(t0));
  switch (t.k) {
    case 'list': case 'set': return t.of;
    case 'tuple': return union(...t.of, ...(t.rest ? [t.rest] : []));
    case 'range': return INT;
    case 'str': return STR;
    case 'dict': return STR;
    case 'js': if ((t.name === 'Set' || t.name === 'Array' || t.name === 'Generator' || t.name === 'IterableIterator' || t.name === 'Iterable') && t.args?.[0]) return t.args[0]; return UNKNOWN;
    case 'union': return union(...t.of.map(elemType));
    case 'tparam': return t.bound ? elemType(t.bound) : UNKNOWN;
    default: return UNKNOWN;
  }
}

function keyType(t0: Type) {
  const t = widen(deref(t0));
  if (t.k === 'list' || t.k === 'str' || t.k === 'range' || t.k === 'tuple') return INT;
  if (t.k === 'dict') return t.key ?? STR;
  return UNKNOWN;
}

function valueType(t0: Type): Type {
  const t = deref(t0);
  if (t.k === 'dict') {
    if (t.fields && t.fields.size) return union(...t.fields.values(), ...(t.value ? [t.value] : []));
    return t.value ?? UNKNOWN;
  }
  return elemType(t);
}

/** The parts of a type that can be falsy (`nil`, `false`, `0`, `""`). */
function falsyPart(t: Type): Type {
  t = deref(t);
  if (isLoose(t)) return t;
  return union(...parts(t).filter((m) => m.k === 'nil' || m.k === 'bool' || m.k === 'str' || isNumeric(m) || m.k === 'bigint' || m.k === 'tparam' || (m.k === 'lit' && !m.v) || m.k === 'top')
    .filter((m) => !(m.k === 'lit' && m.v)));
}

/** The parts of a type that can be truthy. */
function truthyPart(t: Type): Type {
  t = deref(t);
  if (isLoose(t)) return t;
  return union(...parts(t).filter((m) => m.k !== 'nil' && !(m.k === 'lit' && !m.v)));
}

// ------------------------------------------------------------------ the engine

let host: InferHost = { followImport: () => null };
/** How the engine follows Krasl `use` imports into other files (set by the checker driver or the language server). */
export function setInferHost(h: InferHost) { host = h; }
export function getInferHost() { return host; }

let engines: WeakMap<Analysis, Infer> = new WeakMap();
export function invalidateInference() { engines = new WeakMap(); }
/** The inference engine of an analysis (one per analysis; results are memoised). */
export function inferFor(a: Analysis) {
  let e = engines.get(a);
  if (!e) { e = new Infer(a); engines.set(a, e); }
  return e;
}

const MAX_DEPTH = 48;
const NARROWABLE = new Set(['constant', 'variable', 'parameter']);

export class Infer {
  readonly a: Analysis;
  memo: Map<Sym, Type>;
  busy: Set<Sym>;
  retMemo: Map<Sym, Type>;
  exprCache: Map<string, Node | null>;
  annCache: Map<number, TypeNode | null>;
  tparamCache: Map<Sym, Extract<Type, { k: "tparam"; }>>;
  namedCache: Map<string, Type>;
  building: Set<string>;
  narrowCache: Map<string, Type>;
  annEnds: Map<number, number> | null;
  facts: Facts[];
  depth: number;
  keepLiterals: boolean;

  constructor(a: Analysis) {
    this.a = a;
    this.memo = new Map();
    this.busy = new Set();
    this.retMemo = new Map();
    this.exprCache = new Map();
    this.annCache = new Map();
    this.tparamCache = new Map();
    this.namedCache = new Map();
    this.building = new Set();
    this.narrowCache = new Map();
    this.annEnds = null;
    /** expression-level narrowing (`a and b`, `c ? x : y`), innermost last */
    this.facts = [];
    this.depth = 0;
    /** keep literal types in list and dict literals (checking against a declared type) */
    this.keepLiterals = false;
  }

  /** The type of an expression checked against a declared type: list and dict literals keep their
literal element and field types (`{kind: "circle"}` is `{kind: "circle"}`, not `{kind: str}`).
With an `expected` type, list literals checked against a tuple type are tuples. */
  literalTypeOf(n: Node, base: number, expected?: Type): Type {
    const saved = this.keepLiterals;
    this.keepLiterals = true;
    try {
      const c = expected ? this.contextual(n, base, expected) : null;
      return c ?? this.typeOf(n, base);
    } finally { this.keepLiterals = saved; }
  }

  /** List and dict literals typed against an expected type (null: no contextual type). */
  contextual(n0: Node, base: number, expected: Type): Type | null {
    let n = n0;
    while (n && n.type === 'Paren') n = n.expr;
    if (!n) return null;
    const targets = parts(nonNil(expected)).map(deref);
    if (n.type === 'List' && !(n.elements ?? []).some((e) => e.spread)) {
      const tup =  (targets.find((t) => t.k === 'tuple') as Extract<Type, { k: 'tuple' }> | undefined);
      if (tup) return { k: 'tuple', of: n.elements.map((e, i) => this.literalTypeOf(e.value, base, tup.of[i] ?? tup.rest ?? UNKNOWN)) };
      const lst =  (targets.find((t) => t.k === 'list') as Extract<Type, { k: 'list' }> | undefined);
      if (lst && n.elements.length) return list(union(...n.elements.map((e) => this.literalTypeOf(e.value, base, lst.of))));
      return null;
    }
    if (n.type === 'Dict' && !(n.props ?? []).some((p) => p.spread || p.computed)) {
      const dicts =  (targets.filter((t) => t.k === 'dict') as Array<Extract<Type, { k: 'dict' }>>);
      if (!dicts.length) return null;
      const fields: Map<string, Type> = new Map();
      for (const p of n.props ?? []) {
        const key = String(p.key);
        const want = dicts.map((d) => d.fields?.get(key) ?? d.value).filter((x) => !!x);
        fields.set(key, want.length ? this.literalTypeOf(p.value, base, union(... (want as Type[]))) : this.typeOf(p.value, base));
      }
      return { k: 'dict', fields };
    }
    return null;
  }

  fresh(t: Type) { return this.keepLiterals ? t : widen(t); }

  engineFor(a: Analysis) { return inferFor(a); }

  /** The analysis of the module a whole-module `use` imports. */
  moduleOf(sym: Sym): Analysis | null {
    const t = host.followImport(this.a, sym);
    return t ? t.analysis : null;
  }

  // ---- parsing
  parseExpr(r: Range): Node | null {
    const key = `${r.start}:${r.end}`;
    if (this.exprCache.has(key)) return  (this.exprCache.get(key) as Node | null);
    let node: Node | null = null;
    try {
      const text = this.a.src.slice(r.start, r.end);
      if (text.trim()) {
        const p = new Parser(text, '<expr>', { languageRegistry: this.a.languageRegistry });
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

  // ---- declared types
  /** The type an annotation denotes. `start` is the annotation's offset (names resolve there). */
  annotationType(text: string, start: number, report: ((start: number, end: number, message: string, code: string) => void) | null = null): Type {
    let node = this.annCache.get(start);
    if (node === undefined) {
      if (!this.annEnds) this.annEnds = new Map(this.a.annotations.map(([s, e]) => [s, e]));
      const end = this.annEnds.get(start) ?? start + findTypeEnd(this.a.src, start, text);
      node = parseTypeText(this.a.src.slice(start, end));
      this.annCache.set(start, node);
    }
    if (!node) return UNKNOWN;
    return resolveTypeNode(node, makeEnv(this, start, report));
  }

  typeInRange(range: Range): Type {
    const node = parseTypeText(this.a.src.slice(range.start, range.end));
    return node ? resolveTypeNode(node, makeEnv(this, range.start)) : UNKNOWN;
  }

  /** The declared type of a symbol (its annotation), or null. */
  declaredType(sym: Sym): Type | null {
    if (!sym.annotation || sym.annotationStart === undefined) return null;
    const type = this.bindingAnnotation({
      annotation: sym.annotation, annotationStart: sym.annotationStart, value: sym.init, immutable: sym.kind === 'constant',
    }, sym.path?.[0]);
    return type && sym.path ? applyPath(this, type, sym.path) : type;
  }

  /** The type of a type parameter declaration. */
  tparamType(sym: Sym): TParam {
    const hit = this.tparamCache.get(sym);
    if (hit) return hit;
    const t: TParam = { k: 'tparam', name: sym.name, id: sym };
    this.tparamCache.set(sym, t);
    const r = sym.typeParamsRange;
    if (r) {
      const list = parseTypeParamsText(this.a.src.slice(r.start, r.end));
      const decl = list?.[sym.paramIndex ?? 0];
      if (decl) {
        if (decl.constraint) t.bound = resolveTypeNode(decl.constraint, makeEnv(this, r.start));
        if (decl.default) t.def = resolveTypeNode(decl.default, makeEnv(this, r.start));
      }
    }
    return t;
  }

  tparamsOf(sym: Sym): TParam[] { return (sym.typeParams ?? []).map((s) => this.tparamType(s)); }

  /** How many type parameters the type a symbol names takes (following imports; -1: not a type we know). */
  typeParamCount(sym: Sym): number {
    const target = this.typeDeclaration(sym);
    if (target && 'entry' in target) return target.entry.type()?.tparams.length ?? -1;
    if (target?.sym && ['typeParam', 'enum', 'enumMember', 'class', 'type', 'interface'].includes(target.sym.kind)) return target.sym.typeParams?.length ?? 0;
    return -1;
  }

  /** The type a declaration denotes when its name is used in a type (classes, aliases,
interfaces, type parameters, imports of those). Null when the name is not a type. */
  namedType(sym: Sym, args: Type[] | null, env: import('./typeexpr.js').TypeEnv | null, report: (m: string, c: string) => void = () => {}): Type | null {
    switch (sym.kind) {
      case 'typeParam': {
        if (env && env.bind.has(sym)) return  (env.bind.get(sym) as Type);
        return this.tparamType(sym);
      }
      case 'class': {
        const tps = this.tparamsOf(sym);
        if (!tps.length) { if (args?.length) report(`Type '${sym.name}' is not generic`, 'type-args'); return { k: 'instance', sym, a: this.a }; }
        const filled = args ? checkTypeArgs(sym.name, tps, args, this, report) : tps.map((t) => t.def ?? UNKNOWN);
        return { k: 'instance', sym, a: this.a, args: filled };
      }
      case 'type': case 'interface': return this.declType(sym, args, report);
      case 'enum': return { ...union(...sym.children.map((s) => this.typeOfSym(s))), alias: { name: sym.name, declaration: { analysis: this.a, sym } } };
      case 'enumMember': return this.typeOfSym(sym);
      case 'namespace':
        report(`Namespace '${sym.name}' is being used as a type. Did you mean 'typeof ${sym.name}'?`, 'value-as-type');
        return ANY;
      case 'foreign': {
        const entry = this.foreignExport(sym);
        return entry?.type() ? this.foreignNamedType(entry, args, report) : { k: 'any', name: sym.name };
      }
      case 'import': {
        const u = sym.use;
        if (!u) return null;
        const target = this.typeDeclaration(sym);
        if (target && 'entry' in target && u.name !== null) return this.foreignNamedType(target.entry, args, report);
        if (!target || 'entry' in target || !target.sym) return u.name === null ? null : { k: 'any', name: sym.name };
        return inferFor(target.analysis).namedType(target.sym, args, null, report);
      }
      case 'constant': case 'variable': case 'function': case 'parameter':
        report(`'${sym.name}' refers to a value, but is being used as a type here. Did you mean 'typeof ${sym.name}'?`, 'value-as-type');
        return { k: 'any', name: sym.name };
    }
    return null;
  }

  typeScriptExport(sym: Sym, path: string[] = []) {
    if (!sym.use || sym.use.lang !== 'ts') return null;
    let entry = this.foreignExport(sym);
    for (const name of path) entry = entry?.child(name) ?? null;
    return entry;
  }

  foreignExport(sym: Sym) {
    if (sym.foreignRegion) return host.foreignDeclarations?.(this.a, sym.foreignRegion)?.child(sym.name) ?? null;
    const use = sym.use;
    if (!use || use.lang === 'krasl') return null;
    const module = host.foreignModule?.(this.a, use.lang, use.spec)
      ?? (use.lang === 'ts' ? host.typeScriptModule?.(this.a, use.spec) : null);
    return use.name === null ? module ?? null : module?.child(use.name) ?? null;
  }

  /** Finds the declaration behind an import or a qualified type name. */
  typeDeclaration(sym: Sym, path: string[] = []): TypeDeclaration | null {
    let target: TypeDeclaration | null = { analysis: this.a, sym };
    const seen = new Set();
    for (let i = 0; target; ) {
      if ('entry' in target) {
        if (i === path.length) return target;
        const entry =  (target as { entry: import('./index.js').TypedExport }).entry.child(path[i++]);
        target = entry ? { entry } : null;
      } else if (target.sym?.use) {
        const s: Sym = target.sym;
        if (seen.has(s)) return null;
        seen.add(s);
        const use: Sym['use'] = s.use;
        if (use && isPluginLang(target.analysis.languageRegistry, use.lang)) {
          const whole = pluginFileType(target.analysis.languageRegistry, use.lang, host.fileOf?.(target.analysis) ?? null, use.spec, null, host.readFile?.bind(host));
          const entry: TypedExport | null = whole ? pluginModuleExport(use.spec, whole) : null;
          if (entry) {
            const selected: TypedExport | null = use.name === null ? entry : entry.child(use.name);
            target = selected ? { entry: selected } : null;
            continue;
          }
        }
        const imported = host.followImport(target.analysis, s);
        if (imported) target = imported;
        else {
          const entry = inferFor(target.analysis).foreignExport(s);
          target = entry ? { entry } : null;
        }
      } else if (target.sym?.foreignRegion) {
        const entry = inferFor(target.analysis).foreignExport(target.sym);
        target = entry ? { entry } : null;
      } else {
        if (i === path.length) return target;
        const members: Map<string, Sym> = target.sym ? namespaceSymbols(target.sym) : exportedSymbols(target.analysis.root);
        const child = members.get(path[i++]);
        target = child ? { analysis: target.analysis, sym: child } : null;
      }
    }
    return null;
  }

  typeMembers(target: TypeDeclaration): Map<string, TypeDeclaration> {
    const out = new Map<string, TypeDeclaration>();
    if ('entry' in target) {
      for (const name of target.entry.names()) {
        const entry = target.entry.child(name);
        if (entry) out.set(name, { entry });
      }
    } else {
      const members = target.sym ? namespaceSymbols(target.sym) : exportedSymbols(target.analysis.root);
      for (const [name, sym] of members) {
        const declaration = inferFor(target.analysis).typeDeclaration(sym);
        if (declaration) out.set(name, declaration);
      }
    }
    return out;
  }

  /** The uninstantiated type for an editor display. */
  typeOfDeclaration(target: TypeDeclaration): Type | null {
    if ('entry' in target) return target.entry.type()?.type ?? null;
    if (!target.sym || target.sym.kind === 'namespace') return null;
    const eng = inferFor(target.analysis);
    const params = eng.tparamsOf(target.sym);
    return eng.namedType(target.sym, params.length ? params : null, null);
  }

  foreignNamedType(entry: import('./index.js').TypedExport, args: Type[] | null, report: (m: string, c: string) => void): Type {
    const declared = entry.type();
    if (!declared) {
      report(`'${entry.name}' refers to a value, but is being used as a type here`, 'value-as-type');
      return ANY;
    }
    const { type, tparams } = declared;
    if (!tparams.length) {
      if (args?.length) report(`Type '${entry.name}' is not generic`, 'type-args');
      return { ...type, alias: { name: entry.name, declaration: { entry } } };
    }
    const filled = checkTypeArgs(entry.name, tparams, args ?? [], this, report);
    return { ...subst(type, new Map(tparams.map((p, i) => [p.id, filled[i]]))), alias: { name: entry.name, args: filled, declaration: { entry } } };
  }

  /** A type alias or interface, instantiated with `args`. */
  declType(sym: Sym, args: Type[] | null, report: (m: string, c: string) => void): Type {
    const tps = this.tparamsOf(sym);
    if (!tps.length && args?.length) report(`Type '${sym.name}' is not generic`, 'type-args');
    const filled = tps.length ? (args ? checkTypeArgs(sym.name, tps, args, this, report) : tps.map((t) => t.def ?? UNKNOWN)) : [];
    const key = `${idOf(sym)}|${filled.map((t) => show(t)).join(',')}`;
    const hit = this.namedCache.get(key);
    if (hit) return hit;
    if (this.building.has(key)) {
      // a recursive reference: expand on demand
      return { k: 'ref', name: filled.length ? `${sym.name}[${filled.map((t) => show(t)).join(', ')}]` : sym.name, get: () => this.namedCache.get(key) ?? UNKNOWN };
    }
    this.building.add(key);
    let t = UNKNOWN;
    try {
      const decl = parseTypeDecl(this.a.src.slice(sym.declStart, sym.declEnd));
      if (decl) {
        const env = makeEnv(this, sym.declStart);
        (sym.typeParams ?? []).forEach((tp, i) => env.bind.set(tp, filled[i] ?? UNKNOWN));
        const alias = { name: sym.name, args: filled.length ? filled : undefined, declaration: { analysis: this.a, sym } };
        if (decl.type === 'TypeAlias') {
          const v = resolveTypeNode(decl.value, env);
          t = v.k === 'tparam' || v.k === 'any' || v.k === 'unknown' ? v : { ...v, alias };
        } else {
          const bases: Type[] = decl.extends.map((e) => resolveTypeNode(e, env));
          const own = resolveTypeNode({ type: 'TObject', pos: 0, line: decl.line, col: decl.col, members: decl.members }, env);
          const merged = bases.length ? mergeInterface(bases, own) : own;
          t = merged.k === 'dict' ? { ...merged, alias, decl: true } : { ...merged, alias };
        }
      }
    } catch { t = UNKNOWN; }
    this.building.delete(key);
    this.namedCache.set(key, t);
    return t;
  }

  /** `typeof x` / `typeof x.y` at offset `at`. */
  valueTypeAt(path: string, at: number): Type {
    const [head, ...rest] = path.split('.');
    let t;
    if (head === 'self') { const cls = enclosingClassAt(this.a, at); t = cls ? this.selfType(cls) : UNKNOWN; }
    else {
      const sym = resolveType(this.a, head, at) ?? resolve(this.a, head, at);
      t = sym ? this.typeOfSym(sym) : (builtinValue(head) ?? jsGlobalType(head) ?? UNKNOWN);
    }
    for (const seg of rest) { const m = this.member(t, seg); t = m ? m.type() : UNKNOWN; }
    return t;
  }

  // ---- symbols
  typeOfSym(sym: Sym): Type {
    const hit = this.memo.get(sym);
    if (hit) return hit;
    if (this.busy.has(sym) || this.depth > MAX_DEPTH) return UNKNOWN;
    this.busy.add(sym);
    this.depth++;
    const saved = this.facts;
    this.facts = [];
    let t: Type = UNKNOWN;
    try { t = this.computeSym(sym); } catch { t = UNKNOWN; }
    this.facts = saved;
    this.depth--;
    this.busy.delete(sym);
    this.memo.set(sym, t);
    return t;
  }

  computeSym(sym: Sym): Type {
    const a = this.a;
    if (sym.annotation && sym.kind !== 'function' && sym.kind !== 'method' && sym.kind !== 'property') {
      const t = this.declaredType(sym);
      if (t && t.k !== 'unknown') return sym.rest ? list(t) : t;
    }
    switch (sym.kind) {
      case 'function': case 'method': return this.fnType(sym);
      case 'property': return this.returnType(sym);
      case 'class': return { k: 'class', sym, a };
      case 'namespace': case 'enum': return { k: 'namespace', sym, a };
      case 'enumMember': return sym.enumValue === undefined ? UNKNOWN : lit(sym.enumValue);
      case 'type': case 'interface': case 'typeParam': return UNKNOWN; // types, not values
      case 'foreign': {
        const entry = this.foreignExport(sym);
        return entry?.value() ?? (entry?.kind === 'namespace'
          ? { k: 'module', lang: sym.lang ?? 'py', spec: sym.name, exports: entry }
          : { k: 'foreign', lang: sym.lang ?? 'py' });
      }
      case 'import': {
        const u =  (sym.use as NonNullable<Sym['use']>);
        if (u.typeOnly) return UNKNOWN;
        if (isPluginLang(a.languageRegistry, u.lang)) {
          const imported = pluginFileType(a.languageRegistry, u.lang, host.fileOf?.(a) ?? null, u.spec, u.name, host.readFile?.bind(host));
          if (imported) return imported;
          const plugin = a.languageRegistry?.get(u.lang);
          return u.name === null && plugin?.resultType === 'string' ? STR : ANY;
        }
        const target = host.followImport(a, sym);
        if (target) {
          if (target.sym) return inferFor(target.analysis).typeOfSym(target.sym);
          if (u.name === null) return { k: 'module', lang: u.lang, spec: u.spec, file: target.file, a: target.analysis };
        }
        const entry = this.foreignExport(sym);
        if (entry && (u.lang === 'js' || u.lang === 'ts')) {
          if (u.name !== null) return entry.value() ?? UNKNOWN;
          const fallback = entry.child('default')?.value();
          if (fallback) return fallback;
          const fields = new Map<string, Type>();
          for (const name of entry.names()) {
            const value = entry.child(name)?.value();
            if (value) fields.set(name, value);
          }
          return { k: 'dict', fields, ro: new Set(fields.keys()), decl: true, alias: { name: sym.name } };
        }
        if (entry) {
          if (u.name !== null && entry.kind !== 'namespace') return entry.value() ?? { k: 'foreign', lang: u.lang };
          return entry.value() ?? { k: 'module', lang: u.lang, spec: u.spec, exports: entry };
        }
        if (u.lang === 'js' || u.lang === 'ts') return ANY;
        if (u.lang === 'krasl' && u.name !== null) return UNKNOWN;
        return u.name === null ? { k: 'module', lang: u.lang, spec: u.spec } : { k: 'foreign', lang: u.lang };
      }
      case 'field': {
        if (sym.memberOf) {
          const owner = this.declType(sym.memberOf, null, () => {});
          const m = this.member(owner, sym.name);
          return m ? m.type() : UNKNOWN;
        }
        if (sym.init) return widen(this.typeAt(sym.init));
        if (sym.paramSym) return this.typeOfSym(sym.paramSym);
        return UNKNOWN;
      }
      case 'parameter': {
        if (sym.path) {
          const input = this.parameterInput(sym);
          return applyPath(this, input, sym.path);
        }
        let t = UNKNOWN;
        if (sym.default) t = widen(this.typeAt(sym.default));
        if (isNumeric(t)) t = NUM; // `n = 0` takes any number
        if (t.k === 'unknown' && sym.lambda) t = this.contextualParam(sym.lambda);
        if (t.k === 'nil') t = UNKNOWN;
        return sym.rest ? list(t) : t;
      }
      case 'variable': case 'constant': {
        if (sym.catchVar) return { k: 'js', name: 'Error' };
        if (sym.iter) {
          const base = this.bindingInput(sym);
          return sym.path ? applyPath(this, base, sym.path) : base;
        }
        if (sym.matchSubject) {
          const subj = this.typeAt(sym.matchSubject);
          return sym.path ? applyPath(this, subj, sym.path) : UNKNOWN;
        }
        if (sym.init) {
          let t = sym.path ? this.bindingValue(sym.init, sym.path[0]) : this.typeAt(sym.init);
          if (sym.path) t = applyPath(this, t, sym.path);
          if (sym.kind === 'variable') {
            // a `var` takes every value assigned to it
            t = widen(t);
            const refs = a.refsBySym.get(sym) ?? [];
            const assigned = refs.filter((r) => r.write && r.rhs).map((r) => widen(this.typeAt( (r.rhs as Range))));
            if (refs.some((r) => r.write && !r.rhs)) {
              // compound assignment (`x += 1`) keeps a numeric/string type; anything else is unknown
              if (!isNumeric(t) && t.k !== 'str') assigned.push(UNKNOWN);
            }
            if (t.k === 'nil') t = UNKNOWN;
            if (assigned.length) t = union(t, ...assigned);
          }
          return t;
        }
        return UNKNOWN;
      }
    }
    return UNKNOWN;
  }

  /** Type of the whole parameter before its binding pattern runs. */
  parameterInput(sym: Sym): Type {
    const { annotation, annotationStart, lambda } = sym;
    return this.bindingInput({ annotation, annotationStart, lambda, value: sym.param?.default ?? sym.default }, sym.path?.[0]);
  }

  /** Type of the source value before its pattern runs. */
  bindingInput(input: import('./index.js').BindingInput, step?: PathSeg): Type {
    const annotated = this.bindingAnnotation(input, step);
    if (annotated && annotated.k !== 'unknown') return annotated;
    if (input.iter) {
      const iterable = this.typeAt(input.iter);
      return input.iter.mode === 'key' ? keyType(iterable) : input.iter.mode === 'value' ? valueType(iterable) : elemType(iterable);
    }
    const contextual = input.lambda ? this.contextualParam(input.lambda) : UNKNOWN;
    return contextual.k === 'unknown' && input.value ? widen(this.bindingValue(input.value, step)) : contextual;
  }

  bindingAnnotation(input: import('./index.js').BindingInput, step?: PathSeg): Type | null {
    if (!input.annotation || input.annotationStart === undefined) return null;
    const type = this.annotationType(input.annotation, input.annotationStart);
    if (type.alias?.name === 'JSX.Element' && input.immutable && input.value) {
      const value = this.bindingValue(input.value, step);
      const elements = parts(value);
      if (elements.length && elements.every((part) => part.alias?.name === 'JSX.Element') && assignable(value, type, this)) return value;
    }
    return type;
  }

  /** Project a single step of a binding pattern. */
  bindingType(type: Type, seg: PathSeg) { return applyPath(this, type, [seg]); }

  /** Keep the positions of a list literal when its value is immediately unpacked. */
  bindingValue(range: Range, step?: PathSeg): Type {
    const key = typeof step === 'object' ? ('key' in step ? step.key : step.from) : step;
    if (typeof key !== 'number') return this.typeAt(range);
    let node = this.parseExpr(range);
    while (node?.type === 'Paren') node = node.expr;
    if (node?.type !== 'List' || node.elements.some((element) => element.spread)) return this.typeAt(range);
    return { k: 'tuple', of: node.elements.map((element) => widen(this.typeOf(element.value, range.start))) };
  }

  fnType(sym: Sym, a: Analysis = this.a): FunctionType {
    const eng = inferFor(a);
    const params = (sym.params ?? []).map((p) => {
      let type: Type | undefined = p.annotation && p.annotationStart !== undefined ? eng.annotationType(p.annotation, p.annotationStart) : undefined;
      if (type && type.k === 'unknown') type = undefined;
      if (!type && p.default) {
        const d = widen(eng.typeAt(p.default));
        type = isNumeric(d) ? NUM : d.k === 'nil' || d.k === 'unknown' ? undefined : d;
      }
      return { name: p.name, label: p.label, pattern: p.pattern, positionalOnly: !!p.pattern, optional: !!p.default, rest: !!p.rest, type: type && p.rest ? list(type) : type };
    });
    const tparams = eng.tparamsOf(sym);
    return { k: 'fn', name: sym.name, params, ret: () => eng.returnType(sym), sym, a, async: sym.async,
      tparams: tparams.length ? tparams : undefined, overloads: sym.overloads?.map((s) => eng.fnType(s)) };
  }

  /** The declared return type of a function (unwrapping `Promise` for async ones), or null. */
  declaredReturn(sym: Sym): Type | null {
    if (!sym.annotation || sym.annotationStart === undefined) return null;
    const t = this.annotationType(sym.annotation, sym.annotationStart);
    if (sym.async) { const d = deref(t); if (d.k === 'js' && d.name === 'Promise') return d.args?.[0] ?? UNKNOWN; }
    return t;
  }

  /** Return type of a function or method (from its annotation or its body). */
  returnType(sym: Sym): Type {
    const hit = this.retMemo.get(sym);
    if (hit) return hit;
    if (this.busy.has(sym) || this.depth > MAX_DEPTH) return UNKNOWN;
    this.busy.add(sym);
    this.depth++;
    const saved = this.facts;
    this.facts = [];
    let t = UNKNOWN;
    try {
      const declared = this.declaredReturn(sym);
      if (declared) t = declared;
      else if (sym.bodyRange?.kind === 'expr') t = widen(this.typeAt(sym.bodyRange));
      else if (sym.bodyRange?.kind === 'block') t = widen(this.blockValue(sym.bodyRange));
      else if (sym.bodyRange?.kind === 'foreign') {
        const body = this.parseExpr(sym.bodyRange);
        if (body?.type === 'LanguageEmbed') t = this.pluginEmbedType(body, sym.bodyRange.start);
        else if (body?.type === 'ForeignExpr') {
          t = this.jsxType(body, sym.bodyRange.start, 'body')
            ?? (body.lang === 'js' || body.lang === 'ts' ? ANY : { k: 'foreign', lang: body.lang });
        }
      }
      if (sym.async && !(t.k === 'js' && t.name === 'Promise')) t = { k: 'js', name: 'Promise', args: [t] };
    } catch { t = UNKNOWN; }
    this.facts = saved;
    this.depth--;
    this.busy.delete(sym);
    this.retMemo.set(sym, t);
    return t;
  }

  /** Union of what a `{ block }` gives back: `return` values and the last expression. */
  blockValue(r: Range): Type {
    const text = this.a.src.slice(r.start + 1, Math.max(r.start + 1, r.end - 1));
    let prog: { body: Statement[] };
    try { prog = new Parser(text, '<body>', { languageRegistry: this.a.languageRegistry }).parseProgram(); } catch { return UNKNOWN; }
    const base = r.start + 1;
    const out: Type[] = [];
    prog.body.forEach((s, k) => this.collectReturns(s, base, out, k === prog.body.length - 1));
    if (prog.body.length === 0) out.push(NIL);
    return out.length ? union(...out) : NIL;
  }

  collectReturns(s: Statement | NodeOf<'MatchExpr'>, base: number, out: Type[], last: boolean) {
    if (!s || typeof s !== 'object') return;
    switch (s.type) {
      case 'Return': out.push(s.value ? this.typeOf(s.value, base) : NIL); return;
      case 'Throw': return;
      case 'ExprStmt': if (last) out.push(this.typeOf(s.expr, base)); return;
      case 'ForeignStmt': if (last) out.push(this.jsxType(s, base, 'tail') ?? UNKNOWN); return;
      case 'If': {
        const branch = (b: Block | IfStatement | null) => {
          if (!b) { if (last) out.push(NIL); return; }
          if (b.type === 'If') { this.collectReturns(b, base, out, last); return; }
          const body: Statement[] = b.body ?? [];
          body.forEach((x, k) => this.collectReturns(x, base, out, last && k === body.length - 1));
          if (last && body.length === 0) out.push(NIL);
        };
        branch(s.cons); branch(s.alt);
        return;
      }
      case 'Match': case 'MatchExpr':
        for (const arm of s.arms ?? []) {
          if (arm.body?.type === 'DoExpr') { const body = arm.body.body?.body ?? []; body.forEach((x, k) => this.collectReturns(x, base, out, last && k === body.length - 1)); }
          else if (last && arm.body) out.push(this.typeOf(arm.body, base));
        }
        return;
      case 'For': case 'While': case 'Loop': case 'Try': {
        for (const b of s.type === 'Try' ? [s.block, s.handler, s.finalizer] : [s.body]) {
          if (b && Array.isArray(b.body)) for (const x of b.body) this.collectReturns(x, base, out, false);
        }
        if (last) out.push(s.type === 'Try' ? UNKNOWN : NIL);
        return;
      }
      default:
        if (last && !['FnDecl', 'Class', 'Let', 'Use', 'TypeAlias', 'Interface'].includes(s.type)) out.push(UNKNOWN);
        else if (last) out.push(NIL);
    }
  }

  /** The type a lambda parameter takes from where the lambda is used: `xs.map(x => ...)`,
`filter(xs, x => ...)`, an annotated parameter (`apply(f: fn(int) -> str)`), an annotated
`let f: fn(int) -> int = x => ...`. */
  contextualParam(lam: NonNullable<Sym['lambda']>): Type {
    const at = lam.at, index = lam.index;
    // `let f: fn(int) -> str = x => ...`
    const holder = this.a.symbols.find((s) => s.init && s.init.start === at && s.annotation);
    if (holder) {
      const t = deref(this.declaredType(holder) ?? UNKNOWN);
      if (t.k === 'fn' && t.params?.[index]?.type) return  (t.params[index].type as Type);
    }
    let call: Call | undefined;
    let argIndex = -1;
    for (const c of this.a.calls) {
      if (c.open > at || c.close < at) continue;
      const k = c.args.findIndex((x) => x.start === at || (!!x.name && x.start <= at && at < x.end && this.a.src.slice(x.start, at).replace(/^[\w$]+\s*=\s*/, '') === ''));
      if (k >= 0 && (!call || c.open > call.open)) { call = c; argIndex = k; }
    }
    if (!call || !call.name) return UNKNOWN;
    const arg = call.args[argIndex];
    if (call.dotted) {
      const recv = nonNil(this.receiverType(call.objStart, call.calleeStart));
      const r = widen(recv);
      const elem = elemType(r);
      if (r.k === 'list' || r.k === 'tuple' || (r.k === 'js' && r.name === 'Set')) {
        const m = call.name;
        if (m === 'reduce' || m === 'reduceRight') return index === 1 ? elem : index === 2 ? INT : UNKNOWN;
        if (m === 'sort' || m === 'toSorted') return index <= 1 ? elem : UNKNOWN;
        if (['map', 'filter', 'forEach', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'flatMap'].includes(m)) return index === 0 ? elem : index === 1 ? INT : UNKNOWN;
      }
      const m = this.member(recv, call.name);
      return m ? this.paramFromCallee(m.type(), call, argIndex, index) : UNKNOWN;
    }
    const named = arg.name;
    if (['map', 'filter', 'any', 'all', 'sort_by', 'group_by', 'count', 'first', 'last'].includes(call.name) && argIndex === 1 && call.args[0] && !resolve(this.a, call.name, call.calleeStart)) {
      return index === 0 ? elemType(this.typeAt(call.args[0])) : UNKNOWN;
    }
    if (call.name === 'reduce' && argIndex === 1 && call.args[0] && !resolve(this.a, call.name, call.calleeStart)) return index === 1 ? elemType(this.typeAt(call.args[0])) : UNKNOWN;
    if ((call.name === 'sorted' || call.name === 'min' || call.name === 'max') && (named === 'key' || argIndex === 1) && call.args[0] && !resolve(this.a, call.name, call.calleeStart)) {
      return index === 0 ? elemType(this.typeAt(call.args[0])) : UNKNOWN;
    }
    return this.paramFromCallee(this.identType(call.name, call.calleeStart), call, argIndex, index);
  }

  /** The type of parameter `index` of the lambda passed as argument `argIndex` to a callee with
annotated parameters (type parameters inferred from the other arguments). */
  paramFromCallee(callee0: Type, call: Call, argIndex: number, index: number): Type {
    const explicit = this.typeArgsAt(call.typeArgs);
    const callee = deref(callee0);
    const fn = callee.k === 'fn' ? callee : this.constructorSignature(callee) ?? (explicit ? this.catalogSignature(callee, false) : null);
    if (!fn) return UNKNOWN;
    const args = [];
    const named: Map<string, Type> = new Map();
    for (let i = 0; i < call.args.length; i++) {
      const item = call.args[i];
      const text = this.a.src.slice(item.start, item.end);
      const start = item.name ? item.start + text.indexOf('=') + 1 : item.start;
      const value = i === argIndex || item.spread || /=>|^\s*fn\b/.test(text) ? UNKNOWN : this.typeAt({ start, end: item.end });
      if (item.name) named.set(item.name, value);
      else args.push(value);
    }
    const selected = this.selectOverload(fn, args, named, explicit);
    const params = selected?.params;
    if (!selected || !params) return UNKNOWN;
    const arg = call.args[argIndex];
    const position = call.args.slice(0, argIndex).filter((x) => !x.name).length;
    const positional = params.filter((p) => !p.keywordOnly && !p.keywordRest);
    const p = arg.name ? namedParameter(params, arg.name) : positional[position] ?? positional.find((x) => x.rest);
    if (!p || !p.type) return UNKNOWN;
    let pt = deref(subst(p.type, this.callMap(selected, args, named, explicit)));
    if (p.rest && pt.k === 'list') pt = deref(pt.of);
    if (pt.k === 'union') pt = deref(nonNil(pt));
    if (pt.k !== 'fn' || !pt.params?.[index]?.type) return UNKNOWN;
    return pt.params[index].type;
  }

  typeArgsAt(range?: Range): Type[] | null {
    if (!range) return null;
    try {
      const parser = new Parser(this.a.src.slice(range.start, range.end), '<type arguments>');
      return parser.parseTypeArgs().map((x) => resolveTypeNode(x, makeEnv(this, range.start)));
    } catch { return null; }
  }

  /** Type of the receiver chain `src[objStart, dot)` (`a.b(c)` in `a.b(c).name`). */
  receiverType(objStart: number, memberStart: number) {
    let end = memberStart;
    while (end > objStart && /[\s.?!]/.test(this.a.src[end - 1])) end--;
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

  typeOfInner(n: Node, base: number): Type {
    const abs = base + (n.pos ?? 0);
    switch (n.type) {
      case 'Num': {
        const raw = /^[0-9_.eExXbBoOa-fA-F]+/.exec(this.a.src.slice(abs, abs + 40))?.[0] ?? '';
        const isInt = /^0[xXbBoO]/.test(raw) || (!/[.eE]/.test(raw) && Number.isInteger(n.value));
        return isInt ? lit(n.value) : (Number.isInteger(n.value) ? FLOAT : lit(n.value));
      }
      case 'BigInt': return BIGINT;
      case 'Str': return lit(n.value);
      case 'LanguageEmbed': return this.pluginEmbedType(n, base);
      case 'Template': return STR;
      case 'Bool': return lit(!!n.value);
      case 'Nil': return NIL;
      case 'NativeLiteral': return n.value;
      case 'Paren': return this.typeOf(n.expr, base);
      case 'List': {
        const items: Type[] = [];
        for (const e of n.elements ?? []) items.push(e.spread ? elemType(this.typeOf(e.value, base)) : this.fresh(this.typeOf(e.value, base)));
        return list(items.length ? union(...items) : UNKNOWN);
      }
      case 'ListComp': return list(widen(this.typeOf(n.expr, base)));
      case 'DictComp': return dictOf(widen(this.typeOf(n.value, base)));
      case 'Dict': {
        const fields: Map<string, Type> = new Map();
        let open = false;
        for (const p of n.props ?? []) {
          if (p.spread) {
            const t = deref(this.typeOf(p.value, base));
            if (t.k === 'dict' && t.fields) for (const [k, v] of t.fields) fields.set(k, v);
            else open = true;
            if (t.k === 'dict' && (t.open || t.value)) open = true;
          } else if (p.computed) open = true;
          else fields.set(String(p.key), this.fresh(this.typeOf(p.value, base)));
        }
        return { k: 'dict', fields, open: open || undefined };
      }
      case 'Range': return RANGE;
      case 'Ident': return this.identType(n.name, abs);
      case 'Self': {
        const cls = enclosingClassAt(this.a, abs);
        return cls ? this.selfType(cls) : UNKNOWN;
      }
      case 'Super': {
        const cls = enclosingClassAt(this.a, abs);
        const sup = cls ? this.superOf(cls, this.a) : null;
        return sup ? { k: 'instance', sym: sup.sym, a: sup.a, args: sup.args } : UNKNOWN;
      }
      case 'Member': {
        if (n.object?.type === 'PipeHole') return UNKNOWN;
        const obj = this.typeOf(n.object, base);
        const m = this.member(obj, String(n.prop));
        let t = m ? m.type() : UNKNOWN;
        if (m && m.optional) t = union(t, NIL);
        // narrowed paths: `if p.next != nil { p.next.value }`
        if (n.object?.type === 'Ident' && !n.optional) {
          const sym = resolve(this.a, n.object.name, base + n.object.pos);
          if (sym && NARROWABLE.has(sym.kind)) t = this.narrowAt(sym, abs, t, String(n.prop));
        }
        return n.optional ? union(t, NIL) : t;
      }
      case 'Index': {
        const obj = widen(deref(this.typeOf(n.object, base)));
        const idx = deref(this.typeOf(n.index, base));
        if (obj.k === 'str') return STR;
        if (obj.k === 'list') return obj.of;
        if (obj.k === 'tuple') {
          if (idx.k === 'lit' && typeof idx.v === 'number') { const i = idx.v < 0 ? obj.of.length + idx.v : idx.v; return obj.of[i] ?? obj.rest ?? UNKNOWN; }
          return union(...obj.of, ...(obj.rest ? [obj.rest] : []));
        }
        if (obj.k === 'dict') {
          if (idx.k === 'lit' && obj.fields?.has(String(idx.v))) {
            const ft =  (obj.fields.get(String(idx.v)) as Type);
            return obj.opt?.has(String(idx.v)) ? union(ft, NIL) : ft;
          }
          return valueType(obj);
        }
        if ((obj.k === 'instance' || obj.k === 'namespace') && idx.k === 'lit') {
          const m = this.member(obj, String(idx.v));
          if (m) return m.type();
        }
        return UNKNOWN;
      }
      case 'Slice': {
        const obj = widen(deref(this.typeOf(n.object, base)));
        return obj.k === 'str' || obj.k === 'list' ? obj : obj.k === 'tuple' ? list(elemType(obj)) : UNKNOWN;
      }
      case 'Call': case 'New': return this.callType(n, base);
      case 'Binary': return this.binaryNode(n, base);
      case 'Unary': {
        if (n.op === '!') return BOOL;
        const t = widen(deref(this.typeOf(n.arg, base)));
        if (n.op === '-' && n.arg?.type === 'Num') { const v = this.typeOf(n.arg, base); if (v.k === 'lit' && typeof v.v === 'number') return lit(-v.v); }
        return isNumeric(t) || t.k === 'bigint' ? t : isLoose(t) ? UNKNOWN : NUM;
      }
      case 'Await': {
        const t = deref(this.typeOf(n.arg, base));
        if (t.k === 'js' && t.name === 'Promise') return t.args?.[0] ?? UNKNOWN;
        return t;
      }
      case 'Cond': {
        const cons = this.withFacts(this.factsFrom(n.test, base, true), () => this.typeOf(n.cons, base));
        const alt = this.withFacts(this.factsFrom(n.test, base, false), () => this.typeOf(n.alt, base));
        return union(cons, alt);
      }
      case 'As': return n.asConst ? this.constType(n.expr, base) : this.annotationNodeType(n.typeAnn, base);
      case 'Satisfies': return this.typeOf(n.expr, base);
      case 'NonNull': return nonNil(this.typeOf(n.expr, base));
      case 'Pipe': return this.pipeType(n, base);
      case 'Lambda': return this.lambdaType(n, base);
      case 'If': case 'IfExpr': {
        const val = (b: Block | IfStatement | null) => {
          if (!b) return NIL;
          if (b.type === 'If') return this.typeOf(b, base);
          const body: Statement[] = b.body ?? [];
          const last = body[body.length - 1];
          return last ? this.tailValue(last, base) : NIL;
        };
        return union(val(n.cons), val(n.alt));
      }
      case 'MatchExpr': {
        const out: Type[] = [];
        for (const arm of n.arms ?? []) {
          if (arm.body?.type === 'DoExpr') {
            const body: Statement[] = arm.body.body?.body ?? [];
            const last = body[body.length - 1];
            out.push(this.tailValue(last, base));
          } else out.push(this.typeOf(arm.body, base));
        }
        return out.length ? union(...out) : UNKNOWN;
      }
      case 'DoExpr': {
        const body: Statement[] = n.body?.body ?? [];
        const last = body[body.length - 1];
        return this.tailValue(last, base);
      }
      case 'ForeignExpr': {
        const jsx = this.jsxType(n, base, 'expr');
        if (jsx) return jsx;
        const call = this.directForeignCall(n, base);
        return call ? this.callType(call, base) : n.lang === 'js' || n.lang === 'ts' ? ANY : { k: 'foreign', lang: n.lang };
      }
      case 'Yield': return UNKNOWN;
    }
    return UNKNOWN;
  }

  tailValue(last: Statement | undefined, base: number): Type {
    if (last?.type === 'ExprStmt') return this.typeOf(last.expr, base);
    return last?.type === 'ForeignStmt' ? this.jsxType(last, base, 'tail') ?? UNKNOWN : UNKNOWN;
  }

  jsxType(n: { jsx?: boolean, code?: string, pos: number }, base: number, form: 'expr' | 'tail' | 'body') {
    if (!n.jsx || n.code === undefined) return null;
    const type = jsxValue(n.code, form, (name) => {
      const [head, ...rest] = name.split('.');
      let type = this.identType(head, base + n.pos + 1);
      for (const key of rest) type = this.member(type, key)?.type() ?? UNKNOWN;
      return type;
    });
    if (!type) return null;
    const isElement = (value: Type) => value.alias?.name === 'JSX.Element';
    const alternatives = parts(type);
    if (!alternatives.some(isElement)) return type;
    const runtime = host.jsxRuntimeType?.(this.a);
    return runtime ? union(...alternatives.map((value) => isElement(value) ? runtime : value)) : type;
  }

  jsxElementType() { return host.jsxRuntimeType?.(this.a) ?? jsxElement(); }

  directForeignCall(n: Extract<Expression | Statement, { type: 'ForeignExpr' | 'ForeignStmt' }>, base: number): NodeOf<'Call'> | null {
    const call = foreignCall(n);
    if (!call) return null;
    const callee = deref(this.typeOf(call.callee, base));
    return callee.k === 'fn' && !callee.builtin && !callee.constructOnly ? call : null;
  }

  /** `x as const`: literals keep their literal types, lists become readonly tuples and dicts get
readonly properties. */
  constType(n0: Node, base: number): Type {
    let n = n0;
    while (n && n.type === 'Paren') n = n.expr;
    if (n.type === 'List' && !(n.elements ?? []).some((e) => e.spread)) {
      return { k: 'tuple', of: n.elements.map((e) => this.constType(e.value, base)), ro: true };
    }
    if (n.type === 'Dict' && !(n.props ?? []).some((p) => p.spread || p.computed)) {
      const fields = new Map((n.props ?? []).map((p) => [String(p.key), this.constType(p.value, base)]));
      return { k: 'dict', fields, decl: true, ro: new Set(fields.keys()) };
    }
    return this.literalTypeOf(n, base);
  }

  /** A type AST node inside an expression (`x as T`). */
  annotationNodeType(node: TypeNode | null, base: number): Type {
    if (!node) return UNKNOWN;
    return resolveTypeNode(node, makeEnv(this, base));
  }

  lambdaType(n: NodeOf<'Lambda'>, base: number): Type {
    const at = base + n.pos;
    const params = (n.params ?? []).map((p, index) => {
      const sym = this.a.symbols.find((s) => s.lambda?.at === at && s.lambda.index === index);
      const pattern = sym?.param?.pattern;
      const name = p.name ?? pattern ?? '…';
      let type: Type | undefined = p.typeAnn ? this.annotationNodeType(p.typeAnn, base) : undefined;
      if (!type) {
        if (sym) {
          const t = sym.path ? this.parameterInput(sym) : this.typeOfSym(sym);
          if (t.k !== 'unknown') type = t;
        }
      }
      if (p.rest && p.typeAnn && type) type = list(type);
      return { name, label: p.typeAnn ? `${name}: ${p.typeAnn.text}` : name, pattern, positionalOnly: !p.name, rest: !!p.rest, optional: !!p.default, type };
    });
    const body = n.body;
    const self = this;
    const declared = n.ret ? this.annotationNodeType(n.ret, base) : null;
    return {
      k: 'fn', params, ret: () => {
        if (declared) return declared;
        if (!body) return UNKNOWN;
        if (body.expr) return self.typeOf(body.expr, base);
        if (body.foreign?.jsx) return self.jsxType(body.foreign, base, 'body') ?? ANY;
        if (body.block) {
          const b = body.block;
          const out: Type[] = [];
          const stmts: Statement[] = b.body ?? [];
          stmts.forEach((x, k) => self.collectReturns(x, base, out, k === stmts.length - 1));
          return out.length ? union(...out) : NIL;
        }
        return UNKNOWN;
      },
    };
  }

  pipeType(n: NodeOf<'Pipe'>, base: number): Type {
    const left = this.typeOf(n.left, base);
    const r = n.right;
    if (r?.type === 'Ident') {
      const f = this.identType(r.name, base + r.pos);
      return this.applyCallable(f, [left], new Map(), null, base);
    }
    if (r?.type === 'Call' && r.callee?.type === 'Ident') {
      const f = this.identType(r.callee.name, base + r.callee.pos);
      const args = (r.args ?? []).filter((x) => !x.name).map((x) => this.typeOf(x.value, base));
      const hole = (r.args ?? []).findIndex((x) => x.value?.type === 'Ident' && x.value.name === '_');
      if (hole >= 0) args[hole] = left; else args.unshift(left);
      return this.applyCallable(f, args, new Map(), r, base);
    }
    if (r?.type === 'Call' && r.callee?.type === 'Member' && r.callee.object?.type === 'PipeHole') {
      const m = this.member(left, String(r.callee.prop));
      const args = (r.args ?? []).map((x) => this.typeOf(x.value, base));
      return m ? this.applyCallable(m.type(), args, new Map(), r, base, String(r.callee.prop), left) : UNKNOWN;
    }
    return UNKNOWN;
  }

  pluginEmbedType(node: { tag: string; source: string; pos?: number; resultType?: 'string' }, base: number): Type {
    // One character inside the embed, so a function-body scope that starts on the tag is included.
    const at = base + (node.pos ?? 0) + Math.max(node.tag.length, 1);
    return pluginSourceType(this.a.languageRegistry, node.tag, node.source, (name) => {
      if (!resolve(this.a, name, at) && !builtinValue(name)) return null;
      return this.identType(name, at);
    }, host.fileOf?.(this.a) ?? '<krasl>');
  }

  /** A name used as a value at `abs`, narrowed by the conditions that guard it. */
  identType(name: string, abs: number): Type {
    const sym = resolve(this.a, name, abs);
    if (sym) {
      const t = this.typeOfSym(sym);
      return NARROWABLE.has(sym.kind) ? this.narrowAt(sym, abs, t) : t;
    }
    const b = builtinValue(name);
    if (b) return b;
    return jsGlobalType(name) ?? UNKNOWN;
  }

  binaryNode(n: NodeOf<'Binary'>, base: number): Type {
    const op = n.op;
    if (op === 'and' || op === '&&') {
      const l = this.typeOf(n.left, base);
      const r = this.withFacts(this.factsFrom(n.left, base, true), () => this.typeOf(n.right, base));
      return union(falsyPart(l), r);
    }
    if (op === 'or' || op === '||') {
      const l = this.typeOf(n.left, base);
      const r = this.withFacts(this.factsFrom(n.left, base, false), () => this.typeOf(n.right, base));
      return union(truthyPart(l), r);
    }
    if (op === '??') {
      const l = this.typeOf(n.left, base);
      const r = this.withFacts(this.factsFrom({ ...n, type: 'Binary', op: '==', left: n.left, right: { type: 'Nil', pos: n.pos, line: n.line, col: n.col } }, base, true), () => this.typeOf(n.right, base));
      return union(nonNil(l), r);
    }
    return this.binaryType(op, this.typeOf(n.left, base), this.typeOf(n.right, base));
  }

  binaryType(op: string, l0: Type, r0: Type): Type {
    const l = widen(deref(l0)), r = widen(deref(r0));
    switch (op) {
      case '==': case '!=': case '===': case '!==': case '<': case '>': case '<=': case '>=': case 'in': case 'not in': case 'is': case 'is not': return BOOL;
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
      case '/': return isNumeric(l) && isNumeric(r) ? FLOAT : (isLoose(l) || isLoose(r) ? UNKNOWN : NUM);
      case '//': return isNumeric(l) && isNumeric(r) ? INT : (isLoose(l) || isLoose(r) ? UNKNOWN : NUM);
      case '|': case '&': case '^': return INT;
    }
    return UNKNOWN;
  }

  callType(n: CallExpr, base: number): Type {
    const callee = n.callee;
    const args: Type[] = [];
    const named: Map<string, Type> = new Map();
    for (const x of n.args ?? []) {
      if (x.name) named.set(x.name, this.literalTypeOf(x.value, base));
      else if (!x.spread && !x.kwspread) args.push(this.literalTypeOf(x.value, base));
    }
    if (n.type === 'New') {
      const f = this.typeOf(callee, base);
      const explicit = this.explicitArgs(n, base);
      const resolved = deref(f);
      const signature = resolved.k === 'fn' ? resolved : explicit ? this.catalogSignature(resolved, true) : null;
      return signature ? this.applyCallable(signature, args, named, n, base) : this.construct(f, args, named, explicit);
    }
    if (callee?.type === 'Member') {
      const recv = this.typeOf(callee.object, base);
      const m = this.member(recv, String(callee.prop));
      if (!m) return UNKNOWN;
      const r = this.applyCallable(m.type(), args, named, n, base, String(callee.prop), recv);
      return n.optional || callee.optional ? union(r, NIL) : r;
    }
    const f = this.typeOf(callee, base);
    const result = this.applyCallable(n.optional ? nonNil(f) : f, args, named, n, base);
    return n.optional ? union(result, NIL) : result;
  }

  explicitArgs(n: CallExpr | null, base: number): Type[] | null {
    return n?.typeArgs ? n.typeArgs.map((x) => resolveTypeNode(x, makeEnv(this, base))) : null;
  }

  callMap(f: FunctionType, args: Type[], named: Map<string, Type>, explicit: Type[] | null, report: (message: string, code: string) => void = () => {}) {
    if (!explicit) return this.inferCall(f, args, named);
    const params = f.tparams ?? [];
    if (!params.length) report(`'${f.name ?? 'This callable'}' is not generic`, 'type-args');
    const filled = params.length ? checkTypeArgs(f.name ?? 'call', params, explicit, this, report) : [];
    return new Map(params.map((p, i) => [p.id, filled[i]]));
  }

  constructorSignature(t: Type): FunctionType | null {
    if (t.k !== 'class') return null;
    const init = this.instanceMember({ k: 'instance', sym: t.sym, a: t.a }, 'init', true);
    const signature = init ? deref(init.type()) : null;
    const tparams = this.engineFor(t.a).tparamsOf(t.sym);
    if (!signature || signature.k !== 'fn') return { k: 'fn', name: t.sym.name, params: [], ret: () => UNKNOWN, tparams };
    const overloads = signature.overloads?.map((fn) => ({ ...fn, tparams }));
    return { ...signature, name: t.sym.name, tparams, overloads, sym: undefined };
  }

  catalogSignature(t: Type, construct: boolean): FunctionType | null {
    let name = 'fn';
    let sigs: string[] | undefined, sub: Record<string, Type> | undefined;
    if (t.k === 'jsfn') ({ name, sigs, subst: sub } = t);
    else if (t.k === 'js') {
      const def = jsType(t.name);
      name = t.name.replace(/Constructor$|\$Type$/, '');
      sigs = construct ? def?.new : def?.call;
    }
    if (!sigs?.length) return null;
    const signatures = sigs.filter((s) => s.includes('(')).map((sig) => catalogFunction(name, sig, sub));
    const generic = signatures.filter((f) => f.tparams?.length);
    if (generic.length) return generic.length === 1 ? generic[0] : { ...generic[0], overloads: generic };
    // Some constructor entries only carry an erased signature in the catalog.
    const params = construct ? jsType(name)?.g : undefined;
    if (params?.length) {
      const tparams = params.map((name) => ({ k:  ('tparam' as const), name, id: {} }));
      return { k: 'fn', name, params: null, tparams, ret: () => ({ k: 'js', name, args: tparams }) };
    }
    return signatures[0] ?? null;
  }

  selectOverload(f: FunctionType, args: Type[], named: Map<string, Type>, explicit: Type[] | null, strict: boolean = false): FunctionType | null {
    if (!f.overloads) return f;
    for (const signature of f.overloads) {
      const params = signature.params ?? [];
      const positional = params.filter((p) => !p.keywordOnly && !p.keywordRest);
      const rest = positional.find((p) => p.rest);
      const filled = new Set(positional.slice(0, args.length));
      if ((!rest && args.length > positional.length) || [...named.keys()].some((name) => {
        const p = namedParameter(params, name);
        return !p || filled.has(p);
      })) continue;
      if (params.some((p) => !filled.has(p) && !p.optional && !p.rest && (!named.has(p.name) || p.positionalOnly))) continue;
      let invalid = false;
      const map = this.callMap(signature, args, named, explicit, () => { invalid = true; });
      if (invalid) continue;
      const fits = (arg: Type, p: ParamInfo | undefined, positional = true) => {
        if (!p?.type || isLoose(arg)) return true;
        const expected = deref(subst(p.type, map));
        return assignable(arg, positional && p.rest && expected.k === 'list' ? expected.of : expected, this, { strict });
      };
      if (args.every((arg, i) => fits(arg, positional[i] ?? rest)) &&
          [...named].every(([name, arg]) => fits(arg, namedParameter(params, name), false))) return signature;
    }
    return null;
  }

  /** Bind the arguments of a call to the callee's parameters and infer its type parameters. */
  inferCall(f: Extract<Type, { k: 'fn' }>, args: Type[], named: Map<string, Type>): Map<object, Type> {
    const tparams = f.tparams ?? [];
    if (!tparams.length || !f.params) return new Map();
    const found: Map<object, Type[]> = new Map();
    const ids = new Set(tparams.map((t) => t.id));
    const ps = f.params.filter((p) => !p.keywordOnly && !p.keywordRest);
    args.forEach((a, i) => {
      const p = ps[Math.min(i, ps.length - 1)];
      if (!p || !p.type) return;
      if (p.rest) { const pt = deref(p.type); inferArgs(pt.k === 'list' ? pt.of : pt, a, ids, found); }
      else if (i < ps.length) inferArgs(p.type, a, ids, found);
    });
    for (const [name, a] of named) { const p = namedParameter(f.params, name); if (p?.type) inferArgs(p.type, a, ids, found); }
    return solveArgs(tparams, found, this);
  }

  /** Result of calling a value of type `f`. */
  applyCallable(f0: Type, args: Type[], named: Map<string, Type>, node: CallExpr | null, base: number, method?: string, recv0?: Type): Type {
    const f = deref(f0);
    if (node?.typeArgs && (f.k === 'js' || f.k === 'jsfn')) {
      const signature = this.catalogSignature(f, node.type === 'New');
      if (signature) return this.applyCallable(signature, args, named, node, base);
    }
    const recv = recv0 ? widen(deref(recv0)) : undefined;
    switch (f.k) {
      case 'fn': {
        if (f.builtin) return builtinReturn(f.builtin, args);
        const explicit = this.explicitArgs(node, base);
        const signature = this.selectOverload(f, args, named, explicit);
        if (!signature) return UNKNOWN;
        let r = UNKNOWN;
        try { r = signature.ret(); } catch { return UNKNOWN; }
        if (signature.tparams?.length) r = subst(r, this.callMap(signature, args, named, explicit));
        return r;
      }
      case 'class': return this.construct(f, args, named, this.explicitArgs(node, base));
      case 'jsfn': {
        if (method && recv && (recv.k === 'list' || recv.k === 'tuple')) {
          const elem = elemType(recv);
          if (method === 'map' || method === 'flatMap') {
            const cb = node?.args?.[0]?.value;
            if (cb && (cb.type === 'Lambda')) {
              const t = this.typeOf(cb, base);
              if (t.k === 'fn') { const r = widen(t.ret()); return method === 'flatMap' ? list(elemType(r)) : list(r); }
            }
            return list(UNKNOWN);
          }
          const special = listMethodReturn(method, elem);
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

  /** `C(args)` / `new C(args)`: an instance, with the class's type arguments inferred from `init`. */
  construct(c0: Type, args: Type[] = [], named: Map<string, Type> = new Map(), explicit: Type[] | null = null): Type {
    const c = deref(c0);
    if (c.k === 'class') {
      const tps = this.engineFor(c.a).tparamsOf(c.sym);
      if (!tps.length) return { k: 'instance', sym: c.sym, a: c.a };
      const signature = this.constructorSignature(c);
      const selected = signature && this.selectOverload(signature, args, named, explicit);
      const map = selected ? this.callMap(selected, args, named, explicit) : new Map();
      return { k: 'instance', sym: c.sym, a: c.a, args: tps.map((t) => map.get(t.id) ?? UNKNOWN) };
    }
    if (c.k === 'js') {
      const t = jsType(c.name);
      if (t?.new?.length) return tsToType(splitSig(t.new[0]).ret);
      return UNKNOWN;
    }
    if (c.k === 'jsfn' && c.ctor) return { k: 'js', name: c.name };
    if (c.k === 'any') return ANY;
    return UNKNOWN;
  }

  // ---- classes
  /** `self` inside a class: an instance whose type arguments are the class's own parameters. */
  selfType(cls: Sym): Type {
    const tps = this.tparamsOf(cls);
    return { k: 'instance', sym: cls, a: this.a, args: tps.length ? tps : undefined };
  }

  /** The superclass of a Krasl class (in this file or imported), with its type arguments. */
  superOf(cls: Sym, a: Analysis): { sym: Sym, a: Analysis, args?: Type[] } | null {
    if (!cls.superName || !/^[A-Za-z_$][\w$]*$/.test(cls.superName)) return null;
    const eng = inferFor(a);
    let sym = resolveType(a, cls.superName, cls.start);
    let sa = a;
    if (sym && sym.kind === 'import') {
      const t = host.followImport(a, sym);
      if (!t || !t.sym) return null;
      sym = t.sym;
      sa = t.analysis;
    }
    if (!sym || sym.kind !== 'class' || sym === cls) return null;
    let args: Type[] | undefined;
    if (cls.superArgsRange) {
      const r = cls.superArgsRange;
      const node = parseTypeText(`Base${a.src.slice(r.start, r.end)}`);
      if (node?.type === 'TName' && node.args) args = node.args.map((x) => resolveTypeNode(x, makeEnv(eng, r.start - 4)));
    }
    return { sym, a: sa, args };
  }

  /** Is `s` an instance of `d`'s class or of a subclass? */
  isSubclass(s: Type, d: Type) {
    if (s.k !== 'instance' || d.k !== 'instance') return false;
    let cur =  ({ sym: s.sym, a: s.a } as { sym: Sym, a: Analysis } | null);
    for (let k = 0; cur && k < 30; k++) {
      if (cur.sym === d.sym) return true;
      cur = this.superOf(cur.sym, cur.a);
    }
    return false;
  }

  /** A member of a class instance (or, with `statics`, of the class object), with the class's type
arguments substituted, looking through superclasses. */
  instanceMember(t: Extract<Type, { k: 'instance' } | { k: 'class' }>, name: string, includeInit = false): MemberInfo | undefined {
    const statics = t.k === 'class';
    let cur: { sym: Sym, a: Analysis, args?: Type[] } | null = { sym: t.sym, a: t.a, args: t.args };
    let map: Map<object, Type> = new Map();
    for (let k = 0; cur && k < 30; k++) {
      const eng = inferFor(cur.a);
      const tps = eng.tparamsOf(cur.sym);
      const local: Map<object, Type> = new Map();
      // without type arguments (constructing, or `self` in the class) the parameters stay as they are
      if (cur.args) tps.forEach((tp, i) => local.set(tp.id, subst(cur?.args?.[i] ?? UNKNOWN, map)));
      map = local;
      const m = cur.sym.children.find((c) => !c.overloadSignature && c.name === name && !!c.isStatic === statics && (includeInit || name !== 'init'));
      if (m) {
        const mm = map;
        return { ...symMember(eng, m, cur.a), type: () => subst(eng.typeOfSym(m), mm) };
      }
      const sup = this.superOf(cur.sym, cur.a);
      if (!sup) {
        // a Krasl class extending a JavaScript class (Error, Map, ...)
        const jsBase = this.jsSuper(cur.sym, cur.a);
        if (jsBase && jsBase.k === 'js' && !statics) return jsTypeMembers(jsBase).find((x) => x.name === name);
        return undefined;
      }
      cur = { sym: sup.sym, a: sup.a, args: sup.args?.map((x) => subst(x, map)) };
    }
    return undefined;
  }

  /** Names of the (non-static) members of an instance, through superclasses. */
  instanceMemberNames(t: Extract<Type, { k: 'instance' }>): string[] {
    const out = new Set<string>();
    let cur: { sym: Sym, a: Analysis } | null = { sym: t.sym, a: t.a };
    for (let k = 0; cur && k < 30; k++) {
      for (const c of cur.sym.children) if (!c.isStatic && c.name !== 'init' && c.kind !== 'typeParam') out.add(c.name);
      cur = this.superOf(cur.sym, cur.a);
    }
    return [...out];
  }

  // ---- members
  members(t0: Type): MemberInfo[] {
    const out: MemberInfo[] = [];
    const seen = new Set();
    const add = (m: MemberInfo) => { if (!seen.has(m.name)) { seen.add(m.name); out.push(m); } };
    const t = widen(deref(t0));
    switch (t.k) {
      case 'dict':
        for (const [name, ft] of t.fields ?? []) {
          const optional = !!t.opt?.has(name);
          add({ name, kind: ft.k === 'fn' || t.methods?.has(name) ? 'method' : 'field', detail: `${t.ro?.has(name) ? 'readonly ' : ''}${name}${optional ? '?' : ''}: ${show(ft)}`, type: () => ft, optional, readonly: !!t.ro?.has(name) });
        }
        break;
      case 'instance': {
        let cur: { sym: Sym, a: Analysis } | null = { sym: t.sym, a: t.a };
        for (let k = 0; cur && k < 30; k++) {
          for (const s of cur.sym.children) {
            if (s.isStatic || s.kind === 'typeParam' || seen.has(s.name)) continue;
            const m = this.instanceMember(t, s.name, true);
            if (m) add(m);
          }
          const next = this.superOf(cur.sym, cur.a);
          if (!next) {
            const jsBase = this.jsSuper(cur.sym, cur.a);
            if (jsBase && jsBase.k === 'js') for (const m of jsTypeMembers(jsBase)) add(m);
          }
          cur = next;
        }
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
          for (const [name, s] of exportedSymbols(t.a.root)) {
            if (isRuntimeSymbol(s)) add({ ...symMember(eng, s, t.a), name, readonly: true });
          }
        }
        if (t.exports) {
          for (const name of t.exports.names()) {
            const m = foreignMember(t.exports, name, t.lang);
            if (m) add(m);
          }
        }
        break;
      case 'foreignInstance':
        for (const [name, value] of t.fields()) add({ name, kind: value.k === 'fn' ? 'method' : 'field', detail: `${name}: ${show(value)}`, type: () => value });
        break;
      case 'namespace':
        for (const [name, s] of namespaceSymbols(t.sym)) {
          if (isRuntimeSymbol(s)) add({ ...symMember(inferFor(t.a), s, t.a), name, readonly: true });
        }
        break;
      case 'str':
        for (const [name, [sig, ret, doc]] of Object.entries(KRASL_STR_METHODS)) {
          add({ name, kind: 'method', detail: `${name}${sig} -> ${show(ret)}`, doc: `${doc} *(Krasl string method)*`, type: () => ({ k: 'fn', name, params: builtinParams(`f${sig}`), ret: () => ret }) });
        }
        for (const m of jsTypeMembers({ k: 'js', name: 'String' })) add(m);
        break;
      case 'list': for (const m of jsTypeMembers({ k: 'js', name: 'Array', args: [t.of] })) add(m); break;
      case 'tuple': for (const m of jsTypeMembers({ k: 'js', name: 'Array', args: [elemType(t)] })) add(m); break;
      case 'set': for (const m of jsTypeMembers({ k: 'js', name: 'Set', args: [t.of] })) add(m); break;
      case 'int': case 'float': case 'num': for (const m of jsTypeMembers({ k: 'js', name: 'Number' })) add(m); break;
      case 'bool': for (const m of jsTypeMembers({ k: 'js', name: 'Boolean' })) add(m); break;
      case 'range':
        add({ name: 'step', kind: 'method', detail: 'step(n) -> range', doc: 'The same range with another step: `(0..100).step(5)`.', type: () => ({ k: 'fn', name: 'step', params: [{ name: 'n', label: 'n' }], ret: () => RANGE }) });
        add({ name: 'length', kind: 'property', detail: 'length: int', type: () => INT });
        add({ name: 'start', kind: 'field', detail: 'start: num', type: () => NUM });
        add({ name: 'end', kind: 'field', detail: 'end: num', type: () => NUM });
        break;
      case 'fn':
        if (t.native) for (const name of t.native.names()) {
          const member = foreignMember(t.native, name, t.foreign ?? 'js');
          if (member) add(member);
        }
        for (const m of jsTypeMembers({ k: 'js', name: 'Function' })) add(m);
        break;
      case 'jsfn': for (const m of jsTypeMembers({ k: 'js', name: 'Function' })) add(m); break;
      case 'js': for (const m of jsTypeMembers(t)) add(m); break;
      case 'tparam': if (t.bound) for (const m of this.members(t.bound)) add(m); break;
      case 'inter': for (const p of t.of) for (const m of this.members(p)) add(m); break;
      case 'union': {
        // members every non-nil part has
        const ps = t.of.filter((x) => x.k !== 'nil');
        if (ps.length === 1) return this.members(ps[0]);
        const lists = ps.map((p) => this.members(p));
        for (const m of lists[0] ?? []) {
          if (lists.every((l) => l.some((x) => x.name === m.name))) {
            const found = lists.map((l) =>  (l.find((x) => x.name === m.name) as MemberInfo));
            add({ ...m, type: () => union(...found.map((f) => f.type())) });
          }
        }
        break;
      }
    }
    return out;
  }

  member(t0: Type, name: string): MemberInfo | undefined {
    const t = widen(deref(t0));
    if (t.k === 'union') {
      const ps = t.of.filter((x) => x.k !== 'nil');
      const found = ps.map((p) => this.member(p, name));
      if (found.length && found.every(Boolean)) {
        const fs =  (found as MemberInfo[]);
        return { ...fs[0], optional: fs.some((f) => f.optional), type: () => union(...fs.map((x) => x.type())) };
      }
      return undefined;
    }
    if (t.k === 'instance' || t.k === 'class') {
      if (t.k === 'class' && name === 'name') return { name, kind: 'property', detail: 'name: str', type: () => STR };
      return this.instanceMember(t, name);
    }
    if (t.k === 'namespace') {
      const s = namespaceSymbols(t.sym).get(name);
      return s && isRuntimeSymbol(s) ? { ...symMember(inferFor(t.a), s, t.a), name, readonly: true } : undefined;
    }
    if (t.k === 'module' && t.exports) return foreignMember(t.exports, name, t.lang);
    if (t.k === 'foreignInstance') {
      const value = t.fields().get(name);
      return value ? { name, kind: value.k === 'fn' ? 'method' : 'field', detail: `${name}: ${show(value)}`, type: () => value } : undefined;
    }
    if (t.k === 'dict' && t.fields?.has(name)) {
      const ft =  (t.fields.get(name) as Type);
      const optional = !!t.opt?.has(name);
      return { name, kind: ft.k === 'fn' ? 'method' : 'field', detail: `${name}${optional ? '?' : ''}: ${show(ft)}`, type: () => ft, optional, readonly: !!t.ro?.has(name) };
    }
    if (t.k === 'dict' && t.value && !t.decl) return { name, kind: 'field', detail: `${name}: ${show(t.value)}`, type: () =>  (t.value as Type) };
    if (t.k === 'dict' && t.value && t.decl) return { name, kind: 'field', detail: `${name}: ${show(t.value)}`, type: () =>  (t.value as Type), optional: true };
    return this.members(t).find((m) => m.name === name);
  }

  /** A Krasl class that extends a JavaScript class (Error, Map, ...): that class's instance type. */
  jsSuper(cls: Sym, a: Analysis, seen = new Set<Sym>()): Type | null {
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

  // ---- narrowing
  /** Run `fn` with extra narrowing facts in effect. */
  withFacts<T>(facts: Facts, fn: () => T): T {
    if (!facts.size) return fn();
    this.facts.push(facts);
    try { return fn(); } finally { this.facts.pop(); }
  }

  /** `sym`'s type `t` at `abs` (or of its member `path`), narrowed by the conditions guarding that
position: enclosing `if` / `elif` / `else` / `while` blocks, earlier `if`s that always leave,
then expression-level facts. */
  narrowAt(sym: Sym, abs: number, t: Type, path: string = ''): Type {
    const key = `${idOf(sym)}:${abs}:${path}`;
    let cur = this.narrowCache.get(key);
    if (!cur) {
      const saved = this.facts;
      this.facts = [];
      try { cur = this.narrowFromScopes(sym, abs, t, path); } catch { cur = t; }
      this.facts = saved;
      this.narrowCache.set(key, cur);
    }
    const fk = factKey(sym, path);
    for (const frame of this.facts) { const f = frame.get(fk); if (f) cur = f(cur); }
    return cur;
  }

  narrowFromScopes(sym: Sym, abs: number, t: Type, path: string): Type {
    const declScope = sym.scope;
    if (!declScope) return t;
    const chain: import('./index.js').Scope[] = [];
    let s: Scope | null = scopeAt(this.a, abs);
    for (; s && s !== declScope; s = s.parent) chain.push(s);
    if (!s) return t;
    chain.reverse();
    const writes = sym.kind === 'variable' ? (this.a.refsBySym.get(sym) ?? []).filter((r) => r.write) : [];
    let cur = t;
    let firstGuard: number | null = null;
    /** writes accounted for by assignment narrowing */
    const handled: import('./index.js').Ref[] = [];
    for (const S of [declScope, ...chain]) {
      if (S !== declScope && S.fn && sym.kind === 'variable') { cur = t; firstGuard = null; }
      if (S !== declScope && S.guard) {
        const g = S.guard;
        const before = cur;
        for (const c of g.kind === 'else' || g.kind === 'elif' ? g.prev : []) cur = this.narrowByCond(c, false, sym, path, cur);
        if (g.cond) cur = this.narrowByCond(g.cond, true, sym, path, cur);
        if (cur !== before && firstGuard === null) firstGuard = (g.cond ?? g.prev[0] ?? S).start;
      }
      // earlier `if` chains in this scope that always leave
      const chains: Map<number, import('./index.js').Scope[]> = new Map();
      for (const c of S.children) {
        if (!c.guard || c.guard.kind === 'while' || c.end > abs || c.start < sym.start) continue;
        const list = chains.get(c.guard.chain) ?? [];
        list.push(c);
        chains.set(c.guard.chain, list);
      }
      for (const blocks of chains.values()) {
        // `if x == nil { x = make() }`: afterwards x is what the condition excludes, or what was assigned
        const b0 = blocks[0];
        const inside = writes.filter((w) => w.start >= b0.start && w.end <= b0.end);
        if (!path && blocks.length === 1 && b0.guard?.kind === 'if' && b0.guard.cond && inside.length && !b0.guard.exits) {
          const assigned = inside.map((w) => (w.rhs ? widen(this.typeAt(w.rhs)) : UNKNOWN));
          cur = union(this.narrowByCond(b0.guard.cond, false, sym, path, cur), ...assigned);
          handled.push(...inside);
          if (firstGuard === null) firstGuard = b0.start;
          continue;
        }
        if (blocks.some((b) => b.guard?.kind === 'else') || !blocks.every((b) => b.guard?.exits)) continue;
        const before = cur;
        for (const b of blocks) if (b.guard?.cond) cur = this.narrowByCond(b.guard.cond, false, sym, path, cur);
        if (cur !== before && firstGuard === null) firstGuard = blocks[0].start;
      }
    }
    // a `var` assigned after the guard is no longer narrowed
    if (firstGuard !== null && writes.some((w) => !handled.includes(w) && w.start >  (firstGuard as number) && w.start < abs)) return t;
    return cur;
  }

  narrowByCond(cond: Range, truthy: boolean, sym: Sym, path: string, t: Type) {
    const node = this.parseExpr(cond);
    if (!node) return t;
    const f = this.factsFrom(node, cond.start, truthy).get(factKey(sym, path));
    return f ? f(t) : t;
  }

  /** What a condition tells about names when it is truthy (or falsy): a map from narrowed
reference (`x`, `x.kind`) to a narrowing function. */
  factsFrom(n: Node, base: number, truthy: boolean): Facts {
    const out: Facts = new Map();
    if (!n) return out;
    try { this.collectFacts(n, base, truthy, out); } catch { /* best effort */ }
    return out;
  }

  collectFacts(n: Node, base: number, truthy: boolean, out: Facts) {
    const set = (k: string,  f: (t: Type) => Type) => {
      const prev = out.get(k);
      out.set(k, prev ? (t) => f(prev(t)) : f);
    };
    switch (n.type) {
      case 'Paren': this.collectFacts(n.expr, base, truthy, out); return;
      case 'Unary': if (n.op === '!') this.collectFacts(n.arg, base, !truthy, out); return;
      case 'Binary': {
        const op = n.op;
        if (op === 'and' || op === '&&' || op === 'or' || op === '||') {
          const isAnd = op === 'and' || op === '&&';
          const l = this.factsFrom(n.left, base, truthy), r = this.factsFrom(n.right, base, truthy);
          if (isAnd === truthy) {
            // both hold
            for (const [k, f] of l) set(k, f);
            for (const [k, f] of r) set(k, f);
          } else {
            // one of them holds
            for (const [k, f] of l) { const g = r.get(k); if (g) out.set(k, (t) => union(f(t), g(t))); }
          }
          return;
        }
        if (op === '==' || op === '===' || op === '!=' || op === '!==' || op === 'is' || op === 'is not') {
          const positive = truthy === (op === '==' || op === '===' || op === 'is');
          const [refNode, other] = refKey(this, n.left, base) ? [n.left, n.right] : [n.right, n.left];
          // type(x) == "str"
          if (refNode.type === 'Call' && refNode.callee?.type === 'Ident' && refNode.callee.name === 'type' && refNode.args?.length === 1 && other.type === 'Str') {
            const k = refKey(this, refNode.args[0].value, base);
            if (k) set(k, (t) => narrowIs(t, other.value, !positive) ?? t);
            return;
          }
          const k = refKey(this, refNode, base);
          if (!k) return;
          if (other.type === 'Nil') { set(k, (t) => (positive ? narrowTo(t, NIL, this) : nonNil(t))); return; }
          if (op === 'is' || op === 'is not') {
            const native = deref(this.typeOf(other, base));
            const instance = native.k === 'fn' && native.native?.kind === 'class' ? native.native.type()?.type : null;
            if (instance) {
              set(k, (t) => positive ? narrowTo(t, instance, this) : narrowExclude(t, instance, this));
              return;
            }
            if (other.type === 'Ident') {
              const builtin = narrowIs(UNKNOWN, other.name, false);
              const cls = resolve(this.a, other.name, base + other.pos);
              if (cls && (cls.kind === 'class' || cls.kind === 'import')) {
                const target = this.construct(this.typeOfSym(cls));
                if (target.k === 'instance') set(k, (t) => (positive ? narrowTo(t, target, this) : narrowExclude(t, target, this)));
                return;
              }
              if (builtin) set(k, (t) => narrowIs(t, other.name, !positive) ?? t);
            }
            return;
          }
          const lt = deref(this.typeOf(other, base));
          if (lt.k === 'lit') {
            set(k, (t) => (positive ? narrowTo(t, lt, this) : union(...parts(t).filter((m) => !(m.k === 'lit' && m.base === lt.base && m.v === lt.v)))));
            // discriminant: `shape.kind == "circle"` narrows `shape`
            if (refNode.type === 'Member' && refNode.object?.type === 'Ident' && !refNode.optional) {
              const ok = refKey(this, refNode.object, base);
              const prop = String(refNode.prop);
              if (ok) {
                set(ok, (t) => {
                  const ps = parts(t);
                  if (ps.length < 2) return t;
                  return union(...ps.filter((m) => {
                    const mem = this.member(m, prop);
                    if (!mem) return !positive;
                    const mt = deref(mem.type());
                    if (positive) return assignable(lt, mt, this);
                    return !(mt.k === 'lit' && mt.base === lt.base && mt.v === lt.v);
                  }));
                });
              }
            }
          }
          return;
        }
        if (op === 'in' && n.left.type === 'Str') {
          const k = refKey(this, n.right, base);
          const prop = n.left.value;
          if (k) {
            set(k, (t) => union(...parts(t).filter((m) => {
              const d = deref(m);
              const has = d.k === 'dict' ? !!d.fields?.has(prop) || !!d.open || (!!d.value && !d.decl) : !!this.member(d, prop);
              return truthy ? has || isLoose(d) : !has || isLoose(d) || (d.k === 'dict' && !!d.opt?.has(prop));
            })));
          }
        }
        return;
      }
      case 'Ident': case 'Member': {
        const k = refKey(this, n, base);
        if (k) set(k, (t) => (truthy ? truthyPart(t) : falsyPart(t)));
        return;
      }
    }
  }
}

function factKey(sym: Sym, path: string) { return path ? `${idOf(sym)}.${path}` : String(idOf(sym)); }

/** The narrowable reference a node names (`x`, `x.prop`), or null. */
function refKey(eng: Infer, n: Node, base: number): string | null {
  if (!n) return null;
  if (n.type === 'Paren') return refKey(eng, n.expr, base);
  if (n.type === 'Ident') {
    const sym = resolve(eng.a, n.name, base + n.pos);
    return sym && NARROWABLE.has(sym.kind) ? factKey(sym, '') : null;
  }
  if (n.type === 'Member' && n.object?.type === 'Ident' && !n.optional) {
    const sym = resolve(eng.a, n.object.name, base + n.object.pos);
    return sym && NARROWABLE.has(sym.kind) ? factKey(sym, String(n.prop)) : null;
  }
  return null;
}

/** The end of an annotation that starts at `start` and whose collapsed text is `text`. */
function findTypeEnd(src: string, start: number, text: string) {
  // the analyzer collapses whitespace in annotation text; walk the source matching non-space chars
  const want = text.replace(/\s+/g, '');
  let i = start, j = 0;
  while (i < src.length && j < want.length) {
    if (/\s/.test(src[i])) { i++; continue; }
    if (src[i] !== want[j]) break;
    i++; j++;
  }
  return i - start;
}

function mergeInterface(bases: Type[], own: Type): Type {
  const o = deref(own);
  const merged = deref(intersect(...bases.map(deref).filter((b) => b.k === 'dict')));
  if (merged.k !== 'dict' || o.k !== 'dict') return own;
  const fields = new Map([...(merged.fields ?? []), ...(o.fields ?? [])]);
  const opt = new Set([...(merged.opt ?? [])].filter((f) => !o.fields?.has(f) || o.opt?.has(f)));
  for (const f of o.opt ?? []) opt.add(f);
  const ro = new Set([...(merged.ro ?? []), ...(o.ro ?? [])]);
  return { k: 'dict', fields, value: o.value ?? merged.value, key: o.key ?? merged.key, decl: true, opt: opt.size ? opt : undefined, ro: ro.size ? ro : undefined };
}

function arith(l: Type, r: Type): Type {
  if (l.k === 'int' && r.k === 'int') return INT;
  if (isNumeric(l) && isNumeric(r)) return l.k === 'float' || r.k === 'float' ? FLOAT : NUM;
  if (l.k === 'bigint' && r.k === 'bigint') return l;
  if (isLoose(l) || isLoose(r)) return UNKNOWN;
  if (l.k === 'instance' || r.k === 'instance' || l.k === 'tparam' || r.k === 'tparam') return UNKNOWN; // operator overloading
  return isNumeric(l) || isNumeric(r) ? NUM : UNKNOWN;
}

function applyPath(eng: Infer, t: Type, path: PathSeg[]): Type {
  let cur = t;
  for (const [i, seg] of path.entries()) {
    const fallback = typeof seg === 'object' && 'default' in seg ? eng.bindingValue(seg.default, path[i + 1]) : null;
    cur = projectBinding(cur, seg, fallback, (type, name) => eng.member(type, name));
  }
  return cur;
}


/** Read one slot of a binding pattern. A member resolver adds language-specific
fields when the source is more than a structural record. */
export function projectBinding(type: Type, seg: PathSeg, fallback: Type | null = null, member?: BindingMember): Type {
  return union(...parts(type).map((part) => bindingStep(deref(part), seg, fallback, member)));
}

function bindingStep(type: Type, seg: PathSeg, fallback: Type | null, member?: BindingMember): Type {
  if (type.k === 'tparam' && type.bound) return bindingStep(deref(type.bound), seg, fallback, member);
  if (typeof seg === 'object' && 'rest' in seg) {
    if (type.k === 'list') return list(type.of);
    if (type.k === 'tuple') return { k: 'tuple', of: type.of.slice(seg.from ?? 0), rest: type.rest };
    if (type.k !== 'dict') return UNKNOWN;
    const omitted = new Set(seg.omit);
    const fields = type.fields && new Map([...type.fields].filter(([key]) => !omitted.has(key)));
    const opt = type.opt && new Set([...type.opt].filter((key) => !omitted.has(key)));
    return { k: 'dict', fields, opt, methods: type.methods, value: type.value, key: type.key, decl: type.decl, open: type.open };
  }
  const key = typeof seg === 'object' ? seg.key : seg;
  let value: Type = UNKNOWN;
  let missing = false;
  if (typeof key === 'number') {
    if (type.k === 'tuple') {
      value = type.of[key] ?? type.rest ?? NEVER;
      missing = key >= type.of.length;
    } else if (type.k === 'list' || type.k === 'str' || type.k === 'range') {
      value = elemType(type);
      missing = !!fallback;
    }
  } else {
    const field = type.k === 'dict' && type.fields?.get(key);
    const found = !field && member?.(type, key);
    if (field && type.k === 'dict') {
      value = field;
      missing = !!type.opt?.has(key);
    } else if (found) {
      value = found.type();
      missing = !!found.optional;
    } else if (type.k === 'dict' && type.value) {
      value = type.value;
      missing = !!type.decl;
    } else if (type.k === 'dict' && type.fields && !type.open) {
      value = NEVER;
      missing = true;
    }
  }
  if (missing) return union(value, fallback ? widenFor(fallback, value) : NIL);
  if (fallback && type.k === 'unknown') return widen(fallback);
  return value;
}

function symMember(eng: Infer, s: Sym, a: Analysis): MemberInfo {
  const kind: MemberInfo['kind'] = s.kind === 'method' || s.kind === 'function' ? 'method' : s.kind === 'property' ? 'property' : 'field';
  return {
    name: s.name, kind, sym: s, a,
    detail: kind === 'field' ? `${s.name}: ${show(eng.typeOfSym(s))}` : s.detail,
    type: () => eng.typeOfSym(s),
  };
}

function isRuntimeSymbol(s: Sym) {
  return s.kind !== 'type' && s.kind !== 'interface' && !s.use?.typeOnly;
}

export function namedParameter(params: ParamInfo[], name: string) {
  return params.find((p) => p.name === name && !p.positionalOnly && !p.keywordRest && !p.rest)
    ?? params.find((p) => p.keywordRest);
}

function foreignMember(module: import('./index.js').TypedExport, name: string, lang: string): MemberInfo | undefined {
  const entry = module.child(name);
  if (!entry || entry.kind === 'type' || entry.kind === 'interface' && !entry.value()) return undefined;
  const value = entry.value() ?? (entry.kind === 'namespace' ?  ({ k: 'module', lang, spec: name, exports: entry } as Type) : null);
  return value ? { name, kind: value.k === 'fn' ? 'method' : 'field', detail: `${name}: ${show(value)}`, type: () => value, doc: entry.documentation?.() } : undefined;
}

function catalogFunction(name: string, signature: string, outer: Record<string, Type> = {}): FunctionType {
  const { generics, params, ret } = splitSig(signature);
  const tparams: TParam[] = generics.map((name) => ({ k: 'tparam', name, id: {} }));
  const types = { ...outer, ...Object.fromEntries(tparams.map((p) => [p.name, p])) };
  return {
    k: 'fn', name, tparams,
    params: params.map((p) => {
      const type = tsToType(p.type, types);
      return { ...p, type: type.k === 'jsfn' ? catalogFunction(type.name, type.sigs[0], types) : type };
    }),
    ret: () => tsToType(ret, types),
  };
}

/** Members of a JavaScript catalog type. */
export function jsTypeMembers(t: Extract<Type, { k: 'js' }>): MemberInfo[] {
  const out: MemberInfo[] = [];
  const def = jsType(t.name);
  const sub: Record<string, Type> = {};
  def?.g?.forEach((g, k) => { sub[g] = t.args?.[k] ?? ANY; });
  for (const [name, { m }] of jsMembers(t.name)) out.push(jsMemberInfo(name, m, sub));
  return out;
}

export function jsMemberInfo(name: string, m: JsMember, sub: Record<string, Type> = {}): MemberInfo {
  if (m.k === 'm') {
    const sigs = m.s ?? ['(): any'];
    return {
      name, kind: 'method', detail: `${name}${sigs[0].replace(/\s+/g, ' ').slice(0, 120)}`, doc: m.d, sigs, subst: sub,
      type: () => ({ k: 'jsfn', name, sigs, subst: sub, doc: m.d }),
    };
  }
  return { name, kind: 'property', detail: `${name}: ${m.t ?? 'any'}`, doc: m.d, type: () => tsToType(m.t, sub), readonly: !!m.ro };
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
export function callableParams(t0: Type): { label: string, params: ParamInfo[], doc?: string } | null {
  const t = deref(t0);
  switch (t.k) {
    case 'fn': {
      if (t.overloads?.length) return callableParams(t.overloads[0]);
      if (!t.params) return null;
      const name = t.name ?? 'fn';
      const label = (p: ParamInfo) => {
        if (!p.type || p.label.includes(':') || p.label !== p.name) return p.label;
        const type = deref(p.type);
        return `${p.rest ? '...' : ''}${p.name}${p.optional && !p.rest ? '?' : ''}: ${show(p.rest && type.k === 'list' ? type.of : p.type)}`;
      };
      return { label: `${name}(${t.params.map(label).join(', ')})`, params: t.params.map((p) => ({ ...p, label: label(p) })), doc: t.doc };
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
      const eng = inferFor(t.a);
      const init = eng.instanceMember({ k: 'instance', sym: t.sym, a: t.a }, 'init', true);
      const it = init ? deref(init.type()) : null;
      const ps = it?.k === 'fn' ? (it.overloads?.[0] ?? it).params ?? [] : [];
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

export { NEVER, intersect };
