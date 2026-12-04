// Krasl runtime for browsers (and other JS hosts without subprocesses).
//   Python -> Pyodide (CPython compiled to WebAssembly), in-process & synchronous
//   R      -> webR (R compiled to WebAssembly), asynchronous (R blocks are awaited)
//   Lua    -> wasmoon (Lua 5.4 compiled to WebAssembly), in-process & synchronous
//   JS/TS  -> native; npm packages are loaded from an ESM CDN (esm.sh by default)
import * as core from './core.js';
import { RemoteBackend, KraslForeignError } from './remote.js';
import { LuaBackend } from './lua.js';
import { PyodideTransport } from './inproc.js';
import { PY_HOST } from '../hosts/sources.js';

export * from './core.js';

export const config = {
  pyodideUrl: 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs',
  pyodideOptions: {},
  webrUrl: 'https://webr.r-wasm.org/v0.6.1/webr.mjs',
  webrOptions: {},
  wasmoonWasmUrl: 'https://cdn.jsdelivr.net/npm/wasmoon@1.16.0/dist/glue.wasm',
  esmCdn: 'https://esm.sh/',
};
export function configure(opts) { Object.assign(config, opts); }

// ---------------------------------------------------------------- output
let lineBuf = { 1: '', 2: '' };
let outputSink = null;
export function setOutput(fn) { outputSink = fn; }
function emit(s, fd) {
  if (outputSink) { outputSink(s, fd); return; }
  lineBuf[fd] += s;
  let i;
  while ((i = lineBuf[fd].indexOf('\n')) >= 0) {
    const line = lineBuf[fd].slice(0, i);
    lineBuf[fd] = lineBuf[fd].slice(i + 1);
    (fd === 2 ? console.error : console.log)(line);
  }
}

function syncFetchText(url) {
  if (typeof XMLHttpRequest === 'undefined') {
    throw new Error(`krasl: cannot synchronously read ${url} in this environment`);
  }
  const xhr = new XMLHttpRequest();
  xhr.open('GET', url, false);
  xhr.send(null);
  if (xhr.status >= 200 && xhr.status < 300) return xhr.responseText;
  throw new Error(`krasl: failed to load ${url} (HTTP ${xhr.status})`);
}

const baseUrl = typeof location !== 'undefined' ? location.href : 'file:///';
core.setHost({
  name: 'browser',
  writeOut: (s) => emit(s, 1),
  writeErr: (s) => emit(s, 2),
  args: [],
  env: {},
  cwd: baseUrl.replace(/[^/]*$/, ''),
  cwdUrl: baseUrl,
  readFile: (p) => syncFetchText(new URL(p, baseUrl).href),
  fileOf: (url) => url,
  inlineFiles: true,
  atExit: (fn) => { if (typeof addEventListener === 'function') addEventListener('pagehide', fn); },
});

// ---------------------------------------------------------------- Python (Pyodide)
let py = null;
let pyodide = null;
async function pyReady(rt, mod) {
  if (!py) {
    const { loadPyodide } = await import(/* @vite-ignore */ config.pyodideUrl);
    pyodide = await loadPyodide({ ...config.pyodideOptions });
    const t = new PyodideTransport(pyodide, PY_HOST);
    py = new RemoteBackend('py', t, rt);
    t.backend = py;
    t.init();
    py.pyodide = pyodide;
  }
  if (mod) {
    // pre-load packages that this module imports (numpy, pandas, ... from the Pyodide
    // distribution; anything else is installed from PyPI with micropip)
    const code = [];
    for (const b of mod.blocks) if (b && b.l === 'py') code.push(b.c);
    for (const [lang, spec] of mod.uses || []) if (lang === 'py' && !/[\\/]|\.py$/.test(spec)) code.push(`import ${spec}`);
    if (code.length) {
      const src = code.join('\n');
      await pyodide.loadPackagesFromImports(src);
      const missing = pyodide.runPython(`
import sys, importlib.util, ast
names = set()
try:
    for node in ast.walk(ast.parse(${JSON.stringify(src)})):
        if isinstance(node, ast.Import): names.update(a.name.split('.')[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0: names.add(node.module.split('.')[0])
except SyntaxError:
    pass
[n for n in sorted(names) if importlib.util.find_spec(n) is None]
`).toJs();
      if (missing.length) {
        await pyodide.loadPackage('micropip');
        const micropip = pyodide.pyimport('micropip');
        for (const name of missing) {
          try { await micropip.install(name); } catch (e) { core.writeOut(`krasl: could not install Python package '${name}': ${e.message}\n`, 2); }
        }
      }
    }
  }
}
core.registerBackend('py', () => { if (!py) throw new Error("krasl: Python is not loaded yet (await krasl.ready(['py']))"); return py; }, pyReady);

// ---------------------------------------------------------------- Lua (wasmoon)
let lua = null;
core.registerBackend('lua', () => { if (!lua) throw new Error("krasl: Lua is not loaded yet (await krasl.ready(['lua']))"); return lua; }, async (rt) => {
  if (!lua) { const l = new LuaBackend(rt, { wasmUrl: config.wasmoonWasmUrl }); await l.init(); lua = l; }
});

