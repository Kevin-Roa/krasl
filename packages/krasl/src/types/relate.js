// Relations between types: assignability (with a reason when it fails), type argument inference
// for generic calls, and narrowing.
//
// Assignability is structural for object types (dicts, interfaces) and between class instances
// and object types, nominal-with-subclassing between classes, and follows TypeScript for unions,
// literals, tuples and functions. `int` widens to `float` and `num`; `num` narrows to `int` only
// outside strict mode (Krasl's numbers are all JS numbers).
import {
  ANY, UNKNOWN, INT, NIL, NEVER, deref, isLoose, union, intersect, parts, widen, widenFor, show as showType, subst, mentionsTparam,
} from './model.js';
import { jsType, jsMembers } from './jsglobals.js';

/** @typedef {import('./index.js').Type} Type */
/** @typedef {import('./infer.js').Infer} Infer */

/**
 * @typedef {object} RelState
 * @property {Infer | null} eng
 * @property {boolean} strict
 * @property {number} depth
 * @property {Set<string>} seen
 */

/**
 * Is `src` assignable to `dst`?
 * @param {Type} src @param {Type} dst @param {Infer | null} [eng] @param {{ strict?: boolean }} [opts]
 */
export function assignable(src, dst, eng = null, opts = {}) {
  return relation(src, dst, eng, opts) === null;
}

/**
 * Why `src` is not assignable to `dst` (null when it is).
 * @param {Type} src @param {Type} dst @param {Infer | null} [eng] @param {{ strict?: boolean }} [opts]
 * @returns {string | null}
 */
export function relation(src, dst, eng = null, opts = {}) {
  return rel(src, dst, { eng, strict: !!opts.strict, depth: 0, seen: new Set() });
}

const NO = '';

/** Types in messages: literals read as their base type unless the message is about literals. @param {Type} t @param {Type} [other] */
function show(t, other) { return showType(other ? widenFor(t, other) : t); }

/** @param {Type} s0 @param {Type} d0 @param {RelState} st @returns {string | null} */
function rel(s0, d0, st) {
  if (st.depth > 24) return null;
  if (s0 === d0) return null;
  // recursive types: assume a pair being compared is related
  if (s0.k === 'ref' || d0.k === 'ref') {
    const k = `${show(s0)}|${show(d0)}`;
    if (st.seen.has(k)) return null;
    st.seen.add(k);
  }
  const s = deref(s0), d = deref(d0);
  st.depth++;
  try { return relInner(s, d, st); } finally { st.depth--; }
}

