import type { Backend, BackendFactory, Block, ForeignReference, ImportNames, Keywords, ReadyHook } from './backend.js';
// Krasl runtime core: shared by Node and browser hosts.
// Compiled Krasl modules import this as `__k`.
import { FOREIGN, KraslForeignError, jsRef, jsDeref, setOwn } from './shared.js';

interface Host {
    name: string,
    writeOut: (s: string) => void,
    writeErr: (s: string) => void,
    args: string[],
    env: Record<string, string | undefined>,
    readLine: (() => string | null) | null,
    readFile: ((path: string) => string) | null,
    writeFile: ((path: string, data: string | Uint8Array) => void) | null,
    atExit: (fn: () => void) => void,
    fileOf: (url: string) => string,
    cwd?: string;
    cwdUrl?: string;
    inlineFiles?: boolean;
    exit?: (code: number) => void;
}

export { FOREIGN, KraslForeignError };
export const LUA_FN = Symbol.for('krasl.luafn');
type TypedArray = ArrayBufferView & ArrayLike<number | bigint> & { subarray(start: number, end: number): ArrayLike<number | bigint> };
const isTypedArray = (value: unknown): value is TypedArray => ArrayBuffer.isView(value) && !(value instanceof DataView);

const INSPECT = Symbol.for('nodejs.util.inspect.custom');

// ------------------------------------------------------------------ host & backends
const factories: Partial<Record<string, BackendFactory>> = Object.create(null);
const backends: Partial<Record<string, Backend>> = Object.create(null);
const readyHooks: Partial<Record<string, ReadyHook>> = Object.create(null);
/** The embedding environment (Node, browser, worker). `setHost()` replaces any of these fields. */
export const host: Host = {
  name: 'generic',
  writeOut: (s) => { if (typeof console !== 'undefined') console.log(s.replace(/\n$/, '')); },
  writeErr: (s) => { if (typeof console !== 'undefined') console.error(s.replace(/\n$/, '')); },
  args: [],
  env: {},
  readLine: null,
  readFile: null,
  writeFile: null,
  atExit: () => {},
  fileOf: (url) => url,
};

export function setHost(h: Partial<Host>) { Object.assign(host, h); }
export function registerBackend(lang: string, factory: BackendFactory, ready?: ReadyHook) { factories[lang] = factory; if (ready) readyHooks[lang] = ready; }
export function backend(lang: string): Backend {
  let b = backends[lang];
  if (b) return b;
  const f = factories[lang];
  if (!f) throw new Error(`krasl: ${langName(lang)} is not available in this environment`);
  b = backends[lang] = f(runtimeApi);
  return b;
}
export function hasBackend(lang: string) { return !!backends[lang]; }
export async function ready(langs: readonly string[], mod?: ModuleCtx) {
  for (const lang of langs) await readyHooks[lang]?.(runtimeApi, mod);
}
const LANGUAGE_NAMES: Partial<Record<string, string>> = { py: 'Python', r: 'R', lua: 'Lua', js: 'JavaScript', ts: 'TypeScript' };
export function langName(l: string) { return LANGUAGE_NAMES[l] || l; }

export function writeOut(s: string, fd = 1) { (fd === 2 ? host.writeErr : host.writeOut)(s); }

// ------------------------------------------------------------------ modules
let nextModId = 1;
class ModuleCtx {
  id: number;
  url: string;
  file: string;
  blocks: Block[];
  uses: [string, string][];
  files: Record<string, string> | null;

  constructor(url: string, blocks: Block[], uses?: [string, string][], files?: Record<string, string>) {
    this.id = nextModId++;
    this.url = url;
    this.file = host.fileOf(url);
    this.blocks = blocks;
    this.uses = uses || [];
    this.files = files || null; // source text of foreign files embedded by a bundler plugin
  }
  // source text for a relative foreign file spec, when it is embedded or the host fetches sources itself
  source(spec: string) {
    if (this.files && this.files[spec] != null) return this.files[spec];
    if (host.inlineFiles && /^\.{1,2}\//.test(spec) && host.readFile) {
      try { return host.readFile(new URL(spec, this.url).href); } catch { return null; }
    }
    return null;
  }
  // execute foreign block i with input values
  x(i: number, vals: unknown[]) {
    const b = this.blocks[i];
    const be = b.be || (b.be = backend(b.l));
    return be.exec(this, i, vals);
  }
  use(lang: string, spec: string, alias: string | null, names: ImportNames | null) {
    const be = backend(lang);
    const r = be.use(this, spec, alias, names ? names.map(([n, a]) => [n, a]) : null);
    return r;
  }
}
export function module(url: string, blocks: Block[], uses?: [string, string][], files?: Record<string, string>) { return new ModuleCtx(url, blocks, uses, files); }
let anonMod: ModuleCtx | null = null;
function anon() { return anonMod || (anonMod = new ModuleCtx(host.cwdUrl || 'krasl:repl', [])); }
export { ModuleCtx };

// ------------------------------------------------------------------ type helpers
type Properties = Record<PropertyKey, unknown>;
const isObj = (v: unknown): v is Properties => v !== null && (typeof v === 'object' || typeof v === 'function');
export const foreignOf = (v: unknown): ForeignReference | undefined => isObj(v) ? v[FOREIGN] as ForeignReference | undefined : undefined;
const isPlain = (v: unknown): v is Record<string, unknown> => { if (v === null || typeof v !== 'object') return false; const p = Object.getPrototypeOf(v); return p === Object.prototype || p === null; };

// ------------------------------------------------------------------ ranges
export class KRange {
  start: number;
  end: number;
  inclusive: boolean;
  stepBy: number;

