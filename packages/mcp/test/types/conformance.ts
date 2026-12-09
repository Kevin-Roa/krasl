// Verify the public declarations emitted from the server entry point match the implementation types.
import type * as api from '@krasl/mcp';
import * as config from '../../src/config.js';
import * as content from '../../src/content.js';
import * as diagnostics from '../../src/diagnostics.js';
import * as runner from '../../src/runner.js';
import * as environment from '../../src/environment.js';
import * as primer from '../../src/primer.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const ok = <T extends true>(): T => true as T;

export const resolveConfig: typeof api.resolveConfig = config.resolveConfig;
export const checkSource: typeof api.checkSource = diagnostics.checkSource;
export const compileSource: typeof api.compileSource = diagnostics.compileSource;
export const runKrasl: typeof api.runKrasl = runner.runKrasl;
export const findKraslBin: typeof api.findKraslBin = runner.findKraslBin;
export const environmentReport: typeof api.environmentReport = environment.environmentReport;
export const PRIMER: typeof api.PRIMER = primer.PRIMER;
type PublicStore = Pick<api.ContentStore, keyof api.ContentStore>;
export const store: PublicStore = new content.ContentStore({ docsDir: 'docs' });
export const Store: new (...args: ConstructorParameters<typeof api.ContentStore>) => PublicStore = content.ContentStore;

// the option / result shapes are the same both ways
ok<Equal<api.KraslMcpOptions, config.KraslMcpOptions>>();
ok<Equal<api.ResolvedConfig, config.ResolvedConfig>>();
ok<Equal<api.Diagnostic, diagnostics.Diagnostic>>();
ok<Equal<api.CheckResult, diagnostics.CheckResult>>();
ok<Equal<api.CompileOptions, diagnostics.CompileOptions>>();
ok<Equal<api.CompileResult, diagnostics.CompileResult>>();
ok<Equal<api.RunRequest, runner.RunRequest>>();
ok<Equal<api.RunResult, runner.RunResult>>();
