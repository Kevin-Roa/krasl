# @krasl/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Krasl](https://github.com/Kevin-Roa/krasl), the polyglot scripting language that mixes Krasl, Python, R, Lua, JavaScript, TypeScript and JSX in one file.

It lets AI agents (Claude Code, Claude Desktop, Cursor, VS Code, and any other MCP client) **check, compile and run Krasl programs**, look up the **language docs**, and read the **example programs**.

> **Security:** the `krasl_run` tool executes arbitrary code (Krasl, plus any embedded Python, R, Lua and JavaScript) with the permissions of the user who started the server. Read [Security](#security) before enabling it for an agent that runs without approval prompts.

## Install

You need Node.js 20 or newer. Python 3 and R are optional and only matter for programs that embed them.

There's nothing to install ahead of time if your client can run `npx`:

```sh
npx -y @krasl/mcp --help
```

Or install it globally and use the `krasl-mcp` command:

```sh
npm install -g @krasl/mcp
krasl-mcp --help
```

## Configure your client

### Claude Code

```sh
claude mcp add krasl -- npx -y @krasl/mcp
```

Variants:

```sh
claude mcp add krasl --scope project -- npx -y @krasl/mcp       # share via .mcp.json
claude mcp add krasl -e KRASL_MCP_ALLOW_RUN=0 -- npx -y @krasl/mcp  # no code execution
```

### Claude Desktop

Add to `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "krasl": {
      "command": "npx",
      "args": ["-y", "@krasl/mcp"],
      "env": {
        "KRASL_MCP_TIMEOUT_MS": "30000"
      }
    }
  }
}
```

On Windows, if `npx` isn't found, use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "@krasl/mcp"]`.

### Cursor

`.cursor/mcp.json` in your project (or `~/.cursor/mcp.json` for every project):

```json
{
  "mcpServers": {
    "krasl": {
      "command": "npx",
      "args": ["-y", "@krasl/mcp"]
    }
  }
}
```

### VS Code (GitHub Copilot agent mode)

`.vscode/mcp.json`:

```json
{
  "servers": {
    "krasl": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@krasl/mcp"]
    }
  }
}
```

### Any other client

Run `npx -y @krasl/mcp` (or `krasl-mcp`) as a stdio server.

## Tools

| tool | what it does | key inputs |
|---|---|---|
| `krasl_check` | Parse and compile without running. Returns diagnostics with message, 1-based `line`/`column`, a code frame and a fix `hint` for common mistakes. | `source` or `path` |
| `krasl_compile` | Compile to a JavaScript ES module and return the code. | `source` or `path`, `target` (`node` \| `browser`), `runtime_url`, `source_map` |
| `krasl_run` | Run a program in a separate Node.js process; returns `stdout`, `stderr`, `exitCode`, `timedOut`, `durationMs`. Not registered when running is disabled. | `source` or `path`, `args`, `stdin`, `cwd`, `env`, `timeout_ms` |
| `krasl_docs` | Search the docs (`query`), read a page (`page`, optionally `section`), or list pages (no arguments). | `query`, `page`, `section`, `limit` |
| `krasl_list_examples` | List example programs with descriptions and the languages each embeds. | — |
| `krasl_get_example` | Return an example's source. | `name` |
| `krasl_environment` | Report Node.js, Krasl, Python (+ numpy, pandas), R (+ jsonlite), Lua and TypeScript availability, plus this server's run limits. | — |

Every tool returns a readable text block and the same data as `structuredContent`.

## Resources

| URI | content |
|---|---|
| `krasl://docs/<slug>` | Every docs page (markdown), named after its file in `apps/docs/content`: `getting-started`, `language`, `interop`, `react`, `bundlers`, `configuration`, `editor`, `ai-agents`, `architecture`, `security` |
| `krasl://examples/<name>` | Example programs, e.g. `krasl://examples/hello` |
| `krasl://primer` | A one-page summary of the language |

## Prompts

| prompt | arguments | purpose |
|---|---|---|
| `write_krasl` | `task?`, `languages?` | The language primer plus your task, with instructions to check and run the result |
| `fix_krasl` | `source`, `error?` | The primer, the program, the error, and `krasl_check`'s diagnostics, asking for a fix |

## Configuration

Every setting can be given as a flag or an environment variable:

| flag | environment variable | default | meaning |
|---|---|---|---|
| `--no-run` | `KRASL_MCP_ALLOW_RUN=0` | run enabled | Don't register `krasl_run` |
| `--no-paths` | `KRASL_MCP_ALLOW_PATHS=0` | paths allowed | Accept inline `source` only: no `path` arguments and no `cwd` |
| `--timeout <ms>` | `KRASL_MCP_TIMEOUT_MS` | `30000` | Default run timeout |
| `--max-timeout <ms>` | `KRASL_MCP_MAX_TIMEOUT_MS` | `300000` | Largest `timeout_ms` a caller may request |
| `--max-output <bytes>` | `KRASL_MCP_MAX_OUTPUT_BYTES` | `262144` | Bytes kept per stream (stdout and stderr each); the rest is dropped and flagged as truncated |
| `--cwd <dir>` | `KRASL_MCP_CWD` | fresh temp dir per run | Default working directory for runs |
| | `KRASL_MCP_KRASL_BIN` | the installed `@krasl/krasl` | Krasl CLI script used to run programs |
| | `KRASL_MCP_NODE` | the server's Node.js | Node.js executable used to run programs |
| | `KRASL_PYTHON`, `KRASL_RSCRIPT` | found on PATH | Passed through to Krasl to pick the Python / R interpreter |

## Security

- **`krasl_run` is arbitrary code execution.** Krasl programs can embed Python, R and JavaScript that read and write files, start processes and use the network. The server adds no sandbox beyond process isolation. Only enable it for agents and projects you trust, keep your client's per-tool approval prompt on for `krasl_run`, or run the server inside a container/VM.
- **Turn it off** with `KRASL_MCP_ALLOW_RUN=0` (or `--no-run`): the tool is then not registered at all, and checking, compiling and the docs keep working. While it is enabled, the server prints a one-line reminder to stderr at startup (stdout is reserved for the protocol), which most clients show in their MCP server log.
- **Containment:** every run is a separate `node <krasl-cli> <file>` process, never inside the server, so crashes, hangs and memory blowups don't take the server down. On timeout the whole process tree (including Python and R host processes) is killed. Output beyond the cap is discarded.
- **Working directory:** inline `source` runs in a new temporary directory that is deleted afterwards, unless the caller passes `cwd` (or you set `--cwd`). This only changes the default for relative paths; it doesn't stop code from reaching the rest of the filesystem.
- **File access:** `path` and `cwd` arguments let a caller read `.krasl` files and pick directories anywhere the user can. Use `--no-paths` to accept inline source only.
- `krasl_check` and `krasl_compile` only parse and generate code; they never execute it.

## Programmatic use

```js
import { createServer } from '@krasl/mcp';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const server = createServer({ allowRun: false, defaultTimeoutMs: 10_000 });
await server.connect(new StdioServerTransport());
```

`createServer(options)` returns an `McpServer` from `@modelcontextprotocol/sdk` that you can connect to any transport. The package also exports `checkSource`, `compileSource`, `runKrasl`, and `ContentStore`, with declarations emitted from the TypeScript source.

## Development

```sh
npx turbo run build --filter=@krasl/mcp  # build MCP and its dependencies, then copy docs and examples
npm test -w @krasl/mcp        # end-to-end tests over stdio
```

In the monorepo the server falls back to `apps/docs/content` and `examples/` when the bundled copies haven't been built yet.

## License

MIT