/** @param {Type} s @param {Type} d @param {RelState} st @returns {string | null} */
function relInner(s, d, st) {
  if (s === d) return null;
  if (d.k === 'any' || d.k === 'unknown' || d.k === 'top') return null;
  if (s.k === 'any' || s.k === 'unknown' || s.k === 'never') return null;
  if (isLoose(s) || isLoose(d)) return null;
  if (s.k === 'deferred' || d.k === 'deferred') return null;
  if (s.k === 'top') return NO;
  if (d.k === 'never') return NO;

  if (s.k === 'union') {
    for (const m of s.of) {
      const r = rel(m, d, st);
      if (r !== null) return r || (s.of.length > 1 ? `'${show(m, d)}' is not assignable to '${show(d)}'` : r);
    }
    return null;
  }
  if (s.k === 'tparam') {
    if (d.k === 'tparam' && d.id === s.id) return null;
    if (d.k === 'union' && d.of.some((x) => x.k === 'tparam' && x.id === s.id)) return null;
    if (s.bound) return rel(s.bound, d, st) === null ? null : NO;
    return NO;
  }
  if (d.k === 'union') {
    /** @type {string | null} */
    let best = null;
    for (const m of d.of) {
      const r = rel(s, m, st);
      if (r === null) return null;
      // prefer the reason from the member of the same kind (`{kind: "a"}` against an object member)
      if (r && (best === null || (deref(m).k === s.k))) best = r;
    }
    return best ?? NO;
  }
  if (d.k === 'inter') {
    for (const m of d.of) { const r = rel(s, m, st); if (r !== null) return r; }
    return null;
  }
  if (s.k === 'inter') {
    if (s.of.some((m) => rel(m, d, st) === null)) return null;
    const merged = intersect(...s.of);
    return merged.k !== 'inter' ? rel(merged, d, st) : NO;
  }
  if (d.k === 'tparam') return NO;

  switch (d.k) {
    case 'lit': return s.k === 'lit' && s.base === d.base && s.v === d.v ? null : NO;
    case 'int':
      if (s.k === 'int' || (s.k === 'lit' && s.base === 'int')) return null;
      if (s.k === 'num' && !st.strict) return null;
      return NO;
    case 'float':
      if (s.k === 'int' || s.k === 'float' || (s.k === 'lit' && (s.base === 'int' || s.base === 'float'))) return null;
      if (s.k === 'num' && !st.strict) return null;
      return NO;
    case 'num': return s.k === 'int' || s.k === 'float' || s.k === 'num' || (s.k === 'lit' && (s.base === 'int' || s.base === 'float')) ? null : NO;
    case 'str': case 'bool': case 'nil': case 'bigint': case 'range':
      return s.k === d.k || (s.k === 'lit' && s.base === d.k) ? null : NO;
    case 'list': {
      if (s.k === 'list') {
        if (s.ro && !d.ro) return `'${show(s)}' is readonly and cannot be assigned to the mutable type '${show(d)}'`;
        return rel(s.of, d.of, st) === null ? null : NO;
      }
      if (s.k === 'tuple') {
        if (s.ro && !d.ro) return `'${show(s)}' is readonly and cannot be assigned to the mutable type '${show(d)}'`;
        for (const e of s.of) if (rel(e, d.of, st) !== null) return NO;
        return s.rest && rel(s.rest, d.of, st) !== null ? NO : null;
      }
      if (s.k === 'js' && (s.name === 'Array' || s.name === 'ReadonlyArray')) return rel(s.args?.[0] ?? ANY, d.of, st) === null ? null : NO;
      return NO;
    }
    case 'tuple': {
      if (s.k === 'tuple') {
        const need = d.of.length;
        if (s.of.length < need && !s.rest) return `source has ${s.of.length} element(s) but target requires ${need}`;
        if (s.of.length > need && !d.rest) return `source has ${s.of.length} element(s) but target allows only ${need}`;
        for (let i = 0; i < Math.min(need, s.of.length); i++) {
          if (rel(s.of[i], d.of[i], st) !== null) return `type of element ${i} is incompatible: '${show(s.of[i], d.of[i])}' is not assignable to '${show(d.of[i])}'`;
        }
        if (d.rest) for (const e of s.of.slice(need)) if (rel(e, d.rest, st) !== null) return NO;
        return null;
      }
      return NO;
    }
    case 'set':
      if (s.k === 'set') return rel(s.of, d.of, st) === null ? null : NO;
      if (s.k === 'js' && s.name === 'Set') return rel(s.args?.[0] ?? ANY, d.of, st) === null ? null : NO;
      return NO;
    case 'dict': return relDict(s, d, st);
    case 'fn': return relFn(s, d, st);
    case 'jsfn': return isCallable(s) ? null : NO;
    case 'instance': {
      if (s.k === 'instance') {
        if (s.sym === d.sym) {
          if (s.args && d.args) for (let i = 0; i < d.args.length; i++) if (rel(s.args[i] ?? ANY, d.args[i], st) !== null) return NO;
          return null;
        }
        if (st.eng && st.eng.isSubclass(s, d)) return null;
        return relStructural(s, d, st);
      }
      if (s.k === 'dict') return relStructural(s, d, st);
      return NO;
    }
    case 'class':
      if (s.k === 'class' && (s.sym === d.sym || (st.eng && st.eng.isSubclass({ k: 'instance', sym: s.sym, a: s.a }, { k: 'instance', sym: d.sym, a: d.a })))) return null;
      return NO;
    case 'namespace': return s.k === 'namespace' && s.sym === d.sym ? null : NO;
    case 'foreignInstance':
      if (s.k !== 'foreignInstance') return NO;
      if (s.declaration !== d.declaration) return s.bases?.().some((base) => deref(base).k === 'foreignInstance' && rel(base, d, st) === null) ? null : NO;
      return d.args?.every((arg, i) => rel(s.args?.[i] ?? UNKNOWN, arg, st) === null) === false ? NO : null;
    case 'js': return relJs(s, d, st);
  }
  return NO;
}

/** Kinds whose members come from the engine (classes, JS objects, primitives' apparent types). */
const APPARENT = new Set(['instance', 'foreignInstance', 'js', 'class', 'namespace', 'str', 'lit', 'list', 'tuple', 'set', 'int', 'float', 'num', 'bool', 'range']);

