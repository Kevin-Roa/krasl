#!/usr/bin/env node
// Krasl command-line interface.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import '../src/register.js';
import { compileAsync, KraslSyntaxError, tsTransform } from '../src/compiler/index.js';
import { prepareCompilation } from '../src/compiler/compile.js';
import { loadConfig } from '../src/config/load.js';
import { setConfig, getConfig, configSource } from '../src/config/state.js';
import { compileOptions } from '../src/config/normalize.js';
import type { Binding } from '../src/compiler/codegen.js';
import { errorCode, errorMessage, KraslForeignError } from '../src/runtime/shared.js';
import { CodeGen } from '../src/compiler/codegen.js';
import * as rt from '../src/runtime/node.js';

// `krasl prog.krasl | head`: exit quietly when the output reader closes.
// Node can report ECONNRESET or ENOTCONN instead of EPIPE on a socket-backed pipe
// (ENOTCONN is what Node 24 on macOS uses after the reader hangs up).
const brokenPipe = (e: unknown) => ['EPIPE', 'ECONNRESET', 'ENOTCONN', 'EOF', 'ERR_STREAM_DESTROYED'].includes(errorCode(e) ?? '');
process.stdout.on('error', (e) => { if (brokenPipe(e)) process.exit(0); throw e; });
process.stderr.on('error', (e) => { if (!brokenPipe(e)) throw e; }); // nowhere left to report to

const pkg: { version: string } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));

const HELP = `krasl ${pkg.version} — the polyglot scripting language (Krasl + JS + TS + Python + R + Lua)

Usage:
  krasl <file.krasl> [args...]        run a program
  krasl run <file.krasl> [args...]    run a program
  krasl repl                          interactive shell (also: krasl with no arguments)
  krasl eval "<code>"                 run a snippet
  krasl compile <file> [-o out.js] [--browser] [--runtime <url>]
                                      compile to a JavaScript ES module
  krasl check <file...> [--strict] [--no-types]
                                      check syntax and types without running
                                      (exit code 1 on errors; warnings are printed only)
  krasl config                        print the resolved Krasl config and where it came from
  krasl version | help

Options (before the command):
  --config <file>  use this config file instead of searching for one
  --no-config      ignore krasl.config.* / package.json "krasl"

Config: krasl.config.{js,mjs,cjs,json} or a "krasl" key in package.json, searched from the
working directory upward to the project root (the first directory with a package.json or .git).
check / compile never run a discovered JS config (use --config to force it).

Environment:
  KRASL_PYTHON     path to the Python interpreter (default: python3 / python); beats the config
  KRASL_RSCRIPT    path to Rscript (default: found on PATH or standard install dirs); beats the config
  KRASL_TRANSPORT  Python bridge transport: pipe (default) or tcp
  KRASL_CONFIG     path to a config file, or "false" to disable config discovery
`;

function die(msg: string, code: number = 1): never { process.stderr.write(msg + '\n'); process.exit(code); }

function reportError(e: unknown) {
  if (e instanceof Error && (e instanceof KraslSyntaxError || e.name === 'KraslSyntaxError')) {
    process.stderr.write(`\x1b[31mSyntaxError\x1b[0m ${e.message}\n`);
  } else if (e instanceof KraslForeignError) {
    process.stderr.write(`\x1b[31m${e.name}\x1b[0m: ${e.message}\n`);
    if (e.traceback) process.stderr.write(e.traceback.trimEnd().split('\n').map((l) => '  │ ' + l).join('\n') + '\n');
    const krasl = (e.stack || '').split('\n').filter((l) => /^\s+at .*\.(krasl|kr):/.test(l)).filter((l, i, a) => a.indexOf(l) === i);
    if (krasl.length) process.stderr.write(krasl.join('\n') + '\n');
  } else if (e instanceof Error) {
    const stack = (e.stack || String(e)).split('\n').filter((l) => !/node:internal|src[\\/]runtime[\\/]|src[\\/]loader|bin[\\/]krasl/.test(l));
    process.stderr.write(`\x1b[31m${stack[0]}\x1b[0m\n${stack.slice(1).join('\n')}\n`);
  } else {
    process.stderr.write(`\x1b[31merror:\x1b[0m ${rt.repr(e)}\n`);
  }
}

