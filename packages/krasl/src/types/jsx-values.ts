import { isSingleJsExpression, returnLastJsExpression, scanForeign } from '../compiler/foreign.js';
import { BIGINT, BOOL, NIL, STR, TOP, UNKNOWN, deref, dictOf, lit, union, widen } from './model.js';
import type { Type } from './index.js';


type Lookup = (name: string) => Type;


const tagName = /^<([A-Za-z_$][\w$.:-]*)/;
const whitespace = (code: string,  at: number) => /^\s*/.exec(code.slice(at))?.[0].length ?? 0;
const isIntrinsic = (tag: string) => !tag.includes('.') && (/^[a-z]/.test(tag) || tag.includes('-'));

/** The opening tag surrounding `offset`, when the cursor is past the tag name and not inside `{...}`. */
export function jsxOpeningTag(code: string, offset: number): { name: string; intrinsic: boolean; used: Set<string>; inValue: boolean } | null {
  let i = Math.min(offset, code.length);
  let braces = 0;
  while (i > 0) {
    i--;
    const c = code[i];
    if (c === '}') braces++;
    else if (c === '{') { if (braces === 0) return null; braces--; }
    else if (braces === 0 && (c === '<' || c === '>')) break;
  }
  if (code[i] !== '<' || code[i + 1] === '/') return null;
  const open = /^<\s*([A-Za-z_$][\w$.:-]*)/.exec(code.slice(i));
  if (!open) return null;
  const nameEnd = i + open[0].length;
  if (offset <= nameEnd) return null;
  const body = code.slice(nameEnd, offset);
  let quote = '';
  for (const c of body) {
    if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
  }
  const used = new Set<string>();
  for (const attr of body.matchAll(/([A-Za-z_$][\w$:-]*)/g)) {
    const end = (attr.index ?? 0) + attr[1].length;
    if (end < body.length && /^\s*(=|[\s/>])/.test(body.slice(end))) used.add(attr[1]);
  }
  return { name: open[1], intrinsic: isIntrinsic(open[1]), used, inValue: !!quote || /=\s*$/.test(body) };
}

export function jsxTagAt(code: string, offset: number): {name: string, start: number, end: number, intrinsic: boolean} | null {
  let tag: {name: string, start: number, end: number, intrinsic: boolean} | null = null;
  scanForeign('js', code, 0, { jsx: true, onJsxTag(name, start, end) {
    if (start <= offset && offset < end) tag = { name, start, end, intrinsic: isIntrinsic(name) };
  } });
  return tag;
}

/** The common React element shape, with more precise fields for literal JSX. */
export function jsxElement(tag = TOP, props = dictOf(TOP)) {
  return  ({
    k: 'dict', decl: true, alias: { name: 'JSX.Element' },
    fields: new Map([['type', tag], ['props', props], ['key', union(STR, NIL)]]),
    ro: new Set(['type', 'props', 'key']),
  } as const);
}

function tokensOf(code: string) {
  return scanForeign('js', code, 0, { jsx: true, jsxTokens: true }).tokens.filter((t) => !t.interp);
}

/** Type the result of an inline expression, a trailing JSX statement, or a native
JSX function body. Dynamic JavaScript control flow is left to the native checker. */
export function jsxValue(code: string, form: 'expr' | 'tail' | 'body', read: Lookup): Type | null {
  if (form !== 'body' && isSingleJsExpression(code, true)) return expression(code, read);
  if (form === 'tail') return null;
  const body = form === 'body' ? code : returnLastJsExpression(code, true);
  const tokens = tokensOf(body).filter((t) => t.depth === 0);
  const index = tokens.findIndex((t) => t.t === 'id' && t.v === 'return' && t.prev !== '.');
  if (index < 0 || tokens.slice(0, index).some((t) => t.t === 'id' && /^(if|else|for|while|switch|try|catch|do|return)$/.test(t.v))) return null;
  const start = tokens[index].s + 'return'.length;
  const next = tokens[index + 1];
  if (next?.t === 'nl' || next && /[\r\n]/.test(body.slice(start, next.s))) return NIL;
  const end = tokens.find((t, i) => i > index && t.v === ';')?.s ?? body.length;
  if (!body.slice(start, end).trim()) return NIL;
  // A native block can declare locals that shadow the surrounding Krasl scope.
  return expression(body.slice(start, end), body.slice(0, tokens[index].s).trim() ? () => UNKNOWN : read);
}

