import type { TypeNode as TNode, TypeAlias, Interface, TypeMember } from '../compiler/ast.js';
type TypeOf<K extends TNode['type']> = Extract<TNode, { type: K }>;
// Written types -> `Type`s.
//
// The compiler's parser turns annotations into a type AST (`T*` nodes, see parseType in
// src/compiler/parser.ts). This module resolves that AST: names go through the analyzer's scopes
// (classes, type aliases, interfaces, type parameters, imports), then the Krasl builtin types and
// utility types, then the JavaScript catalog. Operations that need a concrete type but get an
// uninstantiated type parameter (`keyof T`, `T[K]`, `T extends U ? X : Y`, mapped types, utility
// types) produce a `deferred` type that is evaluated again when the parameter is substituted.
import { Parser } from '../compiler/parser.js';
import {
  ANY, UNKNOWN, TOP, NEVER, INT, FLOAT, NUM, STR, BOOL, NIL, BIGINT, RANGE,
  list, setOf, lit, deref, union, intersect, parts, nonNil, mentionsTparam, show, subst, isLoose,
} from './model.js';
import { assignable, inferArgs, solveArgs } from './relate.js';
import { resolveType } from './analyzer.js';
import { jsType } from './jsglobals.js';
import type { Type } from './index.js';
import type { Infer } from './infer.js';

export interface TypeEnv {
  eng: Infer;
  base: number;
  bind: Map<object, Type>;
  locals: Map<string, Type>;
  report: ((start: number, end: number, message: string, code: string) => void) | null;
}

/** Krasl and TypeScript spellings of the primitive types. */
export const PRIMITIVE_TYPES =  ({
  int: INT, float: FLOAT, num: NUM, number: NUM, str: STR, string: STR, bool: BOOL, boolean: BOOL,
  nil: NIL, None: NIL, null: NIL, void: NIL, undefined: NIL, any: ANY, unknown: TOP, never: NEVER,
  bigint: BIGINT, range: RANGE,
} as Record<string, Type>);

/** Generic builtin types and utility types (name -> [min, max] type arguments). */
export const GENERIC_TYPES =  ({
  list: [0, 1], List: [0, 1], Array: [0, 1], ReadonlyArray: [0, 1], set: [0, 1], Set: [0, 1], dict: [0, 2], Dict: [0, 2],
  tuple: [0, 99], Record: [2, 2], Partial: [1, 1], Required: [1, 1], Readonly: [1, 1], Pick: [2, 2], Omit: [2, 2],
  Exclude: [2, 2], Extract: [2, 2], NonNullable: [1, 1], ReturnType: [1, 1], Parameters: [1, 1], InstanceType: [1, 1],
  Awaited: [1, 1],
} as Record<string, [number, number]>);

/** Every type name Krasl knows without a declaration (completion in type positions). */
export const BUILTIN_TYPE_NAMES = [...Object.keys(PRIMITIVE_TYPES), ...Object.keys(GENERIC_TYPES), 'fn', 'object', 'Function', 'JSX.Element'];

/** Parse type annotation text (cached per engine by the caller). */
export function parseTypeText(text: string): TNode | null {
  try {
    const p = new Parser(text, '<type>');
    p.parenStack = [true];
    const node = p.parseType();
    return p.tok.t === 'eof' ? node : null;
  } catch { return null; }
}

/** Parse a type parameter list `[T, U: Bound]`. */
export function parseTypeParamsText(text: string) {
  try { return new Parser(text, '<type>').parseTypeParams(); } catch { return null; }
}

/** Parse a type / interface declaration. */
export function parseTypeDecl(text: string): TypeAlias | Interface | null {
  try {
    const prog = new Parser(text, '<type>').parseProgram();
    const d = prog.body[0];
    return d && (d.type === 'TypeAlias' || d.type === 'Interface') ? d : null;
  } catch { return null; }
}

export function makeEnv(eng: Infer, base: number, report: TypeEnv['report'] = null): TypeEnv {
  return { eng, base, bind: new Map(), locals: new Map(), report };
}

/** Resolve a type node. */
export function resolveTypeNode(node: TNode, env: TypeEnv): Type {
  if (!node) return UNKNOWN;
  try { return resolve(node, env); } catch { return UNKNOWN; }
}

