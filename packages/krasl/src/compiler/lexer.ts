import type { Interpolation, Token, TokenKind, TokenOf, TokenValues } from './ast.js';
// Krasl lexer. Produces tokens on demand so the parser can switch the lexer into
// "foreign" mode when it encounters embedded Python / R / Lua / JS / TS code.
import type { PluginScan } from '../language.js';
import { LANG_ALIASES, findBlockEnd, bracketDepth, dedent, scanForeign } from './foreign.js';
import { scanPlugin } from './plugin-syntax.js';

export interface LexerPlugins { has(tag: string): boolean; scan(tag: string): PluginScan }

import { KEYWORDS } from './syntax-names.js';
export { KEYWORDS } from './syntax-names.js';

const OPERATORS = [
  '...', '..=', '**=', '//=', '??=', '!==', '===',
  '..', '?.', '??', '|>', '=>', '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=', '%=', '**', '//', '->', '::',
  '+', '-', '*', '/', '%', '=', '<', '>', '!', '(', ')', '[', ']', '{', '}', ',', '.', ':', ';', '?', '&', '|', '^', '~', '@',
];

export class KraslSyntaxError extends Error {
  declare name: string;
  code: string | undefined;
  file: string;
  line: number;
  col: number;

  constructor(message: string, file = '<krasl>', line = 0, col = 1, src?: string) {
    let frame = '';
    if (src && line) {
      const l = src.split('\n')[line - 1] ?? '';
      frame = `\n  ${line} | ${l}\n  ${' '.repeat(String(line).length)} | ${' '.repeat(Math.max(0, col - 1))}^`;
    }
    super(`${file || '<krasl>'}:${line}:${col}: ${message}${frame}`);
    this.name = 'KraslSyntaxError';
    this.code = undefined;
    this.file = file || '<krasl>'; this.line = line; this.col = col;
  }
}

const isIdStart = (c: string | undefined) => c !== undefined && /[A-Za-z_À-￿]/.test(c);
const isIdChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_À-￿]/.test(c);

