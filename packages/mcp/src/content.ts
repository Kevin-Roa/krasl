// Docs pages and example programs bundled with the package.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = resolve(pkgDir, '..', '..');

/** First existing directory among the candidates. */
function firstDir(candidates: (string | undefined)[]): string | undefined {
  for (const c of candidates) if (c && existsSync(c)) return c;
  return undefined;
}

export interface DocSection {
  heading: string;
  /** Heading level (1 = page title). */
  level: number;
  /** URL-style slug of the heading. */
  anchor: string;
  /** Markdown of the section, heading included. */
  text: string;
}

export interface DocPage {
  /** File name without `.md`. */
  slug: string;
  /** Text of the first `#` heading. */
  title: string;
  /** `krasl://docs/<slug>` */
  uri: string;
  /** Full markdown. */
  text: string;
  sections: DocSection[];
}

export interface Example {
  /** File name without `.krasl`. */
  name: string;
  /** `krasl://examples/<name>` */
  uri: string;
  /** Leading comment of the file. */
  description: string;
  /** Embedded languages the example uses. */
  languages: string[];
  source: string;
}

export interface SearchHit {
  slug: string;
  /** Page title. */
  page: string;
  heading: string;
  anchor: string;
  uri: string;
  score: number;
  snippet: string;
}

