// Lua backend: Lua 5.4 compiled to WebAssembly (wasmoon), running in-process.
// Calls between Krasl/JS and Lua are direct function calls (no serialization), so the
// exchange is very cheap; it works identically in Node and in the browser.
import { FOREIGN, KraslForeignError, setOwn } from './shared.js';
import { scanForeign } from '../compiler/foreign.js';

const LUA_PRELUDE = String.raw`
local K = {}
K.envs = {}
K.handles = {}
K.hcount = {}
K.nexth = 1
K.blocks = {}
local REF = "__krasl_ref"
-- wasmoon builds JS objects with obj[key] = value, so a "__proto__" key would replace the
-- object's prototype; it travels under this placeholder and the JS side restores it as a key
local PROTO_KEY = "\1__proto__"
local traceback = debug.traceback

function K.env(mod)
  local e = K.envs[mod]
  if not e then
    e = setmetatable({}, { __index = _G })
    K.envs[mod] = e
  end
  return e
end

local function newref(v, kind)
  local id = K.nexth
  K.nexth = id + 1
  K.handles[id] = v
  local callable = type(v) == "function"
  if not callable then
    local mt = getmetatable(v)
    callable = type(mt) == "table" and mt.__call ~= nil
  end
  return { [REF] = id, k = kind, c = callable }
end

-- convert a Lua value for JS: plain tables are copied, objects/functions become references
local function export(v, depth)
  local t = type(v)
  if t == "table" then
    local mt = getmetatable(v)
    if mt ~= nil then return newref(v, "obj") end
    depth = (depth or 0) + 1
    if depth > 64 then return newref(v, "obj") end
    local n = #v
    local count = 0
    for _ in pairs(v) do count = count + 1 end
    local out = {}
    if count == n then
      for i = 1, n do out[i] = export(v[i], depth) end
      if n == 0 then return K.EMPTY end
      return out
    end
    for k, x in pairs(v) do
      local kt = type(k)
      if k == "__proto__" then out[PROTO_KEY] = export(x, depth) -- see PROTO_KEY in the JS glue
      elseif kt == "string" then out[k] = export(x, depth)
      elseif kt == "number" then out[tostring(k)] = export(x, depth)
      end
    end
    return out
  elseif t == "function" then
    return newref(v, "fn")
  elseif t == "thread" then
    return newref(v, "obj")
  end
  return v
end
K.export = export

-- convert a value coming from JS: unwrap references to Lua objects
local function import(v)
  if type(v) == "table" then
    local id = rawget(v, REF)
    if id ~= nil and rawget(v, "__krasl_lua") then return K.handles[id] end
    for k, x in pairs(v) do
      if type(x) == "table" then v[k] = import(x) end
    end
  end
  return v
end
K.import = import

local function wrap(ok, ...)
  if ok then return { ok = true, r = export((...)) } end
  return { ok = false, err = tostring((...)) }
end

-- result of running a block: {ok, r, o}
local function finish(ok, r, outs)
  if not ok then return { ok = false, err = tostring(r) } end
  local o = nil
  if outs ~= nil then
    o = {}
    for k, v in pairs(outs) do o[k] = export(v) end
  end
  return { ok = true, r = export(r), o = o }
end

function K.compile(mod, blk, code, name)
  local env = K.env(mod)
  local fn, err = load(code, name, "t", env)
  if not fn then return { ok = false, err = err } end
  K.blocks[mod .. ":" .. blk] = fn
  return { ok = true }
end

function K.run(mod, blk, names, vals, setenv)
  local fn = K.blocks[mod .. ":" .. blk]
  vals = import(vals or {})
  local n = #names
  if setenv then
    local env = K.env(mod)
    for i = 1, n do env[names[i]] = vals[i] end
  end
  local args = {}
  for i = 1, n do args[i] = vals[i] end
  local ok, r, outs = xpcall(fn, traceback, table.unpack(args, 1, n))
  return finish(ok, r, outs)
end

function K.get(id, key)
  local o = K.handles[id]
  return wrap(xpcall(function() return o[key] end, traceback))
end
function K.set(id, key, val)
  local o = K.handles[id]
  return wrap(xpcall(function() o[key] = import(val) end, traceback))
end
function K.call(id, args, n, self)
  local f = K.handles[id]
  args = import(args or {})
  if self ~= nil then
    local s = K.handles[self]
    return wrap(xpcall(function() return f(s, table.unpack(args, 1, n)) end, traceback))
  end
  return wrap(xpcall(function() return f(table.unpack(args, 1, n)) end, traceback))
end
-- fast path: primitive results come back unwrapped, everything else as {ok=..., r=...}
local function fast(ok, r)
  if ok then
    local t = type(r)
    if t == "number" or t == "string" or t == "boolean" or r == nil then return r end
    return { ok = true, r = export(r) }
  end
  return { ok = false, err = tostring(r) }
end
function K.fcall(id, ...)
  return fast(xpcall(K.handles[id], traceback, ...))
end
function K.mcall(id, self, ...)
  return fast(xpcall(K.handles[id], traceback, K.handles[self], ...))
end
function K.fget(id, key)
  local o = K.handles[id]
  return fast(xpcall(function() return o[key] end, traceback))
end
function K.len(id) return #K.handles[id] end
function K.tostring(id) return tostring(K.handles[id]) end
function K.items(id)
  local o = K.handles[id]
  local out = {}
  local mt = getmetatable(o)
  local ok = xpcall(function()
    if type(o) == "table" and #o > 0 then
      for i, v in ipairs(o) do out[#out + 1] = { i, export(v) } end
    else
      for k, v in pairs(o) do out[#out + 1] = { export(k), export(v) } end
    end
  end, traceback)
  return out
end
function K.keys(id)
  local o = K.handles[id]
  local out = {}
  if type(o) == "table" then for k in pairs(o) do if type(k) == "string" then out[#out + 1] = k end end end
  local mt = getmetatable(o)
  if mt and type(mt.__index) == "table" then for k in pairs(mt.__index) do if type(k) == "string" and k:sub(1,2) ~= "__" then out[#out + 1] = k end end end
  return out
end
function K.release(id) K.handles[id] = nil end
local BINOPS = {
  add = function(a, b) return a + b end, sub = function(a, b) return a - b end,
  mul = function(a, b) return a * b end, truediv = function(a, b) return a / b end,
  mod = function(a, b) return a % b end, pow = function(a, b) return a ^ b end,
  floordiv = function(a, b) return a // b end, eq = function(a, b) return a == b end,
  concat = function(a, b) return a .. b end,
}
function K.binop(op, a, b)
  a = import(a); b = import(b)
  return wrap(xpcall(BINOPS[op], traceback, a, b))
end
function K.eval(mod, code)
  local env = K.env(mod)
  local fn, err = load("return " .. code, "=repl", "t", env)
  if not fn then fn, err = load(code, "=repl", "t", env) end
  if not fn then return { ok = false, err = err } end
  return wrap(xpcall(fn, traceback))
end
function K.use(mod, spec, path, code, bind)
  local ok, r
  if code ~= nil then
    local fn, err = load(code, "@" .. path, "t", K.env(mod))
    if not fn then return { ok = false, err = err } end
    ok, r = xpcall(fn, traceback)
  else
    ok, r = xpcall(function() return require(spec) end, traceback)
  end
  if not ok then return { ok = false, err = tostring(r) } end
  K.env(mod)[bind] = r
  if type(r) == "table" then return { ok = true, r = newref(r, getmetatable(r) and "obj" or "mod") } end
  return { ok = true, r = export(r) }
end
function K.envget(mod, name)
  return export(K.env(mod)[name])
end
K.EMPTY = {}
__krasl = K
return K
`;