/** @param {Type} t */
function isCallable(t) {
  t = deref(t);
  if (t.k === 'fn' || t.k === 'jsfn' || t.k === 'class') return true;
  if (t.k === 'js') { const def = jsType(t.name); return !!(def?.call?.length || def?.new?.length) || t.name === 'Function'; }
  if (t.k === 'union') return t.of.every(isCallable);
  return isLoose(t);
}

/**
 * Members of an object-like type for structural comparison.
 * @param {Type} t @param {RelState} st
 * @returns {((name: string) => { type: Type, optional: boolean } | null) | null}
 */
function memberLookup(t, st) {
  if (t.k === 'dict') {
    return (name) => {
      if (t.fields?.has(name)) return { type: /** @type {Type} */ (t.fields.get(name)), optional: !!t.opt?.has(name) };
      if (t.value && !t.fields?.size && !t.decl) return { type: t.value, optional: true };
      return null;
    };
  }
  // classes, JS objects, and primitives through their apparent type (a str has `length`, ...)
  if (APPARENT.has(t.k) && st.eng) {
    const eng = st.eng;
    return (name) => {
      const m = eng.member(t, name);
      return m ? { type: m.type(), optional: false } : null;
    };
  }
  return null;
}

/** Object source against a dict (object / interface / index signature) target. @param {Type} s @param {Extract<Type, { k: 'dict' }>} d @param {RelState} st */
function relDict(s, d, st) {
  if (s.k !== 'dict' && !APPARENT.has(s.k)) return NO;
  // a primitive only fits an object type that names some of its members (`{length: int}`)
  if (s.k !== 'dict' && s.k !== 'instance' && s.k !== 'js' && s.k !== 'class' && (!d.fields?.size || d.value)) return NO;
  // an open dict from inference (spread of unknown data) may have anything
  if (s.k === 'dict' && s.open && !s.decl) {
    for (const [f, ft] of d.fields ?? []) {
      const sf = s.fields?.get(f);
      if (sf && rel(sf, ft, st) !== null) return `types of property '${f}' are incompatible: '${show(sf, ft)}' is not assignable to '${show(ft)}'`;
    }
    return null;
  }
  const look = memberLookup(s, st);
  if (!look) return null;
  for (const [f, ft] of d.fields ?? []) {
    const m = look(f);
    if (!m) {
      if (d.opt?.has(f)) continue;
      return `property '${f}' is missing in type '${show(s, d)}' but required in type '${show(d)}'`;
    }
    if (m.optional && !d.opt?.has(f)) return `property '${f}' is optional in type '${show(s, d)}' but required in type '${show(d)}'`;
    // Optional keys can be absent. When present, their values must still match.
    const mt = m.type, dt = ft;
    const r = rel(mt, dt, st);
    if (r !== null) return `types of property '${f}' are incompatible: '${show(mt, dt)}' is not assignable to '${show(dt)}'${r ? `: ${r}` : ''}`;
  }
  if (d.value && s.k === 'dict') {
    for (const [f, sf] of s.fields ?? []) {
      if (d.fields?.has(f)) continue;
      if (rel(sf, d.value, st) !== null) return `property '${f}' is incompatible with the index signature: '${show(sf, d.value)}' is not assignable to '${show(d.value)}'`;
    }
    if (s.value && rel(s.value, d.value, st) !== null) return `'${show(s.value, d.value)}' is not assignable to '${show(d.value)}'`;
  }
  return null;
}

/** Instance or object source against a class instance target: every member of the class. @param {Type} s @param {Extract<Type, { k: 'instance' }>} d @param {RelState} st */
function relStructural(s, d, st) {
  if (!st.eng) return null;
  const look = memberLookup(s, st);
  if (!look) return NO;
  for (const name of st.eng.instanceMemberNames(d)) {
    const m = look(name);
    if (!m) return `property '${name}' is missing in type '${show(s, d)}' but required in type '${show(d)}'`;
    const dm = st.eng.member(d, name);
    if (dm && rel(m.type, dm.type(), st) !== null) return `types of property '${name}' are incompatible`;
  }
  return null;
}

