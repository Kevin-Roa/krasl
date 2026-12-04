// Generic bridge to an out-of-process (or in-process) language host speaking the Krasl
// bridge protocol (see src/hosts/krasl_host.py). Used for Python and R.
//
// Values cross by value when they are plain data (numbers, strings, lists, dicts, typed
// arrays) and by reference otherwise (functions, class instances, modules, data frames).
// References are wrapped in JS Proxies so they feel native: attribute access, calls,
// indexing, iteration and printing all work, and are garbage-collected across the bridge.

export const FOREIGN = Symbol.for('krasl.foreign');
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

// ---- JS-side handle table (objects referenced from other languages) ----
let nextJsId = 1;
const jsHandles = new Map(); // id -> {obj, n}
const jsIds = new Map(); // obj -> id

export function jsRef(obj) {
  let id = jsIds.get(obj);
  if (id === undefined) {
    id = nextJsId++;
    jsIds.set(obj, id);
    jsHandles.set(id, { obj, n: 1 });
  } else jsHandles.get(id).n++;
  return id;
}
export function jsDeref(id) {
  const h = jsHandles.get(id);
  if (!h) throw new ReferenceError(`krasl: stale JS object reference #${id}`);
  return h.obj;
}
export function jsRelease(items) {
  for (const [id, n] of items) {
    const h = jsHandles.get(id);
    if (!h) continue;
    h.n -= n;
    if (h.n <= 0) { jsHandles.delete(id); jsIds.delete(h.obj); }
  }
}

export class KraslForeignError extends Error {
  constructor(lang, info) {
    const msg = info.msg ?? info.message ?? String(info);
    super(`${info.type || 'Error'}: ${msg}`);
    this.name = `${{ py: 'Python', r: 'R', lua: 'Lua' }[lang] || lang}Error`;
    this.lang = lang;
    this.type = info.type || 'Error';
    this.foreignMessage = msg;
    this.traceback = info.tb || null;
    this.foreignRef = info.ref || null;
    if (info.tb) this.stack = `${this.name}: ${this.message}\n${info.tb.trimEnd().split('\n').map((l) => '    | ' + l).join('\n')}\n${(this.stack || '').split('\n').slice(1).join('\n')}`;
  }
}

const isPlainObject = (v) => {
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};

const TA_CODES = new Map([
  [Float64Array, 'f8'], [Float32Array, 'f4'], [Int32Array, 'i4'], [Int16Array, 'i2'], [Int8Array, 'i1'],
  [Uint32Array, 'u4'], [Uint16Array, 'u2'], [Uint8Array, 'u1'], [Uint8ClampedArray, 'u1'], [BigInt64Array, 'i8'], [BigUint64Array, 'u8'],
]);
const TA_CTORS = { f8: Float64Array, f4: Float32Array, i4: Int32Array, i2: Int16Array, i1: Int8Array, u4: Uint32Array, u2: Uint16Array, u1: Uint8Array, i8: BigInt64Array, u8: BigUint64Array };

function toB64(u8) {
  if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b64) {
  if (typeof Buffer !== 'undefined') { const b = Buffer.from(b64, 'base64'); return new Uint8Array(b.buffer, b.byteOffset, b.byteLength); }
  const s = atob(b64); const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}

const registry = typeof FinalizationRegistry !== 'undefined' ? new FinalizationRegistry((held) => held.backend.queueRelease(held)) : null;

export class RemoteBackend {
  /**
   * @param {string} lang 'py' | 'r'
   * @param {{request(msg, backend): any, send(msg): void}} transport
   */
  constructor(lang, transport, runtime) {
    this.lang = lang;
    this.transport = transport;
    this.rt = runtime;
    this.proxies = new Map(); // remote id -> WeakRef(proxy)
    this.pendingRelease = [];
    this.modulesSent = new Set();
    this.blocksSent = new Set();
  }

  // ------------------------------------------------------------ messaging
  request(msg) {
    if (this.pendingRelease.length) { msg.rel = this.pendingRelease; this.pendingRelease = []; }
    const res = this.transport.request(msg, this);
    if (res.err) throw this.makeError(res.err);
    return this.dec(res.ok);
  }

  makeError(err) {
    if (err.js && err.ref) {
      // a JS error that went through the foreign language and came back
    }
    const e = new KraslForeignError(this.lang, err);
    if (err.ref) e.foreignObject = this.dec(err.ref);
    return e;
  }

