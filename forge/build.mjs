import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

await build({
  entryPoints: [fileURLToPath(new URL('../src/qa/forge-producer.ts', import.meta.url))],
  outfile: fileURLToPath(new URL('./src/dist/producer.cjs', import.meta.url)),
  bundle: true, platform: 'node', format: 'cjs', target: 'node24',
});
