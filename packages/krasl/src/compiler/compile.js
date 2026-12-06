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
function vlq(n) {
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

const FOREIGN_LANGS = new Set(['py', 'r', 'lua', 'js', 'ts']);
const CONFIG_NAME = { py: 'python', r: 'r', lua: 'lua', js: 'javascript', ts: 'typescript' };

/**
 * Walk a parsed program and collect the languages it uses. Throws a KraslSyntaxError (pointing at
 * the first offending line) when it uses a disabled language, or ts/tsx/jsx code without a TS transform.
 * @param {any} ast
 * @param {{ file?: string, src?: string, disabledLangs?: string[], tsTransform?: boolean, onEmbed?: ((node: any) => void) | null }} [options]
 * @returns {string[]} language codes used by the program (py, r, lua, js, ts)
 */
export function checkLanguages(ast, { file = '<krasl>', src = '', disabledLangs = [], tsTransform = true, onEmbed = null } = {}) {
  const used = new Set();
  const disabled = new Set(disabledLangs);
  const seen = new Set();
  const visit = (n, line) => {
    if (!n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) { for (const x of n) visit(x, line); return; }
    if (n.type === 'LanguageEmbed') { onEmbed?.(n); return; }
    // `use ts "./types.ts" { type A }` imports nothing at runtime
    if (n.type === 'Use' && !n.alias && n.names?.length && n.names.every((/** @type {any} */ x) => x.typeOnly)) return;
    const ln = n.line0 || n.line || line;
    if (typeof n.lang === 'string' && FOREIGN_LANGS.has(n.lang)) {
      const l = n.lang;
      used.add(l);
      if (disabled.has(l)) {
        const what = n.type === 'Use' ? `cannot 'use ${l}'` : `cannot use ${n.jsx ? (l === 'ts' ? 'tsx' : 'jsx') : l} code`;
        throw new KraslSyntaxError(`${what}: ${LANGUAGE_NAMES[l]} is disabled by the Krasl config (languages.${CONFIG_NAME[l]}.enabled = false)`, file, ln || 0, n.col || 1, src);
      }
      if (!tsTransform && n.type !== 'Use' && (l === 'ts' || n.jsx)) {
        throw new KraslSyntaxError(`${n.jsx ? (l === 'ts' ? 'tsx' : 'jsx') : 'ts'} blocks need a TypeScript/JSX transform, but languages.typescript.transform is disabled`, file, ln || 0, n.col || 1, src);
      }
    }
    for (const k in n) if (k !== 'type' && n[k] && typeof n[k] === 'object') visit(n[k], ln);
  };
  visit(ast, 0);
  return [...used];
}

/**
 * Compile Krasl source to a JavaScript ES module.
 * @param {string} src
 * @param {import('./index.js').CompileOptions} [opts]
 *   `languages` takes the `languages` section of a Krasl config (disabling languages, TS transform);
 *   `disabledLangs` is the same with internal codes.
 * @returns {import('./index.js').CompileResult}
 */
export function compile(src, opts = {}) {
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

/** @param {string} src @param {import('./index.js').CompileOptions} [opts] */
export async function compileAsync(src, opts = {}) {
  const input = compileInput(src, opts);
  if (input.plugins) await prepareTransforms(src, opts.languageRegistry, input.file, input.plugins);
  return generate(src, opts, input);
}

export async function prepareCompilation(src, opts) {
  const input = compileInput(src, opts);
  if (input.plugins) await prepareTransforms(src, opts.languageRegistry, input.file, input.plugins);
  return input;
}

async function prepareTransforms(src, registry, file, plugins) {
  await Promise.all([...plugins].map(async ([plugin, node]) => {
    try { await registry.prepare(plugin); }
    catch (error) {
      throw embedError(node, file, src, error instanceof Error ? error.message : String(error));
    }
  }));
}

function compileInput(src, opts) {
  const file = opts.file || '<krasl>';
  const fromConfig = opts.languages ? compileOptions({ languages: opts.languages }) : {};
  const tsTransform = opts.tsTransform !== undefined ? opts.tsTransform : fromConfig.tsTransform ?? null;
  const disabledLangs = [...new Set([...(opts.disabledLangs || []), ...(fromConfig.disabledLangs || [])])];
  const ast = opts.ast || parse(src, file, opts);
  let plugins;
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
  });
  return { file, tsTransform, ast, plugins, langs };
}

function generate(src, opts, { file, tsTransform, ast, plugins, langs }) {
  const gen = new CodeGen({ ...opts, file, src, tsTransform: tsTransform || null });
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
  const map = { version: /** @type {3} */ (3), file: file.replace(/^.*[\\/]/, '') + '.js', sources: [opts.sourceUrl || file], sourcesContent: [src], names: [], mappings };
  if (opts.sourceMap === 'inline') {
    const b64 = typeof Buffer !== 'undefined' ? Buffer.from(JSON.stringify(map)).toString('base64') : btoa(unescape(encodeURIComponent(JSON.stringify(map))));
    code += `//# sourceMappingURL=data:application/json;base64,${b64}\n`;
  }
  return { code, map, blocks: gen.blocks, lineMap, langs, plugins: plugins ? [...plugins.keys()].map((plugin) => plugin.id) : [], dependencies: gen.dependencies ? [...gen.dependencies] : [] };
}
