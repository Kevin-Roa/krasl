// Type tests (never executed): the public plugin packages as a TypeScript user sees them (built dist/ types).
import vite from '@krasl/plugin-vite';
import rollup from '@krasl/plugin-rollup';
import rolldown from '@krasl/plugin-rolldown';
import webpack from '@krasl/plugin-webpack';
import rspack from '@krasl/plugin-rspack';
import rsbuild from '@krasl/plugin-rsbuild';
import esbuild from '@krasl/plugin-esbuild';
import farm from '@krasl/plugin-farm';
import type { Options, FilterPattern, LanguagesConfig } from '@krasl/plugin-vite';

const include: FilterPattern = [/\.krasl$/, 'src/', (id: string) => id.endsWith('.kr')];
const languages: LanguagesConfig = { r: false, python: { load: 'eager', packages: ['numpy'] }, lua: { wasmUrl: '/glue.wasm' } };
const options: Options = {
  include,
  exclude: /node_modules/,
  target: 'auto',
  jsxImportSource: 'preact',
  sourceMap: true,
  config: false,
  languages,
  npmCdn: 'https://esm.sh/',
};

export const plugins = [
  vite(), vite(options), rollup(options), rolldown({ target: 'node' }), webpack({ runtime: '@krasl/krasl/runtime' }),
  rspack(options), rsbuild({ config: './krasl.config.json' }), esbuild(options), farm({ languages: { typescript: { transform: 'none' } } }),
];

// @ts-expect-error target must be 'auto' | 'browser' | 'node'
vite({ target: 'deno' });
// @ts-expect-error unknown language
rollup({ languages: { cobol: true } });
// @ts-expect-error transform must be 'sucrase' | 'none' | false | a function
esbuild({ languages: { typescript: { transform: 'babel' } } });
