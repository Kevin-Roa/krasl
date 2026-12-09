import type { MessagePort } from 'node:worker_threads';
import type { WorkerCommand, WorkerMessage } from './messages.js';
import { errorMessage } from '../shared.js';

// Bridge I/O worker. Owns the sockets to the Python / R host processes so that the main
// thread can block synchronously (Atomics.wait) while a foreign call is in flight.
// Every message for the main thread is posted on the port and then signalled through
// the shared flag; the main thread drains the port with receiveMessageOnPort().
//
// The relay listens on a random 127.0.0.1 port, which any local process could connect to.
// Each host therefore gets a fresh random token (env KRASL_HOST_TOKEN) and must send it as
// its first line; connections that send anything else, or nothing within AUTH_TIMEOUT_MS,
// are destroyed, and the server keeps listening until the real host has authenticated.
import { workerData } from 'node:worker_threads';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { writeFileSync, existsSync } from 'node:fs';

const { port, sab }: { port: MessagePort; sab: SharedArrayBuffer } = workerData;
const flag = new Int32Array(sab);
type Process = { sock: net.Socket | null; child: import('node:child_process').ChildProcess | null; server: net.Server; queue: string[] };
const procs = new Map<string, Process>(); // lang -> { sock, child, server }
const AUTH_TIMEOUT_MS = 10000;
const MAX_TOKEN_LINE = 256;

function post(m: WorkerMessage) {
  port.postMessage(m);
  Atomics.add(flag, 0, 1);
  Atomics.notify(flag, 0);
}

function tokenMatches(line: string, expected: Buffer) {
  const got = Buffer.from(line.trim(), 'utf8');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

function startHost(m: Extract<WorkerCommand, { type: 'spawn' }>) {
  const { lang, cmd, args, env, cwd } = m;
  const server = net.createServer({ noDelay: true });
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(token, 'utf8');
  const rec: Process = { sock: null, child: null, server, queue: [] };
  procs.set(lang, rec);
  let done = false;

  function attach(sock: net.Socket, rest: string) {
    rec.sock = sock;
    let parts: string[] = [];
    const onData = (d: string) => {
      let start = 0;
      let i;
      while ((i = d.indexOf('\n', start)) >= 0) {
        parts.push(d.slice(start, i));
        post({ type: 'line', lang, data: parts.length === 1 ? parts[0] : parts.join('') });
        parts = [];
        start = i + 1;
      }
      if (start < d.length) parts.push(d.slice(start));
    };
    sock.on('data', onData);
    sock.on('close', () => { rec.sock = null; });
    for (const q of rec.queue) sock.write(q);
    rec.queue = [];
    server.close();
    done = true;
    post({ type: 'ready', lang, pid: rec.child?.pid });
    if (rest) onData(rest);
  }

  server.on('connection', (sock) => {
    sock.on('error', () => {});
    if (rec.sock || done) { sock.destroy(); return; }
    sock.setNoDelay(true);
    sock.setEncoding('utf8');
    let buf = '';
    const timer = setTimeout(() => sock.destroy(), AUTH_TIMEOUT_MS);
    const onAuth = (d: string) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) { if (buf.length > MAX_TOKEN_LINE) { clearTimeout(timer); sock.destroy(); } return; }
      clearTimeout(timer);
      sock.off('data', onAuth);
      if (rec.sock || done || !tokenMatches(buf.slice(0, nl), expected)) { sock.destroy(); return; }
      attach(sock, buf.slice(nl + 1));
    };
    sock.on('data', onAuth);
    sock.on('close', () => clearTimeout(timer));
  });

  const launch = () => {
    const p =  (server.address() as net.AddressInfo).port;
    let child;
    try {
      child = spawn(cmd, [...args, String(p)], {
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { ...process.env, ...env, KRASL_HOST_TOKEN: token },
        cwd: cwd || process.cwd(),
        windowsHide: true,
      });
    } catch ( e) {
      post({ type: 'error', lang, message: errorMessage(e) });
      return;
    }
    rec.child = child;
    child.on('error', (e) => { if (!done) { done = true; server.close(); post({ type: 'error', lang, message: e.message }); } });
    child.on('exit', (code, signal) => {
      if (!done) { done = true; server.close(); post({ type: 'error', lang, message: `exited with code ${code}${signal ? ' (' + signal + ')' : ''} before connecting` }); return; }
      post({ type: 'exit', lang, code, signal });
    });
  };

  server.listen(0, '127.0.0.1', () => {
    // Test hook (used by the bridge-auth regression test): publish the port to a file and hold
    // the spawn until that file is removed, so a test can race a rogue client against the host.
    const portFile = process.env.KRASL_DEBUG_BRIDGE_PORT_FILE;
    if (!portFile) return launch();
    writeFileSync(portFile, String( (server.address() as net.AddressInfo).port));
    const until = Date.now() + 15000;
    const poll = setInterval(() => {
      if (existsSync(portFile) && Date.now() < until) return;
      clearInterval(poll);
      launch();
    }, 20);
  });
}

port.on('message', (m: WorkerCommand) => {
  switch (m.type) {
    case 'spawn': startHost(m); break;
    case 'send': {
      const rec = procs.get(m.lang);
      if (!rec) return;
      const data = m.data + '\n';
      if (rec.sock) rec.sock.write(data); else rec.queue.push(data);
      break;
    }
    case 'kill': {
      const rec = procs.get(m.lang);
      if (rec?.child) try { rec.child.kill(); } catch {}
      break;
    }
  }
});