// ---------------------------------------------------------------- R (webR, async)
class WebRBackend {
  constructor(rt, webR) {
    this.lang = 'r';
    this.rt = rt;
    this.webR = webR;
    this.envs = new Map();
  }
  async env(mod) {
    let e = this.envs.get(mod.id);
    if (!e) { e = await this.webR.evalR('new.env(parent = globalenv())'); this.envs.set(mod.id, e); }
    return e;
  }
  async toKrasl(obj) {
    if (!obj) return null;
    const type = await obj.type();
    if (type === 'null') return null;
    if (type === 'environment' || type === 'closure' || type === 'builtin' || type === 'special') return obj;
    let classes = [];
    try { classes = (await (await this.webR.evalR('class', {})).exec(obj)).values || []; } catch { classes = []; }
    if (classes.includes('data.frame')) {
      return await obj.toD3();
    }
    const js = await obj.toJs();
    return simplifyR(js);
  }
  async bind(env, name, value) {
    await env.bind(name, toRValue(value));
  }
  async exec(mod, i, vals) {
    const b = mod.blocks[i];
    const base = await this.env(mod);
    const env = b.m === 'mod' ? base : await this.webR.evalR('new.env(parent = e)', { env: { e: base } });
    for (let k = 0; k < (b.i || []).length; k++) await this.bind(env, b.i[k], vals[k]);
    const shelter = await new this.webR.Shelter();
    try {
      let code = b.c;
      if (b.p) code = `(function() {\n${code}\n})()`;
      const cap = await shelter.captureR(code, { env, withAutoprint: false, captureStreams: true, captureConditions: false });
      for (const o of cap.output) this.rt.writeOut(o.data + '\n', o.type === 'stderr' ? 2 : 1);
      const out = { r: await this.toKrasl(cap.result) };
      if (b.o && b.o.length) {
        out.o = {};
        for (const n of b.o) out.o[n] = await this.toKrasl(await env.get(n));
      }
      return out;
    } catch (e) {
      throw new KraslForeignError('r', { type: 'RError', msg: e.message });
    } finally {
      await shelter.purge();
    }
  }
  async use(mod, spec, alias, names) {
    const env = await this.env(mod);
    if (/[\\/]|\.[Rr]$/.test(spec)) {
      const src = (mod.files && mod.files[spec]) ?? await (await fetch(new URL(spec, mod.file).href)).text();
      await this.webR.evalR(src, { env });
      return names ? Object.fromEntries(await Promise.all(names.map(async ([n, as]) => [as, await this.toKrasl(await env.get(n))]))) : env;
    }
    await this.webR.installPackages([spec], { quiet: true }).catch(() => {});
    await this.webR.evalR(`suppressPackageStartupMessages(library(${JSON.stringify(spec)}, character.only = TRUE))`);
    const ns = await this.webR.evalR(`asNamespace(${JSON.stringify(spec)})`);
    if (names) {
      const out = {};
      for (const [n, as] of names) out[as] = await this.toKrasl(await ns.get(n));
      return out;
    }
    return ns;
  }
  async evalSource(mod, code) {
    return this.toKrasl(await this.webR.evalR(code, { env: await this.env(mod) }));
  }
}

function toRValue(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(toRValue);
  if (v && typeof v === 'object' && !ArrayBuffer.isView(v) && Object.getPrototypeOf(v) === Object.prototype) {
    const o = {}; for (const k in v) o[k] = toRValue(v[k]); return o;
  }
  return v;
}
function simplifyR(js) {
  if (!js || typeof js !== 'object') return js;
  const { type, names, values } = js;
  if (type === 'list') {
    const vals = values.map(simplifyR);
    if (names && names.some((n) => n)) { const o = {}; names.forEach((n, i) => { o[n || String(i)] = vals[i]; }); return o; }
    return vals;
  }
  if (['double', 'integer', 'logical', 'character', 'complex'].includes(type)) {
    const vals = values.map((x) => (x === undefined ? null : x));
    if (names && names.some((n) => n)) { const o = {}; names.forEach((n, i) => { o[n || String(i)] = vals[i]; }); return o; }
    return vals.length === 1 ? vals[0] : vals;
  }
  return js;
}

let rBackend = null;
core.registerBackend('r', () => { if (!rBackend) throw new Error("krasl: R is not loaded yet (await krasl.ready(['r']))"); return rBackend; }, async (rt, mod) => {
  if (!rBackend) {
    const { WebR } = await import(/* @vite-ignore */ config.webrUrl);
    const webR = new WebR({ ...config.webrOptions });
    await webR.init();
    rBackend = new WebRBackend(rt, webR);
  }
  if (mod) {
    // install CRAN packages this module uses (webR binary repository)
    const pkgs = (mod.uses || []).filter(([l, s]) => l === 'r' && !/[\\/]|\.[Rr]$/.test(s)).map(([, s]) => s);
    if (pkgs.length) await rBackend.webR.installPackages(pkgs, { quiet: true }).catch(() => {});
  }
});

export async function replImport(spec) {
  if (/^(https?:|blob:|data:|\.{0,2}\/)/.test(spec)) return import(/* @vite-ignore */ new URL(spec, baseUrl).href);
  return import(/* @vite-ignore */ config.esmCdn + spec);
}
