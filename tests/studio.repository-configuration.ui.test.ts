import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { loadConfig } from '../src/config/config.js';
import { normalizeRepositoryRemoteIdentity } from '../src/config/repositories.js';
import { Store } from '../src/memory/store.js';
import { serve, type ServeProject } from '../src/mcp/server.js';

const freePort = async () => {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('repository setup, replacement, clearing and validation errors work in Studio', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-repository-ui-'));
  const remote = path.join(root, 'remote.git'), checkout = path.join(root, 'checkout'), replacement = path.join(root, 'replacement'), badCheckout = path.join(root, 'not-a-repo');
  await mkdir(checkout); await mkdir(badCheckout); execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['-C', checkout, 'init', '-b', 'trunk'], { stdio: 'ignore' });
  git(checkout, 'config', 'user.name', 'UI test'); git(checkout, 'config', 'user.email', 'ui-test@example.invalid');
  await writeFile(path.join(checkout, 'README.md'), 'fixture\n'); git(checkout, 'add', 'README.md'); git(checkout, 'commit', '-m', 'fixture');
  const remoteUrl = normalizeRepositoryRemoteIdentity(pathToFileURL(remote).href)!;
  git(checkout, 'remote', 'add', 'origin', remoteUrl); git(checkout, 'push', '-u', 'origin', 'trunk');
  execFileSync('git', ['clone', remoteUrl, replacement], { stdio: 'ignore' });

  const projects: ServeProject[] = [];
  const stores: Store[] = [];
  for (const [id, name] of [['demo', 'Demo'], ['other', 'Other']] as const) {
    const projectRoot = path.join(root, id), knowledgeRoot = path.join(projectRoot, 'knowledge'), configPath = path.join(projectRoot, 'umb.config.yaml');
    await mkdir(knowledgeRoot, { recursive: true });
    await writeFile(path.join(knowledgeRoot, 'app.yaml'), `schema_version: 1\nkind: application\nid: ${id}-app\nname: ${name} app\n`);
    await writeFile(configPath, `version: 1\nproject: {id: ${id}, name: ${name}, base_url: http://127.0.0.1:3000}\nserver: {auth: {mode: none}}\nknowledge: {path: ./knowledge}\n`);
    const config = (await loadConfig(configPath, { loadEnv: false })).config;
    const store = new Store(path.join(projectRoot, 'memory.sqlite'), id); stores.push(store);
    projects.push({ config, store, projectRoot, configPath, knowledgeRoot, createBrowser: () => ({} as any) });
  }
  const port = await freePort(), origin = `http://127.0.0.1:${port}`, operatorCode = 'repository-ui-code';
  projects[0]!.config.server.port = port;
  const studioRoot = path.resolve('dist/studio/browser');
  let stop: (() => Promise<void>) | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    stop = await serve(projects[0]!.config, stores[0]!, {} as any, { projects, studioRoot, studioOperatorCode: operatorCode, sessionWorktreeRoot: path.join(root, 'managed-worktrees') });
    browser = await chromium.launch({ headless: true, ...(process.env.UMB_CHROMIUM_PATH ? { executablePath: process.env.UMB_CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6000);
    await page.goto(`${origin}/studio/`);
    await page.getByLabel('Operator code').fill(operatorCode);
    await page.getByRole('button', { name: 'Open Studio' }).click();
    await page.getByRole('heading', { name: 'Choose a project', level: 1 }).waitFor();
    await page.locator('.project-row').filter({ hasText: 'Other' }).click();
    await page.getByRole('button', { name: 'Configure repositories' }).click();
    const setup = page.locator('umb-repository-configuration');
    await setup.getByLabel('Local checkout path').waitFor({ state: 'visible' });
    await setup.getByRole('heading', { name: 'Managed session worktrees' }).waitFor();
    await setup.getByText('No session worktrees have been created for this project.').waitFor();

    const developmentPath = setup.getByLabel('Local checkout path');
    await developmentPath.fill(badCheckout);
    await setup.getByRole('button', { name: 'Inspect repository' }).first().click();
    await setup.getByRole('alert').filter({ hasText: 'local Git repository' }).waitFor();
    assert.equal((await setup.getByRole('alert').allTextContents()).some(message => message.includes(root)), false, 'validation messages do not expose local paths');

    await developmentPath.fill(checkout);
    await setup.getByRole('button', { name: 'Inspect repository' }).first().click();
    const setupBranch = setup.locator('.repository-role').first().locator('label').filter({ hasText: 'Development base branch' }).locator('select');
    await setupBranch.waitFor({ state: 'visible' });
    await setupBranch.selectOption('trunk');
    const setupRemote = setup.locator('.repository-role').first().locator('label').filter({ hasText: 'Git remote' }).locator('select');
    assert.equal(await setupRemote.inputValue(), 'origin');
    const testQa = setup.locator('.repository-role').filter({ has: page.getByRole('heading', { name: 'Test QA repository' }) });
    await testQa.getByRole('button', { name: 'Configure repository' }).click();
    await testQa.getByLabel('Local checkout path').fill(checkout);
    await testQa.getByRole('button', { name: 'Inspect repository' }).click();
    await testQa.locator('label').filter({ hasText: 'Git remote' }).locator('select').waitFor({ state: 'visible' });
    assert.equal(await testQa.locator('label').filter({ hasText: 'Git remote' }).locator('select').inputValue(), 'origin');
    await setup.getByRole('button', { name: 'Save repository configuration' }).click();
    await setup.getByRole('status').filter({ hasText: 'validated and saved' }).waitFor();
    const screenshots = process.env.UMB_STUDIO_SCREENSHOT_DIR;
    if (screenshots) {
      await mkdir(screenshots, { recursive: true });
      await setup.screenshot({ path: path.join(screenshots, 'repository-setup.png'), fullPage: true });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'repository setup has no horizontal overflow on mobile');
    await page.setViewportSize({ width: 1440, height: 1000 });

    const savedSetup = (await loadConfig(projects[1]!.configPath!, { loadEnv: false })).config.repositories;
    assert.equal(savedSetup?.development?.path, checkout);
    assert.equal(savedSetup?.test_qa?.remote_url, remoteUrl);
    assert.equal((await loadConfig(projects[0]!.configPath!, { loadEnv: false })).config.repositories, undefined, 'repository setup stays isolated to the chosen project');

    const sessionId = '98cc21df-42e2-4f3b-b462-038b08bf3e5d';
    const created = await page.evaluate(async id => {
      const response = await fetch('/studio/api/worktrees/allocate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project_id: 'other', session_id: id, role: 'dev' }) });
      return { status: response.status, body: await response.json() as any };
    }, sessionId);
    assert.equal(created.status, 201);
    const worktreePath = created.body.worktree.worktree_path as string;
    await writeFile(path.join(worktreePath, 'uncommitted-review.txt'), 'must be disclosed before cleanup\n');
    await setup.getByRole('button', { name: 'Refresh worktrees' }).click();
    const worktreeRow = setup.locator('.worktree-row').filter({ hasText: sessionId });
    await worktreeRow.getByRole('heading', { name: 'Development session' }).waitFor();
    await worktreeRow.getByText(worktreePath, { exact: true }).waitFor();
    await worktreeRow.getByRole('button', { name: 'Review cleanup' }).click();
    await worktreeRow.getByText(/permanently remove 1 uncommitted change/).waitFor();
    await writeFile(path.join(worktreePath, 'uncommitted-review.txt'), 'changed after the first cleanup review\n');
    await worktreeRow.getByRole('button', { name: 'Remove worktree' }).click();
    await setup.getByRole('alert').filter({ hasText: 'changed after the cleanup review' }).waitFor();
    await worktreeRow.getByRole('group').waitFor({ state: 'hidden' });
    await worktreeRow.getByRole('button', { name: 'Review cleanup' }).click();
    await worktreeRow.getByText(/permanently remove 1 uncommitted change/).waitFor();
    await worktreeRow.getByRole('button', { name: 'Remove worktree' }).click();
    await setup.getByRole('status').filter({ hasText: 'The worktree was removed' }).waitFor();
    await worktreeRow.getByText('Removed', { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'managed worktree details have no horizontal overflow on mobile');
    await page.setViewportSize({ width: 1440, height: 1000 });
    if (process.env.UMB_STUDIO_SCREENSHOT_DIR) await setup.screenshot({ path: path.join(process.env.UMB_STUDIO_SCREENSHOT_DIR, 'repository-worktrees.png'), fullPage: true });

    await page.getByRole('button', { name: 'Open project' }).click();
    await page.getByRole('link', { name: 'Runtime config' }).click();
    const runtime = page.locator('umb-runtime-configuration');
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    const repositories = runtime.locator('umb-repository-configuration');
    await repositories.getByLabel('Local checkout path').first().waitFor({ state: 'visible' });
    await repositories.getByLabel('Development base branch').waitFor({ state: 'visible' });
    await repositories.getByLabel('Local checkout path').first().fill(replacement);
    await repositories.getByRole('button', { name: 'Inspect repository' }).first().click();
    const runtimeBranch = repositories.locator('.repository-role').first().locator('label').filter({ hasText: 'Development base branch' }).locator('select');
    await runtimeBranch.waitFor({ state: 'visible' });
    await runtimeBranch.selectOption('trunk');
    assert.equal(await repositories.locator('.repository-role').first().locator('label').filter({ hasText: 'Git remote' }).locator('select').inputValue(), 'origin');
    const qaRole = repositories.locator('.repository-role').filter({ has: page.getByRole('heading', { name: 'Test QA repository' }) });
    await qaRole.getByRole('button', { name: 'Clear' }).click();
    await runtime.getByRole('button', { name: 'Review diff & impact' }).click();
    await runtime.getByRole('region', { name: 'Configuration diff and apply impact' }).waitFor({ state: 'visible' });
    await runtime.getByRole('button', { name: 'Apply reviewed changes' }).click();
    await runtime.getByText('Reviewed settings were saved.', { exact: false }).waitFor();

    const savedRuntime = (await loadConfig(projects[1]!.configPath!, { loadEnv: false })).config.repositories;
    assert.equal(savedRuntime?.development?.path, replacement, 'Runtime Config replaces the development checkout');
    assert.equal(savedRuntime?.development?.base_branch, 'trunk');
    assert.equal(savedRuntime?.test_qa, undefined, 'Runtime Config clears an optional QA repository independently');
    assert.equal(savedRuntime?.security_qa, undefined);
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Runtime Config has no horizontal overflow on mobile');
    await page.setViewportSize({ width: 1440, height: 1000 });
    if (screenshots) await runtime.screenshot({ path: path.join(screenshots, 'repository-runtime.png'), fullPage: true });

    await repositories.locator('.repository-role').first().getByRole('button', { name: 'Clear' }).click();
    await runtime.getByRole('button', { name: 'Review diff & impact' }).click();
    await runtime.getByRole('region', { name: 'Configuration diff and apply impact' }).waitFor({ state: 'visible' });
    const clearApplyResponse = page.waitForResponse(response => response.url().endsWith('/studio/api/runtime-config/apply') && response.request().method() === 'POST');
    await runtime.getByRole('button', { name: 'Apply reviewed changes' }).click();
    const clearResponse = await clearApplyResponse;
    assert.equal(clearResponse.ok(), true, `Runtime Config should clear the last repository: ${await clearResponse.text()}`);
    const clearBody = clearResponse.request().postDataJSON() as { changes?: Record<string, unknown>; clear_paths?: string[] };
    assert.deepEqual(clearBody.changes, {}, 'clearing the last repository sends no replacement map');
    assert.deepEqual(clearBody.clear_paths, ['repositories'], 'clearing the last repository sends the repository clear path');
    assert.equal((await loadConfig(projects[1]!.configPath!, { loadEnv: false })).config.repositories, undefined, 'clearing the last repository removes the optional map');
    await page.close();
  } finally { await browser?.close(); await stop?.(); for (const store of stores) store.close(); await rm(root, { recursive: true, force: true }); }
});