  queueRelease(held) {
    this.pendingRelease.push([held.id, held.n]);
    const w = this.proxies.get(held.id);
    if (w && !w.deref()) this.proxies.delete(held.id);
  }

  // handle a request coming *from* the foreign language (callbacks into JS)
  handleRequest(m) {
    if (m.rel) jsRelease(m.rel);
    const op = m.op;
    if (op === 'noop') return undefined;
    if (op === 'out') {
      this.rt.writeOut(m.data, m.fd);
      return undefined;
    }
    try {
      const v = this.serve(m);
      return { re: m.id, ok: this.enc(v) };
    } catch (e) {
      const err = { type: e?.type && e.lang ? e.type : (e?.name || 'Error'), msg: e?.foreignMessage ?? e?.message ?? String(e), stack: e?.stack };
      if (e instanceof KraslForeignError && e.lang === this.lang && e.foreignRef) err.pyref = e.foreignRef.$r;
      return { re: m.id, err };
    }
  }

  serve(m) {
    const obj = m.ref !== undefined ? jsDeref(m.ref) : undefined;
    switch (m.op) {
      case 'call': {
        const args = m.args ? m.args.map((a) => this.dec(a)) : [];
        const kw = m.kw ? Object.fromEntries(Object.entries(m.kw).map(([k, v]) => [k, this.dec(v)])) : null;
        const self = m.self !== undefined ? jsDeref(m.self) : undefined;
        if (kw) return this.rt.callKw(obj, args, kw, self);
        return Reflect.apply(obj, self, args);
      }
      case 'new': return Reflect.construct(obj, (m.args || []).map((a) => this.dec(a)));
      case 'get': {
        const v = obj[m.name];
        if (typeof v === 'function' && typeof obj === 'object' && obj !== null && !v[FOREIGN]) return new BoundMethod(v, obj);
        return v;
      }
      case 'set': obj[m.name] = this.dec(m.val); return null;
      case 'item': return this.rt.idx(obj, this.dec(m.key));
      case 'setitem': this.rt.setidx(obj, this.dec(m.key), this.dec(m.val)); return null;
      case 'has': return m.key !== undefined ? this.rt.has(obj, this.dec(m.key)) : (m.name in Object(obj));
      case 'len': return this.rt.builtins.len(obj);
      case 'repr': return this.rt.repr(obj);
      case 'str': return this.rt.fmt(obj);
      case 'dir': return Object.keys(obj ?? {});
      case 'iter': return this.rt.iter(obj)[Symbol.iterator]();
      case 'next': {
        const items = [];
        const n = m.n || 64;
        let done = false;
        for (let i = 0; i < n; i++) { const r = obj.next(); if (r.done) { done = true; break; } items.push(r.value); }
        return { items, done };
      }
      case 'topy': return new Plain(obj);
      case 'eval': return this.rt.jsEval(m.code);
    }
    throw new Error(`krasl bridge: unknown op ${m.op}`);
  }

