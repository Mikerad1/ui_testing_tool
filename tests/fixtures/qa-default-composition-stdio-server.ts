import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { Store } from '../../src/memory/store.js';
import { BrowserController } from '../../src/browser/controller.js';
import { serve } from '../../src/mcp/server.js';
import { qaFixtureConfig, QA_ENVIRONMENT } from './qa-mcp.js';
import { qaCompositionProviderFetch } from './qa-composition-provider.js';

const root = process.argv[2];
const appPort = Number(process.argv[3]);
if (!root || !Number.isInteger(appPort) || appPort < 1 || appPort > 65_535) throw new Error('Fixture root and loopback application port are required.');

const projectId = 'qa-composition-stdio';
const config = qaFixtureConfig(root, projectId, appPort, 7317, 'QA_STDIO_UNUSED_TOKEN');
await mkdir(path.join(root, '.umb'), { recursive: true });
const store = new Store(config.memory.database, projectId, QA_ENVIRONMENT);
const browser = new BrowserController(config, root);
const state = { issueReads: [] as string[], adoReads: [] as string[], writes: 0, generationCalls: 0, xrayCalls: [] as string[] };
const environment = {
  ...process.env,
  JIRA_EMAIL: 'qa-fixture@example.test',
  QA_FIXTURE_JIRA_TOKEN: 'fixture-jira-token',
  QA_FIXTURE_ADO_TOKEN: 'fixture-ado-token',
};
let stopServer: (() => Promise<void>) | undefined;
let stopped = false;

async function stop(): Promise<void> {
  if (stopped) return;
  stopped = true;
  await stopServer?.();
  await browser.close();
  store.close();
}

try {
  await browser.start();
  stopServer = await serve(config, store, browser, {
    stdio: true,
    applicationReady: true,
    projectRoot: root,
    knowledgeRoot: config.knowledge.path,
    qaRuntimeOverrides: { fetch: qaCompositionProviderFetch(state), environment },
  });
} catch (error) {
  await browser.close().catch(() => undefined);
  store.close();
  throw error;
}

const keepAlive = setInterval(() => undefined, 60_000);
process.stdin.once('end', () => {
  clearInterval(keepAlive);
  void stop().catch(error => { console.error(`Fixture shutdown failed: ${(error as Error).message}`); process.exitCode = 1; });
});