  constructor(start: number, end: number, inclusive = false, step = 1) {
    if (step === 0) throw new RangeError('range step cannot be zero');
    this.start = start; this.end = end; this.inclusive = inclusive; this.stepBy = step;
  }
  *[Symbol.iterator]() {
    const { start, end, stepBy: s } = this;
    if (s > 0) { for (let i = start; this.inclusive ? i <= end : i < end; i += s) yield i; }
    else { for (let i = start; this.inclusive ? i >= end : i > end; i += s) yield i; }
  }
  step(n: number) { return new KRange(this.start, this.end, this.inclusive, n); }
  get length() {
    const span = (this.end - this.start) / this.stepBy;
    const n = Math.floor(span) + (this.inclusive && Number.isInteger(span) ? 1 : (Number.isInteger(span) ? 0 : 1));
    return Math.max(0, n);
  }
  includes(x: unknown) {
    if (typeof x !== 'number') return false;
    const s = this.stepBy;
    const inBounds = s > 0 ? x >= this.start && (this.inclusive ? x <= this.end : x < this.end) : x <= this.start && (this.inclusive ? x >= this.end : x > this.end);
    return inBounds && Number.isInteger((x - this.start) / s);
  }
  map<T>(f: (value: number) => T): T[] { const out = []; for (const x of this) out.push(f(x)); return out; }
  filter(f: (value: number) => unknown): number[] { const out = []; for (const x of this) if (f(x)) out.push(x); return out; }
  forEach(f: (value: number) => void) { for (const x of this) f(x); }
  reversed() { return new KRange(this.inclusive ? this.end : this.end - Math.sign(this.stepBy), this.start, true, -this.stepBy); }
  toList() { return [...this]; }
  toArray() { return [...this]; }
  toString() { return `${this.start}..${this.inclusive ? '=' : ''}${this.end}${this.stepBy !== 1 ? ` step ${this.stepBy}` : ''}`; }
  [INSPECT]() { return this.toString(); }
}
export function range(a: number, b: number, inclusive?: boolean) { return new KRange(a, b, inclusive); }

// ------------------------------------------------------------------ iteration
const EMPTY: readonly unknown[] = [];
export function iter(x: unknown): Iterable<unknown> {
  if (x === null || x === undefined) return EMPTY;
  if (Array.isArray(x) || typeof x === 'string') return x;
  if (typeof x === 'object' || typeof x === 'function') {
    if (typeof (x as Partial<Iterable<unknown>>)[Symbol.iterator] === 'function') return x as Iterable<unknown>;
    if (isPlain(x)) return Object.keys(x);
  }
  if (typeof x === 'number') return new KRange(0, x);
  throw new TypeError(`krasl: ${typeName(x)} is not iterable`);
}
export function* pairs(x: unknown): Generator<[unknown, unknown]> {
  if (x === null || x === undefined) return;
  if (Array.isArray(x)) { for (let i = 0; i < x.length; i++) yield [i, x[i]]; return; }
  if (x instanceof Map) { yield* x.entries(); return; }
  const f = foreignOf(x);
  if (f) {
    let items: unknown;
    try { items = f.lang === 'py' && (x as Properties).items; } catch { items = null; }
    if (typeof items === 'function') { for (const kv of items() as Iterable<[unknown, unknown]>) yield [kv[0], kv[1]]; return; }
    let i = 0; for (const v of iter(x)) yield [i++, v];
    return;
  }
  if (isPlain(x)) { for (const k in x) yield [k, x[k]]; return; }
  if (typeof x === 'string' || typeof (x as Partial<Iterable<unknown>>)[Symbol.iterator] === 'function') { let i = 0; for (const v of iter(x)) yield [i++, v]; return; }
  for (const k of Object.keys(Object(x))) yield [k, (x as Properties)[k]];
}

// ------------------------------------------------------------------ indexing
export function idx(o: unknown, i: unknown) {
  if (o === null || o === undefined) throw new TypeError(`krasl: cannot index nil with ${repr(i)}`);
  if (typeof o === 'object' || typeof o === 'function') {
    const f = foreignOf(o);
    if (f) return f.backend.getitem(f, i);
    if (o instanceof Map) return o.get(i);
  }
  if (typeof i === 'number' && i < 0 && (typeof o === 'string' || Array.isArray(o) || isTypedArray(o))) return o[o.length + i];
  return (o as Properties)[i as PropertyKey];
}
export function idxo(o: unknown, i: unknown) { return o === null || o === undefined ? undefined : idx(o, i); }
export function setidx(o: unknown, i: unknown, v: unknown) {
  if (typeof o === 'object' || typeof o === 'function') {
    const f = foreignOf(o);
    if (f) { f.backend.setitem(f, i, v); return v; }
    if (o instanceof Map) { o.set(i, v); return v; }
  }
  if (typeof i === 'number' && i < 0 && (Array.isArray(o) || isTypedArray(o))) i += o.length;
  (o as Properties)[i as PropertyKey] = v;
  return v;
}
export function slice(o: unknown, s?: number | null, e?: number | null, step?: number | null) {
  const f = foreignOf(o);
  if (f) return f.backend.getitem(f, { $slice: [s, e, step] });
  const array = o as ArrayLike<unknown>;
  const n = array.length;
  const stride = step ?? 1;
  if (stride === 0) throw new RangeError('slice step cannot be zero');
  const norm = (x: number | null | undefined, d: number) => (x === null || x === undefined ? d : x < 0 ? Math.max(n + x, stride < 0 ? -1 : 0) : Math.min(x, stride < 0 ? n - 1 : n));
  if (stride === 1) {
    const a = norm(s, 0), b = norm(e, n);
    return typeof o === 'string' ? o.slice(a, b) : Array.prototype.slice.call(o, a, Math.max(a, b));
  }
  const a = norm(s, stride > 0 ? 0 : n - 1), b = norm(e, stride > 0 ? n : -1);
  const out = [];
  if (stride > 0) for (let i = a; i < b; i += stride) out.push(array[i]);
  else for (let i = a; i > b; i += stride) out.push(array[i]);
  return typeof o === 'string' ? out.join('') : out;
}

