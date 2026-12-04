// Synchronous request/response transport to out-of-process language hosts (Node only).
//
// Main thread  --postMessage-->  worker  --socket-->  python/R host
// Main thread  <--port+Atomics--  worker  <--socket--  python/R host
//
// The main thread blocks in Atomics.wait while a foreign call runs; callbacks from the
// foreign side (e.g. Python calling a Krasl function) are served re-entrantly while waiting,
// so arbitrarily nested cross-language calls work.
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

let shared = null;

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

export function findPython() {
  if (process.env.KRASL_PYTHON) return [[process.env.KRASL_PYTHON, []]];
  return isWin ? [['python', []], ['py', ['-3']], ['python3', []]] : [['python3', []], ['python', []]];
}

export function findRscript() {
  if (process.env.KRASL_RSCRIPT) return [[process.env.KRASL_RSCRIPT, []]];
  const out = [['Rscript', []]];
  if (isWin) {
    const roots = [
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'R'),
      'C:\\Program Files\\R',
      process.env.R_HOME && join(process.env.R_HOME, '..'),
    ].filter(Boolean);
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
      if (data.id !== undefined && resp) t.send(resp);
    }
  }
}

export const hostScript = (name) => fileURLToPath(new URL(`../../hosts/${name}`, import.meta.url));