async function runFile(file: string, args: string[]) {
  const abs = resolve(file);
  if (!existsSync(abs)) die(`krasl: file not found: ${file}`);
  rt.setArgs(args);
  try {
    await import(pathToFileURL(abs).href);
  } catch (e) {
    reportError(e);
    process.exitCode = 1;
  }
}

async function compileCmd(argv: string[]) {
  let file = null, out = null;
  let runtimeUrl = '@krasl/krasl/runtime';
  let asyncLangs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') out = argv[++i];
    else if (a === '--browser') { runtimeUrl = '@krasl/krasl/runtime/browser'; asyncLangs = ['r']; }
    else if (a === '--runtime') runtimeUrl = argv[++i];
    else file = a;
  }
  if (!file) die('usage: krasl compile <file> [-o out.js] [--browser] [--runtime <url>]');
  const src = readFileSync(file, 'utf8');
  try {
    const { code } = await compileAsync(src, { ...compileOptions(getConfig()), file, runtimeUrl, asyncLangs, target: asyncLangs.length ? 'browser' : 'node' });
    if (out) writeFileSync(out, code); else process.stdout.write(code);
  } catch (e) { reportError(e); process.exit(1); }
}

async function checkCmd(argv: string[]) {
  const files = argv.filter((a) => !a.startsWith('--'));
  if (!files.length) die(HELP);
  const configured = getConfig().typeCheck;
  const mode = argv.includes('--no-types') ? 'off' : argv.includes('--strict') ? 'strict' : configured || 'basic';
  const opts = compileOptions(getConfig());
  const { checkFile, createNodeHost } = mode === 'off' ? { checkFile: null, createNodeHost: null } : await import('../src/types/node.js');
  const host = createNodeHost ? createNodeHost(opts) : null;
  let errors = 0, warnings = 0;
  for (const file of files) {
    let src;
    try { src = readFileSync(file, 'utf8'); } catch { die(`krasl check: cannot read ${file}`); }
    try { await compileAsync(src, { ...opts, file }); }
    catch (e) { reportError(e); errors++; continue; }
    if (!checkFile || !host) { console.log(`${file}: ok`); continue; }
    const diags = checkFile(file, { mode, host, source: src, languageRegistry: opts.languageRegistry }).filter((d) => d.severity === 'error' || d.severity === 'warning');
    for (const d of diags) {
      const color = d.severity === 'error' ? '\x1b[31m' : '\x1b[33m';
      process.stderr.write(`${file}:${d.line}:${d.column} ${color}${d.severity}\x1b[0m ${d.message} \x1b[2m(${d.code})\x1b[0m\n`);
      if (d.severity === 'error') errors++; else warnings++;
    }
    if (!diags.length) console.log(`${file}: ok`);
  }
  if (errors || warnings) process.stderr.write(`${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}\n`);
  if (errors) process.exit(1);
}

// ------------------------------------------------------------------ REPL
const AsyncFunction: new (...args: string[]) => (...values: unknown[]) => Promise<unknown> = Object.getPrototypeOf(async function () {}).constructor;
function createSession() {
  const mod = rt.module(pathToFileURL(join(process.cwd(), '<repl>.krasl')).href, []);
  const scope = new Map<string, Binding>();
  const state = {};
  return {
    async run(src: string): Promise<unknown> {
      const opts = compileOptions(getConfig());
      const ts = opts.tsTransform !== undefined ? opts.tsTransform : tsTransform;
      const options = { ...opts, file: '<repl>', tsTransform: typeof ts === 'function' ? ts : null };
      const { ast } = await prepareCompilation(src, options);
      const gen = new CodeGen({ ...options, src, repl: true, replScope: scope, blockBase: mod.blocks.length });
      const { header, body } = gen.generate(ast);
      for (const [k, v] of gen.rootScope.vars) scope.set(k, v);
      const code = [...header, body.replace(/\u0001\d+\u0001/g, '')].join('\n');
      const fn = new AsyncFunction('__k', '__m', '__s', code);
      return fn(rt, mod, state);
    },
  };
}