function resolve(n: TNode, env: TypeEnv): Type {
  const r = (x: TNode) => resolve(x, env);
  switch (n.type) {
    case 'TName': return resolveName(n, env);
    case 'TLit': return lit(n.value);
    case 'TArray': return list(r(n.elem));
    case 'TOptional': return union(r(n.arg), NIL);
    case 'TUnion': return union(...n.types.map(r));
    case 'TInter': return intersect(...n.types.map(r));
    case 'TReadonly': {
      const t = deref(r(n.arg));
      if (t.k === 'list' || t.k === 'tuple') return { ...t, ro: true };
      if (t.k === 'dict') return { ...t, ro: new Set(t.fields?.keys() ?? []) };
      return t;
    }
    case 'TTuple':
      return {
        k: 'tuple',
        of: n.elements.filter((e) => !e.rest).map((e) => r(e.type)),
        names: n.elements.some((e) => e.name) ? n.elements.filter((e) => !e.rest).map((e) => e.name) : undefined,
        rest: (() => { const e = n.elements.find((x) => x.rest); if (!e) return undefined; const t = deref(r(e.type)); return t.k === 'list' ? t.of : UNKNOWN; })(),
      };
    case 'TObject': return objectType(n.members, env);
    case 'TFn': return fnType(n, env);
    case 'TKeyof': return defer(n, env, [n.arg], ([t]) => keyofType(t, env));
    case 'TTypeof': return env.eng.valueTypeAt(n.name, env.base + n.pos);
    case 'TIndex': return defer(n, env, [n.object, n.index], ([o, i]) => indexType(o, i, env, n));
    case 'TCond': return condType(n, env);
    case 'TMapped': return mappedType(n, env);
    case 'TInfer': return env.locals.get(n.name) ?? UNKNOWN;
  }
  return UNKNOWN;
}

/** Resolve the `deps` nodes; if any is an uninstantiated type parameter, wait for substitution. */
function defer(n: TNode, env: TypeEnv, deps: TNode[], fn: (ts: Type[]) => Type): Type {
  const ts = deps.map((d) => resolve(d, env));
  if (ts.some((t) => isOpenTparam(t))) return deferred(n, env);
  return fn(ts);
}

/** An unsubstituted type parameter (or something made of one) at the top. */
function isOpenTparam(t: Type) {
  t = deref(t);
  return t.k === 'tparam' || t.k === 'deferred' || (t.k === 'union' && t.of.some(isOpenTparam));
}

function deferred(n: TNode, env: TypeEnv): Type {
  return {
    k: 'deferred',
    text: typeText(n, env),
    eval: (map) => {
      const bind = new Map(env.bind);
      for (const [k, v] of map) bind.set(k, v);
      // bound parameters that themselves mention substituted ones
      for (const [k, v] of bind) bind.set(k, subst(v, map));
      return resolve(n, { ...env, bind });
    },
  };
}

/** Source text of a type node. */
function typeText(n: TNode, env: TypeEnv) {
  if (typeof n.text === 'string') return n.text;
  const src = env.eng.a.src;
  if (n.end !== undefined) {
    const s = src.slice(env.base + n.pos, env.base + n.end);
    if (s) return s;
  }
  return n.type;
}

function objectType(members: TypeMember[], env: TypeEnv): Type {
  const fields: Map<string, Type> = new Map();
  const opt = new Set<string>(), ro = new Set<string>(), methods = new Set<string>();
  let value: Type | undefined;
  let keyT: Type | undefined;
  for (const m of members) {
    if (m.kind === 'prop') {
      fields.set(m.key, resolve(m.value, env));
      if (m.optional) opt.add(m.key);
      if (m.readonly) ro.add(m.key);
    } else if (m.kind === 'method') {
      const signature = fnType(m, env, m.key);
      const previous = fields.get(m.key);
      fields.set(m.key, methods.has(m.key) && previous?.k === 'fn'
        ? { ...previous, overloads: [...previous.overloads ?? [previous], signature] }
        : signature);
      methods.add(m.key);
      if (m.optional) opt.add(m.key);
    } else if (m.kind === 'index') {
      value = value ? union(value, resolve(m.value, env)) : resolve(m.value, env);
      keyT = resolve(m.keyType, env);
    } else if (m.kind === 'mapped') {
      const t = deref(mappedType({ ...m, type: 'TMapped', line: 0, col: 0 }, env));
      if (t.k === 'dict') for (const [k, v] of t.fields ?? []) { fields.set(k, v); if (t.opt?.has(k)) opt.add(k); }
    }
  }
  return {
    k: 'dict', fields, value, key: keyT, decl: true,
    opt: opt.size ? opt : undefined, ro: ro.size ? ro : undefined, methods: methods.size ? methods : undefined,
  };
}

