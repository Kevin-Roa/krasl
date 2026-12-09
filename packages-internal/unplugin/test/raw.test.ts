// `?krasl-raw` ids (foreign files embedded by `use lua "./x.lua"`) must only resolve / load for files
// that a .krasl module's transform actually embedded; otherwise a dev server reads arbitrary files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unpluginFactory } from '../src/index.js';

const here = fileURLToPath(new URL('../../test/', import.meta.url));
const bundle = join(here, 'bundle');
const mainFile = join(bundle, 'main.krasl');
const fwd = (p: string) => p.replace(/\\/g, '/');
const secret = fwd(join(here, '..', 'README.md')); // any file the attacker would like to read
const lua = fwd(join(bundle, 'lib', 'score.lua'));

test('raw ids not produced by a .krasl transform are refused (plugin hooks)', async () => {
  const p = unpluginFactory({ target: 'node' }, { framework: 'rollup' });
  // before any transform: nothing resolves or loads, not even a legitimate embed
  assert.equal(p.resolveId(secret + '?krasl-raw', mainFile), null);
  assert.equal(p.resolveId(lua + '?krasl-raw', mainFile), null);
  await assert.rejects(() => p.load.call({}, secret + '?krasl-raw'), /refusing to load/);

  const { code, map } = await p.transform.call({}, readFileSync(mainFile, 'utf8'), mainFile);
  assert.ok(code.includes(lua + '?krasl-raw'), 'the transform embeds the Lua file');
  assert.deepEqual(map?.sources, ['main.krasl'], 'source maps carry no absolute paths');

  // the embedded file now works, from its .krasl importer only (also with a root-relative importer, as Farm reports)
  assert.equal(p.resolveId(lua + '?krasl-raw', mainFile), lua + '?krasl-raw');
  assert.equal(p.resolveId('./lib/score.lua?krasl-raw', mainFile), lua + '?krasl-raw');
  assert.equal(p.resolveId(lua + '?krasl-raw', join(bundle, 'evil.js')), null);
  assert.equal(p.resolveId(lua + '?krasl-raw', undefined), null);
  const loaded = await p.load.call({}, lua + '?krasl-raw');
  assert.equal(loaded.code, `export default ${JSON.stringify(readFileSync(lua, 'utf8'))};`);
  // anything else stays refused
  assert.equal(p.resolveId(secret + '?krasl-raw', mainFile), null);
  assert.equal(p.resolveId('../../README.md?krasl-raw', mainFile), null);
  await assert.rejects(() => p.load.call({}, secret + '?krasl-raw'), /refusing to load/);
  await assert.rejects(() => p.load.call({}, fwd(join(bundle, 'util.krasl')) + '?krasl-raw'), /refusing to load/);
});

test('vite dev server does not serve arbitrary files as ?krasl-raw', { timeout: 60000 }, async () => {
  const { createServer } = await import('vite');
  const { default: krasl } = await import('@krasl/plugin-vite');
  const server = await createServer({
    configFile: false, root: bundle, logLevel: 'silent', plugins: [krasl({ target: 'node' })],
    server: { middlewareMode: true, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const env = server.environments.client;
    await assert.rejects(() => env.transformRequest(`/@fs/${secret}?krasl-raw`), /refusing to load/);
    const main = await env.transformRequest('/main.krasl');
    assert.ok(main?.map && 'sources' in main.map);
    const rawUrl = (main.code.match(/"([^"]*score\.lua\?[^"]*krasl-raw)"/) || [])[1];
    assert.ok(rawUrl, 'main.krasl embeds score.lua');
    assert.ok(!JSON.stringify(main.map.sources).includes(fwd(bundle)), `no absolute source paths: ${JSON.stringify(main.map.sources)}`);
    const raw = await env.transformRequest(rawUrl);
    assert.ok(raw);
    assert.ok(raw.code.includes('export default'), 'the embedded Lua file is served');
    await assert.rejects(() => env.transformRequest(`/@fs/${secret}?krasl-raw`), /refusing to load/);
    await assert.rejects(() => env.transformRequest(`/@fs/${secret}?import&krasl-raw`));
  } finally {
    await server.close();
  }
});
