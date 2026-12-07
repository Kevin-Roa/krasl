// The Krasl type system (`@krasl/krasl/types`): symbol analysis, type inference and type checking.
//
// It is tooling: the compiler only parses and erases types, and the runtimes never import this
// module. The `krasl check` command, the language server and the MCP server use it. This entry
// point does no I/O; `@krasl/krasl/types/node` adds a host that reads imported files from disk.
import { analyze, positionAt } from './analyzer.js';
import { typeIssues } from './checker.js';
import { getInferHost, setInferHost } from './infer.js';

export {
  analyze, tokenize, defaultAlias, stripFormatSpec, symbolAt, refAt, memberAt, offsetAt, positionAt, scopeAt,
  visibleSymbols, resolve, resolveType, exportedSymbols, regionAt, inInterpolation, inString, tokenIndexBefore, tokenAt, inComment,
  wordAt, classMembers, enclosingClassAt, callContext, matchOpenBackIn, chainStartIn,
} from './analyzer.js';
export {
  ANY, UNKNOWN, TOP, NEVER, INT, FLOAT, NUM, STR, BOOL, NIL, BIGINT, RANGE,
  list, setOf, dictOf, lit, deref, isNumeric, isLoose, isCertain, widen, parts, union, intersect, nonNil, hasNil,
  subst, show, showExpanded,
} from './model.js';
export { assignable, relation, narrowTo, narrowExclude, narrowIs } from './relate.js';
export {
  Infer, inferFor, setInferHost, getInferHost, tsToType, builtinParams, elemType, jsTypeMembers, jsMemberInfo,
  jsGlobalType, callableParams,
} from './infer.js';
export { PRIMITIVE_TYPES, GENERIC_TYPES, BUILTIN_TYPE_NAMES, parseTypeText } from './typeexpr.js';
export { typeIssues } from './checker.js';
export { jsxTagAt } from './jsx-values.js';
export { BUILTINS, KEYWORD_DOCS, TYPE_KEYWORD_DOCS, LANGUAGE_TAGS, languageTagDoc } from './builtins.js';
export { jsGlobal, jsGlobalNames, jsType, jsTypeNames, jsMembers, splitSig, splitTop } from './jsglobals.js';

/**
 * Type-check Krasl source.
 * @param {string} src
 * @param {import('./index.js').CheckOptions} [options]
 * @returns {import('./index.js').TypeDiagnostic[]}
 */
export function checkSource(src, options = {}) {
  const { file = '<krasl>', mode = 'basic', host } = options;
  const a = analyze(src, options);
  const prev = getInferHost();
  if (host) setInferHost(host.forFile ? host.forFile(a, file) : host);
  try {
    return diagnosticsFor(a, typeIssues(a, mode), file);
  } finally {
    if (host) setInferHost(prev);
  }
}

/**
 * Issues (offsets) as diagnostics with 1-based lines and columns.
 * @param {import('./index.js').Analysis} a @param {import('./index.js').Issue[]} issues @param {string} file
 * @returns {import('./index.js').TypeDiagnostic[]}
 */
export function diagnosticsFor(a, issues, file) {
  return issues.map((i) => {
    const s = positionAt(a, i.start), e = positionAt(a, i.end);
    return {
      file, message: i.message, severity: i.severity, code: i.code, start: i.start, end: i.end,
      line: s.line + 1, column: s.character + 1, endLine: e.line + 1, endColumn: e.character + 1,
    };
  });
}
