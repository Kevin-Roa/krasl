# AI agents (MCP)

[`@krasl/mcp`](https://www.npmjs.com/package/@krasl/mcp) is a [Model Context Protocol](https://modelcontextprotocol.io) server that helps AI agents write Krasl well. It lets them check and type-check code, compile it, run it, search these docs and read the example programs.

## Setup

You need Node.js 20 or newer. Python 3 and R are optional and only matter for programs that embed them.

**Claude Code:**

```sh
claude mcp add krasl -- npx -y @krasl/mcp
```

**Claude Desktop, Cursor, VS Code and other clients:** add a stdio server that runs `npx -y @krasl/mcp`. For example, in Claude Desktop's `claude_desktop_config.json` or Cursor's `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "krasl": { "command": "npx", "args": ["-y", "@krasl/mcp"] }
  }
}
```

VS Code uses `.vscode/mcp.json` with a `"servers"` key and `"type": "stdio"`. On Windows, if `npx` isn't found, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "@krasl/mcp"]`. You can also install the server globally (`npm install -g @krasl/mcp`) and run the `krasl-mcp` command.

## What the agent gets

| tool | what it does |
|---|---|
| `krasl_check` | Parses, compiles and [type-checks](types.md) without running. Returns diagnostics with a 1-based line and column, a code frame and a fix hint for common mistakes, and a `code` for type errors. The optional `type_check` argument picks `basic` (default), `strict` or `off`. |
| `krasl_compile` | Returns the generated JavaScript ES module. `target: "browser"` compiles for the browser runtime. |
| `krasl_run` | Runs a program in a separate Node.js process and returns stdout, stderr and the exit code. |
| `krasl_docs` | Searches these docs, reads a page or section, or lists the pages. |
| `krasl_list_examples`, `krasl_get_example` | Lists the example programs and returns their source. |
| `krasl_environment` | Reports which runtimes are available: Python (with numpy), R (with jsonlite), Lua and TypeScript, plus the server's run limits. |

**Resources:** `krasl://docs/<page>` for every page of these docs, `krasl://examples/<name>` for the examples, and `krasl://primer`, a one-page summary of the language.

**Prompts:** `write_krasl` (the primer plus your task, with instructions to check and run the result) and `fix_krasl` (the primer, a program, its error and `krasl_check`'s diagnostics, asking for a fix).

## Security

`krasl_run` executes arbitrary code (Krasl plus any embedded Python, R, Lua and JavaScript) with the permissions of the user who started the server. Each run is a separate process in a fresh temporary directory, with a timeout (30 s by default, 300 s at most) and a 256 KiB cap on each output stream. That limits accidents, but **it is not a sandbox**: the code can still read your files, use the network and start processes.

- Keep your client's approval prompt on for `krasl_run`, or run the server in a container or VM when the agent reads untrusted content (web pages, issues, other people's files).
- Turn running off with `KRASL_MCP_ALLOW_RUN=0` or `--no-run`. The tool is then not registered, and checking, compiling and the docs keep working.
- `KRASL_MCP_ALLOW_PATHS=0` or `--no-paths` accepts inline source only: no `path` arguments and no `cwd`.

```sh
claude mcp add krasl -e KRASL_MCP_ALLOW_RUN=0 -- npx -y @krasl/mcp   # docs and checks only
```

`krasl_check` and `krasl_compile` never execute code. The [Security model](security.md#ai-agents-kraslmcp) page covers the threat model, and the [`@krasl/mcp` README](https://github.com/Kevin-Roa/krasl/blob/main/packages/mcp/README.md) lists every flag and environment variable.
