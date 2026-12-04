#!/usr/bin/env node
// Krasl command-line interface.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import '../src/register.js';
import { compile, parse, KraslSyntaxError, tsTransform } from '../src/compiler/index.js';
import { CodeGen } from '../src/compiler/codegen.js';
import * as rt from '../src/runtime/node.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `krasl ${pkg.version} — the polyglot scripting language (Krasl + JS + TS + Python + R + Lua)

Usage:
  krasl <file.krasl> [args...]        run a program
  krasl run <file.krasl> [args...]    run a program
  krasl repl                          interactive shell (also: krasl with no arguments)
  krasl eval "<code>"                 run a snippet
  krasl compile <file> [-o out.js] [--browser] [--runtime <url>]
                                      compile to a JavaScript ES module
  krasl check <file>                  syntax-check without running
  krasl version | help

Environment:
  KRASL_PYTHON   path to the Python interpreter (default: python3 / python)
  KRASL_RSCRIPT  path to Rscript (default: found on PATH or standard install dirs)
`;

function die(msg, code = 1) { process.stderr.write(msg + '\n'); process.exit(code); }

function reportError(e) {
  if (e instanceof KraslSyntaxError || e?.name === 'KraslSyntaxError') {
    process.stderr.write(`\x1b[31mSyntaxError\x1b[0m ${e.message}\n`);
  } else if (e && e.lang) {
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

async function runFile(file, args) {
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

function compileCmd(argv) {
  let file = null, out = null, runtimeUrl = 'krasl/runtime', asyncLangs = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') out = argv[++i];
    else if (a === '--browser') { runtimeUrl = 'krasl/browser'; asyncLangs = ['r']; }
    else if (a === '--runtime') runtimeUrl = argv[++i];
    else file = a;
  }
  if (!file) die('usage: krasl compile <file> [-o out.js] [--browser] [--runtime <url>]');
  const src = readFileSync(file, 'utf8');
  try {
    const { code } = compile(src, { file, runtimeUrl, asyncLangs });
    if (out) writeFileSync(out, code); else process.stdout.write(code);
  } catch (e) { reportError(e); process.exit(1); }
}

function checkCmd(file) {
  try { parse(readFileSync(file, 'utf8'), file); compile(readFileSync(file, 'utf8'), { file }); console.log(`${file}: ok`); }
  catch (e) { reportError(e); process.exit(1); }
}

// ------------------------------------------------------------------ REPL
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function createSession() {
  const mod = rt.module(pathToFileURL(join(process.cwd(), '<repl>.krasl')).href, []);
  const scope = new Map();
  const state = {};
  return {
    async run(src) {
      const ast = parse(src, '<repl>');
      const gen = new CodeGen({ file: '<repl>', src, repl: true, replScope: scope, blockBase: mod.blocks.length, tsTransform });
      const { compile: _c } = await import('../src/compiler/index.js');
      void _c;
      const { header, body } = gen.generate(ast);
      for (const [k, v] of gen.rootScope.vars) scope.set(k, v);
      const code = [...header, body.replace(/\u0001\d+\u0001/g, '')].join('\n');
      const fn = new AsyncFunction('__k', '__m', '__s', code);
      return fn(rt, mod, state);
    },
  };
}

function needsMore(src) {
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

async function evalCmd(code) {
  const session = createSession();
  try {
    const v = await session.run(code);
    if (v !== undefined && v !== null) console.log(rt.repr(v));
  } catch (e) { reportError(e); process.exitCode = 1; }
}

// ------------------------------------------------------------------ main
const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case undefined: case 'repl': await repl(); break;
  case 'run': if (!rest[0]) die(HELP); await runFile(rest[0], rest.slice(1)); break;
  case 'compile': compileCmd(rest); break;
  case 'check': if (!rest[0]) die(HELP); checkCmd(rest[0]); break;
  case 'eval': case '-e': await evalCmd(rest.join(' ')); break;
  case 'version': case '--version': case '-v': console.log(pkg.version); break;
  case 'help': case '--help': case '-h': console.log(HELP); break;
  default:
    if (/\.(krasl|kr)$/.test(cmd) || existsSync(cmd)) await runFile(cmd, rest);
    else die(`krasl: unknown command '${cmd}'\n\n${HELP}`);
}
void dirname; void fileURLToPath;
