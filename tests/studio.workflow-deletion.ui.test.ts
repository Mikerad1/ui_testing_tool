import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';
import { parseConfigYaml } from '../src/config/config.js';
import { serve } from '../src/mcp/server.js';
import { Store } from '../src/memory/store.js';
import { testWriter } from './helpers/learning.js';
import { reconcile } from '../src/knowledge/reconcile.js';

test('Studio removes a draft and deletes a published workflow only after review and publication', { timeout: 45_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-workflow-delete-'));
  const listener = createServer();
  listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`, code = 'workflow-delete-fixture';
  const knowledgeRoot = path.join(root, 'knowledge'), configPath = path.join(root, 'umb.config.yaml');
  const file = path.join(knowledgeRoot, 'old.yaml');
  await mkdir(knowledgeRoot);
  const yaml = 'schema_version: 1\nkind: workflow\nid: old-flow\nname: Old flow\nsteps: [{id: open, action: navigate, path: /}]\n';
  await writeFile(file, yaml);
  const configYaml = `version: 1\nproject: {id: fixture, name: Fixture, base_url: http://127.0.0.1:3000}\nserver: {host: 127.0.0.1, port: ${port}, auth: {mode: none}}\nmemory: {database: ./.umb/memory.sqlite}\nknowledge: {path: ./knowledge}\n`;
  await writeFile(configPath, configYaml);
  let stop: (() => Promise<void>) | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const store = new Store(':memory:', 'fixture');
  const learningWriter = testWriter(store);
  try {
    await reconcile(knowledgeRoot, store, learningWriter);
    assert.ok(store.currentYamlWorkflow('old-flow'));
    stop = await serve(parseConfigYaml(configYaml), store, {} as any, {
      projectRoot: root, configPath, knowledgeRoot, learningWriter, studioRoot: path.resolve('dist/studio/browser'), studioOperatorCode: code,
    });
    browser = await chromium.launch({ headless: true, ...(process.env.UMB_CHROMIUM_PATH ? { executablePath: process.env.UMB_CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(`${origin}/studio/`);
    await page.getByLabel('Operator code').fill(code);
    await page.getByRole('button', { name: 'Open Studio' }).click();
    await page.locator('.flow-link').filter({ hasText: 'Old flow' }).waitFor();
    await page.getByLabel('Create a flow', { exact: true }).click();
    await page.getByRole('button', { name: 'Save draft' }).click();
    await page.getByText('Draft saved and validated.', { exact: false }).waitFor();
    const remove = page.getByRole('button', { name: 'Delete workflow', exact: true });
    await remove.click();
    await page.getByRole('dialog', { name: 'Delete New workflow?' }).getByRole('button', { name: 'Delete draft' }).click();
    await page.getByText('Unpublished workflow draft removed.').waitFor();
    assert.equal(await page.locator('.flow-link').count(), 1);
    assert.equal(await readFile(file, 'utf8'), yaml);

    await remove.click();
    await page.getByRole('dialog', { name: 'Delete Old flow?' }).getByRole('button', { name: 'Keep workflow' }).click();
    assert.equal(await page.locator('.flow-link').count(), 1);
    await remove.click();
    await page.getByRole('dialog', { name: 'Delete Old flow?' }).getByRole('button', { name: 'Stage deletion' }).click();
    await page.getByRole('heading', { name: 'Pending workflow deletions' }).waitFor();
    assert.equal(await readFile(file, 'utf8'), yaml);
    assert.ok(store.currentYamlWorkflow('old-flow'), 'staging must not change the live workflow registry');
    await page.reload();
    await page.getByRole('button', { name: 'Undo deletion' }).click();
    await page.getByText('Deletion undone.', { exact: false }).waitFor();
    assert.equal(await page.locator('.flow-link').count(), 1);
    await remove.click();
    await page.getByRole('dialog', { name: 'Delete Old flow?' }).getByRole('button', { name: 'Stage deletion' }).click();
    page.once('dialog', dialog => dialog.dismiss());
    await page.getByRole('button', { name: 'Publish with deletions' }).click();
    assert.equal(await readFile(file, 'utf8'), yaml);
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Publish with deletions' }).click();
    await page.getByText('Validated workflows published to the current project.').waitFor();
    await assert.rejects(() => readFile(file), { code: 'ENOENT' });
    assert.equal(Boolean(store.currentYamlWorkflow('old-flow')), false);
    assert.equal(await page.getByRole('button', { name: 'Undo deletion' }).count(), 0);
  } finally {
    await browser?.close();
    await stop?.();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
