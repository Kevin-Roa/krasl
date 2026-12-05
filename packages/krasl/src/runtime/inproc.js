// In-process transport for Python running inside Pyodide (WebAssembly CPython).
// The very same krasl_host.py serves the bridge, so semantics match the Node runtime;
// calls are plain synchronous function calls in both directions.
export class PyodideTransport {
  constructor(pyodide, hostSource) {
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
    const mod = py.pyimport('krasl_host');
    const roundtrip = (text) => JSON.stringify(this.backend.handleRequest(JSON.parse(text)) ?? { re: null, ok: null });
    const notify = (text) => { this.backend.handleRequest(JSON.parse(text)); };
    this.handle = mod.start_inproc(roundtrip, notify);
  }

  send(msg) { this.request(msg, this.backend); }

  request(msg, backend) {
    this.backend = backend;
    return JSON.parse(this.handle(JSON.stringify(msg)));
  }
}