/** GitHub-style heading anchor. */
export function anchorOf(heading: string): string {
  return heading.toLowerCase().replace(/[`*_]/g, '').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
}

/** Split markdown into heading sections, ignoring `#` lines inside code fences. */
export function splitSections(md: string): DocSection[] {
  const sections: DocSection[] = [];
  let cur: DocSection | null = null;
  let buf: string[] = [];
  let fence = false;
  const flush = () => { if (cur) { cur.text = buf.join('\n').trim(); sections.push(cur); } };
  for (const line of md.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence && /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      flush();
      cur = { heading: m[2].trim(), level: m[1].length, anchor: anchorOf(m[2]), text: '' };
      buf = [line];
    } else {
      if (!cur) cur = { heading: '', level: 0, anchor: '', text: '' };
      buf.push(line);
    }
  }
  flush();
  return sections.filter((s) => s.text);
}

/** Embedded-language markers in Krasl source. */
const LANG_PATTERNS: [string, RegExp][] = [
  ['py', /(^|[^\w.])(py|python)(>|\s*\{|`)|\buse\s+py\b/m],
  ['r', /(^|[^\w.])r(>|\s*\{|`)|\buse\s+r\b/m],
  ['lua', /(^|[^\w.])lua(>|\s*\{|`)|\buse\s+lua\b/m],
  ['js', /(^|[^\w.])(js|javascript)(>|\s*\{|`)|\buse\s+js\b/m],
  ['ts', /(^|[^\w.])(ts|typescript)(>|\s*\{|`)|\buse\s+ts\b/m],
  ['jsx', /(^|[^\w.])(jsx|tsx)(>|\s*\{|`)/m],
];

/** Detect which embedded languages a Krasl program uses. */
export function detectLanguages(source: string): string[] {
  return LANG_PATTERNS.filter(([, re]) => re.test(source)).map(([l]) => l);
}

/** Leading `#` comment block of a Krasl file, as plain text. */
function leadingComment(source: string): string {
  const out: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const m = /^#(?!\[)\s?(.*)$/.exec(line);
    if (!m) break;
    out.push(m[1]);
  }
  return out.join('\n').trim();
}

/**
 * Loads and indexes docs pages and examples.
 */
export class ContentStore {
  private _examples: Example[] | undefined;
  private _docs: DocPage[] | undefined;
  readonly examplesDir: string | undefined;
  readonly docsDir: string | undefined;
  constructor(dirs: {docsDir?: string, examplesDir?: string} = {}) {
    this.docsDir = firstDir([dirs.docsDir, join(pkgDir, 'docs'), join(repoRoot, 'apps', 'docs', 'content')]);
    this.examplesDir = firstDir([dirs.examplesDir, join(pkgDir, 'examples'), join(repoRoot, 'examples')]);
    this._docs = undefined;
    this._examples = undefined;
  }

  docs(): DocPage[] {
    if (this._docs) return this._docs;
    const dir = this.docsDir;
    const pages: DocPage[] = [];
    if (dir) {
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith('.md')) continue;
        const slug = name.slice(0, -3);
        const text = readFileSync(join(dir, name), 'utf8');
        const sections = splitSections(text);
        const title = sections.find((s) => s.level === 1)?.heading ?? slug;
        pages.push({ slug, title, uri: `krasl://docs/${slug}`, text, sections });
      }
    }
    // getting-started first, the rest alphabetical
    pages.sort((a, b) => Number(b.slug === 'getting-started') - Number(a.slug === 'getting-started') || a.slug.localeCompare(b.slug));
    return (this._docs = pages);
  }

  /** @param slug page slug, with or without `.md` / `krasl://docs/` */
  doc(slug: string): DocPage | undefined {
    const s = slug.replace(/^krasl:\/\/docs\//, '').replace(/\.md$/, '').replace(/#.*$/, '');
    return this.docs().find((p) => p.slug === s);
  }

  examples(): Example[] {
    if (this._examples) return this._examples;
    const dir = this.examplesDir;
    const list: Example[] = [];
    if (dir) {
      for (const file of readdirSync(dir).sort()) {
        if (!file.endsWith('.krasl')) continue;
        const name = file.slice(0, -6);
        const source = readFileSync(join(dir, file), 'utf8');
        list.push({ name, uri: `krasl://examples/${name}`, description: leadingComment(source), languages: detectLanguages(source), source });
      }
    }
    return (this._examples = list);
  }

  /** @param name example name, with or without `.krasl` / `krasl://examples/` */
  example(name: string): Example | undefined {
    const n = name.replace(/^krasl:\/\/examples\//, '').replace(/\.krasl$/, '');
    return this.examples().find((e) => e.name === n);
  }

  /** Full-text search over docs sections. */
  search(query: string, limit: number = 8): SearchHit[] {
    const terms = query.toLowerCase().split(/[^\p{L}\p{N}_$>`.-]+/u).map((t) => t.replace(/^[.`-]+|[.`-]+$/g, '')).filter((t) => t.length > 1);
    if (!terms.length) return [];
    const phrase = query.toLowerCase().trim();
    const hits: SearchHit[] = [];
    for (const page of this.docs()) {
      for (const sec of page.sections) {
        const body = sec.text.toLowerCase();
        const head = sec.heading.toLowerCase();
        let score = 0;
        let matched = 0;
        for (const t of terms) {
          const n = countOccurrences(body, t);
          if (n) matched++;
          score += Math.min(n, 10) + (head.includes(t) ? 8 : 0);
        }
        if (!matched) continue;
        score *= matched / terms.length; // favour sections matching every term
        if (terms.length > 1 && body.includes(phrase)) score += 10;
        hits.push({
          slug: page.slug, page: page.title, heading: sec.heading, anchor: sec.anchor,
          uri: `${page.uri}${sec.anchor ? '#' + sec.anchor : ''}`,
          score: Math.round(score * 100) / 100,
          snippet: snippetOf(sec.text, terms),
        });
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}

function countOccurrences(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

/** A few lines around the first match. */
function snippetOf(text: string, terms: string[]): string {
  const lines = text.split('\n');
  let idx = lines.findIndex((l, i) => i > 0 && terms.some((t) => l.toLowerCase().includes(t)));
  if (idx < 0) idx = 1;
  const out = lines.slice(Math.max(1, idx - 2), idx + 5).join('\n').trim();
  return out.length > 600 ? out.slice(0, 600) + '…' : out;
}
