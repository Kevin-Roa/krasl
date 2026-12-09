/**
 * Skip a JSX element starting at `i` (which points at '<'). Embedded `{expr}` regions are handed to
 * `interp(from)` which returns the index just past the closing brace. Returns the end index, or -1.
 */
export function skipJsx(src: string, i: number, interp: (start: number) => number, onTag?: (name: string, start: number, end: number) => void): number {
  const n = src.length;
  // parse one element (opening tag through matching close); returns end index
  const element = (k: number): number => {
    k++; // '<'
    if (src[k] === '>') { // fragment
      return children(k + 1, '');
    }
    const m = /^[A-Za-z_$][\w$.:-]*/.exec(src.slice(k, k + 200));
    if (!m) return -1;
    const name = m[0];
    onTag?.(name, k, k + name.length);
    k += name.length;
    // attributes
    while (k < n) {
      const c = src[k];
      if (c === '/' && src[k + 1] === '>') return k + 2;
      if (c === '>') return children(k + 1, name);
      if (c === '"' || c === "'") { const j = src.indexOf(c, k + 1); if (j < 0) return -1; k = j + 1; continue; }
      if (c === '{') { k = interp(k + 1); continue; }
      if (c === '<') { const e = element(k); if (e < 0) return -1; k = e; continue; } // generic-ish edge
      k++;
    }
    return -1;
  };
  const children = (k: number, name: string): number => {
    while (k < n) {
      const c = src[k];
      if (c === '{') { k = interp(k + 1); continue; }
      if (c === '<') {
        if (src[k + 1] === '/') {
          const j = src.indexOf('>', k);
          if (j < 0) return -1;
          if (name && src.slice(k + 2, j).trimEnd() === name) onTag?.(name, k + 2, k + 2 + name.length);
          return j + 1;
        }
        const e = element(k);
        if (e < 0) return -1;
        k = e; continue;
      }
      k++;
    }
    return -1;
  };
  return element(i);
}

export default { id: 'jsx' as const, baseLanguage: 'js' as const, transform(code: string, strip: (code: string, options: { ts: boolean; jsx: boolean }) => string) { return strip(code, { ts: false, jsx: true }); } };
