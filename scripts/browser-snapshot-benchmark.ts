import { createServer } from 'node:http';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import type { Config } from '../src/config/config.js';
import { BrowserController } from '../src/browser/controller.js';
import { conservativeContextPackTokenCounter } from '../src/qa/context-pack-builder.js';

const fixture = createServer((_request, response) => {
  const rows = Array.from({ length: 40 }, (_, index) => `<tr><td>Customer ${index + 1}</td><td>customer${index + 1}@example.test</td><td><button>Edit</button><button>Delete</button></td></tr>`).join('');
  response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Create Customer</title><main><h1>Create customer</h1><form id="customer"><label for="email">Email</label><input id="email" type="email" required placeholder="name@example.test"><label for="password">Password</label><input id="password" type="password" value="benchmark-password"><button id="create">Create</button></form><p role="status" id="result"></p><table><caption>Customers</caption><thead><tr><th>Name</th><th>Email</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table><script>document.querySelector('#customer').addEventListener('submit',event=>{event.preventDefault();document.querySelector('#result').textContent='Customer created: '+document.querySelector('#email').value})</script></main>`);
});

async function main() {
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const port = (fixture.address() as { port: number }).port;
  const config = { version: 1, project: { id: 'snapshot-benchmark', name: 'Snapshot benchmark', base_url: `http://127.0.0.1:${port}` }, browser: { headless: true, viewport: { width: 1280, height: 900 }, allowed_origins: [] }, memory: { database: ':memory:' }, knowledge: { path: './umb-knowledge' } } as unknown as Config;
  const browser = new BrowserController(config);
  try {
    await browser.start();
    await browser.navigate(config.project.base_url);
    const samples: Record<string, { bytes: number; estimatedTokens: number; durationMs: number; elementCount: number }> = {};
    for (const mode of ['raw', 'compact', 'detailed'] as const) {
      const start = performance.now();
      const snapshot = await browser.snapshot({ mode, max_elements: 250 });
      const durationMs = performance.now() - start;
      const serialized = JSON.stringify(snapshot);
      samples[mode] = { bytes: Buffer.byteLength(serialized, 'utf8'), estimatedTokens: conservativeContextPackTokenCounter.measure(serialized).tokens, durationMs: Number(durationMs.toFixed(3)), elementCount: snapshot.elementCount };
    }

    // Deterministic agent simulation: one compact snapshot, then use the returned IDs to fill and submit.
    let snapshotRequests = 0;
    const agentSnapshot = await browser.snapshot({ mode: 'compact' });
    snapshotRequests++;
    const email = agentSnapshot.elements.find(element => element.label === 'Email');
    const create = agentSnapshot.elements.find(element => element.accessibleName === 'Create');
    if (!email?.umbId || !create?.umbId) throw new Error('Benchmark fixture controls were absent from compact snapshot');
    const additionalSnapshotRequests = Math.max(0, snapshotRequests - 1);
    await browser.act('fill', { by: 'ref', value: email.umbId }, 'benchmark@example.test');
    await browser.act('click', { by: 'ref', value: create.umbId });
    const taskSuccess = await browser.page.locator('#result').textContent() === 'Customer created: benchmark@example.test';
    const tokenReductionPercent = samples.raw.estimatedTokens ? Number(((samples.raw.estimatedTokens - samples.compact.estimatedTokens) * 100 / samples.raw.estimatedTokens).toFixed(2)) : 0;
    process.stdout.write(JSON.stringify({ schema_version: 1, fixture: 'synthetic-customer-form-and-40-row-table-with-80-actions', token_estimator: 'ceil(UTF-8 bytes / 4), estimate', snapshots: samples, compact_token_reduction_percent: tokenReductionPercent, simulated_agent_task: { attempted: 1, succeeded: taskSuccess ? 1 : 0, completion_rate_percent: taskSuccess ? 100 : 0, snapshot_requests: 1, additional_snapshot_requests: additionalSnapshotRequests } }, null, 2) + '\n');
    if (!taskSuccess) process.exitCode = 1;
  } finally {
    await browser.close();
    await new Promise<void>(resolve => fixture.close(() => resolve()));
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
