// Shared shapes of the docs site.
//
// The site is written in Krasl, whose type annotations (`fn f(page: DocPage) -> Element`) are
// erased by the compiler: Krasl has no type checker and no type-alias declarations. So the shapes
// those annotations name live here, in TypeScript, where `tsc` (npm run typecheck) checks that they
// are well-formed, and scripts/check-krasl-types.mjs checks that every annotation in src/**/*.krasl
// only names types that exist (a Krasl builtin, a platform type, or an export of this file) and that
// every Krasl function declaration is fully annotated. Values are not checked against the shapes.
//
// Krasl's own type names (str, num, int, float, bool, list[T], dict[K, V], set[T], fn(A) -> B, nil,
// any) are spelled the Krasl way in .krasl files; the aliases below say what they mean in TS terms.

/* ------------------------------------------------------------------ Krasl vocabulary, in TS terms */
export type str = string
export type num = number
export type int = number
export type float = number
export type bool = boolean
export type nil = null | undefined
export type list<T> = T[]
export type dict<K extends PropertyKey, V> = Record<K, V>

/* ------------------------------------------------------------------ React, without @types/react */
/** A React element (what a `jsx { }` block evaluates to). */
export interface Element {
  type: unknown
  props: Record<string, unknown>
  key: string | null
}
/** Anything React can render. */
export type Node = Element | string | number | boolean | null | undefined | Node[]
/** A function component: props in, element out. */
export type Component<P = {}> = (props: P) => Node
/** What useEffect callbacks may return. */
export type Cleanup = (() => void) | undefined
/** React's useState setter. */
export type Setter<T> = (value: T | ((previous: T) => T)) => void
/** A ref object from useRef. */
export interface Ref<T> { current: T | null }

/* ------------------------------------------------------------------ routing and chrome */
/** `#/docs/language/strings?x=1` -> { parts: ["docs", "language", "strings"], query } */
export interface Route {
  parts: string[]
  query: URLSearchParams
}
export type Theme = 'light' | 'dark'
export interface NavItem {
  id: string
  label: string
}

/* ------------------------------------------------------------------ docs */
export interface DocPage {
  slug: string
  title: string
  group: string
  /** raw markdown, imported with ?raw */
  source: string
}
export interface TocEntry {
  depth: 2 | 3
  id: string
  text: string
}
export interface RenderedDoc {
  html: string
  toc: TocEntry[]
}
/** The configured `marked` instance. */
export interface MarkdownParser {
  parse(source: string): string
}
/** A block-level token from marked's lexer (only the fields the search index reads). */
export interface MarkdownToken {
  type: string
  raw: string
  text?: string
  depth?: number
}
/** One heading-delimited part of a docs page, for search. */
export interface DocSection {
  page: DocPage
  /** heading anchor id; "" for the text before the first heading */
  id: string
  heading: string
  depth: number
  text: string
}

/* ------------------------------------------------------------------ code and languages */
/** The languages shown as pills. */
export type Lang = 'krasl' | 'py' | 'r' | 'lua' | 'js' | 'ts' | 'jsx'
/** A Shiki token, as codeToTokens returns it. */
export interface Token {
  content: string
  color?: string
  /** bit flags: 1 italic, 2 bold, 4 underline */
  fontStyle?: number
}
export interface ThemeRule {
  scope: string[]
  settings: { foreground: string; fontStyle?: string }
}
export interface ShikiTheme {
  name: string
  type: 'light' | 'dark'
  colors: Record<string, string>
  tokenColors: ThemeRule[]
}
/** The parts of a Shiki highlighter the site uses. */
export interface Highlighter {
  codeToTokens(code: string, options: { lang: string; theme: string }): { tokens: Token[][] }
  getLoadedLanguages(): string[]
  dispose(): void
}
/** A dynamic import() of an ES module. */
export type Loader = () => Promise<{ default: unknown }>

/* ------------------------------------------------------------------ examples and playground */
/** Why a program can't run in the browser playground (empty: it can). */
export interface Runnability {
  browser: boolean
  reasons: string[]
}
export interface Example {
  name: string
  file: string
  src: string
  summary: string
  body: string
  langs: Lang[]
  runnability: Runnability
}
/** An example together with what it printed when the site was built. */
export interface ExampleWithOutput extends Example {
  output: string | null
  /** SVG charts the example wrote while the site was built */
  images: ExampleImage[]
}
export interface ExampleImage {
  name: string
  url: string
}
export interface PlaygroundExample {
  name: string
  code: string
}
export type RunState = 'idle' | 'busy' | 'ok' | 'bad'
export type Status = [RunState, string]
/** One chunk of playground output and its CSS class ("", "err" or "note"). */
export type OutputChunk = [string, string]
/** The browser build of the Krasl compiler and runtime (@krasl/krasl/browser), as the playground uses it. */
export interface KraslBrowser {
  setOutput(write: (text: string, fd: number) => void): void
  compileToUrl(source: string, file: string): Promise<string>
}

/* ------------------------------------------------------------------ search */
export type SearchKind = 'doc' | 'example' | 'playground'
export interface SearchRecord {
  kind: SearchKind
  /** heading, example file name or playground example name */
  title: string
  /** where it lives: "Interop", "Examples", "Playground" ... */
  crumb: string
  text: string
  href: string
  /** lowercased copies, computed once when the index is built */
  title_lc: string
  crumb_lc: string
  text_lc: string
}
/** A piece of a result snippet; `hit` pieces matched a query term. */
export interface Segment {
  text: string
  hit: boolean
}
export interface SearchResult {
  record: SearchRecord
  score: number
  title: Segment[]
  snippet: Segment[]
}

/* ------------------------------------------------------------------ home page */
/** One level of the "embed at any size" ladder. */
export interface Rung {
  name: string
  short: string
  blurb: string
  code: string
}

/* ------------------------------------------------------------------ component props */
export interface IconProps { children?: Node; size?: number }
export interface CodeBlockProps { code: string; lang?: string; runnable?: boolean }
export interface LangPillProps { lang: Lang }
export interface HeaderProps { page: string; theme: Theme; onToggle: () => void; onSearch: () => void }
export interface SearchButtonProps { onOpen: () => void }
export interface RouteProps { route: Route }
export interface SidebarProps { current: string; open: boolean; onNavigate: () => void }
export interface TocProps { slug: string; toc: TocEntry[] }
export interface ExampleProps { ex: ExampleWithOutput }
export interface ChartsProps { images: ExampleImage[] }
export interface EditorProps { code: string; onChange: (code: string) => void; onRun: () => void }
export interface SearchDialogProps { onClose: () => void }
export interface HighlightedProps { segments: Segment[] }
