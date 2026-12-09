// Generic bridge to an out-of-process (or in-process) language host speaking the Krasl
// bridge protocol (see src/hosts/krasl_host.py). Used for Python and R.
//
// Values cross by value when they are plain data (numbers, strings, lists, dicts, typed
// arrays) and by reference otherwise (functions, class instances, modules, data frames).
// References are wrapped in JS Proxies so they feel native: attribute access, calls,
// indexing, iteration and printing all work, and are garbage-collected across the bridge.

import type { ModuleCtx, RuntimeApi } from './core.js';
import type { Backend, ForeignReference, ImportNames, Keywords, Reference, ReferenceBackend } from './backend.js';
import type { ForeignErrorInfo } from './shared.js';
import { FOREIGN, KraslForeignError, jsRef, jsDeref, jsRelease, setOwn } from './shared.js';

export { FOREIGN, KraslForeignError, jsRef, jsDeref, jsRelease };

export type Release = [id: number, count: number];
type WireValue = null | boolean | number | string | WireValue[] | { [key: string]: WireValue };
interface WireRef { $r: number; o?: string; t?: string; c?: number; k?: string }
export interface BridgeRequest {
  op: string;
  id?: number;
  rel?: Release[];
  ref?: number;
  name?: PropertyKey;
  key?: WireValue;
  val?: WireValue;
  args?: WireValue[];
  kw?: Record<string, WireValue>;
  self?: number;
  n?: number;
  code?: string;
  data?: string;
  fd?: number;
  mod?: number;
  blk?: number;
  vals?: WireValue[];
  file?: string;
  mode?: string;
  ins?: string[];
  outs?: string[];
  ln?: number;
  e?: 1;
  spec?: string;
  alias?: string | null;
  names?: ImportNames | null;
  src?: string;
  fn?: string;
  a?: WireValue;
  b?: WireValue;
}
export interface BridgeResponse { re?: number | null; rel?: Release[]; ok?: WireValue; err?: ForeignErrorInfo }
export interface Transport {
  request(msg: BridgeRequest, backend: RemoteBackend): BridgeResponse;
  send(msg: BridgeRequest | BridgeResponse): void;
}
interface Held { backend: RemoteBackend; id: number; n: number }
interface RemoteReference extends ForeignReference { backend: RemoteBackend; held: Held; cache: Map<string, unknown> | null }
type ForeignProxy = object & { [FOREIGN]: RemoteReference };
type RecordValue = Record<PropertyKey, unknown>;
const metaOf = (value: unknown): ForeignReference | undefined =>
  value != null && (typeof value === 'object' || typeof value === 'function')
    ? (value as RecordValue)[FOREIGN] as ForeignReference | undefined
    : undefined;

const INSPECT = Symbol.for('nodejs.util.inspect.custom');

const isPlainObject = (v: object): v is RecordValue => {
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};

const TA_CODES = new Map<Function, string>([
  [Float64Array, 'f8'], [Float32Array, 'f4'], [Int32Array, 'i4'], [Int16Array, 'i2'], [Int8Array, 'i1'],
  [Uint32Array, 'u4'], [Uint16Array, 'u2'], [Uint8Array, 'u1'], [Uint8ClampedArray, 'u1'], [BigInt64Array, 'i8'], [BigUint64Array, 'u8'],
]);
const TA_CTORS: Record<string, new (buffer: ArrayBuffer) => ArrayBufferView> = { f8: Float64Array, f4: Float32Array, i4: Int32Array, i2: Int16Array, i1: Int8Array, u4: Uint32Array, u2: Uint16Array, u1: Uint8Array, i8: BigInt64Array, u8: BigUint64Array };

function toB64(u8: Uint8Array) {
  if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b64: string) {
  if (typeof Buffer !== 'undefined') { const b = Buffer.from(b64, 'base64'); return new Uint8Array(b.buffer, b.byteOffset, b.byteLength); }
  const s = atob(b64); const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}

const registry = typeof FinalizationRegistry !== 'undefined' ? new FinalizationRegistry<Held>((held) => held.backend.queueRelease(held)) : null;

export class RemoteBackend implements Backend, ReferenceBackend {
  lang: string;
  transport: Transport;
  rt: RuntimeApi;
  proxies: Map<number, WeakRef<ForeignProxy>>;
  pendingRelease: Release[];
  modulesSent: Set<number>;
  blocksSent: Set<string>;

