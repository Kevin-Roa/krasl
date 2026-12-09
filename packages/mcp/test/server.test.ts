// Start the built MCP CLI and communicate with it over stdio through the SDK client.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CheckResult, CompileResult, EnvironmentReport, Example, RunResult, SearchHit } from '../src/index.js';

interface ToolResults {
  krasl_check: CheckResult;
  krasl_compile: CompileResult;
  krasl_run: RunResult;
  krasl_docs: { results?: SearchHit[]; pages?: { slug: string }[] };
  krasl_list_examples: { examples: Example[] };
  krasl_get_example: Example;
  krasl_environment: EnvironmentReport & { server: { runEnabled: boolean } };
}

const BIN = fileURLToPath(new URL('../bin/krasl-mcp.js', import.meta.url));

/** Start a server process and connect a client to it. */
async function connect(args: string[] = [], env: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, ...args],
    env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'krasl-mcp-test', version: '0.0.0' });
  await client.connect(transport);
  return client;
}

/** Call a tool and return its structured content. */
async function call<Name extends keyof ToolResults>(client: Client, name: Name, args: Record<string, unknown> = {}) {
  const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const content = result.content.map((item) => {
    assert.ok(item.type === 'text');
    return item;
  });
  return { isError: result.isError, content, structuredContent: result.structuredContent as ToolResults[Name] };
}

describe('krasl-mcp (default config)', () => {
  let client: Client;
  before(async () => { client = await connect(); });
  after(async () => { await client?.close(); });

  test('lists the tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'krasl_check', 'krasl_compile', 'krasl_docs', 'krasl_environment',
      'krasl_get_example', 'krasl_list_examples', 'krasl_run',
    ]);
    const run = tools.find((t) => t.name === 'krasl_run');
    assert.ok(run?.inputSchema.properties?.source, 'krasl_run takes source');
    assert.equal(run?.annotations?.destructiveHint, true);
  });

  test('krasl_check accepts valid code', async () => {
    const r = await call(client, 'krasl_check', { source: 'let name = "world"\nprint("hello, {name}!")\n' });
    assert.equal(r.isError, undefined);
    assert.equal(r.structuredContent.ok, true);
    assert.deepEqual(r.structuredContent.diagnostics, []);
  });

  test('krasl_check reports diagnostics with line/column and a hint', async () => {
    const r = await call(client, 'krasl_check', { source: 'let x = 1\nprint(x)\nx = 2\n' });
    assert.equal(r.structuredContent.ok, false);
    const [d] = r.structuredContent.diagnostics;
    assert.equal(d.line, 3);
    assert.equal(d.column, 1);
    assert.match(d.message, /cannot reassign 'x'/);
    assert.match(d.hint ?? '', /var/);
    assert.match(r.content[0].text, /main\.krasl:3:1: error/);
  });

  test('krasl_check reports type errors with a code', async () => {
    const source = 'fn area(w: num, h: num) -> num => w * h\nprint(area(2, "3"))\n';
    const r = await call(client, 'krasl_check', { source });
    assert.equal(r.structuredContent.ok, false);
    const [d] = r.structuredContent.diagnostics;
    assert.equal(d.code, 'arg-type');
    assert.equal(d.line, 2);
    assert.match(d.message, /Argument of type 'str' is not assignable to parameter of type 'num'/);
    assert.match(r.content[0].text, /main\.krasl:2:15: error: .* \(arg-type\)/);
    const off = await call(client, 'krasl_check', { source, type_check: 'off' });
    assert.equal(off.structuredContent.ok, true);
  });

  test('krasl_check reports syntax errors', async () => {
    const r = await call(client, 'krasl_check', { source: 'fn broken(a {\n  a + 1\n' });
    assert.equal(r.structuredContent.ok, false);
    assert.equal(typeof r.structuredContent.diagnostics[0].line, 'number');
  });

  test('krasl_check rejects both or neither of source/path', async () => {
    const r = await call(client, 'krasl_check', {});
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /exactly one/);
  });

  test('krasl_run runs Krasl with embedded Python and Lua', { timeout: 120_000 }, async () => {
    const source = [
      'let name = "world"',
      'print("hello, {name}!")',
      'py>  print(f"Python says hi to {name}")',
      'lua> print("Lua says hi to " .. name)',
      'print("sum:", py`sum(range(10))` + 1)',
    ].join('\n');
    const r = await call(client, 'krasl_run', { source, timeout_ms: 90_000 });
    assert.equal(r.isError, undefined, r.content[0].text);
    const s = r.structuredContent;
    assert.equal(s.exitCode, 0, s.stderr);
    assert.equal(s.timedOut, false);
    assert.match(s.stdout, /hello, world!/);
    assert.match(s.stdout, /Python says hi to world/);
    assert.match(s.stdout, /Lua says hi to world/);
    assert.match(s.stdout, /sum: 46/);
  });

  test('krasl_run passes args and stdin, reports runtime errors', async () => {
    const ok = await call(client, 'krasl_run', { source: 'print(join(args, "+"))\nprint(input("").upper())', args: ['a', 'b'], stdin: 'shout\n' });
    assert.equal(ok.structuredContent.exitCode, 0, ok.structuredContent.stderr);
    assert.match(ok.structuredContent.stdout, /a\+b/);
    assert.match(ok.structuredContent.stdout, /SHOUT/);

    const bad = await call(client, 'krasl_run', { source: 'throw "boom"' });
    assert.notEqual(bad.structuredContent.exitCode, 0);
    assert.match(bad.structuredContent.stderr, /boom/);
    assert.doesNotMatch(bad.structuredContent.stderr, /\x1b\[/, 'ANSI codes are stripped');
  });

  test('krasl_run kills programs that exceed the timeout', async () => {
    const r = await call(client, 'krasl_run', { source: 'print("start")\nloop { }', timeout_ms: 1500 });
    assert.equal(r.structuredContent.timedOut, true);
    assert.match(r.content[0].text, /timed out/);
  });

  test('krasl_compile returns JavaScript for node and browser targets', async () => {
    const node = await call(client, 'krasl_compile', { source: 'print(py`1 + 1`)' });
    assert.equal(node.structuredContent.ok, true);
    assert.match(node.structuredContent.code ?? '', /@krasl\/krasl\/runtime['"]/);
    const browser = await call(client, 'krasl_compile', { source: 'print(1)', target: 'browser' });
    assert.match(browser.structuredContent.code ?? '', /@krasl\/krasl\/runtime\/browser/);
  });

  test('lists and reads docs resources', async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    assert.ok(uris.includes('krasl://docs/language'), uris.join(', '));
    assert.ok(uris.includes('krasl://examples/hello'));
    const doc = await client.readResource({ uri: 'krasl://docs/language' });
    const first = doc.contents[0];
    assert.ok('text' in first);
    assert.equal(first.mimeType, 'text/markdown');
    assert.match(first.text, /^# Krasl language reference/);
    const ex = await client.readResource({ uri: 'krasl://examples/hello' });
    const example = ex.contents[0];
    assert.ok('text' in example);
    assert.match(example.text, /print\("Hello, \{name\}!"\)/);
  });

  test('krasl_docs searches and reads sections', async () => {
    const search = await call(client, 'krasl_docs', { query: 'pattern matching guard' });
    assert.ok(search.structuredContent.results?.length);
    assert.equal(search.structuredContent.results[0].slug, 'language');
    const section = await call(client, 'krasl_docs', { page: 'language', section: 'pattern-matching' });
    assert.match(section.content[0].text, /^### Pattern matching/);
    const list = await call(client, 'krasl_docs', {});
    assert.equal(list.structuredContent.pages?.[0].slug, 'getting-started');
  });

  test('examples tools', async () => {
    const list = await call(client, 'krasl_list_examples');
    const hello = list.structuredContent.examples.find((e) => e.name === 'hello');
    assert.ok(hello);
    for (const l of ['py', 'r', 'lua', 'js']) assert.ok(hello.languages.includes(l), `hello uses ${l}`);
    const got = await call(client, 'krasl_get_example', { name: 'hello' });
    assert.match(got.content[0].text, /print\("Hello, \{name\}!"\)/);
    const missing = await call(client, 'krasl_get_example', { name: 'nope' });
    assert.equal(missing.isError, true);
  });

  test('krasl_environment reports runtimes', { timeout: 60_000 }, async () => {
    const r = await call(client, 'krasl_environment');
    const s = r.structuredContent;
    assert.equal(s.node.version, process.version);
    assert.equal(s.lua.available, true);
    assert.equal(s.server.runEnabled, true);
    assert.equal(typeof s.python.available, 'boolean');
  });

  test('prompts', async () => {
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name).sort(), ['fix_krasl', 'write_krasl']);
    const p = await client.getPrompt({ name: 'write_krasl', arguments: { task: 'print the first 10 primes' } });
    const content = p.messages[0].content;
    assert.ok(content.type === 'text');
    const text = content.text;
    assert.match(text, /Krasl in one page/);
    assert.match(text, /first 10 primes/);
  });
});

