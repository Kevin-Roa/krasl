// Builds the virtual document the client hands to Python / TypeScript / R / Lua language
// extensions for completion and hover inside embedded foreign code ("request forwarding").
import type { EmbeddedDocument } from '../shared/protocol';
import { type Analysis, type Region, inferFor, offsetAt, positionAt, regionAt } from '@krasl/krasl/types';
import { builtinTags, type EditorLanguage } from './language-plugins';
import { bridgeType } from './bridge-types';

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

function fnWrapper(lang: string, name: string, params: string[], types: Map<string, string>, ret?: string): { head: string[]; tail: string | null; indent: string } {
  const valid = params.filter((p) => /^[A-Za-z_$][\w$]*$/.test(p));
  const ps = valid.join(', ');
  const annotated = valid.map((p) => types.has(p) ? `${p}: ${types.get(p)}` : p).join(', ');
  const n = /^[A-Za-z_$][\w$]*$/.test(name) ? name : 'f';
  switch (lang) {
    case 'py': return { head: [`def ${n}(${annotated})${ret ? ` -> ${ret}` : ''}:`], tail: null, indent: '    ' };
    case 'ts': return { head: [`function ${n}(${annotated})${ret ? `: ${ret}` : ''} {`], tail: '}', indent: '' };
    case 'r': return {
      head: [...valid.filter((p) => types.has(p)).map((p) => `#' @param ${p} ${types.get(p)}`),
        ...(ret ? [`#' @returns ${ret}`] : []), `${n} <- function(${ps}) {`], tail: '}', indent: '',
    };
    case 'lua': return {
      head: [...valid.filter((p) => types.has(p)).map((p) => `---@param ${p} ${types.get(p)}`),
        ...(ret ? [`---@return ${ret}`] : []), `local function ${n}(${ps})`], tail: 'end', indent: '',
    };
    default: return {
      head: [...valid.filter((p) => types.has(p)).map((p) => `/** @param {${types.get(p)}} ${p} */`),
        ...(ret ? [`/** @returns {${ret}} */`] : []), `function ${n}(${ps}) {`], tail: '}', indent: '',
    };
  }
}

function bridgePreamble(a: Analysis, target: Region, regions: Region[]): string[] {
  const inf = inferFor(a);
  const captures = new Map<string, string[]>();
  for (const ref of a.refs) {
    const sym = ref.sym;
    if (!ref.foreign || !sym || ref.start < target.start || ref.end > target.end || ref.write ||
        sym.foreignRegion && regions.includes(sym.foreignRegion) || target.fn?.params.includes(ref.name) ||
        !/^[A-Za-z_][\w$]*$/.test(ref.name) || captures.has(ref.name)) continue;
    const isType = sym.kind === 'type' || sym.kind === 'interface' || sym.kind === 'typeParam' || sym.use?.typeOnly;
    const declaration = isType ? inf.typeDeclaration(sym) : null;
    const type = declaration ? inf.typeOfDeclaration(declaration) : inf.typeOfSym(sym);
    const text = type && bridgeType(type, target.lang);
    if (!text) continue;
    const name = ref.name;
    switch (target.lang) {
      case 'ts': captures.set(name, [isType ? `type ${name} = ${text};` : `declare let ${name}: ${text};`]); break;
      case 'js': captures.set(name, [isType ? `/** @typedef {${text}} ${name} */` : `/** @type {${text}} */ let ${name};`]); break;
      case 'py': if (!name.includes('$')) captures.set(name, [isType ? `${name} = ${text}` : `${name}: ${text}`]); break;
      case 'lua': if (!name.includes('$')) captures.set(name, isType ? [`---@alias ${name} ${text}`] : [`---@type ${text}`, `local ${name}`]); break;
    }
  }
  return [...captures.values()].flat();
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

  const out = bridgePreamble(a, target, regions);
  const usesTyping = (line: string) => /\b(?:Any|Callable|Union)\b/.test(line);
  let needsTyping = target.lang === 'py' && out.some(usesTyping);
  const lines: Array<[number, number] | null> = out.map(() => null);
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
    const fn = r.fn ? a.symbols.find((s) => s.bodyRange?.kind === 'foreign' && s.bodyRange.start === r.tokStart) : undefined;
    const types = new Map<string, string>();
    let result: string | undefined;
    if (r.fn) {
      const inf = inferFor(a);
      for (const param of a.symbols) {
        if (param.kind !== 'parameter' || param.scope?.start !== r.tokStart) continue;
        const text = bridgeType(inf.typeOfSym(param), r.lang);
        if (text) types.set(param.name, text);
      }
      const ret = fn && inf.declaredReturn(fn);
      result = ret ? bridgeType(ret, r.lang) ?? undefined : undefined;
    }
    const wrap = r.fn ? fnWrapper(r.lang, r.fn.name, r.fn.params, types, result) : null;
    if (wrap) {
      if (target.lang === 'py' && wrap.head.some(usesTyping)) needsTyping = true;
      out.push(...wrap.head);
      lines.push(...wrap.head.map(() => null));
    }
    const indent = wrap ? wrap.indent : '';
    for (const [k, l] of raw.entries()) {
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
    }
    if (wrap && wrap.tail) { out.push(wrap.tail); lines.push(null); }
  }
  if (!cursor) return null;
  if (needsTyping) {
    out.unshift('from typing import Any, Callable, Union', '');
    lines.unshift(null, null);
    cursor.line += 2;
  }
  return { languageId: group.languageId, ext: group.ext, content: out.join('\n') + '\n', position: cursor, lines };
}
