import type { BridgeRequest, BridgeResponse, RemoteBackend, Transport } from './remote.js';

export interface PyodideEngine {
  FS: { mkdirTree(path: string): void; writeFile(path: string, source: string): void };
  runPython(code: string): unknown;
  pyimport(name: string): unknown;
  loadPackage(names: string | string[]): Promise<void>;
  loadPackagesFromImports(source: string): Promise<void>;
}

// In-process transport for Python running inside Pyodide (WebAssembly CPython).
// The very same krasl_host.py serves the bridge, so semantics match the Node runtime;
// calls are plain synchronous function calls in both directions.
export class PyodideTransport implements Transport {
  pyodide: PyodideEngine;
  hostSource: string;
  backend: RemoteBackend | null;
  handle: ((request: string) => string) | null;

  constructor(pyodide: PyodideEngine, hostSource: string) {
    this.pyodide = pyodide;
    this.hostSource = hostSource;
    this.backend = null;
    this.handle = null;
  }

  init() {
    const py = this.pyodide;
    py.FS.mkdirTree('/krasl');
    py.FS.writeFile('/krasl/krasl_host.py', this.hostSource);
    py.runPython("import sys\nif '/krasl' not in sys.path: sys.path.insert(0, '/krasl')");
    const mod = py.pyimport('krasl_host') as { start_inproc(request: (text: string) => string, notify: (text: string) => void): (request: string) => string };
    const roundtrip = (text: string) => JSON.stringify(this.backend?.handleRequest(JSON.parse(text)) ?? { re: null, ok: null });
    const notify = (text: string) => { this.backend?.handleRequest(JSON.parse(text)); };
    this.handle = mod.start_inproc(roundtrip, notify);
  }

  send(msg: BridgeRequest | BridgeResponse) { if (this.handle) this.handle(JSON.stringify(msg)); }

  request(msg: BridgeRequest, backend: RemoteBackend): BridgeResponse {
    this.backend = backend;
    if (!this.handle) throw new Error('krasl: Pyodide transport is not initialized');
    return JSON.parse(this.handle(JSON.stringify(msg)));
  }
}
