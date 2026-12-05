// Reports which language runtimes Krasl programs can use on this machine.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const isWin = process.platform === 'win32';

/**
 * @typedef {object} ProbeResult
 * @property {boolean} ok
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * Run a command with a timeout; never rejects.
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {Promise<ProbeResult>}
 */
function probe(cmd, args, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/**
 * Python interpreters Krasl tries, in order (mirrors @krasl/krasl's lookup).
 * @returns {Array<[string, string[]]>}
 */
function pythonCandidates() {
  if (process.env.KRASL_PYTHON) return [[process.env.KRASL_PYTHON, []]];
  return isWin ? [['python', []], ['py', ['-3']], ['python3', []]] : [['python3', []], ['python', []]];
}

/**
 * Rscript executables Krasl tries, in order (mirrors @krasl/krasl's lookup).
 * @returns {Array<[string, string[]]>}
 */
function rscriptCandidates() {
  if (process.env.KRASL_RSCRIPT) return [[process.env.KRASL_RSCRIPT, []]];
  /** @type {Array<[string, string[]]>} */
  const out = [['Rscript', []]];
  if (isWin) {
    const roots = [
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'R'),
      'C:\\Program Files\\R',
      process.env.R_HOME && join(process.env.R_HOME, '..'),
    ].filter((r) => typeof r === 'string' && r.length > 0);
    for (const root of /** @type {string[]} */ (roots)) {
      const direct = join(root, 'bin', 'Rscript.exe');
      if (existsSync(direct)) out.unshift([direct, []]);
      try {
        for (const d of readdirSync(root).sort().reverse()) {
          const p = join(root, d, 'bin', 'Rscript.exe');
          if (existsSync(p)) out.push([p, []]);
        }
      } catch {}
    }
  } else {
    for (const p of ['/usr/local/bin/Rscript', '/opt/homebrew/bin/Rscript', '/usr/bin/Rscript']) if (existsSync(p)) out.push([p, []]);
  }
  return out;
}

const PY_PROBE = [
  'import sys, json, importlib.util as u',
  'm = {}',
  'for n in ("numpy", "pandas"):',
  '    if u.find_spec(n):',
  '        try:',
  '            m[n] = __import__(n).__version__',
  '        except Exception as e:',
  '            m[n] = "error: " + str(e)',
  '    else:',
  '        m[n] = None',
  'print(json.dumps({"version": sys.version.split()[0], "executable": sys.executable, "packages": m}))',
].join('\n');

// No double quotes or `|`: the Windows Rscript launcher (bin/Rscript.exe) re-parses its arguments through cmd.
const R_PROBE = "cat(paste0(R.version$major, '.', R.version$minor), requireNamespace('jsonlite', quietly = TRUE))";

/**
 * @typedef {object} RuntimeInfo
 * @property {boolean} available
 * @property {string} [version]
 * @property {string} [command] Command that worked.
 * @property {string} [executable]
 * @property {Record<string, string | null>} [packages] Optional packages and their versions (null = not installed).
 * @property {string} [note]
 */

/**
 * @typedef {object} EnvironmentReport
 * @property {{version: string, executable: string, platform: string, arch: string}} node
 * @property {{version: string | null, bin: string | null}} krasl
 * @property {RuntimeInfo} python
 * @property {RuntimeInfo} r
 * @property {RuntimeInfo} lua
 * @property {RuntimeInfo} typescript
 */

/** @returns {Promise<RuntimeInfo>} */
async function probePython() {
  for (const [cmd, pre] of pythonCandidates()) {
    const r = await probe(cmd, [...pre, '-c', PY_PROBE]);
    if (!r.ok) continue;
    try {
      const info = JSON.parse(r.stdout.trim().split('\n').pop() ?? '');
      return { available: true, version: info.version, command: [cmd, ...pre].join(' '), executable: info.executable, packages: info.packages };
    } catch {}
  }
  return { available: false, note: 'Python 3 not found. Install it or set KRASL_PYTHON. py> / py { } code will fail.' };
}

/** @returns {Promise<RuntimeInfo>} */
async function probeR() {
  for (const [cmd, pre] of rscriptCandidates()) {
    const r = await probe(cmd, [...pre, '-e', R_PROBE], 30_000);
    const m = /(\d+\.[\d.]+)\s+(TRUE|FALSE)/.exec(r.stdout);
    if (!r.ok || !m) continue;
    /** @type {RuntimeInfo} */
    const info = { available: true, version: m[1], command: [cmd, ...pre].join(' '), packages: { jsonlite: m[2] === 'TRUE' ? 'installed' : null } };
    if (m[2] !== 'TRUE') info.note = 'jsonlite is not installed; Krasl installs it on first use (needs network access).';
    return info;
  }
  return { available: false, note: 'Rscript not found. Install R or set KRASL_RSCRIPT. r> / r { } code will fail.' };
}

/**
 * Probe Node, Krasl, Python (+ numpy, pandas), R (+ jsonlite), Lua and TypeScript support.
 * @param {string | undefined} kraslBin
 * @returns {Promise<EnvironmentReport>}
 */
export async function environmentReport(kraslBin) {
  /** @type {string | null} */
  let kraslVersion = null;
  try { kraslVersion = JSON.parse(readFileSync(require.resolve('@krasl/krasl/package.json'), 'utf8')).version; } catch {}
  const [python, r] = await Promise.all([probePython(), probeR()]);
  return {
    node: { version: process.version, executable: process.execPath, platform: process.platform, arch: process.arch },
    krasl: { version: kraslVersion, bin: kraslBin ?? null },
    python,
    r,
    lua: { available: true, version: '5.4', note: 'Runs in-process via wasmoon (WebAssembly); nothing to install.' },
    typescript: { available: true, note: 'TS/JSX blocks are transpiled with sucrase at compile time; nothing to install.' },
  };
}
