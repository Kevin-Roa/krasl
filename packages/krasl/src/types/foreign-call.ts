import type { Argument, Expression, Statement } from '../compiler/ast.js';
type ForeignSite = Extract<Expression | Statement, { type: 'ForeignExpr' | 'ForeignStmt' }>;
type Call = Extract<Expression, { type: 'Call' }>;

import { scanForeign } from '../compiler/foreign.js';
import { BOOL, FLOAT, INT, NIL, STR, lit } from './model.js';

/** Recognize a single call to a statically visible binding. Expressions in
arguments that need a native language checker are left unknown. */
export function foreignCall(site: ForeignSite): Call | null {
  if (site.jsx || !['py', 'r', 'lua', 'js', 'ts'].includes(site.lang)) return null;
  const { lang, pos, end, line, col } = site;
  const location = { pos, end, line, col };
  const code = site.code.trim();
  // Comments and TypeScript type arguments can obscure the native argument boundaries.
  const comments = lang === 'py' || lang === 'r' ? /#/ : lang === 'lua' ? /--/ : /\/\/|\/\*/;
  if (comments.test(code) || (lang === 'ts' && /[<>]/.test(code))) return null;
  const { tokens } = scanForeign(lang, code);
  const open = tokens.findIndex((t) => t.v === '(' && t.depth === 1);
  const close = tokens.findIndex((t, i) => i > open && t.v === ')' && t.depth === 0);
  if (open < 1 || close < 0 || tokens[close].s !== code.length - 1) return null;
  const identifier = lang === 'r' ? /^[A-Za-z_.][\w.]*$/ : /^[A-Za-z_$][\w$]*$/;
  const bound = (source: string): Expression | null => {
    const names = source.split(lang === 'r' ? '$' : '.').map((name) => name.trim());
    if (!names.every((name) => identifier.test(name))) return null;
    let node: Expression = { type: 'Ident', name: names[0], ...location };
    for (const prop of names.slice(1)) node = { type: 'Member', object: node, prop, ...location };
    return node;
  };
  const callee = bound(code.slice(0, tokens[open].s));
  if (!callee) return null;
  const args: Argument[] = [];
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
    const value: Expression = constant ? { type: 'NativeLiteral', value: constant, ...location }
      : bound(text) ?? { type: 'NativeUnknown', ...location };
    args.push({ name: keyword ? keyword[1] : undefined, value });
  }
  return { type: 'Call', callee, args, ...location };
}

function nativeLiteral(lang: string, text: string): import('./index.js').Type | null {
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
