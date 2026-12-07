// The type representation of the Krasl type system: constructors, normalisation (unions,
// intersections, literal widening), substitution of type parameters, and display.
//
// Types are plain objects tagged by `k`. Two of them mean "anything": `any` (written by the user,
// and every foreign value) and `unknown` (inference gave up). Both are assignable to and from
// every type, so checks only fire on what is certain. The `unknown` the user writes is `top`: it
// accepts anything but must be narrowed before use, like TypeScript's `unknown`.
/** @typedef {import('./index.js').Type} Type */
/** @typedef {import('./index.js').ParamInfo} ParamInfo */

/** @type {Type} */ export const ANY = { k: 'any' };
/** @type {Type} */ export const UNKNOWN = { k: 'unknown' };
/** @type {Type} */ export const TOP = { k: 'top' };
/** @type {Type} */ export const NEVER = { k: 'never' };
/** @type {Type} */ export const INT = { k: 'int' };
/** @type {Type} */ export const FLOAT = { k: 'float' };
/** @type {Type} */ export const NUM = { k: 'num' };
/** @type {Type} */ export const STR = { k: 'str' };
/** @type {Type} */ export const BOOL = { k: 'bool' };
/** @type {Type} */ export const NIL = { k: 'nil' };
/** @type {Type} */ export const BIGINT = { k: 'bigint' };
/** @type {Type} */ export const RANGE = { k: 'range' };

/** @param {Type} of @returns {Type} */
export const list = (of) => ({ k: 'list', of });
/** @param {Type} of @returns {Type} */
export const setOf = (of) => ({ k: 'set', of });
/** An open string-keyed dict (`dict[str, V]` from inference). @param {Type} [value] @returns {Type} */
export const dictOf = (value = UNKNOWN) => ({ k: 'dict', fields: null, value, open: true });
/** @param {string | number | boolean} v @returns {Type} */
export function lit(v) {
  const base = typeof v === 'string' ? 'str' : typeof v === 'boolean' ? 'bool' : Number.isInteger(v) ? 'int' : 'float';
  return { k: 'lit', base, v };
}

/**
 * Follow a lazy reference (recursive aliases and interfaces resolve to `ref`s that expand on demand).
 * @param {Type} t
 * @returns {Type}
 */
export function deref(t) {
  let cur = t;
  for (let n = 0; cur && cur.k === 'ref' && n < 50; n++) cur = cur.get();
  return cur && cur.k === 'ref' ? UNKNOWN : cur;
}

/** @param {Type} t */
export function isNumeric(t) {
  t = deref(t);
  return t.k === 'int' || t.k === 'float' || t.k === 'num' || (t.k === 'lit' && (t.base === 'int' || t.base === 'float'));
}

/** A type that says nothing (`any`, `unknown`, foreign values, modules). @param {Type} t */
export function isLoose(t) {
  t = deref(t);
  return t.k === 'any' || t.k === 'unknown' || t.k === 'foreign' || t.k === 'module';
}

/** No `any` / `unknown` / foreign part: safe to base a diagnostic on. @param {Type} t @returns {boolean} */
export function isCertain(t) {
  t = deref(t);
  if (isLoose(t)) return false;
  if (t.k === 'union' || t.k === 'inter') return t.of.every(isCertain);
  return true;
}

/** Literal types widen to their base type (`"a"` -> `str`, `1` -> `int`). @param {Type} t @returns {Type} */
export function widen(t) {
  if (!t) return UNKNOWN;
  if (t.k === 'lit') return { k: t.base };
  if (t.k === 'union') {
    const parts = t.of.map(widen);
    return parts.some((p, i) => p !== t.of[i]) ? union(...parts) : t;
  }
  return t;
}

/**
 * Widen literals everywhere except where `target` expects literals (for messages: a value
 * `{x: 1}` checked against `{x: str}` reads as `{x: int}`).
 * @param {Type} t0 @param {Type} [target0] @returns {Type}
 */