describe('krasl-mcp (restricted config)', () => {
  let client: Client;
  before(async () => { client = await connect(['--no-paths'], { KRASL_MCP_ALLOW_RUN: '0' }); });
  after(async () => { await client?.close(); });

  test('KRASL_MCP_ALLOW_RUN=0 removes krasl_run', async () => {
    const { tools } = await client.listTools();
    assert.ok(!tools.some((t) => t.name === 'krasl_run'));
    assert.ok(tools.some((t) => t.name === 'krasl_check'));
  });

  test('--no-paths rejects file paths', async () => {
    const r = await call(client, 'krasl_check', { path: BIN });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /disabled/);
  });
});

describe('output cap', () => {
  let client: Client;
  before(async () => { client = await connect(['--max-output', '200']); });
  after(async () => { await client?.close(); });

  test('truncates large output', async () => {
    const r = await call(client, 'krasl_run', { source: 'for i in 0..1000 { print("line {i}") }' });
    assert.equal(r.structuredContent.exitCode, 0, r.content[0].text);
    assert.equal(r.structuredContent.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(r.structuredContent.stdout) <= 200);
  });
});

describe('startup notice', () => {
  /** Start the server with empty stdin (it exits at EOF) and return what it printed to stderr. */
  const stderrOf = async (args: string[], env: Record<string, string>) => {
    const { spawnSync } = await import('node:child_process');
    return spawnSync(process.execPath, [BIN, ...args], { input: '', encoding: 'utf8', env: { ...process.env, ...env }, timeout: 20000 }).stderr;
  };

  test('warns on stderr that krasl_run executes arbitrary code, unless it is disabled', async () => {
    assert.match(await stderrOf([], { KRASL_MCP_ALLOW_RUN: '' }), /krasl_run is enabled and executes arbitrary code.*KRASL_MCP_ALLOW_RUN=0/);
    assert.doesNotMatch(await stderrOf([], { KRASL_MCP_ALLOW_RUN: '0' }), /krasl_run/);
    assert.doesNotMatch(await stderrOf(['--no-run'], {}), /krasl_run/);
  });
});
