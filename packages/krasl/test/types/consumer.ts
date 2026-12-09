/// <reference types="@krasl/krasl/client" />
// Type tests (never executed): a TypeScript consumer of @krasl/krasl. Checked by `npm run typecheck`.
import { defineConfig as defineConfigFromRoot, compile, run, runFile, loadConfig, configure, getConfig, KraslSyntaxError } from '@krasl/krasl';
import type { KraslConfig, CompileResult, NormalizedConfig } from '@krasl/krasl';
import { defineConfig, mergeConfig, normalizeConfig, compileOptions, DEFAULTS } from '@krasl/krasl/config';
import { compile as compileOnly, parse, checkLanguages, findBlockEnd, LANG_ALIASES, tsTransform } from '@krasl/krasl/compiler';
import { compile as compileCore } from '@krasl/krasl/compiler/core';
import { definedNames, freeIdentifiers } from '@krasl/krasl/compiler/foreign';
import * as browser from '@krasl/krasl/browser';
import * as hello from '../../../../examples/hello.krasl';
import helloDefault from '../../../../examples/hello.krasl';

// krasl.config.ts
export default defineConfig({
  languages: { r: false, python: { packages: ['numpy'], load: 'eager' }, typescript: { transform: 'sucrase' } },
  npmCdn: 'https://esm.sh/',
});
export const lazy = defineConfigFromRoot(async () => ({ languages: { lua: { wasmUrl: '/glue.wasm' } } }));

// @ts-expect-error unknown language option
defineConfig({ languages: { python: { pakages: [] } } });
// @ts-expect-error load must be 'lazy' | 'eager'
defineConfig({ languages: { lua: { load: 'later' } } });

const cfg: KraslConfig = { languages: { py: true } };
const merged: NormalizedConfig = mergeConfig(cfg, normalizeConfig({ npmCdn: 'x' }), null, undefined);
const opts = compileOptions(merged);
const pyodide: string = DEFAULTS.pyodideUrl;

const result: CompileResult = compile('print(1)', { file: 'a.krasl', sourceMap: 'inline', ...opts });
const code: string = compileOnly('print(1)', { languages: { typescript: false } }).code;
compileCore('print(1)', { tsTransform, ast: parse('print(1)', 'a.krasl') });
const langs: string[] = checkLanguages(parse('py> 1'), { disabledLangs: ['r'] });
const end: number = findBlockEnd('py', 'x = 1 }', 0);
const lang: string | undefined = LANG_ALIASES['python'];
const defined: string[] = definedNames('py', 'x = 1');
const free: Set<string> = freeIdentifiers('py', 'print(x)');

try { compile('let = '); } catch (e) {
  if (e instanceof KraslSyntaxError) { const where: string = `${e.file}:${e.line}:${e.col}`; void where; }
}

async function main() {
  const mod = await run('export let x = 1');
  const fileMod = await runFile('app.krasl', ['--flag']);
  const { config, file } = await loadConfig({ cwd: '.', configFile: false, apply: false });
  const active: NormalizedConfig = configure({ languages: { r: false } });
  const languages = getConfig().languages.py;
  void [mod, fileMod, config, file satisfies string | null, active, languages];

  browser.configure({ pyodideUrl: 'https://example.com/pyodide.mjs', languages: { r: false } });
  browser.setOutput((text, fd) => { void [text, fd]; });
  await browser.ready(['py']);
  const url: string = await browser.compileToUrl('print(1)');
  const ns = await browser.run('print(1)');
  const compiled = await browser.compileAsync('ts> let x: number = 1');
  void [url, ns, compiled.code];
}

// .krasl modules (the ambient client declaration)
const greet: (name: string) => string = hello.greet;
void [result, code, langs, end, lang, defined, free, pyodide, main, greet, helloDefault];