function hasTopLevelReturn(code) {
  const { tokens } = scanForeign('lua', code, 0);
  let depth = 0;
  for (const t of tokens) {
    if (t.t !== 'id') continue;
    if (t.v === 'function' || t.v === 'do' || t.v === 'then' || t.v === 'repeat') depth++;
    else if (t.v === 'end' || t.v === 'until') depth = Math.max(0, depth - 1);
    else if (t.v === 'return' && depth === 0 && t.depth === 0) return true;
  }
  return false;
}

function isSingleExpression(code) {
  const c = code.trim();
  if (!c || /\n/.test(c)) return !/^(local|function|for|while|if|repeat|return|do)\b/.test(c) && !/\n/.test(c);
  if (/^(local|function|for|while|if|repeat|return|do|goto)\b/.test(c)) return false;
  // assignment at top level?  x = 1  (but not x == 1)
  const { tokens } = scanForeign('lua', c, 0);
  for (const t of tokens) if (t.t === 'op' && t.v === '=' && t.depth === 0) return false;
  return true;
}

const PROTO_KEY = '\u0001__proto__'; // stands in for a Lua "__proto__" key (see the Lua prelude)
const registry = typeof FinalizationRegistry !== 'undefined' ? new FinalizationRegistry((h) => h.be.release(h.id)) : null;