  constructor(lang: string, transport: Transport, runtime: RuntimeApi) {
    this.lang = lang;
    this.transport = transport;
    this.rt = runtime;
    this.proxies = new Map(); // remote id -> WeakRef(proxy)
    this.pendingRelease = [];
    this.modulesSent = new Set();
    this.blocksSent = new Set();
  }

  // ------------------------------------------------------------ messaging
  request(msg: BridgeRequest): unknown {
    if (this.pendingRelease.length) { msg.rel = this.pendingRelease; this.pendingRelease = []; }
    const res = this.transport.request(msg, this);
    if (res.err) throw this.makeError(res.err);
    return this.dec(res.ok);
  }

  makeError(err: ForeignErrorInfo) {
    const e = new KraslForeignError(this.lang, err);
    if (err.ref) e.foreignObject = this.dec(err.ref);
    return e;
  }

  queueRelease(held: Held) {
    this.pendingRelease.push([held.id, held.n]);
    const w = this.proxies.get(held.id);
    if (w && !w.deref()) this.proxies.delete(held.id);
  }

  // handle a request coming *from* the foreign language (callbacks into JS)
  handleRequest(m: BridgeRequest): BridgeResponse | undefined {
    if (m.rel) jsRelease(m.rel);
    const op = m.op;
    if (op === 'noop') return undefined;
    if (op === 'out') {
      this.rt.writeOut(m.data ?? '', m.fd);
      return undefined;
    }
    try {
      const v = this.serve(m);
      return { re: m.id, ok: this.enc(v) };
    } catch ( e) {
      const err: ForeignErrorInfo = e instanceof KraslForeignError
        ? { type: e.type, msg: e.foreignMessage, stack: e.stack }
        : { type: e instanceof Error ? e.name : 'Error', msg: e instanceof Error ? e.message : String(e), stack: e instanceof Error ? e.stack : undefined };
      if (e instanceof KraslForeignError && e.lang === this.lang && e.foreignRef) err.pyref = e.foreignRef.$r;
      return { re: m.id, err };
    }
  }

  serve(m: BridgeRequest): unknown {
    const obj = m.ref !== undefined ? jsDeref(m.ref) : undefined;
    switch (m.op) {
      case 'call': {
        const args = m.args ? m.args.map((a) => this.dec(a)) : [];
        const kw = m.kw ? Object.fromEntries(Object.entries(m.kw).map(([k, v]) => [k, this.dec(v)])) : null;
        const self = m.self !== undefined ? jsDeref(m.self) : undefined;
        if (kw) return this.rt.callKw(obj, args, kw, self);
        return Reflect.apply(obj as Function, self, args);
      }
      case 'new': return Reflect.construct(obj as Function, (m.args || []).map((a) => this.dec(a)));
      case 'get': {
        const v = (obj as RecordValue)[m.name as PropertyKey];
        if (typeof v === 'function' && typeof obj === 'object' && obj !== null && !metaOf(v)) return new BoundMethod(v, obj);
        return v;
      }
      case 'set': (obj as RecordValue)[m.name as PropertyKey] = this.dec(m.val); return null;
      case 'item': return this.rt.idx(obj, this.dec(m.key));
      case 'setitem': this.rt.setidx(obj, this.dec(m.key), this.dec(m.val)); return null;
      case 'has': return m.key !== undefined ? this.rt.has(obj, this.dec(m.key)) : ((m.name as PropertyKey) in Object(obj));
      case 'len': return this.rt.builtins.len(obj);
      case 'repr': return this.rt.repr(obj);
      case 'str': return this.rt.fmt(obj);
      case 'dir': return Object.keys(obj ?? {});
      case 'iter': return this.rt.iter(obj)[Symbol.iterator]();
      case 'next': {
        const items = [];
        const n = m.n || 64;
        let done = false;
        for (let i = 0; i < n; i++) { const r = (obj as Iterator<unknown>).next(); if (r.done) { done = true; break; } items.push(r.value); }
        return { items, done };
      }
      case 'topy': return new Plain(obj);
      case 'eval': return this.rt.jsEval(m.code ?? '');
    }
    throw new Error(`krasl bridge: unknown op ${m.op}`);
  }

