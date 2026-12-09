interface ForeignTokenPosition {
  /** Offset in the scanned source. */
  s: number;
  /** Bracket depth. */
  depth: number;
}

export type ForeignToken = ForeignTokenPosition & (
  | { t: 'id'; v: string; prev: string; interp?: true; e?: never }
  | { t: 'op'; v: string; prev?: never; interp?: never; e?: never }
  | { t: 'nl'; v?: never; prev?: never; interp?: never; e?: never }
  | { t: 'jsx'; v?: never; prev?: never; interp?: never; e: number }
);
export interface ScanResult {
  tokens: ForeignToken[];
  /** Index where scanning stopped (the closing brace with `stopAtClose`). */
  end: number;
  /** Bracket depth at `end`. */
  depth: number;
  /** With `stopAtClose`: true when no closing brace was found. */
  unterminated?: boolean;
}
export type ScanOptions = {
  stopAtClose?: boolean;
  stopAtAnyClose?: boolean;
  jsx?: boolean;
  jsxTokens?: boolean;
  onJsxTag?: (name: string, start: number, end: number) => void;
  inner?: boolean;
};

import { skipJsx } from '@krasl/lang-jsx';

// Language-aware scanning of foreign (embedded) code.
//
// The Krasl compiler never fully parses Python, R, Lua, JS or TS. It only needs to:
//   1. find where an embedded block ends (brace matching that respects strings/comments),
//   2. find the identifiers a block reads (to pass Krasl variables in),
//   3. find the names a block defines at its top level (to hand them back to Krasl).
// Each language gets a small tokenizer that understands its string/comment syntax.

import { LANG_ALIASES } from './syntax-names.js';
export { LANG_ALIASES } from './syntax-names.js';

export const LANGS = new Set(Object.keys(LANG_ALIASES));

const KEYWORDS: Record<string, Set<string>> = {
  py: new Set(('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case type _').split(' ')),
  r: new Set(('if else repeat while function for in next break TRUE FALSE NULL Inf NaN NA NA_integer_ NA_real_ NA_character_ T F').split(' ')),
  lua: new Set(('and break do else elseif end false for function goto if in local nil not or repeat return then true until while self').split(' ')),
  js: new Set(('break case catch class const continue debugger default delete do else export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static async await of undefined as implements interface package private protected public type enum declare namespace module readonly keyof infer is any unknown never number string boolean symbol object bigint').split(' ')),
};
KEYWORDS.ts = KEYWORDS.js;

const isIdStart = (c: string | undefined) => /[A-Za-z_$À-￿]/.test(c ?? '');
const isIdChar = (c: string | undefined) => /[A-Za-z0-9_$À-￿]/.test(c ?? '');

/**
 * Tokenize foreign code into a light token stream:
 *   {t:'id', v, s, prev}  identifiers (prev = previous significant char)
 *   {t:'op', v, s}        punctuation (only brackets and a few operators matter)
 *   {t:'nl', s}           newlines (for line-oriented languages)
 * Strings and comments are skipped (but identifiers inside interpolations are reported).
 * Returns {tokens, end, depth} where end is the index where scanning stopped.
 *
 * opts.stopAtClose: stop at the first unmatched '}' (used to find the end of a block).
 */
