import { scanForeign } from '../compiler/foreign.js';
import { BOOL, FLOAT, INT, NIL, STR, lit } from './model.js';

/** @typedef {{ type: string, pos: number, [key: string]: any }} Node */

/**
 * Recognize a single call to a statically visible binding. Expressions in
 * arguments that need a native language checker are left unknown.
 * @param {Node} site
 * @returns {Node | null}
 */
export function foreignCall(site) {
  if (site.jsx || !['py', 'r', 'lua', 'js', 'ts'].includes(site.lang)) return null;
  const { lang, pos, end } = site;
  const code = site.code.trim();
  // Comments and TypeScript type arguments can obscure the native argument boundaries.
  const comments = lang === 'py' || lang === 'r' ? /#/ : lang === 'lua' ? /--/ : /\/\/|\/\*/;
  if (comments.test(code) || (lang === 'ts' && /[<>]/.test(code))) return null;
  const { tokens } = scanForeign(lang, code);
  const open = tokens.findIndex((t) => t.v === '(' && t.depth === 1);
  const close = tokens.findIndex((t, i) => i > open && t.v === ')' && t.depth === 0);
  if (open < 1 || close < 0 || tokens[close].s !== code.length - 1) return null;
  const identifier = lang === 'r' ? /^[A-Za-z_.][\w.]*$/ : /^[A-Za-z_$][\w$]*$/;
  /** @param {string} source @returns {Node | null} */
  const bound = (source) => {
    const names = source.split(lang === 'r' ? '$' : '.').map((name) => name.trim());
    if (!names.every((name) => identifier.test(name))) return null;
    /** @type {Node} */
    let node = { type: 'Ident', name: names[0], pos, end };
    for (const prop of names.slice(1)) node = { type: 'Member', object: node, prop, pos, end };
    return node;
  };
  const callee = bound(code.slice(0, tokens[open].s));
  if (!callee) return null;
  const args = [];
  let start = tokens[open].s + 1;
  for (const token of tokens.slice(open + 1, close + 1)) {
    if (token !== tokens[close] && !(token.v === ',' && token.depth === 1)) continue;
    const source = code.slice(start, token.s).trim();
    start = token.s + 1;
    if (!source && token === tokens[close]) break;
    if (!source || /^(?:\*|\.\.\.)/.test(source)) return null;
    const keyword = (lang === 'py' || lang === 'r') && /^([A-Za-z_]\w*)\s*=(?!=)\s*(.+)$/s.exec(source);
    const text = keyword ? keyword[2] : source;
    const constant = nativeLiteral(lang, text);
    const value = constant ? { type: 'NativeLiteral', value: constant, pos, end }
      : bound(text) ?? { type: 'NativeUnknown', pos, end };
    args.push({ name: keyword ? keyword[1] : undefined, value });
  }
  return { type: 'Call', callee, args, pos, end };
}

/** @param {string} lang @param {string} text @returns {import('./index.js').Type | null} */
function nativeLiteral(lang, text) {
  const [yes, no, nil] = lang === 'py' ? ['True', 'False', 'None'] : lang === 'r' ? ['TRUE', 'FALSE', 'NULL']
    : ['true', 'false', lang === 'lua' ? 'nil' : 'null'];
  if (text === yes || text === no) return lang === 'r' ? BOOL : lit(text === yes);
  if (text === nil) return NIL;
  const string = /^(?:"([^"\\]*)"|'([^'\\]*)')$/.exec(text);
  if (string) return lit(string[1] ?? string[2]);
  if (/^-?\d+$/.test(text)) return lang === 'r' ? FLOAT : lit(Number(text));
  if (lang === 'r' && /^-?\d+L$/.test(text)) return INT;
  if (/^-?\d+\.\d+(?:[eE][+-]?\d+)?$/.test(text)) return FLOAT;
  if (/^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.test(text)) return STR;
  return null;
}
