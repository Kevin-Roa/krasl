import type { ModuleCtx, RuntimeApi } from '../core.js';
import type { BrowserSettings } from '../browser.js';
import type { PyodideEngine } from '../inproc.js';
import { errorMessage } from '../shared.js';

// Python in the browser: Pyodide (CPython compiled to WebAssembly), in-process & synchronous.
// Loaded on demand by ../browser.js the first time a module uses Python.
import { RemoteBackend } from '../remote.js';
import { PyodideTransport } from '../inproc.js';
import { PY_HOST } from '../../hosts/sources.js';

const MISSING = (src: string) => `
import sys, importlib.util, ast
names = set()
try:
    for node in ast.walk(ast.parse(${JSON.stringify(src)})):
        if isinstance(node, ast.Import): names.update(a.name.split('.')[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0: names.add(node.module.split('.')[0])
except SyntaxError:
    pass
[n for n in sorted(names) if importlib.util.find_spec(n) is None]
`;

async function micropipInstall(pyodide: PyodideEngine, rt: RuntimeApi, names: string[]) {
  await pyodide.loadPackage('micropip');
  const micropip = pyodide.pyimport('micropip') as { install(name: string): Promise<void> };
  for (const name of names) {
    try { await micropip.install(name); } catch ( e) { rt.writeOut(`krasl: could not install Python package '${name}': ${errorMessage(e)}\n`, 2); }
  }
}

/** Start Pyodide and the Krasl bridge. Resolves to the 'py' backend. */
export async function create(rt: RuntimeApi, config: BrowserSettings) {
  const { loadPyodide }: { loadPyodide(options: Record<string, unknown>): Promise<PyodideEngine> } = await import(/* @vite-ignore */ /* webpackIgnore: true */ config.pyodideUrl);
  const pyodide = await loadPyodide({ ...config.pyodideOptions });
  const t = new PyodideTransport(pyodide, PY_HOST);
  const py = Object.assign(new RemoteBackend('py', t, rt), { pyodide });
  t.backend = py;
  t.init();
  // packages to have ready before any module runs (languages.python.packages)
  const pre = config.pythonPackages || [];
  if (pre.length) {
    await pyodide.loadPackage(pre.filter((p) => !/[<>=!~ ]/.test(p))).catch(() => {});
    const missing = pre.filter((p) => { try { return !pyodide.runPython(`import importlib.util; importlib.util.find_spec(${JSON.stringify(p.split(/[<>=!~ \[]/)[0])}) is not None`); } catch { return true; } });
    if (missing.length) await micropipInstall(pyodide, rt, missing);
  }
  // pre-load packages that a module imports (numpy, pandas, ... from the Pyodide distribution;
  // anything else is installed from PyPI with micropip unless languages.python.autoInstall = false)
  const prepare = async (mod: ModuleCtx) => {
    const code = [];
    for (const b of mod.blocks) if (b && b.l === 'py') code.push(b.c);
    for (const [lang, spec] of mod.uses || []) if (lang === 'py' && !/[\\/]|\.py$/.test(spec)) code.push(`import ${spec}`);
    if (!code.length) return;
    const src = code.join('\n');
    await pyodide.loadPackagesFromImports(src);
    if (config.pythonAutoInstall === false) return;
    const missing = (pyodide.runPython(MISSING(src)) as { toJs(): string[] }).toJs();
    if (missing.length) await micropipInstall(pyodide, rt, missing);
  };
  return Object.assign(py, { prepare });
}