export class LuaBackend {
  constructor(rt, opts = {}) {
    this.lang = 'lua';
    this.rt = rt;
    this.opts = opts;
    /** @type {import('wasmoon').LuaEngine} engine (set by init(); null until then) */
    this.engine = /** @type {any} */ (null);
    /** @type {any} the `__krasl` helper table inside the Lua state (set by init()) */
    this.K = null;
    this.compiled = new Set();
    this.paths = new Set();
  }

  async init() {
    if (this.engine) return;
    const wasmoon = await import('wasmoon');
    /** @type {typeof import('wasmoon')} */
    this.wasmoon = wasmoon;
    const factory = new wasmoon.LuaFactory(this.opts.wasmUrl);
    const engine = await factory.createEngine({ injectObjects: false, enableProxy: true });
    this.engine = engine;
    const g = engine.global;
    const rt = this.rt;
    g.set('__krasl_write', (s) => { rt.writeOut(String(s)); });
    g.set('__krasl_readfile', (p) => {
      if (!rt.host.readFile) return undefined;
      try { return rt.host.readFile(p); } catch { return undefined; }
    });
    engine.doStringSync(LUA_PRELUDE);
    engine.doStringSync(String.raw`
      local write = __krasl_write
      function print(...)
        local n = select("#", ...)
        local parts = {}
        for i = 1, n do parts[i] = tostring((select(i, ...))) end
        write(table.concat(parts, "\t") .. "\n")
      end
      io.write = function(...)
        local n = select("#", ...)
        for i = 1, n do write(tostring((select(i, ...)))) end
        return io
      end
      -- load modules from the real filesystem (pure-Lua packages, LuaRocks trees)
      local readfile = __krasl_readfile
      table.insert(package.searchers, 2, function(name)
        local fname = name:gsub("%.", "/")
        local tried = {}
        for template in package.path:gmatch("[^;]+") do
          local path = template:gsub("%?", fname)
          local src = readfile(path)
          if src then
            local fn, err = load(src, "@" .. path)
            if not fn then error(err) end
            return fn, path
          end
          tried[#tried + 1] = "\n\tno file '" .. path .. "'"
        end
        return table.concat(tried)
      end)
    `);
    const K = g.get('__krasl');
    this.K = K;
    const cwd = rt.host.cwd || '.';
    this.addPath(cwd);
    this.addPath(cwd + '/lua_modules/share/lua/5.4');
  }

  addPath(dir) {
    if (!dir || this.paths.has(dir)) return;
    this.paths.add(dir);
    const d = dir.replace(/\\/g, '/');
    this.engine.doStringSync(`package.path = ${JSON.stringify(`${d}/?.lua;${d}/?/init.lua;`)} .. package.path`);
  }

  ensure() {
    if (!this.K) throw new Error("krasl: Lua is not initialized (call `await krasl.ready(['lua'])` first)");
  }

  // ---- marshalling ----
  toLua(v, depth = 0) {
    if (v === null || v === undefined) return undefined;
    const t = typeof v;
    if (t !== 'object' && t !== 'function') return t === 'bigint' ? Number(v) : v;
    const lm = v[LUAREF];
    if (lm) return this.wasmoon.decorateProxy({ __krasl_ref: lm.id, __krasl_lua: true }, { proxy: false });
    if (v[FOREIGN]) return this.wasmoon.decorateProxy(v, { proxy: true });
    if (t === 'function') return v;
    if (Array.isArray(v)) {
      if (depth > 64) return v;
      return this.wasmoon.decorateProxy(v.map((x) => this.toLua(x, depth + 1)), { proxy: false });
    }
    const p = Object.getPrototypeOf(v);
    if (p === Object.prototype || p === null) {
      if (depth > 64) return v;
      const o = {};
      for (const k in v) setOwn(o, k, this.toLua(v[k], depth + 1));
      return this.wasmoon.decorateProxy(o, { proxy: false });
    }
    return v; // class instances, Maps, DOM nodes...: passed by reference (userdata proxy)
  }

