// Type tests (never executed): a TypeScript consumer of @krasl/krasl/types. Checked by `npm run typecheck`.
import {
  analyze, inferFor, checkSource, typeIssues, show, assignable, relation, union, list, STR, INT, NIL,
  setInferHost, callableParams, BUILTIN_TYPE_NAMES, resolveType,
} from '@krasl/krasl/types';
import type { Analysis, Sym, Type, TypeDiagnostic, CheckMode, MemberInfo, InferHost } from '@krasl/krasl/types';
import { checkFile, createNodeHost } from '@krasl/krasl/types/node';
import type { NodeHost } from '@krasl/krasl/types/node';

const a: Analysis = analyze('let n: int = 1');
const sym: Sym | undefined = a.symbols.find((s) => s.kind === 'constant');
const inf = inferFor(a);
const t: Type = sym ? inf.typeOfSym(sym) : NIL;
const label: string = show(union(t, list(STR)));
const ok: boolean = assignable(INT, t, inf, { strict: true });
const why: string | null = relation(STR, INT);
const members: MemberInfo[] = inf.members(t);
const mode: CheckMode = 'strict';
const diags: TypeDiagnostic[] = checkSource('let x: str = 1', { file: 'x.krasl', mode });
const line: number = diags[0].line;
const issues = typeIssues(a, 'basic').map((i) => i.severity);
const host: NodeHost = createNodeHost();
const hostAsInfer: InferHost = host;
setInferHost(hostAsInfer);
const fileDiags: TypeDiagnostic[] = checkFile('main.krasl', { mode: 'basic', host });
const sig = callableParams(t)?.label;
const names: string[] = BUILTIN_TYPE_NAMES;
const typeSym: Sym | undefined = resolveType(a, 'int', 0);

// @ts-expect-error unknown mode
checkSource('x', { mode: 'loose' });

void [label, ok, why, members, line, issues, fileDiags, sig, names, typeSym];
