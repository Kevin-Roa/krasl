import type { ModuleCtx, RuntimeApi } from '../core.js';
import type { Backend, BlockResult, ImportNames } from '../backend.js';
import type { BrowserSettings } from '../browser.js';

interface RValue {
  type(): Promise<string>;
  exec(value: RValue): Promise<{ values?: string[] }>;
  toJs(): Promise<unknown>;
  toD3(): Promise<unknown>;
  bind(name: string, value: unknown): Promise<void>;
  get(name: string): Promise<RValue>;
}
interface WebR {
  init(): Promise<void>;
  evalR(code: string, options?: { env?: RValue | Record<string, RValue> }): Promise<RValue>;
  installPackages(packages: string[], options: { quiet: boolean }): Promise<void>;
  Shelter: new () => Promise<{
    captureR(code: string, options: { env: RValue; withAutoprint: boolean; captureStreams: boolean; captureConditions: boolean }): Promise<{ output: { data: string; type: string }[]; result: RValue }>;
    purge(): Promise<void>;
  }>;
}

// R in the browser: webR (R compiled to WebAssembly), asynchronous (R blocks are awaited).
// Loaded on demand by ../browser.js the first time a module uses R.
import { KraslForeignError, setOwn, errorMessage } from '../shared.js';

class WebRBackend implements Backend {
  autoInstall = true;
  prepare?: (mod: ModuleCtx) => Promise<void>;
  lang: string;
  rt: RuntimeApi;
  webR: WebR;
  envs: Map<number, RValue>;

  constructor(rt: RuntimeApi, webR: WebR) {
    this.lang = 'r';
    this.rt = rt;
    this.webR = webR;
    this.envs = new Map();
  }
  async env(mod: ModuleCtx) {
    let e = this.envs.get(mod.id);
    if (!e) { e = await this.webR.evalR('new.env(parent = globalenv())'); this.envs.set(mod.id, e); }
    return e;
  }
  async toKrasl(obj: RValue | null): Promise<unknown> {
    if (!obj) return null;
    const type = await obj.type();
    if (type === 'null') return null;
    if (type === 'environment' || type === 'closure' || type === 'builtin' || type === 'special') return obj;
    let classes: string[] = [];
    try { classes = (await (await this.webR.evalR('class', {})).exec(obj)).values || []; } catch { classes = []; }
    if (classes.includes('data.frame')) {
      return await obj.toD3();
    }
    const js = await obj.toJs();
    return simplifyR(js);
  }
  async bind(env: RValue, name: string, value: unknown) {
    await env.bind(name, toRValue(value));
  }
  async exec(mod: ModuleCtx, i: number, vals: unknown[]): Promise<BlockResult> {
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
      const out: BlockResult = { r: await this.toKrasl(cap.result) };
      if (b.o && b.o.length) {
        out.o = {};
        for (const n of b.o) setOwn(out.o, n, await this.toKrasl(await env.get(n)));
      }
      return out;
    } catch ( e) {
      throw new KraslForeignError('r', { type: 'RError', msg: errorMessage(e) });
    } finally {
      await shelter.purge();
    }
  }
  async use(mod: ModuleCtx, spec: string, _alias: string | null, names: ImportNames | null) {
    const env = await this.env(mod);
    if (/[\\/]|\.[Rr]$/.test(spec)) {
      const src = (mod.files && mod.files[spec]) ?? await (await fetch(new URL(spec, mod.file).href)).text();
      await this.webR.evalR(src, { env });
      return names ? Object.fromEntries(await Promise.all(names.map(async ([n, as]) => [as, await this.toKrasl(await env.get(n))]))) : env;
    }
    if ( this.autoInstall !== false) await this.webR.installPackages([spec], { quiet: true }).catch(() => {});
    await this.webR.evalR(`suppressPackageStartupMessages(library(${JSON.stringify(spec)}, character.only = TRUE))`);
    const ns = await this.webR.evalR(`asNamespace(${JSON.stringify(spec)})`);
    if (names) {
      const out = {};
      for (const [n, as] of names) setOwn(out, as, await this.toKrasl(await ns.get(n)));
      return out;
    }
    return ns;
  }
  async evalSource(mod: ModuleCtx, code: string) {
    return this.toKrasl(await this.webR.evalR(code, { env: await this.env(mod) }));
  }
}

function toRValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(toRValue);
  if (v && typeof v === 'object' && !ArrayBuffer.isView(v) && Object.getPrototypeOf(v) === Object.prototype) {
    const o = {}; for (const k in v) setOwn(o, k, toRValue((v as Record<string, unknown>)[k])); return o;
  }
  return v;
}
function simplifyR(js: unknown): unknown {
  if (!js || typeof js !== 'object') return js;
  const { type, names, values } = js as { type: string; names?: (string | null)[]; values?: unknown[] };
  if (!values) return js;
  if (type === 'list') {
    const vals = values.map(simplifyR);
    if (names && names.some((n) => n)) { const o = {}; names.forEach((n, i) => { setOwn(o, n || String(i), vals[i]); }); return o; }
    return vals;
  }
  if (['double', 'integer', 'logical', 'character', 'complex'].includes(type)) {
    const vals = values.map((x) => (x === undefined ? null : x));
    if (names && names.some((n) => n)) { const o = {}; names.forEach((n, i) => { setOwn(o, n || String(i), vals[i]); }); return o; }
    return vals.length === 1 ? vals[0] : vals;
  }
  return js;
}

/** Start webR. Resolves to the 'r' backend. */
export async function create(rt: RuntimeApi, config: BrowserSettings) {
  const { WebR }: { WebR: new (options: Record<string, unknown>) => WebR } = await import(/* @vite-ignore */ /* webpackIgnore: true */ config.webrUrl);
  const webR = new WebR({ ...config.webrOptions });
  await webR.init();
  const backend = new WebRBackend(rt, webR);
  backend.autoInstall = config.rAutoInstall !== false;
  const install = async (pkgs: string[]) => { if (pkgs.length) await webR.installPackages(pkgs, { quiet: true }).catch(() => {}); };
  await install(config.rPackages || []);
  // install CRAN packages a module uses (webR binary repository) unless languages.r.autoInstall = false
  backend.prepare = async (mod) => {
    if (config.rAutoInstall === false) return;
    await install((mod.uses || []).filter(([l, s]) => l === 'r' && !/[\\/]|\.[Rr]$/.test(s)).map(([, s]) => s));
  };
  return backend;
}