  // ------------------------------------------------------------ encoding
  enc(v: unknown, depth = 0): WireValue {
    if (v === null || v === undefined) return null;
    switch (typeof v) {
      case 'boolean': case 'string': return v;
      case 'number': return Number.isFinite(v) ? v : { $f: Number.isNaN(v) ? 'nan' : v > 0 ? 'inf' : '-inf' };
      case 'bigint': return { $i: v.toString() };
      case 'symbol': return v.description ?? String(v);
      case 'function': {
        const meta = metaOf(v);
        if (meta && meta.backend === this) return { $r: meta.id, o: this.lang };
        if (meta) return { $r: jsRef(v), o: 'js', t: meta.type || 'function', c: 1 };
        return { $r: jsRef(v), o: 'js', t: v.name || 'function', c: 1 };
      }
    }
    // object
    const meta = metaOf(v);
    if (meta) {
      if (meta.backend === this) return { $r: meta.id, o: this.lang };
      return { $r: jsRef(v), o: 'js', t: meta.type || 'object', c: meta.callable ? 1 : 0 };
    }
    if (Array.isArray(v)) {
      if (depth > 200) return { $r: jsRef(v), o: 'js', t: 'Array' };
      const out: WireValue[] = new Array(v.length);
      for (let i = 0; i < v.length; i++) out[i] = this.enc(v[i], depth + 1);
      return out;
    }
    if (v instanceof BoundMethod) return { $r: jsRef(v.fn), o: 'js', t: v.fn.name || 'function', c: 1, self: jsRef(v.self) };
    if (v instanceof Plain) return this.encPlain(v.v, 0);
    if (typeof v !== 'object' || v === null) return null;
    if (isPlainObject(v) && Array.isArray(v.$slice)) return { $sl: v.$slice.map((x: unknown) => this.enc(x)) };
    if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      const code = TA_CODES.get(v.constructor) || 'u1';
      const u8 = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      const o: Record<string, WireValue> = { $b: toB64(u8), dt: code };
      if (!(v instanceof Uint8Array)) o.ta = 1;
      return o;
    }
    if (v instanceof ArrayBuffer) return { $b: toB64(new Uint8Array(v)), dt: 'u1' };
    if (v instanceof Date) return { $date: v.toISOString() };
    if (v instanceof Map) return { $m: [...v].map(([k, x]) => [this.enc(k, depth + 1), this.enc(x, depth + 1)]) };
    if (v instanceof Set) return { $s: [...v].map((x) => this.enc(x, depth + 1)) };
    if (isPlainObject(v)) {
      if (depth > 200) return { $r: jsRef(v), o: 'js', t: 'Object' };
      const out: Record<string, WireValue> = {};
      let dollar = false;
      for (const k in v) {
        if (k.charCodeAt(0) === 36) dollar = true;
        const x = v[k];
        if (x !== undefined) setOwn(out, k, this.enc(x, depth + 1));
      }
      return dollar ? { $d: out } : out;
    }
    return { $r: jsRef(v), o: 'js', t: v.constructor?.name || 'object', c: 0 };
  }

  // deep by-value copy (for to_py / explicit conversion)
  encPlain(v: unknown, depth: number): WireValue {
    if (v === null || typeof v !== 'object' || depth > 100) return this.enc(v);
    if (metaOf(v)) return this.enc(v);
    if (Array.isArray(v)) return v.map((x) => this.encPlain(x, depth + 1));
    if (ArrayBuffer.isView(v) || v instanceof Date || v instanceof Map || v instanceof Set) return this.enc(v);
    const out = {};
    for (const k of Object.keys(v)) if (typeof (v as RecordValue)[k] !== 'function') setOwn(out, k, this.encPlain((v as RecordValue)[k], depth + 1));
    return out;
  }

  dec(x: unknown): unknown {
    if (x === null || typeof x !== 'object') return x;
    if (Array.isArray(x)) {
      const out = new Array(x.length);
      for (let i = 0; i < x.length; i++) out[i] = this.dec(x[i]);
      return out;
    }
    const record = x as Record<string, unknown>;
    let first;
    for (const k in record) { first = k; break; }
    if (first !== undefined && first.charCodeAt(0) === 36) {
      switch (first) {
        case '$r': { const ref = record as unknown as WireRef; return ref.o === 'js' ? jsDeref(ref.$r) : this.proxy(ref); }
        case '$f': return record.$f === 'nan' ? NaN : record.$f === 'inf' ? Infinity : -Infinity;
        case '$i': return BigInt(String(record.$i));
        case '$b': {
          const u8 = fromB64(String(record.$b));
          const C = (typeof record.dt === 'string' && Object.hasOwn(TA_CTORS, record.dt) && TA_CTORS[record.dt]) || Uint8Array;
          if (C === Uint8Array) return u8;
          const copy = u8.slice().buffer; // align
          return new C(copy);
        }
        case '$s': return new Set((record.$s as unknown[]).map((y) => this.dec(y)));
        case '$m': return new Map((record.$m as [unknown, unknown][]).map(([k, v]) => [this.dec(k), this.dec(v)]));
        case '$d': { const o = {}; const data = record.$d as Record<string, unknown>; for (const k in data) setOwn(o, k, this.dec(data[k])); return o; }
        case '$date': return new Date(String(record.$date));
        case '$u': return undefined;
        case '$na': return null;
      }
    }
    const out = {};
    for (const k in x) setOwn(out, k, this.dec(record[k]));
    return out;
  }

  // ------------------------------------------------------------ proxies
  proxy(ref: WireRef): ForeignProxy {
    const id = ref.$r;
    const w = this.proxies.get(id);
    const existing = w && w.deref();
    if (existing) {
      existing[FOREIGN].held.n++;
      return existing;
    }
    const p = makeProxy(this, ref);
    this.proxies.set(id, new WeakRef(p));
    return p;
  }

  // object operations
  getattr(meta: Reference, name: string) { return this.request({ op: 'get', ref: meta.id, name }); }
  setattr(meta: Reference, name: string, v: unknown) { this.request({ op: 'set', ref: meta.id, name, val: this.enc(v) }); }
  hasattr(meta: Reference, name: string): boolean { return this.request({ op: 'has', ref: meta.id, name }) as boolean; }
  getitem(meta: Reference, key: unknown) { return this.request({ op: 'item', ref: meta.id, key: this.enc(key) }); }
  setitem(meta: Reference, key: unknown, v: unknown) { this.request({ op: 'setitem', ref: meta.id, key: this.enc(key), val: this.enc(v) }); }
  call(meta: Reference, args: unknown[], kw: Keywords | null) {
    const msg: BridgeRequest = { op: 'call', ref: meta.id, args: args.map((a) => this.enc(a)) };
    if (kw) { msg.kw = {}; for (const k in kw) setOwn(msg.kw, k, this.enc(kw[k])); }
    return this.request(msg);
  }
  repr(meta: Reference): string { return this.request({ op: 'repr', ref: meta.id }) as string; }
  str(meta: Reference): string { return this.request({ op: 'str', ref: meta.id }) as string; }
  dir(meta: Reference): string[] { return this.request({ op: 'dir', ref: meta.id }) as string[]; }
  len(meta: Reference): number { return this.request({ op: 'len', ref: meta.id }) as number; }
  truthy(meta: Reference): boolean { return this.request({ op: 'bool', ref: meta.id }) as boolean; }
  tojs(meta: Reference) { return this.request({ op: 'tojs', ref: meta.id }); }
  binop(fn: string, a: unknown, b: unknown) { return this.request({ op: 'binop', fn, a: this.enc(a), b: this.enc(b) }); }
  unop(fn: string, a: unknown) { return this.request({ op: 'unop', fn, a: this.enc(a) }); }
  eq(a: unknown, b: unknown): boolean { return this.request({ op: 'eq', a: this.enc(a), b: this.enc(b) }) as boolean; }
  contains(meta: Reference, item: unknown): boolean { return this.request({ op: 'contains', ref: meta.id, key: this.enc(item) }) as boolean; }
  isinstance(x: unknown, T: unknown): boolean { return this.request({ op: 'isinst', a: this.enc(x), b: this.enc(T) }) as boolean; }
  *iterate(meta: Reference) {
    const it = this.request({ op: 'iter', ref: meta.id });
    const itId = metaOf(it)?.id;
    if (itId === undefined) throw new TypeError('krasl bridge: expected an iterator handle');
    while (true) {
      const chunk = this.request({ op: 'next', ref: itId, n: 256 });
      const batch = chunk as { items: unknown[]; done: boolean };
      yield* batch.items;
      if (batch.done) return;
    }
  }

  // ------------------------------------------------------------ krasl integration
  modInfo(mod: ModuleCtx, msg: BridgeRequest) {
    msg.mod = mod.id;
    if (!this.modulesSent.has(mod.id)) { msg.file = mod.file; this.modulesSent.add(mod.id); }
  }

  exec(mod: ModuleCtx, blkIndex: number, vals: unknown[]) {
    const b = mod.blocks[blkIndex];
    const msg: BridgeRequest = { op: 'exec', blk: blkIndex, vals: vals.map((v) => this.enc(v)) };
    this.modInfo(mod, msg);
    const key = mod.id + ':' + blkIndex;
    if (!this.blocksSent.has(key)) {
      msg.code = b.c; msg.mode = b.m; msg.ins = b.i; msg.outs = b.o; msg.ln = b.ln; msg.file = mod.file;
      if (b.e) msg.e = 1;
      this.blocksSent.add(key);
    }
    return this.request(msg);
  }

  use(mod: ModuleCtx, spec: string, alias: string | null, names: ImportNames | null) {
    const msg: BridgeRequest = { op: 'import', spec, alias, names };
    this.modInfo(mod, msg);
    msg.file = mod.file;
    const src = mod.source ? mod.source(/\.\w+$/.test(spec) ? spec : spec + '.py') : null;
    if (src != null) msg.src = src;
    return this.request(msg);
  }

  evalSource(mod: ModuleCtx, code: string) {
    const msg: BridgeRequest = { op: 'eval', code };
    this.modInfo(mod, msg);
    return this.request(msg);
  }
}