// ------------------------------------------------------------------ calls with named args
const paramCache = new WeakMap<Function, (string | null)[] | null>();
const classTargets = new WeakMap<Function, Function>();
function splitTop(s: string) {
  const out = []; let depth = 0, cur = '', q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { cur += c; if (c === '\\') { cur += s[++i]; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; cur += c; continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
export function paramNames(fn: unknown): (string | null)[] | null {
  if (typeof fn !== 'function') return null;
  const target = classTargets.get(fn) ?? fn;
  let names = paramCache.get(target);
  if (names !== undefined) return names;
  names = null;
  try {
    let src = Function.prototype.toString.call(target);
    if (/^class\b/.test(src)) {
      const m = /\bconstructor\s*\(/.exec(src);
      src = m ? src.slice(m.index + m[0].length - 1) : '()';
    } else if (/^(async\s+)?[\w$]+\s*=>/.test(src)) {
      names = [ (/^(?:async\s+)?([\w$]+)/.exec(src) as RegExpExecArray)[1]];
    }
    if (!names) {
      const start = src.indexOf('(');
      if (start >= 0) {
        let depth = 0, end = start;
        for (; end < src.length; end++) { if (src[end] === '(') depth++; else if (src[end] === ')') { depth--; if (depth === 0) break; } }
        names = splitTop(src.slice(start + 1, end)).map((p) => {
          p = p.trim();
          if (p.startsWith('...')) return '...' + p.slice(3).trim();
          const m = /^([\w$]+)/.exec(p);
          return m ? m[1].replace(/^\$(?=[a-z])/, '') : null;
        });
      }
    }
  } catch { names = null; }
  paramCache.set(target, names);
  return names;
}

export function callKw(f: unknown, args: unknown[], kw: Keywords, self: unknown) {
  const fm = foreignOf(f);
  if (fm) return fm.backend.call(fm, args, kw);
  if (typeof f !== 'function') throw new TypeError(`krasl: ${repr(f)} is not callable`);
  if ((f as Function & { [LUA_FN]?: boolean })[LUA_FN]) return Reflect.apply(f, self, [...args, kw]);
  return Reflect.apply(f, self, bindKeywords(f, args, kw));
}

function bindKeywords(f: unknown, args: unknown[], kw: Keywords) {
  const names = paramNames(f);
  if (names && names.length) {
    const keys = Object.keys(kw);
    const restAt = names.findIndex((n) => n && n.startsWith('...'));
    const usable = restAt >= 0 ? names.slice(0, restAt) : names;
    if (keys.every((k) => usable.includes(k))) {
      const a = args.slice();
      for (const k of keys) {
        const i = usable.indexOf(k);
        if (i < args.length) throw new TypeError(`krasl: argument '${k}' given both by position and by name`);
        while (a.length < i) a.push(undefined);
        a[i] = kw[k];
      }
      return a;
    }
  }
  return [...args, kw];
}
export function call(f: unknown, args: unknown[], kw: Keywords) { return callKw(f, args, kw, undefined); }
export function construct(f: Function, args: unknown[], kw: Keywords) { return Reflect.construct(f, bindKeywords(f, args, kw)); }
export function callm(obj: unknown, name: string, args: unknown[], kw: Keywords) {
  const fm = foreignOf(obj);
  if (fm) {
    const m = (obj as Properties)[name];
    const mm = foreignOf(m);
    if (mm) return mm.backend.call(mm, args, kw);
  }
  return callKw((obj as Properties)[name], args, kw, obj);
}

// ------------------------------------------------------------------ operators
function foreignBinop(fn: string, a: unknown, b: unknown) {
  const f = foreignOf(a) || foreignOf(b);
  return f?.backend.binop ? f.backend.binop(fn, a, b) : NaN;
}
export function add(a: unknown, b: unknown) {
  if (typeof a === 'number' && typeof b === 'number') return a + b;
  if (typeof a === 'string') return typeof b === 'string' ? a + b : a + fmt(b);
  if (typeof b === 'string') return fmt(a) + b;
  if (typeof a === 'bigint' && typeof b === 'bigint') return a + b;
  if (Array.isArray(a) && Array.isArray(b)) return a.concat(b);
  if (isObj(a) || isObj(b)) {
    if (foreignOf(a) || foreignOf(b)) return foreignBinop('add', a, b);
    if (isObj(a) && typeof a.__add__ === 'function') return a.__add__(b);
    if (isObj(b) && typeof b.__radd__ === 'function') return b.__radd__(a);
    if (isPlain(a) && isPlain(b)) return { ...a, ...b };
  }
  return (a as number) + (b as number);
}
export function sub(a: unknown, b: unknown) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (isObj(a) || isObj(b)) {
    if (foreignOf(a) || foreignOf(b)) return foreignBinop('sub', a, b);
    if (isObj(a) && typeof a.__sub__ === 'function') return a.__sub__(b);
    if (a instanceof Set && b instanceof Set) return new Set([...a].filter((x) => !b.has(x)));
  }
  return (a as number) - (b as number);
}
export function mul(a: unknown, b: unknown) {
  if (typeof a === 'number' && typeof b === 'number') return a * b;
  if (typeof a === 'string' && typeof b === 'number') return a.repeat(Math.max(0, b));
  if (typeof a === 'number' && typeof b === 'string') return b.repeat(Math.max(0, a));
  if (Array.isArray(a) && typeof b === 'number') { let out: unknown[] = []; for (let i = 0; i < b; i++) out = out.concat(a); return out; }
  if (isObj(a) || isObj(b)) {
    if (foreignOf(a) || foreignOf(b)) return foreignBinop('mul', a, b);
    if (isObj(a) && typeof a.__mul__ === 'function') return a.__mul__(b);
    if (isObj(b) && typeof b.__rmul__ === 'function') return b.__rmul__(a);
  }
  return (a as number) * (b as number);
}
export function div(a: unknown, b: unknown) {
  if (typeof a === 'number' && typeof b === 'number') return a / b;
  if (isObj(a) || isObj(b)) {
    if (foreignOf(a) || foreignOf(b)) return foreignBinop('truediv', a, b);
    if (isObj(a) && typeof a.__div__ === 'function') return a.__div__(b);
  }
  return (a as number) / (b as number);
}
export function mod(a: unknown, b: unknown) {
  if (typeof a === 'number' && typeof b === 'number') return a % b;
  if (isObj(a) || isObj(b)) {
    if (foreignOf(a) || foreignOf(b)) return foreignBinop('mod', a, b);
    if (isObj(a) && typeof a.__mod__ === 'function') return a.__mod__(b);
  }
  return (a as number) % (b as number);
}
export function pow(a: unknown, b: unknown) {
  if (typeof a === 'number' && typeof b === 'number') return a ** b;
  if (isObj(a) || isObj(b)) {
    if (foreignOf(a) || foreignOf(b)) return foreignBinop('pow', a, b);
    if (isObj(a) && typeof a.__pow__ === 'function') return a.__pow__(b);
  }
  return (a as number) ** (b as number);
}
export function fdiv(a: unknown, b: unknown) {
  if (typeof a === 'number' && typeof b === 'number') return Math.floor(a / b);
  if (typeof a === 'bigint' && typeof b === 'bigint') return a / b;
  if (foreignOf(a) || foreignOf(b)) return foreignBinop('floordiv', a, b);
  return Math.floor((a as number) / (b as number));
}
export function neg(a: unknown) {
  if (typeof a === 'number' || typeof a === 'bigint') return -a;
  const f = foreignOf(a);
  if (f && f.backend.unop) return f.backend.unop('neg', a);
  if (isObj(a) && typeof a.__neg__ === 'function') return a.__neg__();
  return -(a as number);
}

export function eq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return a == b; // nil == nil
  const ta = typeof a;
  if (ta !== 'object' && ta !== 'function') return typeof a === 'number' && typeof b === 'number' ? a === b : false;
  if (typeof b !== 'object' && typeof b !== 'function') {
    const f = foreignOf(a);
    return f && f.backend.eq ? f.backend.eq(a, b) : false;
  }
  const fa = foreignOf(a), fb = foreignOf(b);
  const be = (fa || fb)?.backend;
  if (be) { return be.eq ? be.eq(a, b) : false; }
  if (isObj(a) && typeof a.__eq__ === 'function') return !!a.__eq__(b);
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!eq(a[i], b[i])) return false;
    return true;
  }
  if (isTypedArray(a) && isTypedArray(b)) {
    const ta = a, tb = b;
    if (ta.length !== tb.length) return false;
    for (let i = 0; i < ta.length; i++) if (ta[i] !== tb[i]) return false;
    return true;
  }
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof Set && b instanceof Set) { if (a.size !== b.size) return false; for (const x of a) if (!b.has(x)) return false; return true; }
  if (a instanceof Map && b instanceof Map) { if (a.size !== b.size) return false; for (const [k, v] of a) if (!b.has(k) || !eq(v, b.get(k))) return false; return true; }
  if (a instanceof KRange && b instanceof KRange) return a.start === b.start && a.end === b.end && a.inclusive === b.inclusive && a.stepBy === b.stepBy;
  if (isPlain(a) && isPlain(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !eq(a[k], b[k])) return false;
    return true;
  }
  return false;
}