export function widenFor(t0, target0, depth = 0) {
  const t = deref(t0);
  if (depth > 6) return widen(t);
  const tparts = target0 ? parts(target0).map(deref) : [];
  if (tparts.some((p) => p.k === 'lit')) return t;
  if (t.k === 'dict' && t.fields) {
    const want = (/** @type {string} */ f) => {
      const ws = tparts.map((p) => (p.k === 'dict' ? p.fields?.get(f) ?? p.value : undefined)).filter((x) => !!x);
      return ws.length ? union(.../** @type {Type[]} */ (ws)) : undefined;
    };
    return { ...t, fields: new Map([...t.fields].map(([f, v]) => [f, widenFor(v, want(f), depth + 1)])) };
  }
  if (t.k === 'list') { const l = tparts.find((p) => p.k === 'list'); return { ...t, of: widenFor(t.of, l && l.k === 'list' ? l.of : undefined, depth + 1) }; }
  if (t.k === 'tuple') { const tup = tparts.find((p) => p.k === 'tuple'); return { ...t, of: t.of.map((x, i) => widenFor(x, tup && tup.k === 'tuple' ? tup.of[i] : undefined, depth + 1)) }; }
  if (t.k === 'union') return union(...t.of.map((x) => widenFor(x, target0, depth + 1)));
  return widen(t);
}

/** The members of a union (or the type itself). @param {Type} t @returns {Type[]} */
export function parts(t) {
  t = deref(t);
  return t.k === 'union' ? t.of : t.k === 'never' ? [] : [t];
}

/** @param {Type} t @returns {string} */
function key(t) {
  switch (t.k) {
    case 'lit': return `lit:${t.base}:${String(t.v)}`;
    case 'tparam': return `tp:${t.name}:${idOf(t.id)}`;
    case 'instance': case 'class': return `${t.k}:${idOf(t.sym)}:${(t.args ?? []).map(key).join(',')}`;
    case 'namespace': return `namespace:${idOf(t.sym)}`;
    case 'dict': return t.alias?.name === 'JSX.Element' ? `jsx:${showExpanded(t)}` : `dict:${show(t)}`;
    case 'foreignInstance': return `foreign:${idOf(t.declaration)}:${(t.args ?? []).map(key).join(',')}`;
    case 'any': return t.name ? `any:${t.name}` : 'any';
    case 'int': case 'float': case 'num': case 'str': case 'bool': case 'nil': case 'bigint': case 'range':
    case 'unknown': case 'top': case 'never':
      return t.k;
    default: return `${t.k}:${show(t)}`;
  }
}

const ids = new WeakMap();
let nextId = 1;
/** A stable number for an object (symbols, type parameter identities). @param {object} o */
export function idOf(o) {
  if (!o || typeof o !== 'object') return 0;
  let id = ids.get(o);
  if (!id) { id = nextId++; ids.set(o, id); }
  return id;
}

/**
 * Normalised union: flattened, deduplicated, literals absorbed by their base type, `int | float`
 * merged into `num`, `never` dropped.
 * @param {...Type} types
 * @returns {Type}
 */
