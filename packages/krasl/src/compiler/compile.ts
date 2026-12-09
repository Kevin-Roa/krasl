import type { CompileOptions, CompileResult } from './options.js';
import type { ForeignBody, LanguageEmbed, Program, Statement } from './ast.js';
import type { LanguagePlugin, LanguageRegistry } from '../language.js';

export type { CompileOptions, CompileResult } from './options.js';
// Krasl compiler core: source -> { code, map, blocks, langs }. Has no dependency on sucrase: the
// TypeScript/JSX transform is passed in as `opts.tsTransform` (see index.js and ts.js).
import { parse } from './parser.js';
import { CodeGen, MARK } from './codegen.js';
import { KraslSyntaxError } from './lexer.js';
import { compileOptions, LANGUAGE_NAMES } from '../config/normalize.js';
import { embedError } from './language-embed.js';

export { parse } from './parser.js';
export { KraslSyntaxError } from './lexer.js';
export { findBlockEnd, LANG_ALIASES } from './foreign.js';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n: number) {
  let v = n < 0 ? ((-n) << 1) | 1 : n << 1;
  let out = '';
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += B64[digit];
  } while (v > 0);
  return out;
}

const CONFIG_NAME = { py: 'python', r: 'r', lua: 'lua', js: 'javascript', ts: 'typescript' };
type ForeignLang = keyof typeof CONFIG_NAME;

function isForeignLang(lang: unknown): lang is ForeignLang {
  return typeof lang === 'string' && Object.hasOwn(CONFIG_NAME, lang);
}

interface LanguageCheckOptions {
  file?: string;
  src?: string;
  disabledLangs?: string[];
  tsTransform?: boolean;
  onEmbed?: (node: LanguageEmbed) => void;
  onUse?: (node: Extract<Statement, { type: 'Use' }>) => void;
}

/** Collect foreign languages and report disabled code at its first occurrence. */
export function checkLanguages(ast: Program, { file = '<krasl>', src = '', disabledLangs = [], tsTransform = true, onEmbed, onUse }: LanguageCheckOptions = {}): string[] {
  const used = new Set<ForeignLang>();
  const disabled = new Set(disabledLangs);
  const seen = new Set<object>();
  const visit = (value: unknown, line: number): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) { for (const child of value) visit(child, line); return; }
    // A foreign function body is stored as a record rather than an AST node.
    const n = value as Partial<ForeignBody> & { type?: string; line?: number; col?: number };
    if (n.type === 'LanguageEmbed') { onEmbed?.(value as LanguageEmbed); return; }
    const use = n.type === 'Use' ? value as Extract<Statement, { type: 'Use' }> : undefined;
    if (use) onUse?.(use);
    if (use && !use.alias && use.names?.length && use.names.every((name) => name.typeOnly)) return;
    const ln = n.line0 || n.line || line;
    const lang = n.lang;
    if (isForeignLang(lang)) {
      used.add(lang);
      if (disabled.has(lang)) {
        const what = use ? `cannot 'use ${lang}'` : `cannot use ${n.jsx ? (lang === 'ts' ? 'tsx' : 'jsx') : lang} code`;
        throw new KraslSyntaxError(`${what}: ${LANGUAGE_NAMES[lang]} is disabled by the Krasl config (languages.${CONFIG_NAME[lang]}.enabled = false)`, file, ln || 0, n.col || 1, src);
      }
      if (!tsTransform && !use && (lang === 'ts' || n.jsx)) {
        throw new KraslSyntaxError(`${n.jsx ? (lang === 'ts' ? 'tsx' : 'jsx') : 'ts'} blocks need a TypeScript/JSX transform, but languages.typescript.transform is disabled`, file, ln || 0, n.col || 1, src);
      }
    }
    for (const child of Object.values(n)) visit(child, ln);
  };
  visit(ast, 0);
  return [...used];
}

type Plugins = Map<Readonly<LanguagePlugin>, LanguageEmbed>;

/** Compile Krasl source to a JavaScript ES module. */
export function compile(src: string, opts: CompileOptions = {}): CompileResult {
  const input = compileInput(src, opts);
  if (input.plugins) {
    for (const [plugin, node] of input.plugins) {
      if (!opts.languageRegistry?.prepared(plugin)) {
        throw embedError(node, input.file, src, 'transform is not loaded. Use compileAsync() or register a synchronous transform');
      }
    }
  }
  return generate(src, opts, input);
}

