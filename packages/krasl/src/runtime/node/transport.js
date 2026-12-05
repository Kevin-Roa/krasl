// Synchronous request/response transport to out-of-process language hosts (Node only).
//
// Main thread  --postMessage-->  worker  --socket-->  python/R host
// Main thread  <--port+Atomics--  worker  <--socket--  python/R host
//
// The main thread blocks in Atomics.wait while a foreign call runs; callbacks from the
// foreign side (e.g. Python calling a Krasl function) are served re-entrantly while waiting,
// so arbitrarily nested cross-language calls work.
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { existsSync, readdirSync, openSync, readSync, writeSync, mkdtempSync, rmSync, constants as fsConstants } from 'node:fs';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * @typedef {{ flag: Int32Array, port: import('node:worker_threads').MessagePort, worker: Worker, seen: number,
 *   routes: Map<string, NodeTransport>, pids: Map<string, number>, inbox: any[] }} Hub
 */

/** @type {Hub | null} */
let shared = null;

/** @returns {Hub} */
function hub() {
  if (shared) return shared;
  const sab = new SharedArrayBuffer(4);
  const flag = new Int32Array(sab);
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./worker.js', import.meta.url), {
    workerData: { port: port2, sab },
    transferList: [port2],
  });
  worker.unref();
  port1.unref?.();
  const pids = new Map();
  process.on('exit', () => {
    for (const pid of pids.values()) { try { process.kill(pid); } catch {} }
  });
  shared = { flag, port: port1, worker, seen: 0, routes: new Map(), pids, inbox: [] };
  return shared;
}

// Wait for the next message from the worker (synchronously)
function nextMessage(h) {
  if (h.inbox.length) return h.inbox.shift();
  while (true) {
    const seen = Atomics.load(h.flag, 0);
    const r = receiveMessageOnPort(h.port);
    if (r) return r.message;
    Atomics.wait(h.flag, 0, seen, 60000);
  }
}

const isWin = process.platform === 'win32';

/**
 * @param {string | null} [executable]
 * @returns {Array<[string, string[]]>}
 */
export function findPython(executable) {
  const exe = process.env.KRASL_PYTHON || executable;
  if (exe) return [[exe, []]];
  return isWin ? [['python', []], ['py', ['-3']], ['python3', []]] : [['python3', []], ['python', []]];
}

/**
 * @param {string | null} [rscript]
 * @returns {Array<[string, string[]]>}
 */
