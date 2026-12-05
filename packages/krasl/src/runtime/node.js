// Krasl runtime for Node.js: CPython and R run as real host processes (so every pip /
// CRAN package works), Lua runs in-process via WebAssembly, JS/TS run natively.
import { readFileSync, writeFileSync, readSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as core from './core.js';
import { RemoteBackend } from './remote.js';
import { NodeTransport, findRscript, hostScript, pythonTransport } from './node/transport.js';
import { LuaBackend } from './lua.js';
import { getConfig } from '../config/state.js';
import { nodeRuntimeOptions, disabledLanguageError } from '../config/normalize.js';

export * from './core.js';

// Runtime settings. Defaults come from the Krasl config file (krasl.config.* / package.json "krasl",
// discovered from the working directory) the first time a language starts; configure() overrides.
// Environment variables (KRASL_PYTHON, KRASL_RSCRIPT, KRASL_TRANSPORT) win over both.
/** @type {{ pythonExecutable: string | null, pythonTransport: string | null, rscript: string | null, disabled: string[], [key: string]: any }} */
export const config = { pythonExecutable: null, pythonTransport: null, rscript: null, disabled: [] };
let explicit = {};
/**
 * Configure the Node runtime: flat keys (`pythonExecutable`, `pythonTransport`, `rscript`, `disabled`)
 * and/or a Krasl config object (`{ languages: { python: { executable } } }`).
 */
export function configure(opts = {}) {
  const { languages, ...flat } = opts;
  explicit = { ...explicit, ...(languages ? nodeRuntimeOptions({ languages }) : {}), ...flat };
  return settings();
}
function settings() {
  return Object.assign(config, { pythonExecutable: null, pythonTransport: null, rscript: null, disabled: [] }, nodeRuntimeOptions(getConfig()), explicit);
}
function checkEnabled(lang) {
  const c = settings();
  if (c.disabled && c.disabled.includes(lang)) throw disabledLanguageError(lang);
}

function readLineSync() {
  const buf = Buffer.alloc(1);
  let out = '';
  while (true) {
    let n;
    try { n = readSync(0, buf, 0, 1, null); } catch (/** @type {any} */ e) { if (e.code === 'EAGAIN') continue; if (e.code === 'EOF') break; throw e; }
    if (n === 0) break;
    const c = buf.toString('utf8');
    if (c === '\n') break;
    out += c;
  }
  return out.replace(/\r$/, '');
}

core.setHost({
  name: 'node',
  writeOut: (s) => { process.stdout.write(s); },
  writeErr: (s) => { process.stderr.write(s); },
  args: process.argv.slice(2),
  env: process.env,
  cwd: process.cwd(),
  cwdUrl: pathToFileURL(process.cwd() + '/').href,
  readLine: readLineSync,
  readFile: (p) => readFileSync(p, 'utf8'),
  writeFile: (p, s) => writeFileSync(p, s),
  atExit: (fn) => process.on('exit', fn),
  exit: (code) => process.exit(code),
  fileOf: (url) => (url.startsWith('file:') ? fileURLToPath(url) : url),
});

core.registerBackend('py', (rt) => {
  checkEnabled('py');
  return new RemoteBackend('py', pythonTransport(hostScript('krasl_host.py'), config), rt);
}, async () => checkEnabled('py'));
core.registerBackend('r', (rt) => {
  checkEnabled('r');
  return new RemoteBackend('r', new NodeTransport('r', hostScript('krasl_host.R'), findRscript(config.rscript)), rt);
}, async () => checkEnabled('r'));

/** @type {LuaBackend | null} */
let lua = null;
core.registerBackend('lua', (rt) => {
  if (!lua) throw new Error("krasl: Lua is not initialized (await krasl.ready(['lua']))");
  return lua;
}, async (rt) => {
  checkEnabled('lua');
  if (!lua) { const l = new LuaBackend(rt); await l.init(); lua = l; }
});

export function setArgs(args) { core.host.args = args; }

// dynamic import relative to the working directory (used by the REPL)
export async function replImport(spec) {
  const { createRequire } = await import('node:module');
  const path = await import('node:path');
  if (/^\.\.?[\\/]/.test(spec) || path.isAbsolute(spec)) return import(pathToFileURL(path.resolve(process.cwd(), spec)).href);
  if (spec.startsWith('node:')) return import(spec);
  try {
    const req = createRequire(path.join(process.cwd(), 'noop.js'));
    return await import(pathToFileURL(req.resolve(spec)).href);
  } catch { return import(spec); }
}
