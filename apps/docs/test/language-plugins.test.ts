import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, normalizePath } from 'vite';
import type { FullReloadPayload, HotPayload } from 'vite';
import type { DocPage, PlaygroundExample } from '../src/types.js';
import type { loadPlaygroundCompiler } from '../src/lib/playground-compiler.js';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('first playground run uses pre-optimized dependencies without a Vite reload', async (t) => {
  const tempRoot = await realpath(tmpdir());
  const cacheDir = await mkdtemp(join(tempRoot, 'krasl-docs-vite-'));
  assert.equal(dirname(cacheDir), tempRoot);
  const vite = await createServer({
    root,
    cacheDir,
    optimizeDeps: { entries: ['src/components/Icons.krasl'] },
    server: { middlewareMode: true, ws: false, watch: null },
    logLevel: 'error',
  });
  t.after(async () => {
    try { await vite.close(); }
    finally { await rm(cacheDir, { recursive: true, force: true }); }
  });

  const { hot, depsOptimizer } = vite.environments.client;
  assert.ok(depsOptimizer);
  const reloads: FullReloadPayload[] = [];
  const send = hot.send.bind(hot);
  hot.send = (event: HotPayload | string, data?: unknown) => {
    if (typeof event === 'string') return send(event, data);
    if (event.type === 'full-reload') reloads.push(event);
    return send(event);
  };

  const entry = await vite.transformRequest('/src/components/Icons.krasl');
  assert.ok(entry);
  const react = entry.code.match(/"([^"]+\/deps\/react\.js\?[^"]+)"/)?.[1];
  assert.ok(react);
  await vite.transformRequest(react);
  const { optimized: before, browserHash } = depsOptimizer.metadata;

  const byPackage = new Map(Object.entries(before).map(([key, value]) => [key.split(' > ').at(-1), value]));
  const firstUse = {
    sucrase: 'packages/lang-jsx/dist/transform.js',
    wasmoon: 'packages/krasl/dist/node/src/runtime/lua.js',
    'css-tree': 'packages/lang-css/dist/index.js',
    parse5: 'packages/lang-html/dist/index.js',
    'jsonc-parser': 'packages/lang-json/dist/index.js',
    'markdown-it': 'packages/lang-md/dist/index.js',
    saxes: 'packages/lang-svg/dist/index.js',
    'smol-toml': 'packages/lang-toml/dist/index.js',
    yaml: 'packages/lang-yaml/dist/index.js',
  };
  for (const [dependency, file] of Object.entries(firstUse)) {
    const optimized = byPackage.get(dependency);
    assert.ok(optimized, `${dependency} should be optimized before the first run`);
    const url = fileURLToPath(new URL(`../../../../${file}`, import.meta.url));
    const result = await vite.transformRequest('/@fs/' + normalizePath(url));
    assert.ok(result);
    assert.ok(result.code.includes(normalizePath(optimized.file)), file);
  }

  assert.equal(depsOptimizer.metadata.browserHash, browserHash);
  assert.deepEqual(reloads, []);
});

test('docs navigation and playground share the language plugin configuration', async (t) => {
  const vite = await createServer({
    root,
    server: { middlewareMode: true, hmr: false },
    logLevel: 'error',
  });
  t.after(() => vite.close());

  const { PAGES } = await vite.ssrLoadModule('/src/lib/docs_pages.krasl') as { PAGES: DocPage[] };
  assert.equal(PAGES[0].slug, 'getting-started');
  assert.equal(PAGES.find(page => page.slug === 'language')?.title, 'Language reference');
  assert.equal(PAGES.find(page => page.slug === 'language-plugins')?.group, 'Plugins');
  assert.match(PAGES.find(page => page.slug === 'language-plugins')?.source ?? '', /^# Language plugins\b/);
  const pluginPages = ['plugin-json', 'plugin-yaml', 'plugin-toml', 'plugin-css', 'plugin-scss', 'plugin-html', 'plugin-svg', 'plugin-markdown', 'plugin-mdx', 'plugin-jsx', 'plugin-tsx'];
  for (const slug of pluginPages) {
    const page = PAGES.find(item => item.slug === slug);
    assert.equal(page?.group, 'Plugins', slug);
    assert.match(page?.source ?? '', /^# /);
  }
  assert.ok(PAGES.every(page => page.source.startsWith('# ')));

  const { EXAMPLES } = await vite.ssrLoadModule('/src/lib/playground_examples.krasl') as { EXAMPLES: PlaygroundExample[] };
  const { loadPlaygroundCompiler: loadCompiler } = await vite.ssrLoadModule('/src/lib/playground-compiler.ts') as { loadPlaygroundCompiler: typeof loadPlaygroundCompiler };
  const [compiler, concurrent] = await Promise.all([loadCompiler(), loadCompiler()]);
  assert.equal(concurrent, compiler);
  let output = '';
  compiler.setOutput(text => { output += text; });
  t.after(() => compiler.setOutput(null));

  const expected = {
    'JSON, YAML, and TOML': ['Krasl handbook', 'Ada can publish: true'],
    'Markdown, CSS, HTML, and SVG': ['<h2>Welcome</h2>', 'rebeccapurple', '<span class="badge">Draft</span>', '<circle'],
  };
  for (const [name, fragments] of Object.entries(expected)) {
    const example = EXAMPLES.find(item => item.name === name);
    assert.ok(example, name);
    output = '';
    const url = await compiler.compileToUrl(example.code, 'https://example.test/playground.krasl');
    try {
      const code = await (await fetch(url)).text();
      await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
    } finally {
      URL.revokeObjectURL(url);
    }
    for (const fragment of fragments) assert.ok(output.includes(fragment), output);
  }

  for (const tag of ['scss', 'mdx']) {
    const source = `let result = ${tag}"""\ncontent\n"""`;
    await assert.rejects(compiler.compileToUrl(source), /requires the Node compiler or a bundler/);
  }
});
