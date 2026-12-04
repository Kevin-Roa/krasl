// Bridge I/O worker. Owns the sockets to the Python / R host processes so that the main
// thread can block synchronously (Atomics.wait) while a foreign call is in flight.
// Every message for the main thread is posted on the port and then signalled through
// the shared flag; the main thread drains the port with receiveMessageOnPort().
import { workerData } from 'node:worker_threads';
import net from 'node:net';
import { spawn } from 'node:child_process';

const { port, sab } = workerData;
const flag = new Int32Array(sab);
const procs = new Map(); // lang -> { sock, child, server }

function post(m) {
  port.postMessage(m);
  Atomics.add(flag, 0, 1);
  Atomics.notify(flag, 0);
}

function startHost(m) {
  const { lang, cmd, args, env, cwd } = m;
  const server = net.createServer({ noDelay: true });
  const rec = { sock: null, child: null, server, queue: [] };
  procs.set(lang, rec);
  let done = false;
  server.on('connection', (sock) => {
    if (rec.sock) { sock.destroy(); return; }
    rec.sock = sock;
    sock.setNoDelay(true);
    sock.setEncoding('utf8');
    let parts = [];
    sock.on('data', (d) => {
      let start = 0;
      let i;
      while ((i = d.indexOf('\n', start)) >= 0) {
        parts.push(d.slice(start, i));
        post({ type: 'line', lang, data: parts.length === 1 ? parts[0] : parts.join('') });
        parts = [];
        start = i + 1;
      }
      if (start < d.length) parts.push(d.slice(start));
    });
    sock.on('close', () => { rec.sock = null; });
    sock.on('error', () => {});
    for (const q of rec.queue) sock.write(q);
    rec.queue = [];
    server.close();
    done = true;
    post({ type: 'ready', lang, pid: rec.child?.pid });
  });
  server.listen(0, '127.0.0.1', () => {
    const p = server.address().port;
    let child;
    try {
      child = spawn(cmd, [...args, String(p)], {
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { ...process.env, ...env },
        cwd: cwd || process.cwd(),
        windowsHide: true,
      });
    } catch (e) {
      post({ type: 'error', lang, message: e.message });
      return;
    }
    rec.child = child;
    child.on('error', (e) => { if (!done) { done = true; server.close(); post({ type: 'error', lang, message: e.message }); } });
    child.on('exit', (code, signal) => {
      if (!done) { done = true; server.close(); post({ type: 'error', lang, message: `exited with code ${code}${signal ? ' (' + signal + ')' : ''} before connecting` }); return; }
      post({ type: 'exit', lang, code, signal });
    });
  });
}

port.on('message', (m) => {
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
