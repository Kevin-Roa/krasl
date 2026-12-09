// Runs Krasl programs in a child process (`node <krasl bin> <file>`), never
// in-process: crashes, hangs, infinite loops and runaway output stay contained.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const isWin = process.platform === 'win32';

/** Matches ANSI escape sequences (the Krasl CLI colours its error output). */
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** Remove ANSI colour codes. */
export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

/** Locate the CLI script from the installed `@krasl/krasl` package metadata. */
/** @param override explicit path, wins when given */
export function findKraslBin(override?: string): string {
  if (override) return override;
  const pkgJson = require.resolve('@krasl/krasl/package.json');
  const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.krasl;
  if (typeof bin !== 'string') throw new Error('Could not locate the Krasl CLI in @krasl/krasl/package.json');
  return join(dirname(pkgJson), bin);
}

export interface RunRequest {
  /** Krasl source to run (written to a temp file). */
  source?: string;
  /** Existing .krasl file to run (absolute path). */
  file?: string;
  /** Program arguments (`args` in Krasl). */
  args?: string[];
  /** Text fed to the program's standard input (stdin is closed afterwards). */
  stdin?: string;
  /** Working directory. Default: a fresh temp directory. */
  cwd?: string;
  /** Extra environment variables. */
  env?: Record<string, string>;
  /** Kill the program after this many milliseconds. */
  timeoutMs: number;
  /** Keep at most this many bytes of each stream. */
  maxOutputBytes: number;
  /** Krasl CLI script. */
  kraslBin: string;
  /** Node.js executable. */
  nodePath: string;
}

export interface RunResult {
  /** Process exit code (null when killed by a signal or not started). */
  exitCode: number | null;
  /** Signal that terminated the process, if any. */
  signal: string | null;
  /** Whether the timeout fired and the process tree was killed. */
  timedOut: boolean;
  /** Wall-clock time. */
  durationMs: number;
  /** Captured standard output (ANSI codes removed). */
  stdout: string;
  /** Captured standard error (ANSI codes removed). */
  stderr: string;
  /** Whether stdout exceeded the cap. */
  stdoutTruncated: boolean;
  /** Whether stderr exceeded the cap. */
  stderrTruncated: boolean;
  /** Directory the program ran in. */
  cwd: string;
  /** Set when the process could not be started. */
  error?: string;
}

/** Kill a process and all of its descendants (Python / R hosts included). */
function killTree(child: import('node:child_process').ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (isWin) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  }
}

/** Bounded output collector. */
function collector(cap: number) {
  const chunks: Buffer[] = [];
  let kept = 0;
  let truncated = false;
  return {
    push(chunk: Buffer) {
      if (kept >= cap) { truncated = true; return; }
      const room = cap - kept;
      if (chunk.length > room) { chunks.push(chunk.subarray(0, room)); kept = cap; truncated = true; }
      else { chunks.push(chunk); kept += chunk.length; }
    },
    get truncated() { return truncated; },
    text() { return stripAnsi(Buffer.concat(chunks).toString('utf8')); },
  };
}

/** Run a Krasl program in a child process. */
export async function runKrasl(req: RunRequest): Promise<RunResult> {
  const started = Date.now();
  const cleanup: string[] = [];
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

function spawnRun(req: RunRequest, file: string, cwd: string, started: number): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const out = collector(req.maxOutputBytes);
    const err = collector(req.maxOutputBytes);
    let timedOut = false;
    let settled = false;
    let exitGrace: NodeJS.Timeout | undefined;

    const child = spawn(req.nodePath, [req.kraslBin, file, ...(req.args ?? [])], {
      cwd,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...req.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: !isWin, // own process group on POSIX so the whole tree can be killed
    });

    const finish = (code: number | null, signal: string | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitGrace);
      child.stdout?.destroy();
      child.stderr?.destroy();
      const result: RunResult = {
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

    child.stdout?.on('data', (c: Buffer) => out.push(c));
    child.stderr?.on('data', (c: Buffer) => err.push(c));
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