function expression(text: string, read: Lookup, depth: number = 0): Type | null {
  if (depth > 12) return null;
  const code = text.trim().replace(/;$/, '').trimEnd();
  const tokens = tokensOf(code).filter((t) => t.t !== 'nl');
  const first = tokens[0];
  if (first?.t === 'jsx' && first.s === 0 && first.e === code.length) return element(code, read, depth);
  if (first?.v === '(' && first.s === 0 && tokens.find((t) => t.v === ')' && t.depth === 0)?.s === code.length - 1) {
    return expression(code.slice(1, -1), read, depth + 1);
  }
  const branch = tokens.findIndex((t) => t.depth === 0 && t.v === '?');
  if (branch >= 0) {
    let nested = 0;
    const split = tokens.find((t, i) => {
      if (i <= branch || t.depth !== 0) return false;
      if (t.v === '?') nested++;
      return t.v === ':' && nested-- === 0;
    });
    if (split) {
      const yes = expression(code.slice(tokens[branch].s + 1, split.s), read, depth + 1);
      const no = expression(code.slice(split.s + 1), read, depth + 1);
      if (yes && no) return union(yes, no);
    }
  }
  const and = tokens.find((t) => t.depth === 0 && t.v === '&&');
  if (and && branch < 0 && !tokens.some((t) => t.depth === 0 && (t.v === '||' || t.v === '??'))) {
    const lhs = expression(code.slice(0, and.s), read, depth + 1);
    const rhs = expression(code.slice(and.s + 2), read, depth + 1);
    const left = lhs && deref(lhs);
    if (left?.k === 'bool' && rhs) return union(lit(false), rhs);
    if (left?.k === 'lit' && left.base === 'bool') return left.v ? rhs : left;
  }
  if (code === 'null' || code === 'undefined') return NIL;
  if (code === 'true' || code === 'false') return lit(code === 'true');
  if (/^-?\d+n$/.test(code)) return BIGINT;
  if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(code) && Number.isFinite(Number(code))) return lit(Number(code));
  if (/^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.test(code)) return STR;
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(code)) {
    const type = read(code);
    return type.k === 'unknown' ? null : type;
  }
  return null;
}

function element(code: string, read: Lookup, depth: number): Type {
  const tag = tagName.exec(code)?.[1];
  const intrinsic = tag && isIntrinsic(tag);
  const props = new Map<string, Type>();
  const optional = new Set<string>();
  let open = !!tag && !intrinsic; // component defaults can supply further props
  let at = tag ? tag.length + 1 : 1;
  while (at < code.length) {
    at += whitespace(code, at);
    if (code.startsWith('/>', at)) break;
    if (code[at] === '>') {
      const children = code.slice(at + 1, code.lastIndexOf('</')).trim();
      if (children) {
        const whole = children.startsWith('{') && braceEnd(children, 0) === children.length - 1 ? children.slice(1, -1) : children;
        const child = whole !== children || children.startsWith('<') ? expression(whole, read, depth + 1) : null;
        props.set('children', child ?? (/^[^<{]+$/.test(children) ? STR : UNKNOWN));
        optional.delete('children');
      }
      break;
    }
    if (code[at] === '{') {
      const close = braceEnd(code, at);
      if (close < 0) break;
      const spread = /^\s*\.\.\.([\s\S]+)$/.exec(code.slice(at + 1, close));
      const source = deref((spread && expression(spread[1], read, depth + 1)) || UNKNOWN);
      // An open spread may overwrite earlier keys. Explicit fields on that
      // spread and attributes written after it can still be typed.
      if (source.k !== 'dict' || source.open || source.value) {
        open = true;
        for (const name of props.keys()) props.set(name, source.k === 'dict' && source.value ? union(props.get(name) ?? UNKNOWN, source.value) : UNKNOWN);
      }
      if (source.k === 'dict') {
        for (const [name, field] of source.fields ?? []) {
          if (name === 'key') continue;
          const previous = props.get(name);
          if (source.opt?.has(name)) {
            if (!previous) optional.add(name);
            props.set(name, previous ? union(previous, field) : field);
          } else {
            optional.delete(name);
            props.set(name, field);
          }
        }
      }
      at = close + 1;
      continue;
    }
    const attribute = /^[A-Za-z_$][\w$:-]*/.exec(code.slice(at))?.[0];
    if (!attribute) { open = true; break; }
    at += attribute.length;
    at += whitespace(code, at);
    let type = BOOL;
    if (code[at] === '=') {
      at += 1;
      at += whitespace(code, at);
      const quote = code[at];
      if (quote === '"' || quote === "'") {
        const close = code.indexOf(quote, at + 1);
        if (close < 0) break;
        type = STR;
        at = close + 1;
      } else if (quote === '{') {
        const close = braceEnd(code, at);
        if (close < 0) break;
        type = widen(expression(code.slice(at + 1, close), read, depth + 1) ?? UNKNOWN);
        at = close + 1;
      } else { open = true; break; }
    }
    if (attribute !== 'key') {
      optional.delete(attribute);
      props.set(attribute, type);
    }
  }
  const propsType =  ({ k: 'dict', fields: props, opt: optional, decl: !open, open, value: open ? TOP : undefined } as const);
  const type = tag && !intrinsic ? read(tag) : TOP;
  return jsxElement(intrinsic ? lit(tag) : type.k === 'unknown' ? TOP : type, propsType);
}

function braceEnd(code: string, at: number) {
  const { end } = scanForeign('js', code, at + 1, { stopAtClose: true, jsx: true });
  return code[end] === '}' ? end : -1;
}
