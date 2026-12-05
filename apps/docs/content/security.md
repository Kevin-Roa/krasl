# Security model

Krasl runs real code in real interpreters: V8, CPython, GNU R and Lua. That is what makes every npm, PyPI and CRAN package work, and it also decides what Krasl can and can't protect you from. This page explains the trust model and how to use Krasl safely in scripts, servers, bundled web apps and AI agents.

To report a vulnerability, see [Reporting a vulnerability](#reporting-a-vulnerability) at the bottom of this page.

## The short version

- **A Krasl program is as powerful as the user running it.** `krasl app.krasl` is like `node app.js`, `python app.py` and `Rscript app.R` together. There is no sandbox.
- **Only run, import or bundle `.krasl` code you trust**, just like any other source code or npm dependency.
- **Values cross languages as data, never as code.** Passing an untrusted string or dict between Python, R, Lua and JS does not execute it.
- **In the browser, Krasl code runs with the page's authority.** Anything the page's JavaScript can do, an embedded Python, R or Lua block can do too.

## What Krasl does not protect against

### Running untrusted programs

Krasl has **no sandbox, permission system or capability model**. Embedded code is handed to the real interpreter, so a program can:

- read, write and delete any file you can;
- open network connections and start processes;
- install and import any package (`use py`, `use r`, `use js`, `pip`/`install.packages` from inside a block);
- load code from a URL (`use js "https://…"`) or evaluate strings (`py> exec(...)`, `r> eval(parse(text = ...))`, `js> eval(...)`).

This is the same trust model as Node.js, Python and R, and it is intentional. **To run code you don't trust, use an OS-level boundary**: a container, a VM, or a dedicated low-privilege user account with no secrets and no network access.

### Untrusted dependencies

A `.krasl` file in `node_modules` is code like any other dependency. It runs when you import it, and the bundler plugin compiles it at build time. Review, pin and lock your dependencies (`package-lock.json`, `requirements.txt` with hashes, `renv.lock`) as usual.

### Denial of service

Krasl doesn't limit CPU, memory or the size of values sent across the language bridge. If you run Krasl code on behalf of others, enforce time and memory limits outside the process (container limits, `ulimit`, a supervisor that kills runaway jobs).

## What Krasl does protect

### Values cross as data

When a value moves between languages, Krasl copies plain data (numbers, strings, lists, dicts, typed arrays) by value. Everything else travels as an opaque reference. A string that came from a web request stays a string in every language, and Krasl never `eval`s it on its way across. Only code you write in a block or a `use` statement is executed.

Still validate untrusted data before you use it. In particular, don't use untrusted keys to build JavaScript objects that you later merge into other objects (`__proto__`, `constructor` and `prototype` are dangerous keys in JS), and don't splice untrusted strings into code you pass to `exec`, `eval` or `parse(text = …)` yourself.

### The language bridge in Node.js

In Node, Python and R run as child processes started by Krasl. Python talks to Node over an OS pipe (a named pipe on Windows, FIFOs in a private temporary directory elsewhere). R talks over a loopback (`127.0.0.1`) TCP connection. The channels never listen on external network interfaces. Each host process gets a fresh random token when it starts and has to present it before Node accepts the connection, so other local processes can't connect to the bridge in its place.

The bridge is designed for machines where **you trust the other local users**, which covers a personal laptop, a CI runner or a single-tenant container. On a shared multi-user host (a university login server, a shared Jupyter box), run Krasl programs inside a container or VM so other users' processes can't interfere with the bridge.

### The Python and R interpreters Krasl starts

Krasl starts `python3`/`python` (or `py -3` on Windows) and `Rscript`. It looks them up on your `PATH` and in the standard R install locations, or uses `KRASL_PYTHON` / `KRASL_RSCRIPT` when set. Whoever controls those variables, your `PATH` or a Krasl config file chooses which program runs, so keep them under your control in CI and on servers. The R host installs the `jsonlite` package from CRAN the first time it starts if it is missing. Pre-install it if your environment must not reach the network.

### Config files

Krasl reads `krasl.config.{js,mjs,cjs,json}` or a `"krasl"` key in `package.json`, searching from the current directory upwards and stopping at the project root (the first directory with a `package.json` or `.git`), so config files above your project never apply. On Linux and macOS, discovered config files that anyone can write to, or that belong to another user (not root), are ignored with a warning. A JavaScript config file is code, and a config can choose which interpreters run, so treat config files as trusted code too. `krasl check` and `krasl compile` never execute a discovered JavaScript config, so checking an unreviewed checkout is safe in that respect. When you run Krasl in a directory you don't control, pass `--no-config` (or set `KRASL_CONFIG=false`) or point `--config` at a file you trust.

## In the browser

Compiled Krasl modules and the in-page compiler (`@krasl/krasl/browser`, `<script type="text/krasl">`) run with **the full authority of the page**: cookies that JavaScript can read, `localStorage`, the DOM, and same-origin requests. Python (Pyodide), R (webR) and Lua (wasmoon) blocks can reach the page through their JS bridges, so they have the same power.

### Never compile untrusted source in a privileged page

Compiling and running user-supplied Krasl in your app's origin is the same as running user-supplied JavaScript: it is cross-site scripting. To let users run their own code, run it in a **sandboxed iframe on a separate origin** (`<iframe sandbox="allow-scripts">` served from a domain that holds no cookies or user data), and talk to it with `postMessage`.

### Third-party code from CDNs

By default the browser runtime downloads:

| What | From | Pinned |
|---|---|---|
| Pyodide | `cdn.jsdelivr.net/pyodide/v…/` | yes, exact version |
| webR | `webr.r-wasm.org/v…/` | yes, exact version |
| wasmoon (Lua) | `cdn.jsdelivr.net/npm/wasmoon@…/` | yes, exact version |
| npm packages from `use js "name"` (unbundled code) | `esm.sh/name` | **only if you pin it** |
| Python packages that are not part of Pyodide | PyPI, via micropip (automatic install) | **no** |
| R packages | the webR package repository | repository's current build |

Each of these is code that runs in your page. For production:

- **Bundle instead of fetching at run time.** With a bundler plugin, `use js` imports resolve from `node_modules` and your lockfile.
- **Pin versions** in specifiers: `use js "lodash@4.17.21"`, not `use js "lodash"`.
- **Self-host** Pyodide, webR, wasmoon and any npm CDN. Set their URLs in your Krasl config (`languages.python.pyodide.indexURL`, `languages.r.webr.baseUrl`, `languages.lua.wasmUrl`, `npmCdn`).
- **Turn off automatic package installs** (`languages.python.autoInstall: false`, `languages.r.autoInstall: false`) and list the packages you need explicitly (`packages: [...]`). Installing by import name can pull in a typosquatted or unrelated PyPI package.
- **Content Security Policy:** the in-page compiler runs compiled code from `blob:` URLs, and some interop paths use `eval`, so a strict CSP needs `script-src 'self' blob: 'unsafe-eval'` plus your CDN origins. Pyodide and webR also need `'wasm-unsafe-eval'` and `worker-src blob:`. Precompiling with a bundler avoids the `blob:` requirement.

### Playground share links

Playground links (`#/playground?code=…`) put the program in the URL. Opening a link only loads the code into the editor. **Nothing runs until you press Run.** Read shared code before running it, like a shell one-liner from the internet. The playground holds no account or secret data, but code you run there can still change what the page shows you or make network requests from your browser.

## Bundler plugins

The `@krasl/plugin-*` packages compile `.krasl` files at build time and embed relative foreign files (`use lua "./physics.lua"`) into the bundle.

- **Don't expose dev servers to untrusted networks.** Keep the Vite, webpack or Rsbuild dev server on `localhost` (the default) unless you need LAN access, and never on a public interface.
- **Embedded files ship to users.** Everything a module pulls in with `use py/r/lua "./file"` ends up in the client bundle. Keep secrets out of those files.
- **Source maps contain your source.** Production source maps include the original `.krasl` source and file paths. Don't publish them if that matters to you (`build.sourcemap: false`, or `sourceMap: false` in the plugin options).

## AI agents (`@krasl/mcp`)

The [Krasl MCP server](ai-agents.md)'s `krasl_run` tool executes arbitrary code on the machine running the server, with that user's permissions. An agent can be steered by text it reads (web pages, issues, files), so treat `krasl_run` like giving the agent a shell:

- Run the MCP server in a container or VM, not on a machine with your credentials, when the agent processes untrusted content.
- Disable code execution when you only need docs and syntax checks (`KRASL_MCP_ALLOW_RUN=0` or `--no-run`), and accept inline source only, with no `path` or `cwd` arguments (`KRASL_MCP_ALLOW_PATHS=0` or `--no-paths`).
- Keep the timeout and output limits (`KRASL_MCP_TIMEOUT_MS`, `KRASL_MCP_MAX_OUTPUT_BYTES`) low.
- Prefer clients that ask you to confirm each tool call.

## Checklist

- [ ] I only run and import `.krasl` code I'd be comfortable running as Node/Python/R code.
- [ ] Untrusted code runs in a container or VM, with resource limits.
- [ ] Interpreter paths (`KRASL_PYTHON`, `KRASL_RSCRIPT`, `PATH`) and config files are under my control.
- [ ] Browser builds are bundled or pinned, CDN assets are self-hosted for production, and auto-install is off.
- [ ] User-supplied code never runs in my app's origin. It runs in a sandboxed, cross-origin iframe.
- [ ] Dev servers stay on `localhost`. Source maps and embedded files contain nothing secret.
- [ ] `krasl_run` is disabled or sandboxed for agents that read untrusted content.

## Reporting a vulnerability

Please report security problems **privately** through [GitHub Security Advisories](https://github.com/Kevin-Roa/krasl/security/advisories/new). Don't open a public issue. See [`SECURITY.md`](https://github.com/Kevin-Roa/krasl/blob/main/SECURITY.md) for supported versions, what's in scope and the disclosure timeline.
