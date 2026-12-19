import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { loadConfig, loadInstanceManifest, safePath, type Config } from '../config/config.js';
import { browserTypeFor } from '../browser/engine.js';
import { BrowserController } from '../browser/controller.js';
import { Store } from '../memory/store.js';
import { createProjectLearningWriter } from '../memory/runtime.js';
import { reconcile } from '../knowledge/reconcile.js';
import { isDeferredKnowledgeLoad } from '../knowledge/recovery.js';
import { StudioDraftManager, StudioRecoveryRestartError } from '../studio/drafts.js';
import { acquireProjectLock } from '../security/project-lock.js';
import { serve, type ServeProject } from '../mcp/server.js';
import { startPlaywrightEndpoint } from '../playwright/endpoint.js';
import { publishDesktopBridge } from './bridge.js';

const require = createRequire(import.meta.url);
const notify = (event: string, data: unknown) => process.send?.({ event, data });
type Resource = {
  lock?: Awaited<ReturnType<typeof acquireProjectLock>>;
  store?: Store;
  browser?: BrowserController;
  writer?: Awaited<ReturnType<typeof createProjectLearningWriter>>;
};
let resources: Resource[] = [];
let stopServer: (() => Promise<void>) | undefined;
let bridges: Array<() => Promise<void>> = [];
let endpoint: Awaited<ReturnType<typeof startPlaywrightEndpoint>> | undefined;
let projects: ServeProject[] = [];
let sessionCount = 0;
const approvals = new Map<string, (approved: boolean) => void>();

function requestApproval(prompt: string): Promise<boolean> {
  const approvalId = randomBytes(16).toString('hex');
  return new Promise(resolve => {
    const timer = setTimeout(() => decide(false), 5 * 60 * 1000);
    const decide = (approved: boolean) => { clearTimeout(timer); approvals.delete(approvalId); resolve(approved); };
    approvals.set(approvalId, decide);
    if (!process.send) decide(false);
    else process.send({ event: 'approval', data: { approvalId, prompt } }, error => { if (error) decide(false); });
  });
}

async function stop() {
  for (const decide of approvals.values()) decide(false);
  const errors: unknown[] = [];
  const run = async (fn: () => unknown) => { try { await fn(); } catch (error) { errors.push(error); } };
  if (endpoint) { const current = endpoint; endpoint = undefined; await run(() => current.close()); }
  for (const close of bridges.splice(0)) await run(close);
  if (stopServer) { const current = stopServer; stopServer = undefined; await run(current); }
  for (const resource of resources.splice(0).reverse()) {
    await run(() => resource.writer?.close());
    await run(() => resource.browser?.close());
    await run(() => resource.store?.close());
    await run(() => resource.lock?.release());
  }
  projects = []; sessionCount = 0;
  if (errors.length) throw Error('Some project resources could not be closed cleanly.');
}

async function playwrightCommand(args: string[], privileged = false) {
  const cli = path.join(path.dirname(require.resolve('playwright/package.json')), 'cli.js');
  if (privileged && process.platform !== 'linux') throw Error('System dependency installation is available on Linux only.');
  const executable = privileged ? 'pkexec' : process.execPath;
  const command = privileged ? [process.execPath, cli, ...args] : [cli, ...args];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, command, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const progress = (chunk: Buffer) => notify('progress', chunk.toString('utf8').slice(-2000));
    child.stdout.on('data', progress); child.stderr.on('data', progress);
    child.once('error', error => reject(Error(`Could not start Playwright setup: ${error.message}`)));
    child.once('exit', code => code === 0 ? resolve() : reject(Error(`Playwright setup exited with code ${code ?? 'unknown'}.`)));
  });
}

async function ensureBrowser(config: Config) {
  const engine = config.browser.engine ?? 'chromium';
  notify('browser', engine);
  try { await access(browserTypeFor(engine).executablePath()); }
  catch {
    notify('progress', `Downloading ${engine} for Playwright…`);
    await playwrightCommand(['install', engine]);
  }
}