export function scanForeign(lang: string, src: string, start = 0, opts: ScanOptions = {}): ScanResult {
  const jsx = opts.jsx || lang === 'jsx' || lang === 'tsx';
  lang = LANG_ALIASES[lang] || lang;
  const tokens: ForeignToken[] = [];
  let i = start;
  let depth = 0; // combined bracket depth
  const stack = [];
  const n = src.length;
  let lastSig = ''; // last significant char (for JS regex detection)
  let lastWord = '';

  const pushId = (v: string, s: number) => {
    tokens.push({ t: 'id', v, s, prev: lastSig, depth });
  };

  // scan an interpolated expression region (f-string braces / JS ${}) recursively
  const scanInterp = (from: number): number => {
    const sub = scanForeign(lang === 'ts' ? 'js' : lang, src, from, { stopAtClose: true, inner: true, jsx, onJsxTag: opts.onJsxTag });
    for (const t of sub.tokens) if (t.t === 'id') tokens.push({ ...t, interp: true });
    return sub.end + 1; // skip '}'
  };

  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];

    // ---------- newlines / whitespace ----------
    if (c === '\n') { tokens.push({ t: 'nl', s: i, depth }); i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }

    // ---------- comments ----------
    if (lang === 'py' || lang === 'r') {
      if (c === '#') { while (i < n && src[i] !== '\n') i++; continue; }
    } else if (lang === 'lua') {
      if (c === '-' && c2 === '-') {
        const m = /^--\[(=*)\[/.exec(src.slice(i, i + 64));
        if (m) {
          const close = ']' + m[1] + ']';
          const j = src.indexOf(close, i + m[0].length);
          i = j < 0 ? n : j + close.length;
        } else { while (i < n && src[i] !== '\n') i++; }
        continue;
      }
    } else { // js / ts
      if (c === '/' && c2 === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '/' && c2 === '*') { const j = src.indexOf('*/', i + 2); i = j < 0 ? n : j + 2; continue; }
    }

    // ---------- strings ----------
    if (lang === 'py') {
      const m = /^([rRbBuUfF]{0,2})('''|"""|'|")/.exec(src.slice(i, i + 5));
      if (m && (m[1] === '' || !isIdChar(src[i - 1] || ' '))) {
        const prefix = m[1].toLowerCase();
        const q = m[2];
        const isF = prefix.includes('f');
        const raw = prefix.includes('r');
        i += m[0].length;
        while (i < n) {
          if (src[i] === '\\') { i += 2; continue; }
          if (src.startsWith(q, i)) { i += q.length; break; }
          if (q.length === 1 && src[i] === '\n') break; // unterminated
          if (isF && src[i] === '{') {
            if (src[i + 1] === '{') { i += 2; continue; }
            i = scanInterp(i + 1);
            continue;
          }
          i++;
        }
        void raw;
        lastSig = 'a';
        continue;
      }
    } else if (lang === 'r') {
      const rm = /^[rR](["'])(-*)([([{])/.exec(src.slice(i, i + 40));
      if (rm && !isIdChar(src[i - 1] || ' ')) {
        const closeBr = { '(': ')', '[': ']', '{': '}' }[rm[3]];
        const close = closeBr + rm[2] + rm[1];
        const j = src.indexOf(close, i + rm[0].length);
        i = j < 0 ? n : j + close.length;
        lastSig = 'a';
        continue;
      }
      if (c === '"' || c === "'" || c === '`') {
        const q = c; i++;
        let name = '';
        while (i < n && src[i] !== q) { if (src[i] === '\\') { name += src[i + 1]; i += 2; } else name += src[i++]; }
        i++;
        if (q === '`') pushId(name, i);
        lastSig = 'a';
        continue;
      }
    } else if (lang === 'lua') {
      if (c === '[' && (c2 === '[' || c2 === '=')) {
        const m = /^\[(=*)\[/.exec(src.slice(i, i + 64));
        if (m) {
          const close = ']' + m[1] + ']';
          const j = src.indexOf(close, i + m[0].length);
          i = j < 0 ? n : j + close.length;
          lastSig = 'a';
          continue;
        }
      }
      if (c === '"' || c === "'") {
        const q = c; i++;
        while (i < n && src[i] !== q && src[i] !== '\n') { if (src[i] === '\\') i++; i++; }
        i++;
        lastSig = 'a';
        continue;
      }
    } else { // js / ts
      if (jsx && c === '<' && /[A-Za-z_$>]/.test(c2 || '') && (lastSig === '' || '(,=:[!&|?{};>'.includes(lastSig) ||
          /^(return|yield|await|default|case|else|do)$/.test(lastWord))) {
        const r = skipJsx(src, i, (from) => scanInterp(from), opts.onJsxTag);
        if (r > 0) {
          if (opts.jsxTokens) tokens.push({ t: 'jsx', s: i, e: r, depth });
          i = r; lastSig = 'a'; lastWord = ''; continue;
        }
      }
      if (c === '"' || c === "'") {
        const q = c; i++;
        while (i < n && src[i] !== q && src[i] !== '\n') { if (src[i] === '\\') i++; i++; }
        i++;
        lastSig = 'a';
        continue;
      }
      if (c === '`') {
        i++;
        while (i < n && src[i] !== '`') {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '$' && src[i + 1] === '{') { i = scanInterp(i + 2); continue; }
          i++;
        }
        i++;
        lastSig = 'a';
        continue;
      }
      if (c === '/') {
        const regexCtx = lastSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(lastSig) ||
          /^(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await|instanceof)$/.test(lastWord);
        if (regexCtx) {
          i++;
          let inClass = false;
          while (i < n && src[i] !== '\n') {
            if (src[i] === '\\') { i += 2; continue; }
            if (src[i] === '[') inClass = true;
            else if (src[i] === ']') inClass = false;
            else if (src[i] === '/' && !inClass) break;
            i++;
          }
          i++;
          while (i < n && /[a-z]/.test(src[i])) i++;
          lastSig = 'a';
          continue;
        }
      }
    }

    // ---------- identifiers ----------
    if (isIdStart(c) && !(lang !== 'js' && lang !== 'ts' && c === '$')) {
      let j = i + 1;
      while (j < n && (isIdChar(src[j]) || (lang === 'r' && src[j] === '.') ) && !(lang !== 'js' && lang !== 'ts' && src[j] === '$')) j++;
      const v = src.slice(i, j);
      pushId(v, i);
      lastWord = v;
      lastSig = 'a';
      i = j;
      continue;
    }
    if (lang === 'r' && c === '.' && isIdStart(c2 || ' ')) { // R names may start with '.'
      let j = i + 1;
      while (j < n && (isIdChar(src[j]) || src[j] === '.')) j++;
      pushId(src.slice(i, j), i);
      lastSig = 'a'; i = j; continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(src[j])) { if (src[j] === '.' && src[j + 1] === '.') break; j++; }
      i = j; lastSig = 'a'; lastWord = ''; continue;
    }

    // ---------- brackets ----------
    if (c === '(' || c === '[' || c === '{') {
      stack.push(c); depth++;
      tokens.push({ t: 'op', v: c, s: i, depth });
      lastSig = c; lastWord = ''; i++; continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0 && ((opts.stopAtClose && c === '}') || opts.stopAtAnyClose)) {
        return { tokens, end: i, depth };
      }
      stack.pop(); depth = Math.max(0, depth - 1);
      tokens.push({ t: 'op', v: c, s: i, depth });
      lastSig = c; lastWord = ''; i++; continue;
    }

    // ---------- other operators ----------
    let op = c;
    const three = src.slice(i, i + 3), two = src.slice(i, i + 2);
    if (['<<-', '...', '===', '!==', '%>%', '**='].includes(three)) op = three;
    else if (['<-', '->', '==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '::', ':=', '=>', '|>', '..', '//', '**', '&&', '||', '?.', '??'].includes(two)) op = two;
    tokens.push({ t: 'op', v: op, s: i, depth });
    lastSig = op[op.length - 1]; lastWord = '';
    i += op.length;
  }
  return { tokens, end: i, depth, unterminated: !!opts.stopAtClose };
}

/** Find end of a `{ ... }` foreign block. `start` is just after the opening brace. Returns index of the closing brace. */
export function findBlockEnd(lang: string, src: string, start: number) {
  const r = scanForeign(lang, src, start, { stopAtClose: true });
  if (r.unterminated) return -1;
  return r.end;
}

/** Bracket depth at the end of a line of foreign code (used for multi-line `py>` statements). */
export function bracketDepth(lang: string, code: string) {
  return scanForeign(lang, code, 0).depth;
}

export interface IdentifierSpan { name: string; start: number; end: number }

/** Identifiers read by foreign code, with their spans, excluding member accesses and keywords. */
export function freeIdentifierSpans(lang: string, code: string): IdentifierSpan[] {
  lang = LANG_ALIASES[lang] || lang;
  const kw = (Object.hasOwn(KEYWORDS, lang) ? KEYWORDS[lang] : undefined) ?? new Set<string>();
  const { tokens } = scanForeign(lang, code, 0);
  const out: IdentifierSpan[] = [];
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.t !== 'id' || kw.has(t.v)) continue;
    const prevTok = tokens[k - 1];
    if (prevTok && prevTok.t === 'op') {
      // member access / namespace access are not free variables
      if (prevTok.v === '.' || prevTok.v === '?.') continue;
      if (lang === 'r' && (prevTok.v === '$' || prevTok.v === '@' || prevTok.v === '::' || prevTok.v === ':::')) continue;
      if (lang === 'lua' && prevTok.v === ':' ) continue;
    }
    // keyword arguments in calls: name=... inside parens (python / r)
    const nextTok = tokens[k + 1];
    if ((lang === 'py' || lang === 'r') && nextTok && nextTok.t === 'op' && nextTok.v === '=' && t.depth > 0) {
      const opener = findOpener(tokens, k);
      if (opener === '(') continue;
    }
    // object keys in JS ({a: 1}) and Lua tables ({a = 1})
    if ((lang === 'js' || lang === 'ts') && nextTok && nextTok.t === 'op' && nextTok.v === ':' && findOpener(tokens, k) === '{') continue;
    if (lang === 'lua' && nextTok && nextTok.t === 'op' && nextTok.v === '=' && findOpener(tokens, k) === '{') continue;
    out.push({ name: t.v, start: t.s, end: t.s + t.v.length });
  }
  return out;
}

/** Identifiers read by foreign code (free-variable candidates), excluding member accesses and keywords. */
export function freeIdentifiers(lang: string, code: string) {
  return new Set(freeIdentifierSpans(lang, code).map((span) => span.name));
}

function findOpener(tokens: ForeignToken[], k: number) {
  let d = 0;
  for (let j = k - 1; j >= 0; j--) {
    const t = tokens[j];
    if (t.t !== 'op') continue;
    if (t.v === ')' || t.v === ']' || t.v === '}') d++;
    else if (t.v === '(' || t.v === '[' || t.v === '{') { if (d === 0) return t.v; d--; }
  }
  return null;
}

/** Remove common leading indentation (important for Python blocks nested inside Krasl code). */
export function dedent(code: string) {
  const lines = code.replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  let min = Infinity;
  for (const l of lines) {
    if (l.trim() === '') continue;
    const m =  (/^[ \t]*/.exec(l) as RegExpExecArray)[0].length;
    if (m < min) min = m;
  }
  if (!isFinite(min)) min = 0;
  return lines.map((l) => l.slice(min)).join('\n');
}

/**
 * Names defined at the top level of a foreign block (these flow back into Krasl scope).
 * Heuristic but deliberately conservative.
 */
export function definedNames(lang: string, code: string) {
  lang = LANG_ALIASES[lang] || lang;
  const out: string[] = [];
  const add = (n: string) => { if (n && !out.includes(n)) out.push(n); };
  if (lang === 'py') {
    const lines = code.split('\n');
    let cont = 0;
    for (const raw of lines) {
      if (cont > 0) { cont += bracketDelta(raw); continue; }
      if (/^\s/.test(raw) || raw.trim() === '' || raw.startsWith('#')) continue;
      const line = stripPyComment(raw);
      cont = Math.max(0, bracketDelta(line));
      let m;
      if ((m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line))) add(m[1]);
      else if ((m = /^class\s+([A-Za-z_]\w*)/.exec(line))) add(m[1]);
      else if ((m = /^import\s+(.+)$/.exec(line))) {
        for (const part of m[1].split(',')) {
          const pm = /^\s*([\w.]+)(?:\s+as\s+(\w+))?/.exec(part);
          if (pm) add(pm[2] || pm[1].split('.')[0]);
        }
      } else if ((m = /^from\s+[\w.]+\s+import\s+\(?([^)]*)\)?/.exec(line))) {
        if (m[1].trim() !== '*') for (const part of m[1].split(',')) {
          const pm = /^\s*(\w+)(?:\s+as\s+(\w+))?/.exec(part);
          if (pm) add(pm[2] || pm[1]);
        }
      } else if ((m = /^for\s+(.+?)\s+in\s/.exec(line))) {
        for (const nm of m[1].replace(/[()[\]]/g, '').split(',')) if (/^\s*[A-Za-z_]\w*\s*$/.test(nm)) add(nm.trim());
      } else if ((m = /^with\s.*\bas\s+([A-Za-z_]\w*)\s*:/.exec(line))) add(m[1]);
      else if ((m = /^((?:[A-Za-z_]\w*\s*,\s*)*[A-Za-z_]\w*)\s*(?::[^=]*)?(?:=|\+=|-=|\*=|\/=|\/\/=|%=|\*\*=|\|=|&=|\^=|>>=|<<=|@=)(?!=)/.exec(line))) {
        for (const nm of m[1].split(',')) add(nm.trim());
      } else if ((m = /^\(?\s*\[?((?:[A-Za-z_]\w*\s*,\s*)+[A-Za-z_]\w*)\s*\]?\)?\s*=(?!=)/.exec(line))) {
        for (const nm of m[1].split(',')) add(nm.trim());
      } else if ((m = /^([A-Za-z_]\w*)\s*:=/.exec(line))) add(m[1]);
    }
  } else if (lang === 'r') {
    const { tokens } = scanForeign('r', code, 0);
    for (let k = 0; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.t !== 'id' || t.depth !== 0) continue;
      const prev = tokens[k - 1];
      const nx = tokens[k + 1];
      const atStmtStart = !prev || prev.t === 'nl' || (prev.t === 'op' && (prev.v === ';' || prev.v === '}' || prev.v === '{'));
      if (atStmtStart && nx && nx.t === 'op' && (nx.v === '<-' || nx.v === '=' || nx.v === '<<-')) add(t.v);
      if (prev && prev.t === 'op' && prev.v === '->' && (!nx || nx.t === 'nl' || (nx.t === 'op' && nx.v === ';'))) add(t.v);
    }
  } else if (lang === 'lua') {
    const { tokens } = scanForeign('lua', code, 0);
    let block = 0; // keyword block depth
    const openers = new Set(['function', 'do', 'then', 'repeat']);
    for (let k = 0; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.t !== 'id') continue;
      if (t.v === 'function' && block === 0 && t.depth === 0) {
        const nx = tokens[k + 1], nx2 = tokens[k + 2];
        if (nx && nx.t === 'id' && !(nx2 && nx2.t === 'op' && (nx2.v === '.' || nx2.v === ':'))) {
          add(nx.v);
        }
      }
      if (t.v === 'local' && block === 0 && t.depth === 0) {
        let j = k + 1;
        if (tokens[j] && tokens[j].v === 'function') continue; // handled above
        for (let name = tokens[j]; name?.t === 'id'; name = tokens[j]) {
          add(name.v);
          j++;
          if (tokens[j] && tokens[j].t === 'op' && tokens[j].v === '<') j += 3; // attribs <const>
          if (tokens[j] && tokens[j].t === 'op' && tokens[j].v === ',') j++; else break;
        }
      } else if (block === 0 && t.depth === 0) {
        const prev = tokens[k - 1];
        const nx = tokens[k + 1];
        const stmtStart = !prev || prev.t === 'nl' || (prev.t === 'op' && prev.v === ';') ||
          (prev.t === 'id' && ['end', 'do', 'then', 'else'].includes(prev.v)) || (prev.t === 'op' && prev.v === ')');
        if (stmtStart && nx && nx.t === 'op' && nx.v === '=' && !KEYWORDS.lua.has(t.v)) add(t.v);
        if (stmtStart && nx && nx.t === 'op' && nx.v === ',' && !KEYWORDS.lua.has(t.v)) {
          // multiple assignment a, b = ...
          const names = [t.v];
          let j = k + 1;
          for (let name = tokens[j + 1]; tokens[j]?.v === ',' && name?.t === 'id'; name = tokens[j + 1]) {
            names.push(name.v);
            j += 2;
          }
          if (tokens[j] && tokens[j].v === '=') names.forEach(add);
        }
      }
      if (openers.has(t.v)) block++;
      else if (t.v === 'end' || t.v === 'until') block = Math.max(0, block - 1);
    }
  } else if (lang === 'js' || lang === 'ts') {
    const { tokens } = scanForeign('js', code, 0);
    for (let k = 0; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.t !== 'id' || t.depth !== 0) continue;
      const prev = tokens[k - 1];
      if (prev && prev.t === 'op' && prev.v === '.') continue;
      if (t.v === 'function' || t.v === 'class') {
        let j = k + 1;
        if (tokens[j] && tokens[j].v === '*') j++;
        const name = tokens[j];
        if (name?.t === 'id') add(name.v);
      } else if (t.v === 'let' || t.v === 'const' || t.v === 'var') {
        // collect binding names until '=' at same depth (handles simple destructuring)
        let j = k + 1;
        const baseDepth = t.depth;
        let expectName = true;
        while (j < tokens.length) {
          const u = tokens[j];
          if (u.t === 'nl' && expectName === false && u.depth === baseDepth) break;
          if (u.t === 'op' && u.v === '=' && u.depth === baseDepth) {
            // skip initializer until ',' at baseDepth or end of statement
            j++;
            while (j < tokens.length) {
              const w = tokens[j];
              if (w.t === 'op' && w.depth === baseDepth && (w.v === ',' || w.v === ';')) break;
              if (w.t === 'nl' && w.depth === baseDepth) {
                const nx = tokens[j + 1];
                if (!nx || !(nx.t === 'op' && /^[.?+\-*/&|,]/.test(nx.v))) break;
              }
              j++;
            }
            if (tokens[j] && tokens[j].v === ',') { j++; expectName = true; continue; }
            break;
          }
          if (u.t === 'op' && u.v === ';' && u.depth === baseDepth) break;
          if (u.t === 'id' && !KEYWORDS.js.has(u.v)) {
            const nx = tokens[j + 1];
            const isKey = nx && nx.t === 'op' && nx.v === ':' && u.depth > baseDepth;
            if (!isKey) { add(u.v); expectName = false; }
          }
          if (u.t === 'op' && u.v === ':' && u.depth === baseDepth) {
            // TS type annotation: skip until '=' or ','
            j++;
            for (let token = tokens[j]; token && token.t !== 'nl'; token = tokens[++j]) {
              if (token.t === 'op' && token.depth === baseDepth && ['=', ',', ';'].includes(token.v)) break;
            }
            continue;
          }
          j++;
        }
      }
    }
  }
  return out;
}

/** Remove a trailing Python `# comment`, ignoring `#` inside string literals. */
function stripPyComment(line: string) {
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = null; continue; }
    if (c === '#') return line.slice(0, i);
    if (c === '"' || c === "'") q = c;
  }
  return line;
}

function bracketDelta(line: string) {
  let d = 0;
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = null; continue; }
    if (c === '#') break;
    if (c === '"' || c === "'") q = c;
    else if ('([{'.includes(c)) d++;
    else if (')]}'.includes(c)) d--;
  }
  return d;
}

/** Does a block of foreign JS/TS code consist of a single expression? (used for `js { expr }` in expression position) */
export function isSingleJsExpression(code: string, jsx = false) {
  const t = code.trim();
  if (!t) return false;
  if (/^(let|const|var|function|class|if|for|while|return|throw|try|switch|import(?![.(])|export|do)\b/.test(t)) return false;
  const { tokens } = scanForeign(jsx ? 'jsx' : 'js', t, 0);
  for (const tok of tokens) {
    if (tok.depth === 0 && tok.t === 'op' && tok.v === ';') {
      // allow a trailing semicolon only
      if (tok.s !== t.length - 1) return false;
    }
    if (tok.depth === 0 && tok.t === 'nl') {
      return false;
    }
  }
  return true;
}

/**
 * For a multi-statement JS block used as an expression: if its last top-level statement is a plain
 * expression, return the code with `return ` inserted before it (otherwise the code unchanged).
 */
export function returnLastJsExpression(code: string, jsx = false) {
  const { tokens } = scanForeign('js', code, 0, { jsx, jsxTokens: jsx });
  let cut = -1;
  for (const t of tokens) {
    if (t.depth !== 0) continue;
    if ((t.t === 'op' && (t.v === ';' || t.v === '}')) || t.t === 'nl') {
      const rest = code.slice(t.s + 1).trim();
      if (rest) cut = t.s + 1;
    }
  }
  if (cut < 0) return code;
  const before = code.slice(0, cut).replace(/\s+$/, '');
  const rest = code.slice(cut);
  if (!/[;})\]\w"'`]$/.test(before)) return code; // previous line continues into this one
  if (/^\s*[.?([`+\-*/%=<>&|,]/.test(rest) && !(jsx && tokens.some((t) => t.t === 'jsx' && t.s === cut + rest.search(/\S/)))) return code;
  if (!isSingleJsExpression(rest, jsx)) return code;
  return before + '\n' + rest.replace(/^(\s*)/, '$1return ');
}