export async function compileAsync(src: string, opts: CompileOptions = {}) {
  const input = compileInput(src, opts);
  if (input.plugins) await prepareTransforms(src, opts.languageRegistry, input.file, input.plugins);
  return generate(src, opts, input);
}

export async function prepareCompilation(src: string, opts: CompileOptions) {
  const input = compileInput(src, opts);
  if (input.plugins) await prepareTransforms(src, opts.languageRegistry, input.file, input.plugins);
  return input;
}

async function prepareTransforms(src: string, registry: LanguageRegistry | undefined, file: string, plugins: Plugins) {
  await Promise.all([...plugins].map(async ([plugin, node]) => {
    try { if (!registry) throw new Error('language registry is missing'); await registry.prepare(plugin); }
    catch (error) {
      throw embedError(node, file, src, error instanceof Error ? error.message : String(error));
    }
  }));
}

function compileInput(src: string, opts: CompileOptions) {
  const file = opts.file || '<krasl>';
  const fromConfig = opts.languages ? compileOptions({ languages: opts.languages }) : {};
  const tsTransform = opts.tsTransform !== undefined ? opts.tsTransform : fromConfig.tsTransform ?? null;
  const disabledLangs = [...new Set([...(opts.disabledLangs || []), ...(fromConfig.disabledLangs || [])])];
  const ast = opts.ast || parse(src, file, opts);
  let plugins: Plugins | undefined;
  const langs = checkLanguages(ast, {
    file, src, disabledLangs, tsTransform: !!tsTransform,
    onEmbed(node) {
      const plugin = opts.languageRegistry?.get(node.tag);
      if (!plugin) {
        const error = new KraslSyntaxError(`${node.tag}: no language plugin is registered for this tag`, file, node.sourceLine - 1, node.col, src);
        error.code = 'KRASL_UNREGISTERED_LANGUAGE_PLUGIN';
        throw error;
      }
      plugins ??= new Map();
      if (!plugins.has(plugin)) plugins.set(plugin, node);
    },
    onUse(use) {
      const plugin = opts.languageRegistry?.get(use.lang);
      if (!plugin || isForeignLang(use.lang)) return;
      plugins ??= new Map();
      if (!plugins.has(plugin)) plugins.set(plugin, { type: 'LanguageEmbed', tag: use.lang, source: '', sourceLine: use.line, line: use.line, col: use.col, pos: use.pos, form: 'file' });
    },
  });
  return { file, tsTransform, ast, plugins, langs };
}

function generate(src: string, opts: CompileOptions, { file, tsTransform, ast, plugins, langs }: ReturnType<typeof compileInput>): CompileResult {
  const gen = new CodeGen({ ...opts, file, src, tsTransform: typeof tsTransform === 'function' ? tsTransform : null });
  const { header, body } = gen.generate(ast);
  const outLines = [...header];
  const lineMap = header.map(() => 0);
  const markRe = new RegExp(`${MARK}(\\d+)${MARK}$`);
  for (const l of body.split('\n')) {
    const m = markRe.exec(l);
    if (m) { outLines.push(l.slice(0, m.index)); lineMap.push(Number(m[1])); }
    else { outLines.push(l); lineMap.push(lineMap[lineMap.length - 1] || 0); }
  }
  let code = outLines.join('\n') + '\n';
  // source map (line granularity)
  let prevSrcLine = 0;
  const mappings = lineMap.map((ln) => {
    if (!ln) return '';
    const seg = vlq(0) + vlq(0) + vlq((ln - 1) - prevSrcLine) + vlq(0);
    prevSrcLine = ln - 1;
    return seg;
  }).join(';');
  const map = { version: 3 as const, file: file.replace(/^.*[\\/]/, '') + '.js', sources: [opts.sourceUrl || file], sourcesContent: [src], names: [], mappings };
  if (opts.sourceMap === 'inline') {
    const b64 = typeof Buffer !== 'undefined' ? Buffer.from(JSON.stringify(map)).toString('base64') : btoa(unescape(encodeURIComponent(JSON.stringify(map))));
    code += `//# sourceMappingURL=data:application/json;base64,${b64}\n`;
  }
  return { code, map, blocks: gen.blocks, lineMap, langs, plugins: plugins ? [...plugins.keys()].map((plugin) => plugin.id) : [], dependencies: gen.dependencies ? [...gen.dependencies] : [] };
}
export type { Block, Expression, Program, Statement, TypeNode } from './ast.js';