const EMBED_OPEN = /('''|""")[ \t]*\n/y;

function embedEnd(src: string, delimiter: string, bodyStart: number) {
  const close = new RegExp(`^[ \\t]*${delimiter}[ \\t]*(?=\\n|$)`, 'gm');
  close.lastIndex = bodyStart;
  return close.exec(src);
}

export interface LexerState { pos: number; prevType: TokenKind | null; prevValue: Token['v'] }

export class Lexer {
  src: string;
  file: string | undefined;
  pos: number;
  lineStarts: number[];
  prevType: TokenKind | null;
  prevValue: Token['v'];
  noForeignBlock: boolean;
  allowUnterminatedEmbeds: boolean;
  plugins: LexerPlugins | undefined;

  constructor(src: string, file?: string, plugins?: LexerPlugins) {
    this.src = src.replace(/\r\n/g, '\n');
    this.file = file;
    this.pos = 0;
    this.lineStarts = [0];
    for (let i = 0; i < this.src.length; i++) if (this.src[i] === '\n') this.lineStarts.push(i + 1);
    this.prevType = null; // type/value of previous token, for context decisions
    this.prevValue = null;
    this.noForeignBlock = false; // set by the parser in condition contexts
    this.allowUnterminatedEmbeds = false;
    this.plugins = plugins;
    if (this.src.startsWith('#!')) { while (this.pos < this.src.length && this.src[this.pos] !== '\n') this.pos++; }
  }

  loc(pos: number) {
    let lo = 0, hi = this.lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.lineStarts[mid] <= pos) lo = mid; else hi = mid - 1; }
    return { line: lo + 1, col: pos - this.lineStarts[lo] + 1 };
  }

  error(msg: string, pos = this.pos) {
    const { line, col } = this.loc(pos);
    return new KraslSyntaxError(msg, this.file, line, col, this.src);
  }

  save(): LexerState { return { pos: this.pos, prevType: this.prevType, prevValue: this.prevValue }; }
  restore(s: LexerState) { this.pos = s.pos; this.prevType = s.prevType; this.prevValue = s.prevValue; }

  // skip whitespace & comments; returns true if a newline was crossed
  skipTrivia() {
    const s = this.src;
    let nl = false;
    while (this.pos < s.length) {
      const c = s[this.pos];
      if (c === '\n') { nl = true; this.pos++; }
      else if (c === ' ' || c === '\t' || c === '\r') this.pos++;
      else if (c === '\\' && s[this.pos + 1] === '\n') this.pos += 2; // explicit line continuation
      else if (c === '#') {
        if (s[this.pos + 1] === '[') {
          let depth = 1; this.pos += 2;
          while (this.pos < s.length && depth > 0) {
            if (s[this.pos] === '#' && s[this.pos + 1] === '[') { depth++; this.pos += 2; }
            else if (s[this.pos] === ']' && s[this.pos + 1] === '#') { depth--; this.pos += 2; }
            else { if (s[this.pos] === '\n') nl = true; this.pos++; }
          }
        } else {
          while (this.pos < s.length && s[this.pos] !== '\n') this.pos++;
        }
      } else break;
    }
    return nl;
  }

  next(): Token {
    const nlBefore = this.skipTrivia();
    const tok = this.lexToken();
    tok.nl = nlBefore;
    this.prevType = tok.t; this.prevValue = tok.v;
    return tok;
  }

  mk<K extends TokenKind>(t: K, v: TokenValues[K], start: number, extra?: { raw?: string; lang?: string }): TokenOf<K> {
    const { line, col } = this.loc(start);
    return { t, v, s: start, e: this.pos, line, col, ...extra } as TokenOf<K>;
  }

  lexToken(): Token {
    const s = this.src;
    const start = this.pos;
    if (this.pos >= s.length) return this.mk('eof', null, start);
    const c = s[this.pos];

    // identifiers, keywords, language tags
    if (isIdStart(c)) {
      let j = this.pos + 1;
      while (isIdChar(s[j])) j++;
      const word = s.slice(this.pos, j);
      const afterDot = this.prevType === 'op' && (this.prevValue === '.' || this.prevValue === '?.');
      if (!afterDot && (s[j] === "'" || s[j] === '"')) {
        EMBED_OPEN.lastIndex = j;
        const open = EMBED_OPEN.exec(s);
        if (open) return this.lexLanguageEmbed(word, start, open[1], j + open[0].length);
      }
      if (!afterDot && (LANG_ALIASES[word] || this.plugins?.has(word)) && s[j] !== ':' ) {
        const f = this.tryForeign(word, j, start);
        if (f) return f;
      }
      this.pos = j;
      if (!afterDot && KEYWORDS.has(word)) return this.mk('kw', word, start);
      return this.mk('id', word, start);
    }

    // numbers
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(s[this.pos + 1]) && !(this.prevType === 'op' && this.prevValue === '.'))) {
      return this.lexNumber(start);
    }

    // strings
    if (c === '"' || c === "'") return this.lexString(start);
    if (c === '`') { // raw string: no escapes, no interpolation
      const j = s.indexOf('`', this.pos + 1);
      if (j < 0) throw this.error('unterminated raw string');
      this.pos = j + 1;
      return this.mk('str', s.slice(start + 1, j), start);
    }

    for (const op of OPERATORS) {
      if (s.startsWith(op, this.pos)) {
        this.pos += op.length;
        return this.mk('op', op, start);
      }
    }
    throw this.error(`unexpected character '${c}'`);
  }

  lexLanguageEmbed(tag: string, start: number, delimiter: string, bodyStart: number): TokenOf<'languageEmbed'> {
    const match = embedEnd(this.src, delimiter, bodyStart);
    if (!match && !this.allowUnterminatedEmbeds) throw this.error(`unterminated ${tag} embed (expected closing triple quotes on their own line)`, start);
    this.pos = match ? match.index + match[0].length : this.src.length;
    return this.mk('languageEmbed', {
      tag,
      source: this.src.slice(bodyStart, match?.index),
      sourceLine: this.loc(bodyStart).line,
    }, start);
  }

  lexNumber(start: number): TokenOf<'num' | 'bigint'> {
    const s = this.src;
    let j = this.pos;
    let text;
    if (s[j] === '0' && /[xXbBoO]/.test(s.charAt(j + 1))) {
      j += 2;
      while (/[0-9a-fA-F_]/.test(s.charAt(j))) j++;
      text = s.slice(this.pos, j).replace(/_/g, '');
    } else {
      while (/[0-9_]/.test(s.charAt(j))) j++;
      if (s[j] === '.' && s[j + 1] !== '.' && /[0-9]/.test(s.charAt(j + 1))) { j++; while (/[0-9_]/.test(s.charAt(j))) j++; }
      if (/[eE]/.test(s.charAt(j)) && /[0-9+-]/.test(s.charAt(j + 1))) { j += 2; while (/[0-9_]/.test(s.charAt(j))) j++; }
      text = s.slice(this.pos, j).replace(/_/g, '');
    }
    if (s[j] === 'n') { this.pos = j + 1; return this.mk('bigint', text, start); }
    this.pos = j;
    return this.mk('num', Number(text), start, { raw: text });
  }

  lexString(start: number): TokenOf<'str' | 'tmpl'> {
    const s = this.src;
    const q = s[this.pos];
    const triple = s.startsWith(q.repeat(3), this.pos);
    const interp = q === '"';
    this.pos += triple ? 3 : 1;
    // language-tagged multiline string (markdown-fence style): """sql<newline> ... """
    // The tag is for editors/tools only; it and the rest of its line are dropped, and the
    // body (starting at the newline) is dedented like any triple string that opens with one.
    let lang: string | null = null;
    if (triple) {
      const re = /([A-Za-z][A-Za-z0-9_+#.-]*)[ \t]*(?=\r?\n)/y;
      re.lastIndex = this.pos;
      const m = re.exec(s);
      if (m) { lang = m[1]; this.pos += m[0].length; if (s[this.pos] === '\r') this.pos++; }
    }
    const parts: (string | Interpolation)[] = []; // strings and {expr, pos}
    let buf = '';
    while (true) {
      if (this.pos >= s.length) throw this.error('unterminated string', start);
      const c = s[this.pos];
      if (triple ? s.startsWith(q.repeat(3), this.pos) : c === q) { this.pos += triple ? 3 : 1; break; }
      if (!triple && c === '\n') throw this.error('unterminated string (use """ for multi-line strings)', start);
      if (c === '\\') {
        const e = s[this.pos + 1];
        this.pos += 2;
        switch (e) {
          case 'n': buf += '\n'; break;
          case 't': buf += '\t'; break;
          case 'r': buf += '\r'; break;
          case '0': buf += '\0'; break;
          case 'b': buf += '\b'; break;
          case 'f': buf += '\f'; break;
          case 'v': buf += '\v'; break;
          case 'e': buf += '\x1b'; break;
          case '\n': break;
          case 'x': buf += String.fromCharCode(parseInt(s.substr(this.pos, 2), 16)); this.pos += 2; break;
          case 'u': {
            if (s[this.pos] === '{') {
              const k = s.indexOf('}', this.pos);
              const digits = s.slice(this.pos + 1, k);
              const point = Number.parseInt(digits, 16);
              if (k < 0 || !/^[0-9a-fA-F]+$/.test(digits) || point > 0x10ffff) throw this.error('invalid Unicode escape', this.pos);
              buf += String.fromCodePoint(point); this.pos = k + 1;
            } else { buf += String.fromCharCode(parseInt(s.substr(this.pos, 4), 16)); this.pos += 4; }
            break;
          }
          default: buf += e;
        }
        continue;
      }
      if (interp && c === '{') {
        // find matching brace, respecting nested strings
        let depth = 1, j = this.pos + 1;
        while (j < s.length && depth > 0) {
          const d = s[j];
          if (d === '"' || d === "'") {
            if (isIdChar(s[j - 1])) {
              EMBED_OPEN.lastIndex = j;
              const open = EMBED_OPEN.exec(s);
              if (open) {
                const match = embedEnd(s, open[1], j + open[0].length);
                if (!match) throw this.error('unterminated language embed in interpolation', j);
                j = match.index + match[0].length;
                continue;
              }
            }
            const qq = d; j++; while (j < s.length && s[j] !== qq) { if (s[j] === '\\') j++; j++; }
          }
          else if (d === '{') depth++;
          else if (d === '}') depth--;
          j++;
        }
        if (depth > 0) throw this.error('unterminated interpolation in string', this.pos);
        parts.push(buf); buf = '';
        parts.push({ expr: s.slice(this.pos + 1, j - 1), pos: this.pos + 1 });
        this.pos = j;
        continue;
      }
      buf += c; this.pos++;
    }
    parts.push(buf);
    if (triple) {
      // dedent triple-quoted strings that start with a newline
      if (typeof parts[0] === 'string' && parts[0].startsWith('\n')) {
        const joined = parts.map((p) => (typeof p === 'string' ? p : '\u0000')).join('');
        const lines = joined.slice(1).split('\n');
        let min = Infinity;
        for (const l of lines) if (l.trim()) min = Math.min(min,  (/^[ \t]*/.exec(l) as RegExpExecArray)[0].length);
        if (lines.length && lines[lines.length - 1].trim() === '') { lines[lines.length - 1] = ''; }
        if (!isFinite(min)) min = 0;
        let text = lines.map((l) => l.slice(Math.min(min,  (/^[ \t]*/.exec(l) as RegExpExecArray)[0].length))).join('\n');
        if (text.endsWith('\n')) text = text.slice(0, -1);
        const segs = text.split('\u0000');
        const exprs = parts.filter((p) => typeof p !== 'string');
        parts.length = 0;
        segs.forEach((sg, k) => { parts.push(sg); if (k < exprs.length) parts.push(exprs[k]); });
      }
    }
    const extra = lang ? { lang } : undefined;
    if (parts.length === 1 && typeof parts[0] === 'string') return this.mk('str', parts[0], start, extra);
    return this.mk('tmpl', parts, start, extra);
  }

  // Detect `py> ...`, `py { ... }`, `` py`...` `` right after a language tag word.
  tryForeign(word: string, j: number, start: number): TokenOf<'foreign'> | null {
    const s = this.src;
    const builtin = LANG_ALIASES[word];
    const plugin = !builtin && this.plugins?.has(word) ? word : undefined;
    const lang = builtin || plugin;
    if (!lang) return null;
    const scan = plugin ? this.plugins?.scan(word) : undefined;
    const jsx = word === 'jsx' || word === 'tsx';
    const sl = jsx ? word : builtin || 'js'; // scanner language (JSX-aware for jsx/tsx)
    const depthOf = (code: string) => scan ? scanPlugin(scan, code, 0).depth : bracketDepth(sl, code);
    const stop = (code: string) => scan
      ? scanPlugin(scan, code, 0, { stopAtClose: true, stopAtAnyClose: true })
      : scanForeign(sl, code, 0, { stopAtClose: true, stopAtAnyClose: true });
    // line form: tag immediately followed by '>' and whitespace
    if (s[j] === '>' && (s[j + 1] === ' ' || s[j + 1] === '\t' || s[j + 1] === '\n' || j + 1 >= s.length)) {
      const lineStart = this.lineStarts[this.loc(start).line - 1];
      const baseIndent =  (/^[ \t]*/.exec(s.slice(lineStart)) as RegExpExecArray)[0].length;
      const k = j + 1;
      let end = s.indexOf('\n', k); if (end < 0) end = s.length;
      let code = s.slice(k, end);
      // `{ r> x }` on one line: the foreign line ends at an unmatched closing brace
      const probe = stop(code);
      if (!probe.unterminated) { end = k + probe.end; code = code.slice(0, probe.end); }
      const lineAt = (from: number): [string, number] => { let e = s.indexOf('\n', from); if (e < 0) e = s.length; return [s.slice(from, e), e]; };
      // continuation: unbalanced brackets, trailing backslash, or the indented suite of a python compound statement
      while (end < s.length) {
        const trimmed = code.replace(/[ \t]+$/, '');
        if (depthOf(code) > 0 || trimmed.endsWith('\\')) {
          const [ln, e] = lineAt(end + 1); code += '\n' + ln; end = e; continue;
        }
        if (!plugin && lang === 'py' && /:[ \t]*(#.*)?$/m.test(code)) {
          const [ln, e] = lineAt(end + 1);
          const ind =  (/^[ \t]*/.exec(ln) as RegExpExecArray)[0].length;
          if (ln.trim() && ind > baseIndent) { code += '\n' + ln; end = e; continue; }
        }
        break;
      }
      this.pos = end;
      const lines = code.split('\n');
      const body = [lines[0].trim(), ...lines.slice(1).map((l) => l.slice(Math.min(baseIndent,  (/^[ \t]*/.exec(l) as RegExpExecArray)[0].length)))].join('\n');
      return this.mk('foreign', { lang, jsx, mode: 'line', code: body, ...(plugin ? { plugin: true } : {}) }, start);
    }
    // inline form: tag`code`
    if (s[j] === '`') {
      let k = j + 1, code = '';
      while (k < s.length && s[k] !== '`') { if (s[k] === '\\' && s[k + 1] === '`') { code += '`'; k += 2; } else code += s[k++]; }
      if (k >= s.length) throw this.error('unterminated inline foreign expression', start);
      this.pos = k + 1;
      return this.mk('foreign', { lang, jsx, mode: 'inline', code, ...(plugin ? { plugin: true } : {}) }, start);
    }
    // block form: tag { ... }
    if (!this.noForeignBlock) {
      let k = j;
      while (s[k] === ' ' || s[k] === '\t') k++;
      if (s[k] === '{') {
        const scanned = scan ? scanPlugin(scan, s, k + 1, { stopAtClose: true }) : null;
        const close = scanned ? (scanned.unterminated ? -1 : scanned.end) : findBlockEnd(sl, s, k + 1);
        if (close < 0) throw this.error(`unterminated ${word} block (no matching '}')`, start);
        this.pos = close + 1;
        const rawCode = s.slice(k + 1, close);
        const code = dedent(rawCode);
        const firstNonWs = k + 1 + ( (/^\s*/.exec(rawCode) as RegExpExecArray)[0].length);
        const indent = blockIndent(rawCode);
        return this.mk('foreign', { lang, jsx, mode: 'block', code, line0: this.loc(firstNonWs).line, sourceColumn: indent + 1, ...(plugin ? { plugin: true } : {}) }, start);
      }
    }
    return null;
  }
}

function blockIndent(raw: string) {
  const lines = raw.split('\n');
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  let min = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    min = Math.min(min, (/^[ \t]*/.exec(line) as RegExpExecArray)[0].length);
  }
  return Number.isFinite(min) ? min : 0;
}
