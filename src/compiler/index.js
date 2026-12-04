// Krasl compiler entry point: source -> { code, map, blocks }.
import { parse } from './parser.js';
import { CodeGen, MARK } from './codegen.js';
import { transform as sucraseTransform } from 'sucrase';

export { parse } from './parser.js';
export { KraslSyntaxError } from './lexer.js';
export { findBlockEnd, LANG_ALIASES } from './foreign.js';

export function tsTransform(code, { ts = true, jsx = false } = {}) {
  const transforms = [...(ts ? ['typescript'] : []), ...(jsx ? ['jsx'] : [])];
  return sucraseTransform(code, {
    transforms, disableESTransforms: true, keepUnusedImports: true, production: true,
    jsxRuntime: 'classic', jsxPragma: '__jsx.createElement', jsxFragmentPragma: '__jsx.Fragment',
  }).code;
}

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

/**
 * Compile Krasl source to a JavaScript ES module.
 * @param {string} src
 * @param {{file?: string, runtimeUrl?: string, sourceMap?: boolean|'inline', asyncLangs?: string[]}} opts
 */
export function compile(src, opts = {}) {
  const file = opts.file || '<krasl>';
  const ast = parse(src, file);
  const gen = new CodeGen({ ...opts, file, src, tsTransform });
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
  const map = { version: 3, file: file.replace(/^.*[\\/]/, '') + '.js', sources: [opts.sourceUrl || file], sourcesContent: [src], names: [], mappings };
  if (opts.sourceMap === 'inline') {
    const b64 = typeof Buffer !== 'undefined' ? Buffer.from(JSON.stringify(map)).toString('base64') : btoa(unescape(encodeURIComponent(JSON.stringify(map))));
    code += `//# sourceMappingURL=data:application/json;base64,${b64}\n`;
  }
  return { code, map, blocks: gen.blocks, lineMap };
}
