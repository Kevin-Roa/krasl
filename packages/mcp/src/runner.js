// Runs Krasl programs in a child process (`node <krasl bin> <file>`), never
// in-process: crashes, hangs, infinite loops and runaway output stay contained.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const isWin = process.platform === 'win32';

/** Matches ANSI escape sequences (the Krasl CLI colours its error output). */
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * Remove ANSI colour codes.
 * @param {string} s
 * @returns {string}
 */
export function stripAnsi(s) {
  return s.replace(ANSI_RE, '');
}

/**
 * Locate the Krasl CLI script (`bin/krasl.js` of the installed `@krasl/krasl`).
 * @param {string} [override] explicit path, wins when given
 * @returns {string}
 */
export function findKraslBin(override) {
  if (override) return override;
  const pkgJson = require.resolve('@krasl/krasl/package.json');
  return join(dirname(pkgJson), 'bin', 'krasl.js');
}

/**
 * @typedef {object} RunRequest
 * @property {string} [source] Krasl source to run (written to a temp file).
 * @property {string} [file] Existing .krasl file to run (absolute path).
 * @property {string[]} [args] Program arguments (`args` in Krasl).
 * @property {string} [stdin] Text fed to the program's standard input (stdin is closed afterwards).
 * @property {string} [cwd] Working directory. Default: a fresh temp directory.
 * @property {Record<string, string>} [env] Extra environment variables.
 * @property {number} timeoutMs Kill the program after this many milliseconds.
 * @property {number} maxOutputBytes Keep at most this many bytes of each stream.
 * @property {string} kraslBin Krasl CLI script.
 * @property {string} nodePath Node.js executable.
 */

/**
 * @typedef {object} RunResult
 * @property {number | null} exitCode Process exit code (null when killed by a signal or not started).
 * @property {string | null} signal Signal that terminated the process, if any.
 * @property {boolean} timedOut Whether the timeout fired and the process tree was killed.
 * @property {number} durationMs Wall-clock time.
 * @property {string} stdout Captured standard output (ANSI codes removed).
 * @property {string} stderr Captured standard error (ANSI codes removed).
 * @property {boolean} stdoutTruncated Whether stdout exceeded the cap.
 * @property {boolean} stderrTruncated Whether stderr exceeded the cap.
 * @property {string} cwd Directory the program ran in.
 * @property {string} [error] Set when the process could not be started.
 */

/**
 * Kill a process and all of its descendants (Python / R hosts included).
 * @param {import('node:child_process').ChildProcess} child
 */
function killTree(child) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (isWin) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  }
}

/**
 * Bounded output collector.
 * @param {number} cap
 */
function collector(cap) {
  /** @type {Buffer[]} */
  const chunks = [];
  let kept = 0;
  let truncated = false;
  return {
    /** @param {Buffer} chunk */
    push(chunk) {
      if (kept >= cap) { truncated = true; return; }
      const room = cap - kept;
      if (chunk.length > room) { chunks.push(chunk.subarray(0, room)); kept = cap; truncated = true; }
      else { chunks.push(chunk); kept += chunk.length; }
    },
    get truncated() { return truncated; },
    text() { return stripAnsi(Buffer.concat(chunks).toString('utf8')); },
  };
}

/**
 * Run a Krasl program in a child process.
 * @param {RunRequest} req
 * @returns {Promise<RunResult>}
 */
export async function runKrasl(req) {
  const started = Date.now();
  /** @type {string[]} temp dirs to delete afterwards */
  const cleanup = [];
  try {
    let file = req.file;
    let cwd = req.cwd;
    if (req.source !== undefined) {
      const dir = await mkdtemp(join(tmpdir(), 'krasl-mcp-'));
      cleanup.push(dir);
      file = join(dir, 'main.krasl');
      await writeFile(file, req.source, 'utf8');
      cwd ??= dir;
    }
    if (!file) throw new Error('runKrasl: either source or file is required');
    if (!cwd) {
      cwd = await mkdtemp(join(tmpdir(), 'krasl-mcp-'));
      cleanup.push(cwd);
    }
    if (!existsSync(cwd)) throw new Error(`working directory does not exist: ${cwd}`);
    return await spawnRun(req, file, cwd, started);
  } finally {
    for (const dir of cleanup) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

/**
 * @param {RunRequest} req
 * @param {string} file
 * @param {string} cwd
 * @param {number} started
 * @returns {Promise<RunResult>}
 */
function spawnRun(req, file, cwd, started) {
  return new Promise((resolvePromise) => {
    const out = collector(req.maxOutputBytes);
    const err = collector(req.maxOutputBytes);
    let timedOut = false;
    let settled = false;
    /** @type {NodeJS.Timeout | undefined} */
    let exitGrace;

    const child = spawn(req.nodePath, [req.kraslBin, file, ...(req.args ?? [])], {
      cwd,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...req.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !isWin, // own process group on POSIX so the whole tree can be killed
    });

    /**
     * @param {number | null} code
     * @param {string | null} signal
     * @param {string} [error]
     */
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitGrace);
      child.stdout?.destroy();
      child.stderr?.destroy();
      /** @type {RunResult} */
      const result = {
        exitCode: code,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        stdout: out.text(),
        stderr: err.text(),
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        cwd,
      };
      if (error) result.error = error;
      resolvePromise(result);
    };

    const timer = setTimeout(() => { timedOut = true; killTree(child); }, req.timeoutMs);

    child.stdout?.on('data', (/** @type {Buffer} */ c) => out.push(c));
    child.stderr?.on('data', (/** @type {Buffer} */ c) => err.push(c));
    child.on('error', (e) => finish(null, null, e.message));
    // 'close' waits for the pipes; a grandchild (e.g. a Python host) that
    // inherited them could keep them open, so 'exit' starts a short grace timer.
    child.on('exit', (code, signal) => {
      if (!isWin) { try { process.kill(-(child.pid ?? 0), 'SIGKILL'); } catch {} }
      exitGrace = setTimeout(() => finish(code, signal), 1000);
    });
    child.on('close', (code, signal) => finish(code, signal));

    child.stdin?.on('error', () => {}); // EPIPE when the program exits without reading
    child.stdin?.end(req.stdin ?? '');
  });
}