export function union(...types) {
  /** @type {Type[]} */
  const flat = [];
  for (const t0 of types) {
    if (!t0) continue;
    const t = t0.k === 'ref' ? t0 : t0;
    if (t.k === 'union') flat.push(...t.of); else if (t.k !== 'never') flat.push(t);
  }
  if (flat.some((t) => t.k === 'any' && !t.name)) return ANY;
  if (flat.some((t) => t.k === 'top')) return TOP;
  /** @type {Type[]} */
  let out = [];
  const seen = new Set();
  for (const t of flat) {
    const k = key(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  // a base type absorbs its literals; `true | false` is `bool`
  const has = (/** @type {string} */ k) => out.some((t) => t.k === k);
  if (has('num')) out = out.filter((t) => !(t.k === 'int' || t.k === 'float' || (t.k === 'lit' && (t.base === 'int' || t.base === 'float'))));
  out = out.filter((t) => !(t.k === 'lit' && has(t.base)));
  if (out.some((t) => t.k === 'lit' && t.v === true) && out.some((t) => t.k === 'lit' && t.v === false)) {
    out = out.filter((t) => !(t.k === 'lit' && t.base === 'bool'));
    out.push(BOOL);
  }
  if (has('int') && has('float')) {
    out = out.filter((t) => t.k !== 'int' && t.k !== 'float' && !(t.k === 'lit' && (t.base === 'int' || t.base === 'float')));
    out.unshift(NUM);
  }
  // inference that gave up on one branch gives up on the union (keeps checks conservative)
  if (out.some((t) => t.k === 'unknown')) return UNKNOWN;
  if (out.length === 0) return NEVER;
  if (out.length === 1) return out[0];
  if (out.length > 24) return UNKNOWN;
  return { k: 'union', of: out };
}

/**
 * Intersection. Object types merge into one object type; primitives that differ give `never`.
 * @param {...Type} types
 * @returns {Type}
 */
export function intersect(...types) {
  /** @type {Type[]} */
  const flat = [];
  for (const t0 of types) {
    const t = deref(t0);
    if (t.k === 'inter') flat.push(...t.of); else flat.push(t);
  }
  if (flat.some((t) => t.k === 'never')) return NEVER;
  const rest = flat.filter((t) => t.k !== 'any' && t.k !== 'unknown' && t.k !== 'top');
  if (rest.length === 0) return flat[0] ?? UNKNOWN;
  if (rest.length === 1) return rest[0];
  // distribute over unions: (A | B) & C = (A & C) | (B & C)
  const u = rest.findIndex((t) => t.k === 'union');
  if (u >= 0) {
    const others = rest.filter((_, i) => i !== u);
    const un = /** @type {Extract<Type, { k: 'union' }>} */ (rest[u]);
    return union(...un.of.map((m) => intersect(m, ...others)));
  }
  if (rest.every((t) => t.k === 'dict')) {
    /** @type {Map<string, Type>} */
    const fields = new Map();
    const opt = new Set(), ro = new Set();
    let value, open = false;
    for (const t of /** @type {Array<Extract<Type, { k: 'dict' }>>} */ (rest)) {
      for (const [f, ft] of t.fields ?? []) {
        fields.set(f, fields.has(f) ? intersect(/** @type {Type} */ (fields.get(f)), ft) : ft);
        if (!t.opt?.has(f)) opt.delete(f); else if (!fields.has(f) || opt.has(f)) opt.add(f);
        if (t.ro?.has(f)) ro.add(f);
      }
      if (t.value) value = value ? intersect(value, t.value) : t.value;
      if (t.open) open = true;
    }
    for (const t of /** @type {Array<Extract<Type, { k: 'dict' }>>} */ (rest)) for (const f of t.opt ?? []) if (!rest.some((r) => r.k === 'dict' && r.fields?.has(f) && !r.opt?.has(f))) opt.add(f);
    return { k: 'dict', fields, value, open: open || undefined, opt: opt.size ? opt : undefined, ro: ro.size ? ro : undefined, decl: rest.some((t) => t.k === 'dict' && t.decl) || undefined };
  }
  const prims = rest.filter((t) => ['int', 'float', 'num', 'str', 'bool', 'nil', 'bigint', 'lit'].includes(t.k));
  if (prims.length > 1) {
    const [a, ...others] = prims;
    // int & num = int; "a" & str = "a"; str & int = never
    let cur = a;
    for (const b of others) {
      if (cur.k === b.k && cur.k !== 'lit') continue;
      if (b.k === 'num' && (cur.k === 'int' || cur.k === 'float')) continue;
      if (cur.k === 'num' && (b.k === 'int' || b.k === 'float')) { cur = b; continue; }
      if (cur.k === 'lit' && (b.k === cur.base || (b.k === 'num' && cur.base !== 'str' && cur.base !== 'bool'))) continue;
      if (b.k === 'lit' && (cur.k === b.base || (cur.k === 'num' && b.base !== 'str' && b.base !== 'bool'))) { cur = b; continue; }
      if (cur.k === 'lit' && b.k === 'lit' && cur.base === b.base && cur.v === b.v) continue;
      return NEVER;
    }
    const nonPrims = rest.filter((t) => !prims.includes(t));
    return nonPrims.length ? { k: 'inter', of: [cur, ...nonPrims] } : cur;
  }
  return { k: 'inter', of: rest };
}

/** Remove `nil` from a type (`x ?? y`, after a nil check). @param {Type} t @returns {Type} */
export function nonNil(t) {
  t = deref(t);
  if (t.k === 'union') return union(...t.of.filter((x) => x.k !== 'nil'));
  return t.k === 'nil' ? NEVER : t;
}

/** @param {Type} t */
export function hasNil(t) {
  t = deref(t);
  return t.k === 'nil' || (t.k === 'union' && t.of.some((x) => x.k === 'nil'));
}

// ------------------------------------------------------------------ type parameters

/**
 * Replace type parameters by the types in `map` (keyed by the parameter's identity).
 * @param {Type} t
 * @param {Map<object, Type>} map
 * @param {number} [depth]
 * @returns {Type}
 */
export function subst(t, map, depth = 0) {
  if (!t || map.size === 0 || depth > 30) return t;
  const s = (/** @type {Type} */ x) => subst(x, map, depth + 1);
  switch (t.k) {
    case 'tparam': return map.has(t.id) ? /** @type {Type} */ (map.get(t.id)) : t;
    case 'list': return { ...t, of: s(t.of) };
    case 'set': return { ...t, of: s(t.of) };
    case 'tuple': return { ...t, of: t.of.map(s), rest: t.rest ? s(t.rest) : undefined };
    case 'dict': {
      const fields = t.fields ? new Map([...t.fields].map(([k, v]) => [k, s(v)])) : null;
      return { ...t, fields, value: t.value ? s(t.value) : undefined, key: t.key ? s(t.key) : undefined, alias: t.alias ? { ...t.alias, args: t.alias.args?.map(s) } : undefined };
    }
    case 'fn': {
      // the function's own type parameters are not substituted
      const own = new Set((t.tparams ?? []).map((p) => p.id));
      const m = own.size ? new Map([...map].filter(([k]) => !own.has(k))) : map;
      const orig = t.ret;
      return {
        ...t,
        params: t.params ? t.params.map((p) => (p.type ? { ...p, type: subst(p.type, m, depth + 1) } : p)) : null,
        ret: () => subst(orig(), m, depth + 1),
        tparams: t.tparams?.map((p) => ({ ...p, bound: p.bound ? subst(p.bound, m, depth + 1) : undefined, def: p.def ? subst(p.def, m, depth + 1) : undefined })),
        overloads: t.overloads?.map((f) => /** @type {typeof f} */ (subst(f, m, depth + 1))),
      };
    }
    case 'instance': case 'class': return t.args ? { ...t, args: t.args.map(s) } : t;
    case 'foreignInstance':
      if (!t.args?.length) return t;
      return { ...t, args: t.args.map(s), fields: () => new Map([...t.fields()].map(([name, type]) => [name, s(type)])), bases: t.bases ? () => (t.bases?.() ?? []).map(s) : undefined };
    case 'js': return t.args ? { ...t, args: t.args.map(s) } : t;
    case 'union': return union(...t.of.map(s));
    case 'inter': return intersect(...t.of.map(s));
    case 'deferred': return t.eval(map);
    case 'ref': return t.subst ? t.subst(map) : t;
    default: return t;
  }
}

/** Does `t` mention one of the type parameters in `ids`? @param {Type} t @param {Set<object>} [ids] @returns {boolean} */
export function mentionsTparam(t, ids, depth = 0) {
  if (!t || depth > 12) return false;
  const m = (/** @type {Type} */ x) => mentionsTparam(x, ids, depth + 1);
  switch (t.k) {
    case 'tparam': return !ids || ids.has(t.id);
    case 'list': case 'set': return m(t.of);
    case 'tuple': return t.of.some(m) || (!!t.rest && m(t.rest));
    case 'dict': return [...(t.fields?.values() ?? [])].some(m) || (!!t.value && m(t.value));
    case 'fn': {
      if (t.params?.some((p) => p.type && m(p.type))) return true;
      try { return m(t.ret()); } catch { return false; }
    }
    case 'instance': case 'foreignInstance': case 'class': case 'js': return !!t.args?.some(m);
    case 'union': case 'inter': return t.of.some(m);
    case 'deferred': return true;
    default: return false;
  }
}

// ------------------------------------------------------------------ display

const IDENT = /^[A-Za-z_$][\w$]*$/;

/** @param {Type} t @param {number} [depth] @returns {string} */
export function show(t, depth = 0) {
  return formatType(t, depth, null);
}

/** @param {Type} t @param {number} depth @param {Set<Type> | null} expanded @returns {string} */
function formatType(t, depth, expanded) {
  if (!t) return 'unknown';
  if (expanded) {
    if (expanded.has(t) || depth > 5) return t.alias?.name ?? (t.k === 'ref' ? t.name : '…');
    expanded.add(t);
    try { return formatTypeBody(t, depth, expanded); }
    finally { expanded.delete(t); }
  }
  return formatTypeBody(t, depth, null);
}

/** @param {Type} t @param {number} depth @param {Set<Type> | null} expanded @returns {string} */
function formatTypeBody(t, depth, expanded) {
  const show = (type, nextDepth) => formatType(type, nextDepth, expanded);
  if (t.alias && !expanded) return t.alias.args?.length && depth < 3 ? `${t.alias.name}[${t.alias.args.map((a) => show(a, depth + 1)).join(', ')}]` : t.alias.name;
  switch (t.k) {
    case 'any': return t.name ?? 'any';
    case 'unknown': case 'top': return 'unknown';
    case 'lit': return typeof t.v === 'string' ? JSON.stringify(t.v) : String(t.v);
    case 'list': {
      const inner = t.of.k === 'unknown' ? '' : show(t.of, depth + 1);
      return `${t.ro ? 'readonly ' : ''}${inner ? `list[${inner}]` : 'list'}`;
    }
    case 'set': return t.of.k === 'unknown' ? 'set' : `set[${show(t.of, depth + 1)}]`;
    case 'tuple': {
      const els = t.of.map((x, i) => `${t.names?.[i] ? t.names[i] + ': ' : ''}${show(x, depth + 1)}`);
      if (t.rest) els.push(`...${show({ k: 'list', of: t.rest }, depth + 1)}`);
      return `${t.ro ? 'readonly ' : ''}[${els.join(', ')}]`;
    }
    case 'dict': {
      const val = t.value && t.value.k !== 'unknown' ? show(t.value, depth + 1) : '';
      const keyT = t.key && t.key.k !== 'str' ? show(t.key, depth + 1) : 'str';
      if (!t.fields || t.fields.size === 0) return val ? `dict[${keyT}, ${val}]` : t.decl && !t.open ? '{}' : 'dict';
      if (depth > (expanded ? 4 : 2)) return '{…}';
      const entries = [...t.fields].slice(0, 8).map(([k, v]) => {
        const name = IDENT.test(k) ? k : JSON.stringify(k);
        return `${t.ro?.has(k) ? 'readonly ' : ''}${name}${t.opt?.has(k) ? '?' : ''}: ${show(v, depth + 1)}`;
      });
      if (t.fields.size > 8) entries.push('…');
      if (val) entries.push(`[key: ${keyT}]: ${val}`);
      return `{${entries.join(', ')}}`;
    }
    case 'fn': {
      if (depth > (expanded ? 4 : 2)) return 'fn';
      if (t.overloads?.length) return t.overloads.map((f) => show(f, depth)).join(' & ');
      if (!t.params) return 'fn';
      const tps = t.tparams?.length ? `[${t.tparams.map((p) => p.name).join(', ')}]` : '';
      const ps = t.params.map((p) => {
        if (!p.type) return p.label;
        const type = p.rest && p.type.k === 'list' ? p.type.of : p.type;
        return `${p.rest ? '...' : ''}${p.pattern ?? p.name}${p.optional && !p.rest ? '?' : ''}: ${show(type, depth + 1)}`;
      }).join(', ');
      let ret = UNKNOWN;
      try { ret = t.ret(); } catch { ret = UNKNOWN; }
      return `fn${tps}(${ps})${ret.k !== 'unknown' ? ` -> ${show(ret, depth + 1)}` : ''}`;
    }
    case 'class': return `class ${t.sym.name}`;
    case 'namespace': return `${t.sym.kind} ${t.sym.name}`;
    case 'instance': return t.args?.length && depth < 3 ? `${t.sym.name}[${t.args.map((a) => show(a, depth + 1)).join(', ')}]` : t.sym.name;
    case 'tparam': return t.name;
    case 'js': return showJs(t, depth, show);
    case 'jsfn': return t.ctor ? `typeof ${t.name}` : `fn${(t.sigs[0] ?? '()').replace(/\s+/g, ' ').slice(0, 120)}`;
    case 'module': return t.lang === 'krasl' ? `module "${t.spec}"` : `${t.lang} module "${t.spec}"`;
    case 'foreign': return `${t.lang} value`;
    case 'foreignInstance':
      if (expanded) return show({ k: 'dict', fields: t.fields(), decl: true }, depth);
      return t.args?.length ? `${t.name}[${t.args.map((a) => show(a, depth + 1)).join(', ')}]` : t.name;
    case 'union': {
      const ps = t.of.filter((x) => x.k !== 'unknown');
      if (!ps.length) return 'unknown';
      // `T | nil` reads as `T?`
      const nn = ps.filter((x) => x.k !== 'nil');
      if (nn.length === 1 && ps.length === 2 && !(nn[0].k === 'union' || nn[0].k === 'fn' || nn[0].k === 'inter')) return `${show(nn[0], depth + 1)}?`;
      const labels = ps.map((x) => (x.k === 'fn' || x.k === 'inter' ? `(${show(x, depth + 1)})` : show(x, depth + 1)));
      return [...new Set(labels)].join(' | ');
    }
    case 'inter': return t.of.map((x) => (x.k === 'union' || x.k === 'fn' ? `(${show(x, depth + 1)})` : show(x, depth + 1))).join(' & ');
    case 'ref': return t.name;
    case 'deferred': return t.text;
    default: return t.k;
  }
}

/** `show` without the alias name at the top, or throughout a type for editor hovers. @param {Type} t @param {boolean} [deep] */
export function showExpanded(t, deep = false) {
  if (deep) return formatType(t, 0, new Set());
  return t && t.alias ? show({ ...t, alias: undefined }) : show(t);
}

/** @param {Extract<Type, { k: 'js' }>} t @param {number} depth @param {(t: Type, depth: number) => string} show */
function showJs(t, depth, show) {
  const isCtor = /Constructor$/.test(t.name) || /\$Type$/.test(t.name);
  const base = t.name.replace(/\$(Type|Namespace)$/, '');
  if (isCtor) return `typeof ${base.replace(/Constructor$/, '')}`;
  return t.args && t.args.length && depth < 3 ? `${base}[${t.args.map((a) => show(a, depth + 1)).join(', ')}]` : base;
}