export function has(container: unknown, item: unknown) {
  if (container === null || container === undefined) return false;
  if (typeof container === 'string') return container.includes(String(item));
  if (Array.isArray(container)) {
    if (item === null || typeof item !== 'object') return container.includes(item);
    return container.some((x) => eq(x, item));
  }
  const f = foreignOf(container);
  if (f) return f.backend.contains ? f.backend.contains(f, item) : false;
  if (container instanceof Set || container instanceof Map) return container.has(item);
  if (container instanceof KRange) return container.includes(item);
  if (isObj(container) && typeof container.includes === 'function') return container.includes(item);
  if (isObj(container) && typeof container.has === 'function') return container.has(item);
  return Object.prototype.hasOwnProperty.call(container, item as PropertyKey);
}

// ------------------------------------------------------------------ types
const TYPE_TAG = Symbol.for('krasl.typeTag');
function typeMarker<F extends Function>(name: string, test: (value: unknown) => boolean, conv: F) {
  const f = conv;
  Object.defineProperty(f, TYPE_TAG, { value: test, writable: true, enumerable: true, configurable: true });
  Object.defineProperty(f, 'name', { value: name });
  return f;
}
export function is(x: unknown, T: unknown) {
  if (T === null || T === undefined) return x === null || x === undefined;
  const test = typeof T === 'function' && (T as Function & { [TYPE_TAG]?: (x: unknown) => boolean })[TYPE_TAG];
  if (test) return test(x);
  if (typeof T === 'string') return typeName(x) === T || (foreignOf(x)?.type === T);
  const ft = foreignOf(T);
  if (ft) return ft.backend.isinstance ? ft.backend.isinstance(x, T) : false;
  if (typeof T === 'function') {
    if (T === String) return typeof x === 'string';
    if (T === Number) return typeof x === 'number';
    if (T === Boolean) return typeof x === 'boolean';
    try { return x instanceof T; } catch { return false; }
  }
  return false;
}
export function typeName(x: unknown) {
  if (x === null || x === undefined) return 'nil';
  const t = typeof x;
  if (t === 'number') return Number.isInteger(x) ? 'int' : 'float';
  if (t === 'string') return 'str';
  if (t === 'boolean') return 'bool';
  if (t === 'bigint') return 'bigint';
  const f = foreignOf(x);
  if (f) return `${f.lang}:${f.type}`;
  if (typeof x === 'function') return x.prototype && /^class\b/.test(Function.prototype.toString.call(x)) ? 'class' : 'fn';
  if (Array.isArray(x)) return 'list';
  if (x instanceof Map) return 'map';
  if (x instanceof Set) return 'set';
  if (x instanceof KRange) return 'range';
  if (isPlain(x)) return 'dict';
  if (ArrayBuffer.isView(x)) return x.constructor.name;
  return (x as object).constructor?.name || 'object';
}

// ------------------------------------------------------------------ formatting
export function fmt(x: unknown) {
  if (typeof x === 'string') return x;
  return show(x, false, 0, new Set());
}
export function repr(x: unknown) { return show(x, true, 0, new Set()); }