/** A function type. Its own type parameters get fresh identities. */
function fnType(n: Pick<TypeOf<'TFn'>, 'typeParams' | 'params' | 'ret'>, env: TypeEnv, name?: string): import('./index.js').FunctionType {
  if (!n.params) return { k: 'fn', params: null, ret: () => UNKNOWN };
  let e = env;
  const tparams: Array<Extract<Type, { k: 'tparam' }>> = [];
  if (n.typeParams?.length) {
    const locals = new Map(env.locals);
    for (const tp of n.typeParams) {
      const t: Extract<Type, { k: 'tparam' }> = { k: 'tparam', name: tp.name, id: { name: tp.name } };
      locals.set(tp.name, t);
      tparams.push(t);
    }
    e = { ...env, locals };
    n.typeParams.forEach((tp, i) => {
      if (tp.constraint) tparams[i].bound = resolve(tp.constraint, e);
      if (tp.default) tparams[i].def = resolve(tp.default, e);
    });
  }
  const params = n.params.map((p, i) => {
    const pname = p.name ?? `arg${i}`;
    return { name: pname, label: pname, type: resolve(p.type, e), optional: !!p.optional, rest: !!p.rest };
  });
  const ret = n.ret ? resolve(n.ret, e) : UNKNOWN;
  return { k: 'fn', name, params, ret: () => ret, tparams: tparams.length ? tparams : undefined };
}

// ------------------------------------------------------------------ names

function resolveName(n: TypeOf<'TName'>, env: TypeEnv): Type {
  const name = n.name;
  const argNodes = n.args ?? null;
  const args = () => (argNodes ?? []).map((x: TNode) => resolve(x, env));
  const at = env.base + n.pos;
  const report = (msg: string,  code: string) => env.report?.(at, env.base + (n.end ?? n.pos + name.length), msg, code);

  if (env.locals.has(name)) return  (env.locals.get(name) as Type);
  if (name.includes('.')) return dottedName(name, args(), env, report, at);

  const a = env.eng.a;
  // values and types are separate namespaces: a variable named `list` does not hide the `list` type
  const sym = resolveType(a, name, at);
  const isValue = !!sym && ['constant', 'variable', 'function', 'parameter', 'field', 'method', 'property'].includes(sym.kind);
  if (sym && !isValue) {
    // `User["id"]`, `T["k"]`: brackets after a type that takes no type arguments index it
    if (argNodes?.length === 1 && env.eng.typeParamCount(sym) === 0) {
      return resolve({ ...n, type: 'TIndex', end: n.end, object: { ...n, args: null, end: undefined }, index: argNodes[0] }, env);
    }
    const t = env.eng.namedType(sym, argNodes ? args() : null, env, report);
    if (t) return t;
  }
  const builtin = builtinType(name, argNodes, args, env, report);
  if (builtin) return builtin;
  if (jsType(name)) return { k: 'js', name, args: argNodes ? args() : undefined };
  if (sym && isValue) return env.eng.namedType(sym, null, env, report) ?? { k: 'any', name };
  report(`Cannot find type '${name}'`, 'unknown-type');
  return { k: 'any', name };
}

/** `np.ndarray`, `geo.Point`. */
function dottedName(name: string, args: Type[], env: TypeEnv, report: (m: string, c: string) => void, at: number): Type {
  const [head, ...rest] = name.split('.');
  const sym = resolveType(env.eng.a, head, at);
  if (!sym && name === 'JSX.Element') {
    if (args.length) report(`Type '${name}' is not generic`, 'type-args');
    return env.eng.jsxElementType();
  }
  if (!sym) { report(`Cannot find namespace '${head}'`, 'unknown-type'); return { k: 'any', name }; }
  const target = env.eng.typeDeclaration(sym, rest);
  if (target && 'entry' in target) return env.eng.foreignNamedType(target.entry, args.length ? args : null, report);
  if (target?.sym) {
    const t = env.eng.engineFor(target.analysis).namedType(target.sym, args.length ? args : null, env, report);
    if (t) return t;
  }
  if (!sym.use || env.eng.typeDeclaration(sym)) report(`Namespace '${head}' has no exported type '${rest.join('.')}'`, 'unknown-type');
  return { k: 'any', name };
}