  // ------------------------------------------------------------ encoding
  enc(v, depth = 0) {
    if (v === null || v === undefined) return null;
    switch (typeof v) {
      case 'boolean': case 'string': return v;
      case 'number': return Number.isFinite(v) ? v : { $f: Number.isNaN(v) ? 'nan' : v > 0 ? 'inf' : '-inf' };
      case 'bigint': return { $i: v.toString() };
      case 'symbol': return v.description ?? String(v);
      case 'function': {
        const meta = v[FOREIGN];
        if (meta && meta.backend === this) return { $r: meta.id, o: this.lang };
        if (meta) return { $r: jsRef(v), o: 'js', t: meta.type || 'function', c: 1 };
        return { $r: jsRef(v), o: 'js', t: v.name || 'function', c: 1 };
      }
    }
    // object
    const meta = v[FOREIGN];
    if (meta) {
      if (meta.backend === this) return { $r: meta.id, o: this.lang };
      return { $r: jsRef(v), o: 'js', t: meta.type || 'object', c: meta.callable ? 1 : 0 };
    }
    if (Array.isArray(v)) {
      if (depth > 200) return { $r: jsRef(v), o: 'js', t: 'Array' };
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i++) out[i] = this.enc(v[i], depth + 1);
      return out;
    }
    if (v instanceof BoundMethod) return { $r: jsRef(v.fn), o: 'js', t: v.fn.name || 'function', c: 1, self: jsRef(v.self) };
    if (v instanceof Plain) return this.encPlain(v.v, 0);
    if (isPlainObject(v) && v.$slice) return { $sl: v.$slice.map((x) => (x === undefined ? null : x)) };
    if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      const code = TA_CODES.get(v.constructor) || 'u1';
      const u8 = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      const o = { $b: toB64(u8), dt: code };
      if (!(v instanceof Uint8Array)) o.ta = 1;
      return o;
    }
    if (v instanceof ArrayBuffer) return { $b: toB64(new Uint8Array(v)), dt: 'u1' };
    if (v instanceof Date) return { $date: v.toISOString() };
    if (v instanceof Map) return { $m: [...v].map(([k, x]) => [this.enc(k, depth + 1), this.enc(x, depth + 1)]) };
    if (v instanceof Set) return { $s: [...v].map((x) => this.enc(x, depth + 1)) };
    if (isPlainObject(v)) {
      if (depth > 200) return { $r: jsRef(v), o: 'js', t: 'Object' };
      const out = {};
      let dollar = false;
      for (const k in v) {
        if (k.charCodeAt(0) === 36) dollar = true;
        const x = v[k];
        if (x !== undefined) out[k] = this.enc(x, depth + 1);
      }
      return dollar ? { $d: out } : out;
    }
    return { $r: jsRef(v), o: 'js', t: v.constructor?.name || 'object', c: 0 };
  }

  // deep by-value copy (for to_py / explicit conversion)
  encPlain(v, depth) {
    if (v === null || typeof v !== 'object' || depth > 100) return this.enc(v);
    if (v[FOREIGN]) return this.enc(v);
    if (Array.isArray(v)) return v.map((x) => this.encPlain(x, depth + 1));
    if (ArrayBuffer.isView(v) || v instanceof Date || v instanceof Map || v instanceof Set) return this.enc(v);
    const out = {};
    for (const k of Object.keys(v)) if (typeof v[k] !== 'function') out[k] = this.encPlain(v[k], depth + 1);
    return out;
  }

  dec(x) {
    if (x === null || typeof x !== 'object') return x;
    if (Array.isArray(x)) {
      const out = new Array(x.length);
      for (let i = 0; i < x.length; i++) out[i] = this.dec(x[i]);
      return out;
    }
    let first;
    for (const k in x) { first = k; break; }
    if (first !== undefined && first.charCodeAt(0) === 36) {
      switch (first) {
        case '$r': return x.o === 'js' ? jsDeref(x.$r) : this.proxy(x);
        case '$f': return x.$f === 'nan' ? NaN : x.$f === 'inf' ? Infinity : -Infinity;
        case '$i': return BigInt(x.$i);
        case '$b': {
          const u8 = fromB64(x.$b);
          const C = TA_CTORS[x.dt] || Uint8Array;
          if (C === Uint8Array) return u8;
          const copy = u8.slice().buffer; // align
          return new C(copy);
        }
        case '$s': return new Set(x.$s.map((y) => this.dec(y)));
        case '$m': return new Map(x.$m.map(([k, v]) => [this.dec(k), this.dec(v)]));
        case '$d': { const o = {}; for (const k in x.$d) o[k] = this.dec(x.$d[k]); return o; }
        case '$date': return new Date(x.$date);
        case '$u': return undefined;
        case '$na': return null;
      }
    }
    const out = {};
    for (const k in x) out[k] = this.dec(x[k]);
    return out;
  }

  // ------------------------------------------------------------ proxies
  proxy(ref) {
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
  getattr(meta, name) { return this.request({ op: 'get', ref: meta.id, name }); }
  setattr(meta, name, v) { this.request({ op: 'set', ref: meta.id, name, val: this.enc(v) }); }
  hasattr(meta, name) { return this.request({ op: 'has', ref: meta.id, name }); }
  getitem(meta, key) { return this.request({ op: 'item', ref: meta.id, key: this.enc(key) }); }
  setitem(meta, key, v) { this.request({ op: 'setitem', ref: meta.id, key: this.enc(key), val: this.enc(v) }); }
  call(meta, args, kw) {
    const msg = { op: 'call', ref: meta.id, args: args.map((a) => this.enc(a)) };
    if (kw) { msg.kw = {}; for (const k in kw) msg.kw[k] = this.enc(kw[k]); }
    return this.request(msg);
  }
  repr(meta) { return this.request({ op: 'repr', ref: meta.id }); }
  str(meta) { return this.request({ op: 'str', ref: meta.id }); }
  dir(meta) { return this.request({ op: 'dir', ref: meta.id }); }
  len(meta) { return this.request({ op: 'len', ref: meta.id }); }
  truthy(meta) { return this.request({ op: 'bool', ref: meta.id }); }
  tojs(meta) { return this.request({ op: 'tojs', ref: meta.id }); }
  binop(fn, a, b) { return this.request({ op: 'binop', fn, a: this.enc(a), b: this.enc(b) }); }
  unop(fn, a) { return this.request({ op: 'unop', fn, a: this.enc(a) }); }
  eq(a, b) { return this.request({ op: 'eq', a: this.enc(a), b: this.enc(b) }); }
  contains(meta, item) { return this.request({ op: 'contains', ref: meta.id, key: this.enc(item) }); }
  isinstance(x, T) { return this.request({ op: 'isinst', a: this.enc(x), b: this.enc(T) }); }
  *iterate(meta) {
    const it = this.request({ op: 'iter', ref: meta.id });
    const itId = it[FOREIGN].id;
    while (true) {
      const chunk = this.request({ op: 'next', ref: itId, n: 256 });
      yield* chunk.items;
      if (chunk.done) return;
    }
  }

  // ------------------------------------------------------------ krasl integration
  modInfo(mod, msg) {
    msg.mod = mod.id;
    if (!this.modulesSent.has(mod.id)) { msg.file = mod.file; this.modulesSent.add(mod.id); }
  }

  exec(mod, blkIndex, vals) {
    const b = mod.blocks[blkIndex];
    const msg = { op: 'exec', blk: blkIndex, vals: vals.map((v) => this.enc(v)) };
    this.modInfo(mod, msg);
    const key = mod.id + ':' + blkIndex;
    if (!this.blocksSent.has(key)) {
      msg.code = b.c; msg.mode = b.m; msg.ins = b.i; msg.outs = b.o; msg.ln = b.ln; msg.file = mod.file;
      if (b.e) msg.e = 1;
      this.blocksSent.add(key);
    }
    return this.request(msg);
  }

  use(mod, spec, alias, names) {
    const msg = { op: 'import', spec, alias, names };
    this.modInfo(mod, msg);
    msg.file = mod.file;
    const src = mod.source ? mod.source(/\.\w+$/.test(spec) ? spec : spec + '.py') : null;
    if (src != null) msg.src = src;
    return this.request(msg);
  }

  evalSource(mod, code) {
    const msg = { op: 'eval', code };
    this.modInfo(mod, msg);
    return this.request(msg);
  }
}

