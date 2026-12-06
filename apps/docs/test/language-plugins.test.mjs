import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer, normalizePath } from 'vite';

test('first playground run uses pre-optimized dependencies without a Vite reload', async (t) => {
  const tempRoot = await realpath(tmpdir());
  const cacheDir = await mkdtemp(join(tempRoot, 'krasl-docs-vite-'));
  assert.equal(dirname(cacheDir), tempRoot);
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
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
  const reloads = [];
  const send = hot.send.bind(hot);
  hot.send = (...args) => {
    if (args[0]?.type === 'full-reload') reloads.push(args[0]);
    return send(...args);
  };

  const entry = await vite.transformRequest('/src/components/Icons.krasl');
  const react = entry.code.match(/"([^"]+\/deps\/react\.js\?[^"]+)"/)?.[1];
  assert.ok(react);
  await vite.transformRequest(react);
  const { optimized: before, browserHash } = depsOptimizer.metadata;

  const byPackage = new Map(Object.entries(before).map(([key, value]) => [key.split(' > ').at(-1), value]));
  const firstUse = {
    sucrase: 'packages/lang-jsx/src/transform.js',
    wasmoon: 'packages/krasl/src/runtime/lua.js',
    'css-tree': 'packages/lang-css/src/index.js',
    parse5: 'packages/lang-html/src/index.js',
    'jsonc-parser': 'packages/lang-json/src/index.js',
    'markdown-it': 'packages/lang-md/src/index.js',
    saxes: 'packages/lang-svg/src/index.js',
    'smol-toml': 'packages/lang-toml/src/index.js',
    yaml: 'packages/lang-yaml/src/index.js',
  };
  for (const [dependency, file] of Object.entries(firstUse)) {
    const optimized = byPackage.get(dependency);
    assert.ok(optimized, `${dependency} should be optimized before the first run`);
    const url = fileURLToPath(new URL(`../../../${file}`, import.meta.url));
    const result = await vite.transformRequest('/@fs/' + normalizePath(url));
    assert.ok(result.code.includes(normalizePath(optimized.file)), file);
  }

  assert.equal(depsOptimizer.metadata.browserHash, browserHash);
  assert.deepEqual(reloads, []);
});

test('docs navigation and playground share the language plugin configuration', async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { middlewareMode: true, hmr: false },
    logLevel: 'error',
  });
  t.after(() => vite.close());

  const { PAGES } = await vite.ssrLoadModule('/src/lib/docs_pages.krasl');
  assert.equal(PAGES[0].slug, 'getting-started');
  assert.equal(PAGES.find(page => page.slug === 'language')?.title, 'Language reference');
  assert.match(PAGES.find(page => page.slug === 'language-plugins')?.source ?? '', /^# Language plugins\b/);
  assert.ok(PAGES.every(page => page.source.startsWith('# ')));

  const { EXAMPLES } = await vite.ssrLoadModule('/src/lib/playground_examples.krasl');
  const { loadPlaygroundCompiler } = await vite.ssrLoadModule('/src/lib/playground-compiler.ts');
  const [compiler, concurrent] = await Promise.all([loadPlaygroundCompiler(), loadPlaygroundCompiler()]);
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