function builtinType(name: string, argNodes: TNode[] | null, args: () => Type[], env: TypeEnv, report: (m: string, c: string) => void): Type | null {
  if (Object.prototype.hasOwnProperty.call(PRIMITIVE_TYPES, name)) {
    if (argNodes) report(`Type '${name}' is not generic`, 'type-args');
    return PRIMITIVE_TYPES[name];
  }
  if (name === 'object' || name === 'Object') return { k: 'dict', fields: null, value: ANY, open: true };
  if (name === 'Function' || name === 'fn') return { k: 'fn', params: null, ret: () => UNKNOWN };
  if (!Object.prototype.hasOwnProperty.call(GENERIC_TYPES, name)) return null;
  const as = args();
  const [min, max] = GENERIC_TYPES[name];
  if (as.length < min || as.length > max) {
    report(`Generic type '${name}' requires ${min === max ? min : `${min} to ${max}`} type argument${max === 1 ? '' : 's'}`, 'type-args');
  }
  const a0 = as[0] ?? UNKNOWN, a1 = as[1] ?? UNKNOWN;
  const named = (t: Type) => (t.k === 'dict' ? { ...t, alias: { name, args: as } } : t);
  // utility types wait for their type parameter
  const UTIL = ['Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude', 'Extract', 'NonNullable', 'ReturnType', 'Parameters', 'InstanceType', 'Awaited', 'Record'];
  if (UTIL.includes(name) && as.some(isOpenTparam) && argNodes) {
    return deferred({ type: 'TName', line: 0, col: 0, pos: 0, name, args: argNodes, text: `${name}[${as.map((x) => show(x)).join(', ')}]` }, env);
  }
  switch (name) {
    case 'list': case 'List': case 'Array': return list(a0);
    case 'ReadonlyArray': return { k: 'list', of: a0, ro: true };
    case 'set': case 'Set': return setOf(a0);
    case 'dict': case 'Dict':
      return as.length >= 2 ? { k: 'dict', fields: null, key: a0, value: a1, decl: true } : { k: 'dict', fields: null, value: a0, decl: as.length > 0 || undefined, open: as.length === 0 || undefined };
    case 'tuple': return { k: 'tuple', of: as };
    case 'Record': {
      const keys = parts(a0);
      if (keys.length && keys.every((k) => k.k === 'lit')) {
        return { k: 'dict', fields: new Map(keys.map((k) => [String(k.v), a1])), decl: true };
      }
      return { k: 'dict', fields: null, key: a0, value: a1, decl: true };
    }
    case 'Partial': return named(mapProps(a0, (_field, t, _optional, ro) => [t, true, ro]));
    case 'Required': return named(mapProps(a0, (_field, t, _optional, ro) => [t, false, ro]));
    case 'Readonly': {
      const t = deref(a0);
      if (t.k === 'list' || t.k === 'tuple') return { ...t, ro: true };
      return named(mapProps(a0, (_field, ft, opt) => [ft, opt, true]));
    }
    case 'Pick': case 'Omit': {
      const keys = new Set(parts(a1).filter((k) => k.k === 'lit').map((k) => String(k.v)));
      const src = deref(a0);
      if (name === 'Pick') for (const k of keys) if (src.k === 'dict' && src.fields && !src.fields.has(k)) report(`Property '${k}' does not exist on type '${show(a0)}'`, 'unknown-member');
      return named(mapProps(a0, (f, t, opt, ro) => ((name === 'Pick') === keys.has(f) ? [t, opt, ro] : null)));
    }
    case 'Exclude': return union(...parts(a0).filter((m) => !assignable(m, a1, env.eng)));
    case 'Extract': return union(...parts(a0).filter((m) => assignable(m, a1, env.eng)));
    case 'NonNullable': return nonNil(a0);
    case 'ReturnType': {
      const f = deref(a0);
      if (f.k === 'fn') { try { return f.ret(); } catch { return UNKNOWN; } }
      return isLoose(f) ? UNKNOWN : (report(`Type '${show(a0)}' does not satisfy the constraint 'fn'`, 'constraint'), UNKNOWN);
    }
    case 'Parameters': {
      const f = deref(a0);
      if (f.k === 'fn' && f.params) return { k: 'tuple', of: f.params.filter((p) => !p.rest).map((p) => p.type ?? ANY), names: f.params.filter((p) => !p.rest).map((p) => p.name) };
      return UNKNOWN;
    }
    case 'InstanceType': {
      const c = deref(a0);
      return c.k === 'class' ? { k: 'instance', sym: c.sym, a: c.a } : UNKNOWN;
    }
    case 'Awaited': {
      let t = deref(a0);
      for (let k = 0; k < 10 && t.k === 'js' && t.name === 'Promise'; k++) t = deref(t.args?.[0] ?? UNKNOWN);
      return t;
    }
  }
  return null;
}

