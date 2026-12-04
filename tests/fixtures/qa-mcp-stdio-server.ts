import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { BrowserController } from '../../src/browser/controller.js';
import { Store } from '../../src/memory/store.js';
import { serve } from '../../src/mcp/server.js';
import { qaFixtureConfig, qaFixtureOverrides } from './qa-mcp.js';

const root = process.argv[2];
if (!root) throw new Error('Fixture project root is required.');
await mkdir(path.join(root, '.umb'), { recursive: true });
const config = qaFixtureConfig(root, 'qa21-stdio', 9123, 9124, 'UMB_QA21_STDIO_UNUSED_TOKEN');
const store = new Store(config.memory.database, config.project.id, 'staging');
const browser = new BrowserController(config, root);
const stop = await serve(config, store, browser, {
  stdio: true,
  projectRoot: root,
  knowledgeRoot: config.knowledge.path,
  qaRuntimeOverrides: qaFixtureOverrides(),
});
// The real CLI owns a started browser for the lifetime of stdio. Keep this
// isolated provider fixture alive the same way without launching a browser.
const keepAlive = setInterval(() => undefined, 60_000);
process.once('SIGTERM', () => {
  clearInterval(keepAlive);
  void stop().finally(async () => {
    await browser.close();
    store.close();
  });
});
