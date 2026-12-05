// Conservative document formatter.
//
// It only changes whitespace that cannot change meaning:
//   - the indentation of each line, recomputed from bracket nesting (one level per line that
//     opens brackets) plus one level for continuation lines;
//   - trailing whitespace;
//   - whitespace-only lines become empty.
// Lines that start inside a multi-line string, an embedded foreign block/line or a block comment
// are never touched, and trailing whitespace is kept on lines that end inside one. Indentation
// is computed from tokens only, so formatting twice gives the same result.
import type { Analysis } from './analyzer';
import { positionAt } from './analyzer';
import type { Token } from 'krasl-lexer';

export interface LineEdit { line: number; startChar: number; endChar: number; text: string }

const CONT_START = new Set(['.', '?.', '|>', '&&', '||', '??']);

export function formatEdits(a: Analysis, opts: { tabSize: number; insertSpaces: boolean }): LineEdit[] {
  const unit = opts.insertSpaces ? ' '.repeat(Math.max(1, opts.tabSize || 2)) : '\t';
  const lines = a.src.split('\n');
  const n = lines.length;
  // protected spans: [start, end) where a line start/end must not change
  const spans: Array<[number, number]> = [];
  for (const [s, e] of a.strings) spans.push([s, e]);
  for (const r of a.regions) spans.push([r.tokStart, r.tokEnd]);
  for (const [s, e, block] of a.comments) if (block) spans.push([s, e]);
  for (const t of a.tokens) if (t.t === 'foreign' || t.t === 'str' || t.t === 'tmpl') spans.push([t.s, t.e]);
  spans.sort((x, y) => x[0] - y[0]);
  const inside = (off: number) => spans.some(([s, e]) => s < off && off < e);

  // per line: bracket depth (counted once per line) at its start, first/last token info
  const firstTok: Array<Token | null> = new Array(n).fill(null);
  const lastTok: Array<Token | null> = new Array(n).fill(null);
  const levelAt: number[] = new Array(n).fill(0);
  const stack: number[] = []; // line of each unclosed opener
  let tk = 0;
  const toks = a.tokens.filter((t) => t.t !== 'eof');
  for (let line = 0; line < n; line++) {
    const ls = a.lineStarts[line];
    const le = line + 1 < n ? a.lineStarts[line + 1] : a.src.length + 1;
    // closers at the start of this line dedent it
    let k = tk;
    while (k < toks.length && toks[k].s < ls) k++;
    tk = k;
    let j = k;
    let closedLine = -1;
    while (j < toks.length && toks[j].s < le && toks[j].t === 'op' && (toks[j].v === ')' || toks[j].v === ']' || toks[j].v === '}')) { closedLine = stack.pop() ?? -1; j++; }
    // a line that starts by closing a bracket lines up with the line that opened it
    levelAt[line] = new Set(closedLine >= 0 ? stack.filter((l) => l !== closedLine) : stack).size;
    if (k < toks.length && toks[k].s < le) firstTok[line] = toks[k];
    for (; j < toks.length && toks[j].s < le; j++) {
      const t = toks[j];
      lastTok[line] = t;
      if (t.t !== 'op') continue;
      if (t.v === '(' || t.v === '[' || t.v === '{') stack.push(positionAt(a, t.s).line);
      else if (t.v === ')' || t.v === ']' || t.v === '}') stack.pop();
    }
    if (k < toks.length && toks[k].s < le && !lastTok[line]) lastTok[line] = toks[k];
  }

  const edits: LineEdit[] = [];
  let prevCode = -1; // previous line with code (for continuation)
  for (let line = 0; line < n; line++) {
    const text = lines[line].replace(/\r$/, '');
    const ls = a.lineStarts[line];
    const le = ls + text.length;
    const startProtected = inside(ls) || (ls > 0 && inside(ls - 1) && inside(ls));
    const endProtected = inside(le) || spans.some(([s, e]) => s < le && le < e);
    const lead = /^[ \t]*/.exec(text)![0];
    const body = text.slice(lead.length);
    let newText = text;
    if (!startProtected) {
      if (!body.trim()) newText = '';
      else {
        let level = levelAt[line];
        const ft = firstTok[line];
        const prev = prevCode >= 0 ? lastTok[prevCode] : null;
        const startsWithTok = !!ft && ft.t !== 'eof' && ls + lead.length <= ft.s && ft.s < le + 1;
        let cont = false;
        if (startsWithTok && ft) {
          if (ft.t === 'op' && CONT_START.has(String(ft.v))) cont = true;
          if (ft.t === 'kw' && (ft.v === 'and' || ft.v === 'or')) cont = true;
        }
        if (prev && prev.t === 'op' && !['(', '[', '{', ')', ']', '}', ',', ';'].includes(String(prev.v))) cont = true;
        if (prevCode >= 0 && /\\\s*$/.test(lines[prevCode])) cont = true;
        if (ft && ft.t === 'op' && (ft.v === ')' || ft.v === ']' || ft.v === '}')) cont = false;
        if (cont) level++;
        newText = unit.repeat(level) + body;
      }
    }
    if (!endProtected) newText = newText.replace(/[ \t]+$/, '');
    if (newText !== text) edits.push({ line, startChar: 0, endChar: text.length, text: newText });
    if (body.trim() && firstTok[line] && !/^\s*#/.test(body)) prevCode = line;
  }
  return edits;
}

/** Apply edits to text (for tests and idempotence checks). */
export function applyLineEdits(src: string, edits: LineEdit[]): string {
  const lines = src.split('\n');
  for (const e of edits) lines[e.line] = lines[e.line].slice(0, e.startChar) + e.text + lines[e.line].slice(e.endChar);
  return lines.join('\n');
}