/** @param {Type} s @param {Extract<Type, { k: 'fn' }>} d @param {RelState} st */
function relFn(s, d, st) {
  if (!d.params) return isCallable(s) ? null : NO;
  if (s.k === 'jsfn' || s.k === 'class' || (s.k === 'js' && isCallable(s))) return null;
  if (s.k !== 'fn') return NO;
  if (s.overloads || d.overloads) {
    const sources = s.overloads ?? [s];
    const targets = d.overloads ?? [d];
    return targets.every((target) => sources.some((source) => rel(source, target, st) === null)) ? null : 'no compatible overload';
  }
  if (!s.params) return null;
  // a generic source: compare with its type parameters replaced by their bounds
  let src = s;
  if (s.tparams?.length) src = /** @type {Extract<Type, { k: 'fn' }>} */ (subst({ ...s, tparams: undefined }, new Map(s.tparams.map((p) => [p.id, p.bound ?? UNKNOWN]))));
  const sp = /** @type {import('./index.js').ParamInfo[]} */ (src.params);
  const dRest = d.params.some((p) => p.rest);
  const required = sp.filter((p) => !p.optional && !p.rest).length;
  const provided = d.params.filter((p) => !p.rest).length;
  if (required > provided && !dRest) return `target signature provides too few arguments: expected ${required}, but got ${provided}`;
  for (let i = 0; i < Math.min(sp.length, d.params.length); i++) {
    const a = sp[i].type, b = d.params[i].type;
    if (!a || !b || sp[i].rest || d.params[i].rest) continue;
    const contra = rel(b, a, st) === null;
    if (!contra && (st.strict || rel(a, b, st) !== null)) return `types of parameter '${sp[i].name}' are incompatible: '${show(b, a)}' is not assignable to '${show(a)}'`;
  }
  let dr = UNKNOWN, sr = UNKNOWN;
  try { dr = d.ret(); } catch { dr = UNKNOWN; }
  if (dr.k === 'nil' || dr.k === 'unknown') return null;
  try { sr = src.ret(); } catch { sr = UNKNOWN; }
  const r = rel(sr, dr, st);
  return r === null ? null : `return type '${show(sr, dr)}' is not assignable to '${show(dr)}'`;
}

/** Catalog type `name` extends `target` (through `e` chains)? @param {string} name @param {string} target */
function jsExtends(name, target, seen = new Set()) {
  if (name === target) return true;
  if (seen.has(name)) return false;
  seen.add(name);
  return (jsType(name)?.e ?? []).some((e) => jsExtends(e.replace(/<.*$/, ''), target, seen));
}

/** @param {Type} s @param {Extract<Type, { k: 'js' }>} d @param {RelState} st */
function relJs(s, d, st) {
  const name = d.name;
  switch (name) {
    case 'String': return s.k === 'str' || (s.k === 'lit' && s.base === 'str') || (s.k === 'js' && s.name === 'String') ? null : NO;
    case 'Number': return s.k === 'int' || s.k === 'float' || s.k === 'num' || (s.k === 'lit' && (s.base === 'int' || s.base === 'float')) || (s.k === 'js' && s.name === 'Number') ? null : NO;
    case 'Boolean': return s.k === 'bool' || (s.k === 'lit' && s.base === 'bool') || (s.k === 'js' && s.name === 'Boolean') ? null : NO;
    case 'Function': return isCallable(s) ? null : NO;
    case 'Object': return s.k === 'nil' ? NO : null;
    case 'Array': case 'ReadonlyArray':
      if (s.k === 'list') return rel(s.of, d.args?.[0] ?? ANY, st) === null ? null : NO;
      if (s.k === 'tuple') return null;
      break;
    case 'Set': if (s.k === 'set') return rel(s.of, d.args?.[0] ?? ANY, st) === null ? null : NO; break;
    case 'Iterable': case 'IterableIterator': case 'Iterator': case 'Generator': case 'AsyncIterable':
      if (['list', 'set', 'tuple', 'str', 'range', 'dict'].includes(s.k) || (s.k === 'lit' && s.base === 'str')) return null;
      break;
    case 'Promise': case 'PromiseLike':
      if (s.k === 'js' && (s.name === 'Promise' || s.name === 'PromiseLike')) return rel(s.args?.[0] ?? ANY, d.args?.[0] ?? ANY, st) === null ? null : NO;
      break;
  }
  if (s.k === 'js') {
    if (s.name === name || jsExtends(s.name, name)) {
      if (s.name === name && s.args && d.args) for (let i = 0; i < d.args.length; i++) if (rel(s.args[i] ?? ANY, d.args[i], st) !== null) return NO;
      return null;
    }
    // structural: every required member of the target exists on the source
    const have = jsMembers(s.name);
    for (const [m, { m: info }] of jsMembers(name)) if (!info.o && !have.has(m)) return `property '${m}' is missing in type '${show(s)}'`;
    return null;
  }
  if (s.k === 'dict' || s.k === 'instance') {
    const look = memberLookup(s, st);
    if (!look) return null;
    if (s.k === 'dict' && s.open && !s.decl) return null;
    for (const [m, { m: info }] of jsMembers(name)) if (!info.o && !look(m)) return `property '${m}' is missing in type '${show(s, d)}' but required in type '${show(d)}'`;
    return null;
  }
  if (s.k === 'fn' || s.k === 'jsfn' || s.k === 'class') return null;
  return NO;
}