/** Rebuild an object type's properties. `fn` returns [type, optional, readonly] or null to drop. */
function mapProps(t0: Type, fn: (name: string, t: Type, optional: boolean, readonly: boolean) => [Type, boolean, boolean] | null): Type {
  const t = deref(t0);
  if (t.k === 'union') return union(...t.of.map((m) => mapProps(m, fn)));
  if (t.k !== 'dict') return t;
  const fields: Map<string, Type> = new Map();
  const opt = new Set<string>(), ro = new Set<string>();
  for (const [f, ft] of t.fields ?? []) {
    const r = fn(f, ft, !!t.opt?.has(f), !!t.ro?.has(f));
    if (!r) continue;
    fields.set(f, r[0]);
    if (r[1]) opt.add(f);
    if (r[2]) ro.add(f);
  }
  return { k: 'dict', fields, value: t.value, key: t.key, decl: true, open: t.open, opt: opt.size ? opt : undefined, ro: ro.size ? ro : undefined };
}

// ------------------------------------------------------------------ type operators

/** `keyof T` */
function keyofType(t0: Type, env: TypeEnv): Type {
  const t = deref(t0);
  switch (t.k) {
    case 'dict': {
      const keys = [...(t.fields?.keys() ?? [])].map((k) => lit(k));
      if (t.value || t.open) keys.push(t.key ?? STR);
      return union(...keys);
    }
    case 'instance': return union(...env.eng.instanceMemberNames(t).map((k) => lit(k)));
    case 'namespace': return union(...env.eng.members(t).map((m) => lit(m.name)));
    case 'list': case 'tuple': return INT;
    case 'union': {
      // keys common to every member
      const sets = t.of.map((m) => parts(keyofType(m, env)));
      return union(...sets[0].filter((k) => sets.every((s) => s.some((x) => show(x) === show(k)))));
    }
    case 'any': case 'unknown': return STR;
  }
  return NEVER;
}

/** `T[K]` */
function indexType(o0: Type, i0: Type, env: TypeEnv, n: TypeOf<'TIndex'>): Type {
  const o = deref(o0);
  const out: Type[] = [];
  for (const k of parts(i0)) {
    if (o.k === 'list' && (k.k === 'int' || k.k === 'num' || (k.k === 'lit' && k.base === 'int'))) { out.push(o.of); continue; }
    if (o.k === 'tuple') {
      if (k.k === 'lit' && typeof k.v === 'number') out.push(o.of[k.v] ?? o.rest ?? UNKNOWN);
      else out.push(union(...o.of, ...(o.rest ? [o.rest] : [])));
      continue;
    }
    if (o.k === 'dict' && (k.k === 'str' || k.k === 'int') && o.value) { out.push(o.value); continue; }
    if (k.k === 'lit') {
      const m = env.eng.member(o, String(k.v));
      if (m) { out.push(m.type()); continue; }
      if (isLoose(o)) { out.push(UNKNOWN); continue; }
      env.report?.(env.base + n.index.pos, env.base + (n.index.end ?? n.index.pos), `Property '${String(k.v)}' does not exist on type '${show(o0)}'`, 'unknown-member');
      out.push(UNKNOWN);
      continue;
    }
    out.push(UNKNOWN);
  }
  return union(...out);
}

