# Security Policy

## Supported versions

Krasl is pre-1.0. Security fixes go into the **latest minor release** of each package. Upgrade to get them.

| Package | Supported |
|---|---|
| `@krasl/krasl` latest `0.x` minor | yes |
| `@krasl/plugin-*` latest `0.x` minor | yes |
| `@krasl/mcp` latest `0.x` minor | yes |
| VS Code extension `krasl.krasl-vscode` latest version | yes |
| Older minors, and the unscoped `krasl` / `unplugin-krasl` packages | no |

## Reporting a vulnerability

**Please don't open a public issue, discussion or pull request for a security problem.**

Report it privately through GitHub Security Advisories: go to **[Security → Report a vulnerability](https://github.com/Kevin-Roa/krasl/security/advisories/new)** in this repository. Please include:

- the affected package(s) and version(s), OS and Node/Python/R versions;
- a description of the issue and its impact (what an attacker can do, and from where);
- a minimal reproduction or proof of concept;
- any fix or mitigation you suggest.

What to expect:

- We acknowledge reports within **3 working days** and send a first assessment within **10 working days**.
- We work on a fix in a private fork, agree on a disclosure date with you (normally within **90 days**), publish a GitHub Security Advisory, and request a CVE where appropriate.
- We credit reporters in the advisory unless you ask us not to.

Please make a good-faith effort to avoid privacy violations, data destruction and service disruption while you research. Only test against your own machines and accounts.

## Threat model

The user-facing version of this section is the [Security model](apps/docs/content/security.md) docs page.

### Krasl code is trusted code

A Krasl program has the same authority as the person who runs it. Running `krasl app.krasl` is like running `node app.js`, `python app.py` and `Rscript app.R` together: the program can read and write files, open network connections, start processes and load any npm, PyPI or CRAN package. **Krasl has no sandbox and makes no attempt to contain the programs it runs**, and neither do its embedded languages. Embedded code is passed to real interpreters (`eval`/`exec` in the Python host, `eval(parse())` in the R host, `eval` in JS), which is by design.

So these are **not** vulnerabilities in Krasl:

- a Krasl program (or a package it imports) doing something harmful when you run it;
- `use js "https://…"`, `use py`, `use r`, `py { … }` and similar loading or running arbitrary code;
- a `.krasl` dependency in `node_modules` running code at build time or at run time, which is the same trust you give any npm dependency.

Treat `.krasl` files like any other source code: don't run, bundle or `import` code you don't trust.

### What Krasl does try to protect

Krasl **is** responsible for not giving extra power to anyone other than the user running it. In scope:

1. **The language bridge.** In Node, Python and R run as child processes connected to Node over an OS pipe (Python) or a loopback TCP socket (R, and Python with `KRASL_TRANSPORT=tcp`). Only the processes Krasl started should be able to talk on these channels. Another local user or process that can inject messages can run code as the victim, because the protocol carries code and an `eval` operation.
2. **Temporary files and named pipes** must not be readable, writable or hijackable by other local users.
3. **The bundler plugins** (`@krasl/plugin-*`) must not widen what a dev server exposes. For example, they must not let HTTP clients read files outside Vite's `server.fs.allow`.
4. **Marshalling** between languages must not let data (as opposed to code) change object prototypes or forge object references.
5. **The docs playground** must not run code from a shared link without a click, and must not let shared code act with more authority than the docs origin has.
6. **The browser runtime** loads Pyodide, webR, wasmoon and npm packages from public CDNs. Defaults should be pinned and replaceable, so that sites can self-host them.
7. **`@krasl/mcp`** lets an AI agent run Krasl code, which is arbitrary code execution on the host. That is its purpose, but it must be easy to restrict and must be documented as such.

### Out of scope

- Denial of service caused by a trusted program (infinite loops, huge allocations, huge bridge messages).
- Attacks that require the attacker to already run code as the same OS user. Such an attacker can already do anything Krasl can.
- Vulnerabilities in CPython, R, Pyodide, webR, wasmoon, esm.sh or third-party packages. Report those upstream. We do want to hear about Krasl defaults that make them easier to exploit.

## Security advisories

Fixed vulnerabilities are published as [GitHub Security Advisories](https://github.com/Kevin-Roa/krasl/security/advisories) and noted in the affected package's `CHANGELOG.md`.