// ------------------------------------------------------------------ type argument inference

/**
 * Collect candidate types for the type parameters `ids` by matching `param` against `arg`.
 * @param {Type} param @param {Type} arg @param {Set<object>} ids @param {Map<object, Type[]>} out
 */
export function inferArgs(param, arg, ids, out, depth = 0) {
  if (!param || !arg || depth > 12) return;
  const p = deref(param), a = deref(arg);
  if (a.k === 'unknown' || a.k === 'never') return;
  const go = (/** @type {Type} */ x, /** @type {Type} */ y) => inferArgs(x, y, ids, out, depth + 1);
  if (p.k === 'tparam' && ids.has(p.id)) {
    const list = out.get(p.id) ?? [];
    list.push(a);
    out.set(p.id, list);
    return;
  }
  switch (p.k) {
    case 'list':
      if (a.k === 'list' || a.k === 'set') go(p.of, a.of);
      else if (a.k === 'tuple') { for (const e of a.of) go(p.of, e); if (a.rest) go(p.of, a.rest); }
      else if (a.k === 'js' && a.name === 'Array' && a.args?.[0]) go(p.of, a.args[0]);
      else if (a.k === 'range') go(p.of, INT);
      return;
    case 'set': if (a.k === 'set' || a.k === 'list') go(p.of, a.of); return;
    case 'tuple':
      if (a.k === 'tuple') a.of.forEach((e, i) => { if (p.of[i]) go(p.of[i], e); else if (p.rest) go(p.rest, e); });
      else if (a.k === 'list') for (const e of p.of) go(e, a.of);
      return;
    case 'dict':
      if (a.k === 'dict') {
        for (const [f, ft] of p.fields ?? []) { const af = a.fields?.get(f); if (af) go(ft, af); }
        if (p.value) {
          if (a.value) go(p.value, a.value);
          for (const [f, af] of a.fields ?? []) if (!p.fields?.has(f)) go(p.value, af);
        }
      }
      return;
    case 'fn':
      if (a.k === 'fn') {
        if (p.params && a.params) p.params.forEach((pp, i) => { const ap = a.params?.[i]; if (pp.type && ap?.type) go(pp.type, ap.type); });
        let pr = UNKNOWN, ar = UNKNOWN;
        try { pr = p.ret(); ar = a.ret(); } catch { return; }
        go(pr, ar);
      }
      return;
    case 'instance':
      if (a.k === 'instance' && a.sym === p.sym && p.args && a.args) p.args.forEach((x, i) => { if (a.args?.[i]) go(x, a.args[i]); });
      return;
    case 'foreignInstance':
      if (a.k === 'foreignInstance' && a.declaration === p.declaration) p.args?.forEach((x, i) => { if (a.args?.[i]) go(x, a.args[i]); });
      return;
    case 'js':
      if (a.k === 'js' && a.name === p.name && p.args && a.args) p.args.forEach((x, i) => { if (a.args?.[i]) go(x, a.args[i]); });
      return;
    case 'union': {
      // `T | nil` against `int | nil` binds T to int
      const vars = p.of.filter((m) => m.k === 'tparam' && ids.has(m.id));
      const fixed = p.of.filter((m) => !(m.k === 'tparam' && ids.has(m.id)));
      if (vars.length === 1) {
        const rest = parts(a).filter((m) => !fixed.some((f) => assignable(m, f)));
        if (rest.length) go(vars[0], union(...rest));
        for (const f of fixed) if (mentionsTparam(f, ids)) go(f, a);
      } else for (const m of p.of) go(m, a);
      return;
    }
  }
}

