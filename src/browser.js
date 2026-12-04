// Krasl for the browser: compile and run Krasl source directly in a web page.
//
//   <script type="module" src="krasl.browser.js"></script>
//   <script type="text/krasl">
//     let xs = [1, 2, 3]
//     py> import numpy as np
//     print(py> np.mean(xs))
//   </script>
//
// or programmatically:  import { run } from './krasl.browser.js'; await run(source)
import { compile, parse } from './compiler/index.js';
import * as runtime from './runtime/browser.js';

globalThis.__krasl_runtime = runtime;

export { compile, parse, runtime };
export const { configure, setOutput, ready } = runtime;

const compiled = new Map(); // url -> blob url

function collectKraslImports(ast) {
  const out = [];
  for (const s of ast.body) {
    const u = s.type === 'Use' ? s : null;
    if (u && u.lang === 'krasl') out.push(u.spec);
  }
  return out;
}

function normalizeKraslSpec(spec) {
  let s = spec;
  if (!/\.[a-z]+$/i.test(s)) s += '.krasl';
  if (!/^(\.|\/|[a-z]+:)/i.test(s)) s = './' + s;
  return s;
}

/** Compile Krasl source (and, recursively, the .krasl modules it uses) to a JS module URL. */
export async function compileToUrl(src, url = (typeof location !== 'undefined' ? location.href : 'file:///main.krasl')) {
  const ast = parse(src, url);
  const deps = new Map();
  for (const spec of collectKraslImports(ast)) {
    const norm = normalizeKraslSpec(spec);
    const depUrl = new URL(norm, url).href;
    deps.set(norm, await loadUrl(depUrl));
  }
  const { code } = compile(src, {
    file: url,
    moduleUrl: url,
    runtimeGlobal: true,
    asyncLangs: ['r'],
    sourceMap: 'inline',
    sourceUrl: url,
    resolveImport: (spec, lang) => {
      if (lang === 'krasl') return deps.get(spec) || spec;
      if (/^(\.{0,2}\/|https?:|blob:|data:)/.test(spec)) return new URL(spec, url).href;
      return runtime.config.esmCdn + spec.replace(/^node:/, '');
    },
  });
  return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
}

async function loadUrl(url) {
  if (compiled.has(url)) return compiled.get(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`krasl: cannot load ${url} (HTTP ${res.status})`);
  const blobUrl = await compileToUrl(await res.text(), url);
  compiled.set(url, blobUrl);
  return blobUrl;
}

/** Run Krasl source. Resolves to the module namespace (its exports). */
export async function run(src, url) {
  const u = await compileToUrl(src, url);
  return import(/* @vite-ignore */ u);
}

/** Fetch and run a .krasl file. */
export async function runUrl(url) {
  const abs = new URL(url, typeof location !== 'undefined' ? location.href : undefined).href;
  return import(/* @vite-ignore */ await loadUrl(abs));
}

// Auto-run <script type="text/krasl"> tags (in document order)
if (typeof document !== 'undefined') {
  const start = async () => {
    for (const el of document.querySelectorAll('script[type="text/krasl"]')) {
      try {
        if (el.src) await runUrl(el.src);
        else await run(el.textContent, location.href);
      } catch (e) {
        console.error(e);
        runtime.writeOut(`${e.name || 'Error'}: ${e.message}\n`, 2);
      }
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}