function needsMore(src: string) {
  let depth = 0, q = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === '\\') { i++; continue; } if (c === q) q = null; continue; }
    if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '"' || c === "'") { if (src.startsWith(c.repeat(3), i)) { const j = src.indexOf(c.repeat(3), i + 3); if (j < 0) return true; i = j + 2; continue; } q = c; continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
  }
  return depth > 0 || /\\\s*$/.test(src) || /(^|\n)\s*py>.*:\s*$/.test(src);
}

async function repl() {
  const session = createSession();
  console.log(`krasl ${pkg.version} — polyglot REPL. Mix Krasl with py> r> lua> js> lines or py { ... } blocks. Ctrl+D to exit.`);
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'krasl> ', terminal: process.stdin.isTTY });
  let buf = '';
  let closed = false;
  rl.on('close', () => { closed = true; });
  const prompt = () => { if (!closed) rl.prompt(); };
  prompt();
  for await (const line of rl) {
    buf += (buf ? '\n' : '') + line;
    if (needsMore(buf) && line.trim() !== '') { rl.setPrompt('  ...> '); prompt(); continue; }
    const src = buf; buf = '';
    rl.setPrompt('krasl> ');
    if (src.trim()) {
      try {
        const v = await session.run(src);
        if (v !== undefined && v !== null) console.log(rt.repr(v));
      } catch (e) { reportError(e); }
    }
    prompt();
  }
}

async function evalCmd(code: string) {
  const session = createSession();
  try {
    const v = await session.run(code);
    if (v !== undefined && v !== null) console.log(rt.repr(v));
  } catch (e) { reportError(e); process.exitCode = 1; }
}

// ------------------------------------------------------------------ main
const argv = process.argv.slice(2);
let configFile: string | false | undefined;
while (argv.length && /^--(no-)?config$/.test(argv[0])) {
  const flag = argv.shift();
  if (flag === '--no-config') configFile = false;
  else { configFile = argv.shift(); if (!configFile) die('krasl: --config needs a file'); }
}
// Config files are only looked for where they matter: `version` / `help` never read one, and
// `check` / `compile` (which may be run on untrusted checkouts) never execute a discovered JS
// config (krasl.config.json / package.json "krasl" still apply; --config / KRASL_CONFIG force it).
const NO_CONFIG_CMDS = new Set(['version', '--version', '-v', 'help', '--help', '-h']);
const NO_JS_CONFIG_CMDS = new Set(['check', 'compile']);
if (NO_CONFIG_CMDS.has(argv[0])) setConfig({}, null);
else {
  try {
    const { config, file } = await loadConfig({ configFile, allowJs: !NO_JS_CONFIG_CMDS.has(argv[0]) });
    setConfig(config, file);
  } catch ( e) { die(`\x1b[31m${e instanceof Error ? e.name : 'Error'}\x1b[0m: ${errorMessage(e)}`); }
}

function configCmd() {
  const replacer = (_key: string, v: unknown) => (typeof v === 'function' ? `[Function ${v.name || 'anonymous'}]` : v);
  console.log(`# ${configSource() || '(no config file: defaults)'}`);
  console.log(JSON.stringify(getConfig(), replacer, 2));
}

const [cmd, ...rest] = argv;
switch (cmd) {
  case undefined: case 'repl': await repl(); break;
  case 'run': if (!rest[0]) die(HELP); await runFile(rest[0], rest.slice(1)); break;
  case 'compile': await compileCmd(rest); break;
  case 'check': if (!rest[0]) die(HELP); await checkCmd(rest); break;
  case 'config': configCmd(); break;
  case 'eval': case '-e': await evalCmd(rest.join(' ')); break;
  case 'version': case '--version': case '-v': console.log(pkg.version); break;
  case 'help': case '--help': case '-h': console.log(HELP); break;
  default:
    if (/\.(krasl|kr)$/.test(cmd) || existsSync(cmd)) await runFile(cmd, rest);
    else die(`krasl: unknown command '${cmd}'\n\n${HELP}`);
}
void dirname; void fileURLToPath;
