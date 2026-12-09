// Run with an optional path to another checkout's compiler/index.js to compare baselines.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const entry = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2])).href
  : new URL('../src/compiler/index.js', import.meta.url).href;
const median = (samples: number[]) => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
const cold = [];
for (let i = 0; i < 7; i++) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const start = performance.now(); await import(${JSON.stringify(entry)}); console.log(performance.now() - start)`,
  ], { encoding: 'utf8' });
  if (child.status !== 0) throw new Error(child.stderr);
  cold.push(Number(child.stdout));
}
console.log(`compiler import: ${median(cold).toFixed(2)} ms`);

const { compile, compileAsync }: typeof import('../src/compiler/index.js') = await import(entry);
const cases = [
  ['plain', Array.from({ length: 150 }, (_, i) => `let x${i} = ${i} + 1`).join('\n')],
  ['jsx', Array.from({ length: 50 }, (_, i) => `let x${i} = jsx> <span>demo</span>`).join('\n')],
];
for (const [name, source] of cases) {
  for (let i = 0; i < 80; i++) compile(source);
  const samples = [];
  for (let round = 0; round < 7; round++) {
    const start = performance.now();
    for (let i = 0; i < 100; i++) compile(source);
    samples.push((performance.now() - start) / 100);
  }
  console.log(`${name}: ${median(samples).toFixed(3)} ms per compile`);
}

if (!process.argv[2]) {
  const { createLanguageRegistry } = await import('../src/language.js');
  const languageRegistry = createLanguageRegistry([{
    id: 'json', apiVersion: 1,
    load: async () => { const plugin = (await import('@krasl/lang-json')).default; return plugin.transform ?? await plugin.load(); },
  }]);
  const rows = Array.from({ length: 20000 }, (_, id) => ({ id, label: `Example ${id}` }));
  const source = `let payload = json'''\n${JSON.stringify(rows)}\n'''\nlet title = jsx> <h1>Example</h1>\n`;
  const first = performance.now();
  await compileAsync(source, { languageRegistry });
  console.log(`mixed ${Buffer.byteLength(source)} bytes, first compile: ${(performance.now() - first).toFixed(2)} ms`);
  const samples = [];
  for (let i = 0; i < 15; i++) {
    const start = performance.now();
    compile(source, { languageRegistry });
    samples.push(performance.now() - start);
  }
  console.log(`mixed warm: ${median(samples).toFixed(2)} ms, process peak RSS: ${Math.round(process.resourceUsage().maxRSS / 1024)} MiB`);
}