  fromLua(v) {
    if (v === null || v === undefined || typeof v !== 'object') return v === undefined ? null : v;
    if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = this.fromLua(v[i]); return v; }
    if (Object.getPrototypeOf(v) !== Object.prototype) return v; // JS object passed through Lua
    if (v.__krasl_ref !== undefined) return this.proxy(v.__krasl_ref, v.k, v.c);
    for (const k of Object.keys(v)) {
      if (k === PROTO_KEY) { const x = v[k]; delete v[k]; setOwn(v, '__proto__', this.fromLua(x)); } else v[k] = this.fromLua(v[k]);
    }
    return v;
  }

  unwrap(res) {
    if (!res.ok) throw new KraslForeignError('lua', { type: 'LuaError', msg: String(res.err).split('\n')[0], tb: String(res.err) });
    return this.fromLua(res.r);
  }

  proxy(id, kind, callable) {
    const be = this;
    const K = this.K;
    const meta = { backend: this, id, kind, lang: 'lua', type: kind === 'fn' ? 'function' : 'table', callable: !!callable };
    if (kind === 'fn') {
      const f = function (...args) { return be.callRef(id, args, null); };
      f[LUAREF] = meta;
      f[FOREIGN_LUA] = true;
      Object.defineProperty(f, LUA_FN_KEY, { value: true });
      if (registry) registry.register(f, { be, id });
      return f;
    }
    const target = callable ? function () {} : {};
    const p = new Proxy(target, {
      get(t, key) {
        if (key === LUAREF) return meta;
        if (key === FOREIGN) return meta;
        if (typeof key === 'symbol') {
          if (key === Symbol.iterator) return function* () { for (const [k, v] of be.items(id)) yield (typeof k === 'number' ? v : k); };
          if (key === Symbol.for('nodejs.util.inspect.custom')) return () => be.str(meta);
          if (key === Symbol.toPrimitive) return () => be.str(meta);
          return undefined;
        }
        if (key === 'then' || key === 'toJSON') return key === 'toJSON' ? () => be.tojs(meta) : undefined;
        if (key === 'toString') return () => be.str(meta);
        const v = be.fget(id, key);
        if (kind === 'obj' && typeof v === 'function' && v[LUAREF]) {
          // object method: bind self (Lua's obj:method() convention)
          const fid = v[LUAREF].id;
          const bound = (...args) => be.callRef(fid, args, id);
          bound[LUAREF] = v[LUAREF];
          return bound;
        }
        return v;
      },
      set(t, key, v) { be.unwrap(K.set(id, key, be.toLua(v))); return true; },
      apply(t, self, args) { return be.callRef(id, args, null); },
      has(t, key) { return typeof key === 'string' && be.unwrap(K.get(id, key)) !== null; },
      ownKeys() { return [...K.keys(id), ...(callable ? ['prototype'] : [])]; },
      getOwnPropertyDescriptor(t, key) {
        if (key === 'prototype' && callable) return Object.getOwnPropertyDescriptor(t, key);
        return { value: undefined, writable: true, enumerable: true, configurable: true };
      },
    });
    if (registry) registry.register(p, { be, id });
    return p;
  }

  release(id) { try { this.K.release(id); } catch {} }

  callRef(id, args, selfId) {
    let simple = true;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const t = typeof a;
      if (a === null || a === undefined) args[i] = undefined;
      else if (t !== 'number' && t !== 'string' && t !== 'boolean') { simple = false; break; }
    }
    if (simple) {
      const res = selfId == null ? this.K.fcall(id, ...args) : this.K.mcall(id, selfId, ...args);
      if (res === null || res === undefined || typeof res !== 'object') return res ?? null;
      return this.unwrap(res);
    }
    const res = this.K.call(id, this.toLua(args), args.length, selfId ?? undefined);
    return this.unwrap(res);
  }
  fget(id, key) {
    const res = this.K.fget(id, key);
    if (res === null || res === undefined || typeof res !== 'object') return res ?? null;
    return this.unwrap(res);
  }

  items(id) { return this.K.items(id).map(([k, v]) => [k, this.fromLua(v)]); }

  // ---- backend interface used by the core ----
  getattr(meta, name) { return this.fget(meta.id, name); }
  setattr(meta, name, v) { this.unwrap(this.K.set(meta.id, name, this.toLua(v))); }
  getitem(meta, key) { return this.unwrap(this.K.get(meta.id, typeof key === 'number' ? key + 1 : key)); }
  setitem(meta, key, v) { this.unwrap(this.K.set(meta.id, typeof key === 'number' ? key + 1 : key, this.toLua(v))); }
  call(meta, args, kw) { if (kw) args = [...args, kw]; return this.callRef(meta.id, args.slice(), null); }
  str(meta) { return this.K.tostring(meta.id); }
  repr(meta) { return this.K.tostring(meta.id); }
  len(meta) { return this.K.len(meta.id); }
  dir(meta) { return this.K.keys(meta.id); }
  tojs(meta) {
    const out = {};
    /** @type {any[] | null} */
    let arr = null;
    for (const [k, v] of this.items(meta.id)) {
      if (typeof k === 'number') (arr ||= []).push(this.rt.tojs(v));
      else setOwn(out, k, this.rt.tojs(v));
    }
    return arr && !Object.keys(out).length ? arr : out;
  }
  truthy() { return true; }
  binop(fn, a, b) { return this.unwrap(this.K.binop(fn, this.toLua(a), this.toLua(b))); }
  eq(a, b) { return this.unwrap(this.K.binop('eq', this.toLua(a), this.toLua(b))); }
  contains(meta, item) { return this.getitem(meta, item) !== null; }

  exec(mod, i, vals) {
    this.ensure();
    const b = mod.blocks[i];
    const key = mod.id + ':' + i;
    if (!this.compiled.has(key)) {
      if (mod.file && !this.paths.has(mod.file)) this.addPath(dirname(mod.file));
      let code = b.c;
      const ins = b.i || [];
      const prefix = ins.length ? `local ${ins.join(', ')} = ...; ` : '';
      const topReturn = hasTopLevelReturn(code);
      if ((b.m === 'eval' || b.e) && !topReturn && isSingleExpression(code)) {
        code = `return ${code}`;
      } else if (b.o && b.o.length && !topReturn) {
        code += `\nreturn nil, { ${b.o.map((n) => `[${JSON.stringify(n)}] = ${n}`).join(', ')} }`;
      }
      const chunk = '\n'.repeat(Math.max(0, (b.ln || 1) - 1)) + prefix + code;
      const name = '@' + (mod.file || 'krasl');
      const res = this.K.compile(mod.id, i, chunk, name);
      if (!res.ok) throw new KraslForeignError('lua', { type: 'LuaSyntaxError', msg: res.err });
      this.compiled.add(key);
    }
    const res = this.K.run(mod.id, i, b.i || [], this.toLua(vals), b.m === 'mod');
    if (!res.ok) throw new KraslForeignError('lua', { type: 'LuaError', msg: String(res.err).split('\n')[0], tb: String(res.err) });
    const out = { r: this.fromLua(res.r) };
    if (res.o) out.o = this.fromLua(res.o);
    if (b.o && b.o.length) {
      out.o ||= {};
      // names assigned as globals live in the module env
      for (const n of b.o) if (!(n in out.o)) out.o[n] = this.fromLua(this.K.envget(mod.id, n));
    }
    return out;
  }

  use(mod, spec, alias, names) {
    this.ensure();
    if (mod.file) this.addPath(dirname(mod.file));
    const bindName = alias || spec.replace(/^.*[\\/]/, '').replace(/\.lua$/, '').replace(/\W/g, '_');
    let res;
    if (/[\\/]|\.lua$/.test(spec)) {
      const base = mod.file ? dirname(mod.file) : (this.rt.host.cwd || '.');
      let path = /^([a-zA-Z]:)?[\\/]/.test(spec) ? spec : `${base}/${spec}`;
      path = path.replace(/\\/g, '/');
      if (!path.endsWith('.lua')) path += '.lua';
      const embedded = mod.source ? mod.source(/\.lua$/.test(spec) ? spec : spec + '.lua') : null;
      const src = embedded != null ? embedded : (this.rt.host.readFile ? this.rt.host.readFile(path) : null);
      if (src == null) throw new Error(`krasl: cannot read Lua file ${path}`);
      res = this.K.use(mod.id, spec, path, src, bindName);
    } else {
      res = this.K.use(mod.id, spec, undefined, undefined, bindName);
    }
    // module tables are kept by reference so their state stays live
    const v = this.unwrap(res);
    if (names) {
      const out = {};
      for (const [n, as] of names) out[as] = v[n];
      return out;
    }
    return v;
  }

  evalSource(mod, code) { this.ensure(); return this.unwrap(this.K.eval(mod.id, code)); }
}

const LUAREF = Symbol('krasl.luaref');
const FOREIGN_LUA = Symbol('krasl.lua');
const LUA_FN_KEY = Symbol.for('krasl.luafn');
function dirname(p) { return String(p).replace(/\\/g, '/').replace(/\/[^/]*$/, '') || '.'; }
