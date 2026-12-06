// Builds the virtual document the client hands to Python / TypeScript / R / Lua language
// extensions for completion and hover inside embedded foreign code ("request forwarding").
import type { EmbeddedDocument } from '../shared/protocol';
import { type Analysis, type Region, offsetAt, positionAt, regionAt } from '@krasl/krasl/types';
import { builtinTags, type EditorLanguage } from './language-plugins';

interface Group { languageId: string; ext: string }

export function groupOf(r: Region): Group {
  switch (r.lang) {
    case 'py': return { languageId: 'python', ext: '.py' };
    case 'r': return { languageId: 'r', ext: '.R' };
    case 'lua': return { languageId: 'lua', ext: '.lua' };
    case 'ts': return r.jsx ? { languageId: 'typescriptreact', ext: '.tsx' } : { languageId: 'typescript', ext: '.ts' };
    default: return r.jsx ? { languageId: 'javascriptreact', ext: '.jsx' } : { languageId: 'javascript', ext: '.js' };
  }
}

function fnWrapper(lang: string, name: string, params: string[]): { head: string; tail: string | null; indent: string } {
  const ps = params.filter((p) => /^[A-Za-z_$][\w$]*$/.test(p)).join(', ');
  const n = /^[A-Za-z_$][\w$]*$/.test(name) ? name : 'f';
  switch (lang) {
    case 'py': return { head: `def ${n}(${ps}):`, tail: null, indent: '    ' };
    case 'r': return { head: `${n} <- function(${ps}) {`, tail: '}', indent: '' };
    case 'lua': return { head: `local function ${n}(${ps})`, tail: 'end', indent: '' };
    default: return { head: `function ${n}(${ps}) {`, tail: '}', indent: '' };
  }
}

export function buildEmbeddedDocument(a: Analysis, line: number, character: number, tags?: ReadonlyMap<string, EditorLanguage>): EmbeddedDocument | null {
  const off = offsetAt(a, line, character);
  const target = regionAt(a, off);
  if (!target) return null;
  if (target.mode === 'plugin') {
    const editor = tags?.get(target.tag) ?? builtinTags.get(target.tag);
    if (!editor) return null;
    const first = positionAt(a, target.start);
    const content = a.src.slice(target.start, target.end);
    return {
      languageId: editor.languageId, ext: editor.ext, fragment: a.regions.indexOf(target),
      content, position: { line: line - first.line, character },
      lines: content.split('\n').map((_, index) => [first.line + index, 0]),
    };
  }
  const group = groupOf(target);
  const regions = a.regions.filter(r => r.mode !== 'plugin' && groupOf(r).languageId === group.languageId);

  const out: string[] = [];
  const lines: Array<[number, number] | null> = [];
  let cursor: { line: number; character: number } | null = null;
  const lineSep = target.lang === 'py' || target.lang === 'r' ? '' : ';';

  for (const r of regions) {
    if (out.length) { out.push(lineSep); lines.push(null); }
    const text = a.src.slice(r.start, r.end);
    const first = positionAt(a, r.start);
    const raw = text.split('\n');
    // common indentation of the lines after the first
    let min = Infinity;
    for (let k = 1; k < raw.length; k++) {
      if (raw[k].trim()) min = Math.min(min, /^[ \t]*/.exec(raw[k])![0].length);
    }
    if (!isFinite(min)) min = 0;
    const wrap = r.fn ? fnWrapper(r.lang, r.fn.name, r.fn.params) : null;
    if (wrap) { out.push(wrap.head); lines.push(null); }
    const indent = wrap ? wrap.indent : '';
    raw.forEach((l, k) => {
      const docLine = first.line + k;
      let strip: number;
      let body: string;
      if (k === 0) {
        const lead = /^[ \t]*/.exec(l)![0].length;
        strip = lead;
        body = l.slice(lead);
        // a block whose first line is empty (`py {` + newline): keep the line, nothing on it
        if (!body.trim()) { body = ''; }
      } else {
        strip = Math.min(min, /^[ \t]*/.exec(l)![0].length);
        body = l.slice(strip);
      }
      const startCol = k === 0 ? first.character : 0;
      const delta = startCol + strip - indent.length;
      if (r === target && docLine === line) {
        cursor = { line: out.length, character: Math.max(0, character - delta) };
      }
      out.push(body ? indent + body : (k === 0 ? '' : body));
      lines.push([docLine, delta]);
    });
    if (wrap && wrap.tail) { out.push(wrap.tail); lines.push(null); }
  }
  if (!cursor) return null;
  return { languageId: group.languageId, ext: group.ext, content: out.join('\n') + '\n', position: cursor, lines };
}