export function findRscript(rscript) {
  const exe = process.env.KRASL_RSCRIPT || rscript;
  if (exe) return [[exe, []]];
  /** @type {Array<[string, string[]]>} */
  const out = [['Rscript', []]];
  if (isWin) {
    const roots = /** @type {string[]} */ ([
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'R'),
      'C:\\Program Files\\R',
      process.env.R_HOME && join(process.env.R_HOME, '..'),
    ].filter(Boolean));
    for (const root of roots) {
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

export class NodeTransport {
  /**
   * @param {string} lang
   * @param {string} script path to host script
   * @param {Array<[string, string[]]>} candidates interpreter commands to try in order
   * @param {string[]} [scriptArgs] extra interpreter args placed before the script
   */
  constructor(lang, script, candidates, scriptArgs = []) {
    this.lang = lang;
    this.script = script;
    this.candidates = candidates;
    this.scriptArgs = scriptArgs;
    this.started = false;
    this.dead = false;
    this.seq = 0;
    /** @type {any} */
    this.backend = null;
  }

  start() {
    if (this.started) return;
    const h = hub();
    h.routes.set(this.lang, this);
    const errors = [];
    for (const [cmd, pre] of this.candidates) {
      h.port.postMessage({ type: 'spawn', lang: this.lang, cmd, args: [...pre, ...this.scriptArgs, this.script], env: { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' } });
      while (true) {
        const m = nextMessage(h);
        if (m.lang !== this.lang || (m.type !== 'ready' && m.type !== 'error')) { h.inbox.push(m); continue; }
        if (m.type === 'ready') {
          this.started = true;
          if (m.pid) h.pids.set(this.lang, m.pid);
          return;
        }
        errors.push(`${cmd}: ${m.message}`);
        break;
      }
    }
    const name = { py: 'Python', r: 'R' }[this.lang] || this.lang;
    const hint = this.lang === 'py' ? 'Install Python 3 or set KRASL_PYTHON to the interpreter path.' : 'Install R (https://cran.r-project.org) or set KRASL_RSCRIPT to the Rscript path.';
    throw new Error(`krasl: could not start ${name}.\n  ${errors.join('\n  ')}\n${hint}`);
  }

  send(msg) {
    hub().port.postMessage({ type: 'send', lang: this.lang, data: JSON.stringify(msg) });
  }

  request(msg, backend) {
    if (!this.started) this.start();
    if (this.dead) throw new Error(`krasl: the ${this.lang} host process has exited`);
    this.backend = backend;
    const id = ++this.seq;
    msg.id = id;
    this.send(msg);
    const h = hub();
    while (true) {
      const m = nextMessage(h);
      if (m.type === 'exit') {
        const t = h.routes.get(m.lang);
        if (t) t.dead = true;
        if (m.lang === this.lang) throw new Error(`krasl: the ${this.lang} host process exited unexpectedly (code ${m.code})`);
        continue;
      }
      if (m.type !== 'line') { continue; }
      const data = JSON.parse(m.data);
      if (m.lang === this.lang && data.re !== undefined) {
        if (data.rel) backend.handleRequest({ op: 'noop', rel: data.rel });
        if (data.re !== id) throw new Error(`krasl bridge: out-of-order response ${data.re} (expected ${id})`);
        return data;
      }
      // a request or notice from some host (possibly another language): serve it now
      const t = h.routes.get(m.lang);
      const be = t?.backend;
      if (!be) continue;
      const resp = be.handleRequest(data);
      if (data.id !== undefined && resp) t?.send(resp);
    }
  }
}

// ---------------------------------------------------------------------------------
// Direct synchronous pipe transport (no worker thread): Windows named pipes or POSIX
// FIFOs, read and written with blocking fs calls from the main thread. Frames are a
// 4-byte little-endian length followed by UTF-8 JSON.
const sleepArr = new Int32Array(new SharedArrayBuffer(4));
const sleepMs = (ms) => Atomics.wait(sleepArr, 0, 0, ms);

export class PipeTransport {
  /**
   * @param {string} lang
   * @param {string} script path to host script
   * @param {Array<[string, string[]]>} candidates interpreter commands to try in order
   * @param {string[]} [scriptArgs] extra interpreter args placed before the script
   */
  constructor(lang, script, candidates, scriptArgs = []) {
    this.lang = lang;
    this.script = script;
    this.candidates = candidates;
    this.scriptArgs = scriptArgs;
    this.started = false;
    this.seq = 0;
    this.rbuf = Buffer.alloc(1 << 16);
    this.rstart = 0;
    this.rend = 0;
    this.hdr = Buffer.alloc(4);
    /** @type {string | undefined} */
    this.pipeName = undefined;
    /** @type {string | undefined} */
    this.fifoDir = undefined;
    /** @type {import('node:child_process').ChildProcess | undefined} */
    this.child = undefined;
    /** @type {number} */
    this.rfd = -1;
    /** @type {number} */
    this.wfd = -1;
  }

  start() {
    if (this.started) return;
    const errors = [];
    for (const [cmd, pre] of this.candidates) {
      // validate the interpreter quickly (also filters out the Windows Store "python" stub)
      const probe = spawnSync(cmd, [...pre, '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
      if (probe.error || probe.status !== 0 || probe.stdout.trim() !== '3') {
        errors.push(`${cmd}: ${probe.error ? probe.error.message : (probe.stderr || probe.stdout || 'not Python 3').trim().split('\n')[0]}`);
        continue;
      }
      this.launch(cmd, pre);
      this.started = true;
      return;
    }
    throw new Error(`krasl: could not start Python.\n  ${errors.join('\n  ')}\nInstall Python 3 or set KRASL_PYTHON to the interpreter path.`);
  }

  /**
   * @param {string} cmd
   * @param {string[]} pre
   */
  launch(cmd, pre) {
    let arg;
    /** @type {string} */
    let toPy = '', fromPy = '';
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' };
    let clientToken = '', hostToken = '';
    if (isWin) {
      // unguessable name; the host creates it with FILE_FLAG_FIRST_PIPE_INSTANCE and both sides
      // authenticate with per-process tokens (see PipeTransport.windows in krasl_host.py)
      this.pipeName = `\\\\.\\pipe\\krasl-${randomBytes(16).toString('hex')}`;
      arg = `pipe:${this.pipeName}`;
      clientToken = randomBytes(32).toString('hex');
      hostToken = randomBytes(32).toString('hex');
      env.KRASL_CLIENT_TOKEN = clientToken;
      env.KRASL_HOST_TOKEN = hostToken;
    } else {
      const dir = mkdtempSync(join(tmpdir(), 'krasl-'));
      toPy = join(dir, 'in'); fromPy = join(dir, 'out');
      execFileSync('mkfifo', [toPy, fromPy]);
      arg = `fifo:${toPy}|${fromPy}`;
      this.fifoDir = dir;
    }
    const child = spawn(cmd, [...pre, ...this.scriptArgs, this.script, arg], {
      stdio: ['ignore', 'inherit', 'inherit'],
      env,
      windowsHide: true,
    });
    child.unref();
    this.child = child;
    process.on('exit', () => {
      try { child.kill(); } catch {}
      if (this.fifoDir) { try { rmSync(this.fifoDir, { recursive: true, force: true }); } catch {} }
    });
    const deadline = Date.now() + 30000;
    if (isWin) {
      while (true) {
        try { this.rfd = this.wfd = openSync(/** @type {string} */ (this.pipeName), 'r+'); break; } catch (/** @type {any} */ e) {
          if (Date.now() > deadline) throw new Error(`krasl: timed out connecting to the ${this.lang} host (${e.code})`);
          sleepMs(2);
        }
      }
      this.writeFrame(Buffer.from(clientToken, 'utf8'));
      const n = this.readExact(4).readUInt32LE(0);
      const got = n <= 1024 ? Buffer.from(this.readExact(n)) : Buffer.alloc(0);
      const want = Buffer.from(hostToken, 'utf8');
      if (got.length !== want.length || !timingSafeEqual(got, want)) {
        throw new Error(`krasl: the ${this.lang} bridge pipe was not opened by the expected host process (authentication failed)`);
      }
    } else {
      while (true) {
        try { this.wfd = openSync(toPy, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK); break; } catch (/** @type {any} */ e) {
          if (e.code !== 'ENXIO' || Date.now() > deadline) throw new Error(`krasl: could not connect to the ${this.lang} host (${e.code})`);
          sleepMs(2);
        }
      }
      this.rfd = openSync(fromPy, 'r');
    }
  }

  send(msg) {
    this.writeFrame(Buffer.from(JSON.stringify(msg), 'utf8'));
  }

  /** @param {Buffer} body */
  writeFrame(body) {
    const frame = Buffer.allocUnsafe(4 + body.length);
    frame.writeUInt32LE(body.length, 0);
    body.copy(frame, 4);
    let off = 0;
    while (off < frame.length) {
      try { off += writeSync(this.wfd, frame, off, frame.length - off); } catch (/** @type {any} */ e) {
        if (e.code === 'EAGAIN') { sleepMs(0.05); continue; }
        throw new Error(`krasl: the ${this.lang} host process has exited (${e.code})`);
      }
    }
  }

  /**
   * @param {number} n
   * @returns {Buffer}
   */
  readExact(n) {
    // returns a Buffer with exactly n bytes
    if (this.rend - this.rstart >= n) {
      const out = this.rbuf.subarray(this.rstart, this.rstart + n);
      this.rstart += n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let have = this.rend - this.rstart;
    this.rbuf.copy(out, 0, this.rstart, this.rend);
    this.rstart = this.rend = 0;
    while (have < n) {
      let got;
      try {
        if (n - have >= this.rbuf.length) got = readSync(this.rfd, out, have, n - have, null);
        else {
          got = readSync(this.rfd, this.rbuf, 0, this.rbuf.length, null);
          const take = Math.min(got, n - have);
          this.rbuf.copy(out, have, 0, take);
          this.rstart = take; this.rend = got;
          have += take;
          if (got === 0) throw Object.assign(new Error('EOF'), { code: 'EOF' });
          continue;
        }
      } catch (/** @type {any} */ e) {
        if (e.code === 'EAGAIN') { sleepMs(0.05); continue; }
        throw new Error(`krasl: the ${this.lang} host process exited unexpectedly (${e.code})`);
      }
      if (got === 0) throw new Error(`krasl: the ${this.lang} host process exited unexpectedly`);
      have += got;
    }
    return out;
  }

  recv() {
    const n = this.readExact(4).readUInt32LE(0);
    const body = this.readExact(n);
    return JSON.parse(body.toString('utf8'));
  }

  request(msg, backend) {
    if (!this.started) this.start();
    const id = ++this.seq;
    msg.id = id;
    this.send(msg);
    while (true) {
      const data = this.recv();
      if (data.re !== undefined) {
        if (data.rel) backend.handleRequest({ op: 'noop', rel: data.rel });
        if (data.re !== id) throw new Error(`krasl bridge: out-of-order response ${data.re} (expected ${id})`);
        return data;
      }
      const resp = backend.handleRequest(data);
      if (data.id !== undefined && resp) this.send(resp);
    }
  }
}

/**
 * @param {string} script
 * @param {{ pythonTransport?: string | null, pythonExecutable?: string | null }} [opts]
 */
export function pythonTransport(script, opts = {}) {
  const mode = process.env.KRASL_TRANSPORT || opts.pythonTransport;
  if (mode === 'tcp') return new NodeTransport('py', script, findPython(opts.pythonExecutable), ['-u']);
  return new PipeTransport('py', script, findPython(opts.pythonExecutable), ['-u']);
}

export const hostScript =(name) => fileURLToPath(new URL(`../../hosts/${name}`, import.meta.url));