/**
 * Solve inferred candidates into a substitution. Literals widen unless the bound needs them.
 * @param {Array<Extract<Type, { k: 'tparam' }>>} tparams @param {Map<object, Type[]>} found @param {Infer | null} [eng]
 * @returns {Map<object, Type>}
 */
export function solveArgs(tparams, found, eng = null) {
  /** @type {Map<object, Type>} */
  const map = new Map();
  for (const tp of tparams) {
    const cands = found.get(tp.id);
    if (!cands || !cands.length) { map.set(tp.id, tp.def ?? (tp.bound && !mentionsTparam(tp.bound) ? tp.bound : UNKNOWN)); continue; }
    const u = union(...cands);
    const w = widen(u);
    const chosen = tp.bound && w !== u && !assignable(w, tp.bound, eng) ? u : w;
    // an argument that breaks the constraint: check the arguments against the constraint itself
    map.set(tp.id, tp.bound && !mentionsTparam(tp.bound) && !assignable(chosen, tp.bound, eng) ? tp.bound : chosen);
  }
  return map;
}

// ------------------------------------------------------------------ narrowing

/**
 * The part of `t` that is also a `target` (`x is T`, `x == nil`, a discriminant).
 * @param {Type} t @param {Type} target @param {Infer | null} eng @returns {Type}
 */
export function narrowTo(t, target, eng) {
  t = deref(t);
  if (isLoose(t) || t.k === 'top') return target;
  /** @type {Type[]} */
  const out = [];
  for (const m of parts(t)) {
    if (assignable(m, target, eng)) out.push(m);
    else if (assignable(target, m, eng)) out.push(target);
    else if (m.k === 'tparam') out.push(intersect(m, target));
  }
  return union(...out);
}

/** `t` without the parts that are a `target`. @param {Type} t @param {Type} target @param {Infer | null} eng @returns {Type} */
export function narrowExclude(t, target, eng) {
  t = deref(t);
  if (isLoose(t)) return t;
  return union(...parts(t).filter((m) => !assignable(m, target, eng)));
}

/**
 * `x is <name>` for a builtin type name (`int`, `str`, `list`, ...). Returns null when `name` is
 * not one.
 * @param {Type} t @param {string} name @param {boolean} negate @returns {Type | null}
 */
export function narrowIs(t, name, negate) {
  /** @type {(m: Type) => Type | null} */
  let test;
  switch (name) {
    case 'int': case 'float':
      test = (m) => (m.k === name || (m.k === 'lit' && m.base === name) ? m : m.k === 'num' ? { k: name } : null); break;
    case 'num': test = (m) => (['int', 'float', 'num'].includes(m.k) || (m.k === 'lit' && (m.base === 'int' || m.base === 'float')) ? m : null); break;
    case 'str': case 'bool': case 'bigint': test = (m) => (m.k === name || (m.k === 'lit' && m.base === name) ? m : null); break;
    case 'nil': test = (m) => (m.k === 'nil' ? m : null); break;
    case 'list': test = (m) => (m.k === 'list' || m.k === 'tuple' ? m : null); break;
    case 'dict': test = (m) => (m.k === 'dict' ? m : null); break;
    case 'set': test = (m) => (m.k === 'set' ? m : null); break;
    case 'fn': test = (m) => (m.k === 'fn' || m.k === 'jsfn' || m.k === 'class' ? m : null); break;
    default: return null;
  }
  t = deref(t);
  if (isLoose(t) || t.k === 'top') {
    if (negate) return t;
    /** @type {Record<string, Type>} */
    const loose = { int: INT, float: { k: 'float' }, num: { k: 'num' }, str: { k: 'str' }, bool: { k: 'bool' }, bigint: { k: 'bigint' }, nil: NIL, list: { k: 'list', of: UNKNOWN }, dict: { k: 'dict', fields: null, value: UNKNOWN, open: true }, set: { k: 'set', of: UNKNOWN }, fn: { k: 'fn', params: null, ret: () => UNKNOWN } };
    return loose[name] ?? UNKNOWN;
  }
  /** @type {Type[]} */
  const out = [];
  for (const m of parts(t)) {
    const hit = m.k === 'tparam' ? (m.bound ? test(deref(m.bound)) && m : null) : test(m);
    if (negate) { if (!hit || (hit !== m && m.k === 'num')) out.push(hit && m.k === 'num' ? { k: name === 'int' ? 'float' : 'int' } : m); }
    else if (hit) out.push(hit);
  }
  return out.length ? union(...out) : NEVER;
}

export { ANY, NEVER };