class BoundMethod {
  constructor(fn, self) { this.fn = fn; this.self = self; }
}
class Plain {
  constructor(v) { this.v = v; }
}

const PROXY_TARGET_KEYS = ['prototype'];

function cacheable(v) {
  const m = v && (typeof v === 'function' || typeof v === 'object') && v[FOREIGN];
  return m && (m.kind === 'm' || m.kind === 'f' || m.kind === 'c');
}

export function makeProxy(backend, ref) {
  const held = { backend, id: ref.$r, n: 1 };
  const meta = {
    backend, id: ref.$r, type: ref.t, callable: !!ref.c, kind: ref.k, lang: backend.lang, held,
    cache: null,
  };
  const target = ref.c ? function () {} : {};
  const handler = {
    get(t, key) {
      if (typeof key === 'symbol') {
        if (key === FOREIGN) return meta;
        if (key === Symbol.iterator) return () => backend.iterate(meta);
        if (key === Symbol.toPrimitive) return (hint) => {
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
    set(t, key, v) {
      if (typeof key === 'symbol') return false;
      if (meta.cache) meta.cache.delete(key);
      backend.setattr(meta, key, v);
      return true;
    },
    has(t, key) {
      if (typeof key === 'symbol') return key === FOREIGN;
      return backend.hasattr(meta, key);
    },
    apply(t, thisArg, args) { return backend.call(meta, args, null); },
    construct(t, args) { return backend.call(meta, args, null); },
    ownKeys() {
      const keys = new Set(backend.dir(meta));
      if (typeof target === 'function') for (const k of PROXY_TARGET_KEYS) keys.add(k);
      return [...keys];
    },
    getOwnPropertyDescriptor(t, key) {
      if (key === 'prototype' && typeof t === 'function') return Object.getOwnPropertyDescriptor(t, key);
      return { value: undefined, writable: true, enumerable: true, configurable: true };
    },
    deleteProperty(t, key) { backend.request({ op: 'del', ref: meta.id, name: key }); return true; },
  };
  const p = new Proxy(target, handler);
  if (registry) registry.register(p, held);
  return p;
}