function fmtNum(n: number) {
  if (Object.is(n, -0)) return '-0';
  return String(n);
}
function show(x: unknown, quote: boolean, depth: number, seen: Set<object>): string {
  switch (typeof x) {
    case 'string': return quote ? JSON.stringify(x) : x;
    case 'number': return fmtNum(x);
    case 'boolean': return x ? 'true' : 'false';
    case 'undefined': return 'nil';
    case 'bigint': return quote ? `${x}n` : String(x);
    case 'symbol': return x.toString();
  }
  if (x == null) return 'nil';
  const f = foreignOf(x);
  if (f) {
    try { return quote ? f.backend.repr(f) : f.backend.str(f); } catch (e) { return `<${f.lang} ${f.type}>`; }
  }
  if (typeof x === 'function') {
    if (/^class\b/.test(Function.prototype.toString.call(x))) return `<class ${x.name || '?'}>`;
    return `<fn ${x.name || 'anonymous'}>`;
  }
  if (seen.has(x)) return '[...]';
  if (depth > 6) return Array.isArray(x) ? '[...]' : '{...}';
  seen.add(x);
  try {
    if (Array.isArray(x)) {
      const items = x.length > 200 ? [...x.slice(0, 200).map((v) => show(v, true, depth + 1, seen)), `... ${x.length - 200} more`] : x.map((v) => show(v, true, depth + 1, seen));
      return `[${items.join(', ')}]`;
    }
    if (x instanceof KRange) return x.toString();
    if (x instanceof Error) return `${x.name}: ${x.message}`;
    if (x instanceof Date) return x.toISOString();
    if (x instanceof Map) return `Map {${[...x].map(([k, v]) => `${show(k, true, depth + 1, seen)}: ${show(v, true, depth + 1, seen)}`).join(', ')}}`;
    if (x instanceof Set) return `Set {${[...x].map((v) => show(v, true, depth + 1, seen)).join(', ')}}`;
    if (isTypedArray(x)) { const ta = x; return `${ta.constructor.name} [${Array.from<number | bigint>(ta.length > 100 ? ta.subarray(0, 100) : ta).join(', ')}${ta.length > 100 ? ', ...' : ''}]`; }
    if (x instanceof Promise) return '<promise>';
    if (!isPlain(x)) {
      const value = x as Properties;
      if (typeof value.__str__ === 'function' && !quote) return String(value.__str__());
      if (typeof value.__repr__ === 'function') return String(value.__repr__());
      if (typeof x.toString === 'function' && x.toString !== Object.prototype.toString && !(x.constructor && x.constructor.prototype.toString === Object.prototype.toString)) {
        const s = x.toString();
        if (typeof s === 'string' && s !== '[object Object]') return s;
      }
      const name = x.constructor?.name || 'object';
      const keys = Object.keys(x);
      if (typeof window !== 'undefined' && typeof Node !== 'undefined' && x instanceof Node) return `<${x.nodeName?.toLowerCase()}>`;
      return `${name} {${keys.map((k) => `${k}: ${show((x as Properties)[k], true, depth + 1, seen)}`).join(', ')}}`;
    }
    const keys = Object.keys(x);
    if (!keys.length) return '{}';
    return `{${keys.map((k) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${show((x as Properties)[k], true, depth + 1, seen)}`).join(', ')}}`;
  } finally { seen.delete(x); }
}

// "{x:.2f}" style format specs (subset of Python's mini-language)
export function fmtSpec(v: unknown, spec: string) {
  const m = /^(?:(.)?([<>=^]))?([+\- ])?(#)?(0)?(\d+)?([,_])?(?:\.(\d+))?([bcdeEfFgGnosxX%])?$/.exec(spec);
  if (!m) return fmt(v);
  let [, fill, align, sign, alt, zero, width, group, prec, type] = m;
  const isNum = typeof v === 'number' || typeof v === 'bigint';
  if (zero && !align) { fill = '0'; align = '='; }
  fill = fill || ' ';
  let s, neg = false;
  if (isNum && type !== 's') {
    const big = typeof v === 'bigint';
    neg = big ? v < 0n : (v < 0 || Object.is(v, -0));
    const a = big ? (neg ? -v : v) : Math.abs(v);
    const p = prec !== undefined ? +prec : undefined;
    const int = (radix: number) => typeof a === 'bigint' ? a.toString(radix) : Math.trunc(a).toString(radix);
    switch (type) {
      case 'f': case 'F': s = Number(a).toFixed(p ?? 6); break;
      case 'e': case 'E': s = Number(a).toExponential(p ?? 6).replace(/e([+-])(\d)$/, 'e$10$2'); break;
      case '%': s = (Number(a) * 100).toFixed(p ?? 6) + '%'; break;
      case 'x': case 'X': s = (alt ? '0x' : '') + int(16); break;
      case 'o': s = (alt ? '0o' : '') + int(8); break;
      case 'b': s = (alt ? '0b' : '') + int(2); break;
      case 'c': s = String.fromCodePoint(Number(a)); break;
      case 'd': case 'n': s = int(10); break;
      case 'g': case 'G': s = String(Number(Number(a).toPrecision(p || 6))); break;
      default: s = p !== undefined && typeof a === 'number' ? String(Number(a.toPrecision(p))) : (typeof a === 'bigint' ? a.toString() : fmtNum(a));
    }
    if (type === 'E' || type === 'G' || type === 'X' || type === 'F') s = s.toUpperCase();
    if (group) {
      const [ip, ...rest] = s.split('.');
      const grouped = /^\d+$/.test(ip) ? ip.replace(/\B(?=(\d{3})+(?!\d))/g, group) : ip;
      s = [grouped, ...rest].join('.');
    }
    const signStr = neg ? '-' : sign === '+' ? '+' : sign === ' ' ? ' ' : '';
    if (width && align === '=') {
      const padN = Math.max(0, +width - s.length - signStr.length);
      return signStr + fill.repeat(padN) + s;
    }
    s = signStr + s;
  } else {
    s = fmt(v);
    if (prec !== undefined) s = s.slice(0, +prec);
  }
  if (width && s.length < +width) {
    const pad = +width - s.length;
    const a = align && align !== '=' ? align : (isNum ? '>' : '<');
    if (a === '<') s = s + fill.repeat(pad);
    else if (a === '>') s = fill.repeat(pad) + s;
    else s = fill.repeat(pad >> 1) + s + fill.repeat(pad - (pad >> 1));
  }
  return s;
}

// ------------------------------------------------------------------ misc runtime support
export function toError(v: unknown) {
  if (v instanceof Error) return v;
  if (typeof v === 'string') return new Error(v);
  if (isPlain(v) && v.message) return Object.assign(new Error(String(v.message)), v);
  if (isObj(v)) { const e = ((new Error(fmt(v))) as Error & { value?: unknown }); e.value = v; return e; }
  return new Error(fmt(v));
}
export function matchError(v: unknown) { return new Error(`no match arm for value ${repr(v)}`); }

export function klass<F extends Function>(C: F, name: string) {
  Object.defineProperty(C, 'name', { value: name, configurable: true });
  const proxy = new Proxy(C, {
    apply(t, _thisArg, args) { return Reflect.construct(t, args); },
  });
  classTargets.set(proxy, C);
  return proxy;
}
export function interop(ns: unknown) {
  if (isObj(ns) && ns.default !== undefined) return ns.default;
  return ns;
}
export function atExit(fn: () => void) { host.atExit(fn); }
export function jsEval(code: string): unknown { return (0, eval)(code); }

// deep conversion of foreign data to plain JS
export function tojs(x: unknown): unknown {
  const f = foreignOf(x);
  if (f) return f.backend.tojs(f);
  if (Array.isArray(x)) return x.map(tojs);
  if (isPlain(x)) { const o = {}; for (const k in x) setOwn(o, k, tojs(x[k])); return o; }
  return x;
}

export const runtimeApi = {
  get builtins(): typeof builtins { return builtins; }, idx, setidx, has, iter, pairs, fmt, repr, callKw, writeOut, tojs, host, FOREIGN, LUA_FN, jsRef, jsDeref,
  jsEval, backend, anon,
};
export type RuntimeApi = typeof runtimeApi;

// ------------------------------------------------------------------ builtins
const num = typeMarker('num', (x) => typeof x === 'number', (x: unknown) => {
  if (typeof x === 'number') return x;
  if (typeof x === 'string') { const n = Number(x.trim()); if (Number.isNaN(n) && x.trim() !== 'NaN') throw new TypeError(`krasl: cannot convert ${JSON.stringify(x)} to a number`); return n; }
  if (typeof x === 'boolean') return x ? 1 : 0;
  if (typeof x === 'bigint') return Number(x);
  if (x === null || x === undefined) return 0;
  return Number(foreignOf(x) ? String(x) : x);
});
const int = typeMarker('int', (x) => Number.isInteger(x), (x: unknown, base?: number) => {
  if (typeof x === 'string') { const n = base ? parseInt(x, base) : Number(x.trim()); if (Number.isNaN(n)) throw new TypeError(`krasl: cannot convert ${JSON.stringify(x)} to an int`); return Math.trunc(n); }
  return Math.trunc(num(x));
});
const float = typeMarker('float', (x) => typeof x === 'number', (x: unknown) => num(x));
const str = typeMarker('str', (x) => typeof x === 'string', (x: unknown) => (x === undefined ? '' : fmt(x)));
const bool = typeMarker('bool', (x) => typeof x === 'boolean', (x: unknown) => {
  if (Array.isArray(x)) return x.length > 0;
  if (isPlain(x)) return Object.keys(x).length > 0;
  const f = foreignOf(x);
  if (f && f.backend.truthy) return f.backend.truthy(f);
  return !!x;
});
const list = typeMarker('list', (x) => Array.isArray(x), (x: unknown) => (x === undefined ? [] : Array.from(iter(x))));
const dict = typeMarker('dict', (x) => isPlain(x), (x: unknown, kw?: Keywords) => {
  if (x === undefined) return {};
  if (isPlain(x) && kw === undefined) return { ...x };
  if (x instanceof Map) return Object.fromEntries(x);
  if (foreignOf(x)) return tojs(x);
  return Object.fromEntries(iter(x) as Iterable<readonly [PropertyKey, unknown]>);
});
const set = typeMarker('set', (x) => x instanceof Set, (x: unknown) => new Set(x === undefined ? [] : iter(x)));
const fnT = typeMarker('fn', (x) => typeof x === 'function', (x: unknown) => x);
const map = (xs: unknown, f: unknown) => { if (typeof xs === 'function' && typeof f !== 'function') [xs, f] = [f, xs]; const out = []; let i = 0; for (const x of iter(xs)) out.push((f as (value: unknown, index: number) => unknown)(x, i++)); return out; };
const filter = (xs: unknown, f: unknown) => { if (typeof xs === 'function') [xs, f] = [f, xs]; const out = []; let i = 0; for (const x of iter(xs)) if ((f as (value: unknown, index: number) => unknown)(x, i++)) out.push(x); return out; };
function reduce(xs: unknown, f: (acc: unknown, value: unknown) => unknown, ...init: unknown[]) { let started = init.length > 0; let acc = init[0]; for (const x of iter(xs)) { if (!started) { acc = x; started = true; continue; } acc = f(acc, x); } return acc; }
const len = (x: unknown): number => {
  if (x === null || x === undefined) return 0;
  if (typeof x === 'string' || Array.isArray(x) || isTypedArray(x)) return x.length;
  const f = foreignOf(x);
  if (f) return f.backend.len(f);
  if (x instanceof Map || x instanceof Set) return x.size;
  if (x instanceof KRange) return x.length;
  if (isObj(x) && typeof x.length === 'number') return x.length;
  if (isObj(x) && typeof x.size === 'number') return x.size;
  if (isPlain(x)) return Object.keys(x).length;
  throw new TypeError(`krasl: ${typeName(x)} has no length`);
};
const keyFn = (key: unknown): ((x: unknown) => unknown) => typeof key === 'function' ? (x) => key(x) : key == null ? (x) => x : (x) => idx(x, key);
const compare = (a: unknown, b: unknown) => ((a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0);
function sorted(xs: unknown, key?: unknown, opts?: { key?: unknown; reverse?: unknown }) {
  if (isPlain(key)) { opts = key; key = opts.key; }
  const k = keyFn(key);
  const arr = Array.from(iter(xs)).map((v) => [k(v), v]);
  arr.sort((a, b) => compare(a[0], b[0]));
  const out = arr.map((p) => p[1]);
  return opts?.reverse ? out.reverse() : out;
}
const sum = (xs: unknown, start: unknown = 0) => { let s: unknown = start; for (const x of iter(xs)) s = add(s, x); return s; };
const minmax = (cmp: (a: unknown, b: unknown) => boolean) => (...args: unknown[]) => {
  const last = args.at(-1);
  const key = isPlain(last) && 'key' in last ? keyFn(last.key) : null;
  if (key) args.pop();
  const xs = args.length === 1 ? Array.from(iter(args[0])) : args;
  if (!xs.length) throw new RangeError('krasl: min/max of empty sequence');
  let best = xs[0], bk = key ? key(best) : best;
  for (let i = 1; i < xs.length; i++) { const k = key ? key(xs[i]) : xs[i]; if (cmp(k, bk)) { best = xs[i]; bk = k; } }
  return best;
};
function zip(...xss: unknown[]) { const arrs = xss.map((x) => Array.from(iter(x))); const n = Math.min(...arrs.map((a) => a.length)); const out = []; for (let i = 0; i < n; i++) out.push(arrs.map((a) => a[i])); return out; }
function enumerate(xs: unknown, start = 0) { const out = []; let i = start; for (const x of iter(xs)) out.push([i++, x]); return out; }

function print(...args: unknown[]) {
  let sep = ' ', end = '\n', toErr = false;
  const last = args[args.length - 1];
  if (args.length && isPlain(last) && ('sep' in last || 'end' in last || 'file' in last) && Object.keys(last).every((k) => k === 'sep' || k === 'end' || k === 'file')) {
    args.pop(); if (last.sep != null) sep = String(last.sep); if (last.end != null) end = String(last.end); toErr = last.file === 'stderr';
  }
  writeOut(args.map(fmt).join(sep as string) + end, toErr ? 2 : 1);
}
function eprint(...args: unknown[]) { writeOut(args.map(fmt).join(' ') + '\n', 2); }

function input(prompt = '') {
  if (prompt) writeOut(prompt);
  if (host.readLine) return host.readLine();
  if (typeof globalThis.prompt === 'function') return globalThis.prompt(prompt);
  throw new Error('krasl: input() is not supported in this environment');
}

function assert(cond: unknown, msg: string | (() => string) = 'assertion failed') { if (!cond) throw new Error(`AssertionError: ${typeof msg === 'function' ? msg() : msg}`); }

const json = {
  parse: (s: string): unknown => JSON.parse(s),
  stringify: (x: unknown, indent?: string | number) => JSON.stringify(tojs(x), (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof KRange ? [...v] : v instanceof Set ? [...v] : v instanceof Map ? Object.fromEntries(v) : v), indent),
};

function chunk(xs: unknown, n: number) { const a = Array.from(iter(xs)); const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; }
function flatten(xs: unknown, depth = 1) { return Array.from(iter(xs)).flat(depth); }
function unique(xs: unknown) { return [...new Set(iter(xs))]; }
function groupBy(xs: unknown, key: unknown) { const k = keyFn(key); const out: Record<PropertyKey, unknown[]> = {}; for (const x of iter(xs)) { const g = k(x) as PropertyKey; if (!Object.hasOwn(out, g)) setOwn(out, g, []); out[g].push(x); } return out; }
function count(xs: unknown, pred?: unknown) { let n = 0; if (pred === undefined) return len(xs); const f = typeof pred === 'function' ? pred : (x: unknown) => eq(x, pred); for (const x of iter(xs)) if (f(x)) n++; return n; }
function deepcopy(x: unknown): unknown { if (Array.isArray(x)) return x.map(deepcopy); if (isPlain(x)) { const o = {}; for (const k in x) setOwn(o, k, deepcopy(x[k])); return o; } if (x instanceof Map) return new Map([...x].map(([k, v]) => [k, deepcopy(v)])); if (x instanceof Set) return new Set([...x].map(deepcopy)); return x; }
function format(template: string, ...args: unknown[]) {
  let i = 0;
  const last = args.at(-1);
  const kw = isPlain(last) ? last : {};
  return template.replace(/\{([^{}]*)\}/g, (_, k: string) => {
    const [name, spec] = k.split(':');
    const v = name === '' ? args[i++] : /^\d+$/.test(name) ? args[+name] : kw[name];
    return spec ? fmtSpec(v, spec) : fmt(v);
  });
}

function pyimport(name: string) { return backend('py').use(anon(), name, null, null); }
function rlib(name: string) { return backend('r').use(anon(), name, null, null); }
function luareq(name: string) { return backend('lua').use(anon(), name, null, null); }
const polyglot = {
  py: (code: string) => backend('py').evalSource(anon(), code),
  r: (code: string) => backend('r').evalSource(anon(), code),
  lua: (code: string) => backend('lua').evalSource(anon(), code),
  js: (code: string) => jsEval(code),
};

export const builtins = {
  print, eprint, len, range: (a: number, b?: number, step?: number) => (b === undefined ? new KRange(0, a) : new KRange(a, b, false, step ?? 1)),
  str, num, int, float, bool, list, dict, set, fn: fnT,
  type: typeName,
  keys: (x: unknown) => (x instanceof Map ? [...x.keys()] : foreignOf(x) ? Array.from(((x as {keys(): Iterable<unknown>}).keys())) : Object.keys(x as object)),
  values: (x: unknown) => (x instanceof Map ? [...x.values()] : foreignOf(x) ? Array.from(((x as {values(): Iterable<unknown>}).values())) : Object.values(x as object)),
  entries: (x: unknown) => [...pairs(x)],
  items: (x: unknown) => [...pairs(x)],
  map, filter, reduce, sum,
  min: minmax((a, b) => (a as number) < (b as number)), max: minmax((a, b) => (a as number) > (b as number)),
  abs: Math.abs, round: (x: number, d = 0) => { const p = 10 ** d; return Math.round(x * p) / p; }, floor: Math.floor, ceil: Math.ceil, sqrt: Math.sqrt,
  pow: Math.pow, log: (x: number, base?: number) => (base ? Math.log(x) / Math.log(base) : Math.log(x)), exp: Math.exp, sin: Math.sin, cos: Math.cos, tan: Math.tan, atan2: Math.atan2,
  pi: Math.PI, inf: Infinity, nan: NaN,
  divmod: (a: number, b: number) => [Math.floor(a / b), ((a % b) + b) % b],
  clamp: (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x)), lerp: (a: number, b: number, t: number) => a + (b - a) * t,
  sorted, reversed: (xs: unknown) => (typeof xs === 'string' ? [...xs].reverse().join('') : Array.from(iter(xs)).reverse()),
  sort_by: (xs: unknown, key: unknown) => sorted(xs, key),
  zip, enumerate,
  any: (xs: unknown, f?: (x: unknown) => unknown) => { for (const x of iter(xs)) if (f ? f(x) : x) return true; return false; },
  all: (xs: unknown, f?: (x: unknown) => unknown) => { for (const x of iter(xs)) if (!(f ? f(x) : x)) return false; return true; },
  join: (xs: unknown, sep: string | unknown[] = '') => (typeof xs === 'string' && Array.isArray(sep) ? sep.map(fmt).join(xs) : Array.from(iter(xs)).map(fmt).join(sep as string)),
  split: (s: string, sep?: string | RegExp, limit?: number) => (sep === undefined ? s.trim().split(/\s+/) : typeof sep === 'string' ? s.split(sep, limit) : s.split(sep, limit)),
  repr, input, assert, json, tojs,
  sleep: (sec: number) => new Promise((r) => setTimeout(r, sec * 1000)),
  now: () => Date.now() / 1000, time: () => (typeof performance !== 'undefined' ? performance.now() / 1000 : Date.now() / 1000),
  random: Math.random, randint: (a: number, b: number) => a + Math.floor(Math.random() * (b - a + 1)),
  choice: (xs: unknown) => { const a = Array.from(iter(xs)); return a[Math.floor(Math.random() * a.length)]; },
  shuffle: (xs: unknown) => { const a = Array.from(iter(xs)); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; },
  chars: (s: string) => [...s], first: (xs: unknown) => { for (const x of iter(xs)) return x; return null; }, last: (xs: unknown) => { const a = Array.from(iter(xs)); return a.length ? a[a.length - 1] : null; },
  count, unique, flatten, chunk, group_by: groupBy, format,
  exit: (code = 0) => { if (host.exit) host.exit(code); throw new Error(`exit(${code})`); },
  fn_name: (f?: { name?: string } | null) => f?.name ?? null, is_nil: (x: unknown) => x === null || x === undefined,
  freeze: (x: unknown) => Object.freeze(x), copy: (x: unknown) => (Array.isArray(x) ? x.slice() : isPlain(x) ? { ...x } : x instanceof Map ? new Map(x) : x instanceof Set ? new Set(x) : x), deepcopy,
  hash: (x: unknown) => { const s = repr(x); let h = 0; for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0; return h; },
  ord: (c: string) => c.codePointAt(0), chr: (n: number) => String.fromCodePoint(n), hex: (n: number | bigint) => '0x' + n.toString(16), bin: (n: number | bigint) => '0b' + n.toString(2),
  polyglot, pyimport, rlib, luareq,
  get env() { return host.env; }, get args() { return host.args; },
  readfile: (p: string) => { if (!host.readFile) throw new Error('krasl: readfile is not available'); return host.readFile(p); },
  writefile: (p: string, s: string | Uint8Array) => { if (!host.writeFile) throw new Error('krasl: writefile is not available'); return host.writeFile(p, s); },
  inspect: (x: unknown) => { const f = foreignOf(x); return f ? { lang: f.lang, type: f.type, id: f.id, attrs: f.backend.dir(f) } : { type: typeName(x), value: x }; },
};

// ------------------------------------------------------------------ string conveniences
// Python-flavoured aliases on strings (non-enumerable; existing methods are never replaced).
(function installStringMethods() {
  const methods = {
    upper(this: string) { return this.toUpperCase(); },
    lower(this: string) { return this.toLowerCase(); },
    strip(this: string, chars?: string) { return chars ? this.replace(new RegExp(`^[${escapeRe(chars)}]+|[${escapeRe(chars)}]+$`, 'g'), '') : this.trim(); },
    lstrip(this: string, chars?: string) { return chars ? this.replace(new RegExp(`^[${escapeRe(chars)}]+`), '') : this.trimStart(); },
    rstrip(this: string, chars?: string) { return chars ? this.replace(new RegExp(`[${escapeRe(chars)}]+$`), '') : this.trimEnd(); },
    startswith(this: string, p: string) { return this.startsWith(p); },
    endswith(this: string, p: string) { return this.endsWith(p); },
    title(this: string) { return this.replace(/\b\w/g, (c) => c.toUpperCase()); },
    capitalize(this: string) { return this.charAt(0).toUpperCase() + this.slice(1).toLowerCase(); },
    isdigit(this: string) { return /^\d+$/.test(this); },
    isalpha(this: string) { return /^[A-Za-z]+$/.test(this); },
    lines(this: string) { return this.split(/\r?\n/); },
    words(this: string) { return this.trim().split(/\s+/).filter(Boolean); },
    join(this: string, items: Iterable<unknown>) { return Array.from(items, (x) => (typeof x === 'string' ? x : fmt(x))).join(String(this)); },
    count(this: string, sub: string) { if (!sub) return this.length + 1; let n = 0, i = 0; while ((i = this.indexOf(sub, i)) >= 0) { n++; i += sub.length; } return n; },
    find(this: string, sub: string, start = 0) { return this.indexOf(sub, start); },
    isspace(this: string) { return /^\s+$/.test(this); },
    zfill(this: string, w: number) { const neg = this[0] === '-'; const d = neg ? this.slice(1) : String(this); return (neg ? '-' : '') + d.padStart(w - (neg ? 1 : 0), '0'); },
    ljust(this: string, w: number, c = ' ') { return this.padEnd(w, c); },
    rjust(this: string, w: number, c = ' ') { return this.padStart(w, c); },
    center(this: string, w: number, c = ' ') { const t = Math.max(0, w - this.length), l = Math.floor(t / 2); return c.repeat(l) + this + c.repeat(t - l); },
  };
  for (const [name, fn] of Object.entries(methods)) {
    if (!(name in String.prototype)) Object.defineProperty(String.prototype, name, { value: fn, writable: true, configurable: true, enumerable: false });
  }
  function escapeRe(s: string) { return s.replace(/[\\\]^-]/g, '\\$&'); }
})();