/** `T extends U ? X : Y`, distributive over a union when T is a bare type parameter. */
function condType(n: TypeOf<'TCond'>, env: TypeEnv): Type {
  const check = resolve(n.check, env);
  if (isOpenTparam(check) || mentionsOpen(check)) return deferred(n, env);
  const naked = n.check.type === 'TName' && !n.check.args && isTparamName(n.check.name, n.check.pos, env);
  const one = (c: Type) => {
    // `infer R` variables
    const names: string[] = [];
    collectInfer(n.ext, names);
    const locals = new Map(env.locals);
    const vars: Array<Extract<Type, { k: 'tparam' }>> = names.map((nm) => ({ k: 'tparam', name: nm, id: { infer: nm } }));
    vars.forEach((v) => locals.set(v.name, v));
    const extEnv = { ...env, locals };
    const ext = resolve(n.ext, extEnv);
    if (isLoose(c)) return union(resolve(n.yes, env), resolve(n.no, env));
    const found: Map<object, Type[]> = new Map();
    inferArgs(ext, c, new Set(vars.map((v) => v.id)), found);
    const sol = solveArgs(vars, found, env.eng);
    if (assignable(c, subst(ext, sol), env.eng)) {
      const yesLocals = new Map(env.locals);
      for (const v of vars) yesLocals.set(v.name, sol.get(v.id) ?? UNKNOWN);
      return resolve(n.yes, { ...env, locals: yesLocals });
    }
    return resolve(n.no, env);
  };
  const c = deref(check);
  if (naked && c.k === 'union') return union(...c.of.map(one));
  if (naked && c.k === 'never') return NEVER;
  return one(check);
}

function mentionsOpen(t: Type) { return mentionsTparam(t) && !!parts(t).find((p) => deref(p).k === 'tparam'); }

function isTparamName(name: string, pos: number, env: TypeEnv) {
  const l = env.locals.get(name);
  if (l) return l.k === 'tparam';
  const sym = resolveType(env.eng.a, name, env.base + pos);
  return !!sym && sym.kind === 'typeParam';
}

function collectInfer(n: unknown, out: string[]) {
  if (!n || typeof n !== 'object') return;
  if (Array.isArray(n)) { n.forEach((x) => collectInfer(x, out)); return; }
  if ('type' in n && n.type === 'TInfer' && 'name' in n && typeof n.name === 'string') out.push(n.name);
  for (const child of Object.values(n)) collectInfer(child, out);
}

/** `{[K in C]?: V}` */
function mappedType(n: TypeOf<'TMapped'>, env: TypeEnv): Type {
  const c = resolve(n.constraint, env);
  if (isOpenTparam(c)) return deferred(n, env);
  // homomorphic (`K in keyof T`): keep T's modifiers
  const source = n.constraint.type === 'TKeyof' ? deref(resolve(n.constraint.arg, env)) : null;
  const fields: Map<string, Type> = new Map();
  const opt = new Set<string>(), ro = new Set<string>();
  let value: Type | undefined;
  for (const k of parts(c)) {
    const locals = new Map(env.locals);
    locals.set(n.param, k);
    const e = { ...env, locals };
    const v = resolve(n.value, e);
    if (k.k !== 'lit') { value = value ? union(value, v) : v; continue; }
    let key = String(k.v);
    if (n.as) {
      const renamed = deref(resolve(n.as, e));
      if (renamed.k === 'never') continue;
      if (renamed.k === 'lit') key = String(renamed.v);
    }
    fields.set(key, v);
    const srcOpt = source?.k === 'dict' && !!source.opt?.has(String(k.v));
    const srcRo = source?.k === 'dict' && !!source.ro?.has(String(k.v));
    if (n.optional === '+' || (n.optional === null && srcOpt)) opt.add(key);
    if (n.readonly === '+' || (n.readonly === null && srcRo)) ro.add(key);
  }
  return { k: 'dict', fields, value, decl: true, opt: opt.size ? opt : undefined, ro: ro.size ? ro : undefined };
}

/** Check type arguments against a declaration's type parameters (arity, constraints). */
export function checkTypeArgs(name: string, tparams: Array<Extract<Type, { k: 'tparam' }>>, args: Type[], eng: Infer, report: (m: string, c: string) => void): Type[] {
  const required = tparams.findLastIndex((t) => !t.def) + 1;
  if (args.length > tparams.length || args.length < required) {
    report(`Generic type '${name}' requires ${required === tparams.length ? tparams.length : `${required} to ${tparams.length}`} type argument${tparams.length === 1 ? '' : 's'}`, 'type-args');
  }
  const map: Map<object, Type> = new Map();
  const out = tparams.map((tp, i) => {
    const t = args[i] ?? (tp.def ? subst(tp.def, map) : UNKNOWN);
    map.set(tp.id, t);
    return t;
  });
  tparams.forEach((tp, i) => {
    if (tp.bound && args[i] && !isLoose(args[i]) && !assignable(args[i], subst(tp.bound, map), eng)) {
      report(`Type '${show(args[i])}' does not satisfy the constraint '${show(subst(tp.bound, map))}'`, 'constraint');
    }
  });
  return out;
}

export { ANY, UNKNOWN };