async function start(input: { configPath: string; instance: boolean; fallbackToken: string; watch: boolean }) {
  await stop();
  try {
    const loaded = input.instance ? await loadInstanceManifest(input.configPath) : undefined;
    const single = loaded ? undefined : await loadConfig(input.configPath);
    const entries = loaded ? loaded.projects : [{ ...single!, configPath: path.resolve(input.configPath) }];
    const server = structuredClone(loaded?.manifest.server ?? single!.config.server);
    if (!['127.0.0.1', 'localhost', '::1'].includes(server.host)) throw Error('Desktop MCP must bind to loopback.');
    const configuredToken = server.auth.mode === 'token' ? process.env[server.auth.token_env] : undefined;
    const token = configuredToken || input.fallbackToken || randomBytes(32).toString('hex');
    if (!configuredToken) { server.auth = { mode: 'token', token_env: 'UMB_DESKTOP_MCP_TOKEN' }; process.env.UMB_DESKTOP_MCP_TOKEN = token; }
    for (const entry of entries) await ensureBrowser(entry.config);
    const deferredKnowledge = new Set<string>();
    for (const entry of entries) {
      const config = { ...entry.config, server };
      const resource: Resource = {}; resources.push(resource);
      resource.lock = await acquireProjectLock(entry.root, config.project.id, config.memory.database);
      const knowledgeRoot = await safePath(entry.root, config.knowledge.path);
      if (await new StudioDraftManager({ projectRoot: entry.root, configPath: entry.configPath, knowledgeRoot }).recoverBeforeStartup()) throw new StudioRecoveryRestartError();
      const db = await safePath(entry.root, config.memory.database);
      await mkdir(path.dirname(db), { recursive: true });
      resource.store = await Store.open(db, config.project.id, config.memory.environment ?? 'legacy');
      resource.writer = await createProjectLearningWriter(resource.store, config, entry.root);
      if (config.memory.persistent_learning_writes) {
        try { await reconcile(knowledgeRoot, resource.store, resource.writer); }
        catch (error) { if (!isDeferredKnowledgeLoad(error)) throw error; deferredKnowledge.add(config.project.id); }
      }
      projects.push({ config, store: resource.store, projectRoot: entry.root, configPath: entry.configPath, knowledgeRoot, learningWriter: resource.writer, createBrowser: () => new BrowserController(config, entry.root) });
    }
    const first = projects[0]; if (!first) throw Error('The instance has no projects.');
    let applicationReady = false;
    let browser: BrowserController;
    if (loaded) {
      for (const project of projects) { const probe = project.createBrowser(); try { await probe.start(); } finally { await probe.close(); } }
      browser = first.createBrowser();
    } else {
      browser = new BrowserController(first.config, first.projectRoot); resources[0]!.browser = browser;
      await browser.start();
      try { await browser.navigate(first.config.project.base_url, 'domcontentloaded', 2500); applicationReady = true; } catch { /* The target app can start later. */ }
    }
    const operatorCode = randomBytes(32).toString('base64url');
    stopServer = await serve(first.config, first.store, browser, {
      ...(loaded ? { projects, instanceManifestPath: path.resolve(input.configPath), instanceProjectPaths: loaded.manifest.projects, maxBrowserContexts: loaded.manifest.max_browser_contexts } : {}),
      applicationReady, projectRoot: first.projectRoot, configPath: first.configPath, knowledgeRoot: first.knowledgeRoot,
      learningWriter: first.learningWriter, deferredKnowledge, watchKnowledge: input.watch,
      studioOperatorCode: operatorCode, quietStudio: true,
      onSessionCountChange: count => { sessionCount = count; notify('sessions', count); },
      // Desktop actions need an explicit operator decision in the window.
      approver: requestApproval,
    });
    const host = server.host === '::1' ? '[::1]' : server.host;
    const origin = `http://${host}:${server.port}`;
    for (const project of projects) bridges.push(await publishDesktopBridge(project.projectRoot, project.configPath!, new URL(`${origin}/mcp`), token));
    return { origin, operatorCode, token, projects: projects.map(p => ({ id: p.config.project.id, name: p.config.project.name, configPath: p.configPath })) };
  } catch (error) { await stop().catch(() => {}); throw error; }
}

async function dispatch(method: string, data: any): Promise<unknown> {
  switch (method) {
    case 'start': return start(data);
    case 'stop': await stop(); return {};
    case 'status': return { sessions: sessionCount, projects: projects.map(p => p.config.project.id) };
    case 'install-deps': await playwrightCommand(['install-deps', data.engine === 'firefox' || data.engine === 'webkit' ? data.engine : 'chromium'], true); return {};
    case 'endpoint-start': {
      if (!projects.length) throw Error('Open a project first.');
      if (endpoint) throw Error('A Playwright endpoint is already running.');
      const project = projects.find(p => p.config.project.id === data.projectId) ?? (projects.length === 1 ? projects[0] : undefined);
      if (!project) throw Error('Select a project first.');
      if (data.tokenEnv !== undefined && (typeof data.tokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(data.tokenEnv))) throw Error('Invalid token environment variable name.');
      const token = data.tokenEnv ? process.env[data.tokenEnv] : randomBytes(32).toString('hex');
      if (!token) throw Error('The endpoint token environment variable is not set.');
      endpoint = await startPlaywrightEndpoint(token, project.config.browser.engine);
      return { endpoint: endpoint.endpoint, token };
    }
    case 'endpoint-stop': if (endpoint) { await endpoint.close(); endpoint = undefined; } return {};
    default: throw Error('Unknown desktop host operation.');
  }
}

let queue = Promise.resolve();
process.on('message', (message: any) => {
  if (message?.type === 'approval' && typeof message.approvalId === 'string') {
    approvals.get(message.approvalId)?.(message.approved === true);
    return;
  }
  if (!message || !Number.isSafeInteger(message.id) || typeof message.method !== 'string') return;
  queue = queue.then(async () => {
    try { process.send?.({ id: message.id, result: await dispatch(message.method, message.data ?? {}) }); }
    catch (error) { process.send?.({ id: message.id, error: error instanceof Error ? error.message : 'Desktop operation failed.' }); }
  });
});
const terminate = () => { void queue.then(stop).catch(() => {}).finally(() => process.exit()); };
process.on('disconnect', terminate);
process.on('SIGTERM', terminate);
process.on('SIGINT', terminate);
