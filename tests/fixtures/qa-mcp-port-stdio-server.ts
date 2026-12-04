import path from 'node:path';
import { Store } from '../../src/memory/store.js';
import { serve } from '../../src/mcp/server.js';
import type { Config } from '../../src/config/config.js';
import type { BrowserController } from '../../src/browser/controller.js';
import { FakeQaMcpWorkflowPort } from './qa-mcp-workflow.js';

const root = process.argv[2];
if (!root) throw new Error('Temporary fixture root is required.');
const projectId = 'qa-stdio-project';
const config = {
  version: 1,
  project: { id: projectId, name: projectId, base_url: 'http://127.0.0.1:39999' },
  server: { host: '127.0.0.1', port: 7317, auth: { mode: 'token', token_env: 'QA_STDIO_UNUSED_TOKEN' } },
  browser: { headless: true, viewport: { width: 800, height: 600 }, allowed_origins: [] },
  memory: { database: path.join(root, 'memory.sqlite'), environment: 'staging' },
  knowledge: { path: path.join(root, 'knowledge') },
  qa: { enabled: true, limits: { max_active_runs: 4, per_run_deadline_ms: 120_000, max_result_page_size: 20, max_result_page_bytes: 64 * 1024 } },
} as unknown as Config;
const store = new Store(config.memory.database, projectId, 'staging');
const browser = { start: async () => undefined, close: async () => undefined } as unknown as BrowserController;
const provider = new FakeQaMcpWorkflowPort({ project_id: projectId, environment_id: 'staging' });
const stop = await serve(config, store, browser, { stdio: true, qaWorkflowProvider: () => provider });
const keepAlive = setInterval(() => undefined, 60_000);
process.stdin.once('end', () => { clearInterval(keepAlive); void stop().finally(() => store.close()); });