class BoundMethod {
  fn: Function;
  self: unknown;

  constructor(fn: Function, self: object) { this.fn = fn; this.self = self; }
}
class Plain {
  v: unknown;

  constructor(v: unknown) { this.v = v; }
}

const PROXY_TARGET_KEYS = ['prototype'];

function cacheable(v: unknown) {
  const m = metaOf(v);
  return m && (m.kind === 'm' || m.kind === 'f' || m.kind === 'c');
}

export function makeProxy(backend: RemoteBackend, ref: WireRef): ForeignProxy {
  const held = { backend, id: ref.$r, n: 1 };
  const meta: RemoteReference = {
    backend, id: ref.$r, type: ref.t ?? 'object', callable: !!ref.c, kind: ref.k, lang: backend.lang, held,
    cache: null,
  };
  const target = ref.c ? function () {} : {};
  const handler: ProxyHandler<object> = {
    get(_target, key) {
      if (typeof key === 'symbol') {
        if (key === FOREIGN) return meta;
        if (key === Symbol.iterator) return () => backend.iterate(meta);
        if (key === Symbol.toPrimitive) return (hint: string) => {
          if (hint === 'number') return Number(backend.str(meta));
          return backend.str(meta);
        };
        if (key === INSPECT) return () => backend.repr(meta);
        if (key === Symbol.toStringTag) return meta.type;
        return undefined;
      }
      switch (key) {
        case 'then': case 'constructor': case 'asymmetricMatch': case '$$typeof': case 'nodeType': case 'toJSON':
          if (key === 'toJSON') return () => backend.tojs(meta);
          return undefined;
        case 'toString': return () => backend.str(meta);
        case 'valueOf': return () => backend.tojs(meta);
        case 'prototype': return undefined;
      }
      if (meta.cache) { const c = meta.cache.get(key); if (c !== undefined) return c; }
      const v = backend.getattr(meta, key);
      if (meta.kind === 'm' && cacheable(v)) (meta.cache ||= new Map()).set(key, v);
      return v;
    },
    set(_target, key, v) {
      if (typeof key === 'symbol') return false;
      if (meta.cache) meta.cache.delete(key);
      backend.setattr(meta, key, v);
      return true;
    },
    has(_target, key) {
      if (typeof key === 'symbol') return key === FOREIGN;
      return backend.hasattr(meta, key);
    },
    apply(_target, _thisArg, args) { return backend.call(meta, args, null); },
    construct(_target, args) { return backend.call(meta, args, null) as object; },
    ownKeys() {
      const keys = new Set(backend.dir(meta));
      if (typeof target === 'function') for (const k of PROXY_TARGET_KEYS) keys.add(k);
      return [...keys];
    },
    getOwnPropertyDescriptor(t, key) {
      if (key === 'prototype' && typeof t === 'function') return Object.getOwnPropertyDescriptor(t, key);
      return { value: undefined, writable: true, enumerable: true, configurable: true };
    },
    deleteProperty(_target, key) { backend.request({ op: 'del', ref: meta.id, name: key }); return true; },
  };
  const p = new Proxy(target, handler);
  if (registry) registry.register(p, held);
  return p as ForeignProxy;
}
