import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { parseConfigYaml } from '../src/config/config.js';
import { Store } from '../src/memory/store.js';
import { serve } from '../src/mcp/server.js';
import type {
  AgentProviderAdapter,
  AgentProviderCapabilities,
  AgentProviderHealth,
  AgentProviderSession,
  AgentResult,
  AgentSessionEvent,
  AgentSessionReference,
  AgentSessionStartInput,
  AgentSessionTermination,
  AgentWorkspaceBinding,
} from '../src/agent/harness.js';

const freePort = async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

class UiFixtureEventQueue implements AsyncIterable<AgentSessionEvent> {
  private readonly pending: AgentSessionEvent[] = [];
  private readonly readers: Array<(result: IteratorResult<AgentSessionEvent>) => void> = [];
  private ended = false;

  push(event: AgentSessionEvent): void {
    if (this.ended) return;
    const reader = this.readers.shift();
    if (reader) reader({ done: false, value: event });
    else this.pending.push(event);
  }

  close(): void {
    this.ended = true;
    for (const reader of this.readers.splice(0)) reader({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentSessionEvent> {
    return {
      next: () => {
        const event = this.pending.shift();
        if (event) return Promise.resolve({ done: false, value: event });
        if (this.ended) return Promise.resolve({ done: true, value: undefined });
        return new Promise(resolve => this.readers.push(resolve));
      },
    };
  }
}

class UiFixtureSession implements AgentProviderSession {
  private readonly eventQueue = new UiFixtureEventQueue();
  readonly events: AsyncIterable<AgentSessionEvent> = this.eventQueue;
  stopCount = 0;
  cancelCount = 0;

  constructor(readonly reference: AgentSessionReference) {}

  emit(event: AgentSessionEvent): void { this.eventQueue.push(event); }

  async send(): Promise<AgentResult<void>> {
    return { ok: true, value: undefined };
  }
  async respond(): Promise<AgentResult<void>> {
    return { ok: true, value: undefined };
  }
  async stop(): Promise<AgentResult<AgentSessionTermination>> {
    this.stopCount += 1;
    this.eventQueue.close();
    return { ok: true, value: { state: 'interrupted', resumable: true } };
  }
  async cancel(): Promise<AgentResult<AgentSessionTermination>> {
    this.cancelCount += 1;
    this.eventQueue.close();
    return { ok: true, value: { state: 'cancelled', resumable: false } };
  }
}

class UiFixtureCodexAdapter implements AgentProviderAdapter {
  readonly descriptor = { id: 'codex', name: 'Codex UI fixture' };
  readonly starts: AgentSessionStartInput[] = [];
  readonly resumes: Array<{ reference: AgentSessionReference; workspace?: AgentWorkspaceBinding }> = [];
  readonly sessions: UiFixtureSession[] = [];
  readonly supported: AgentProviderCapabilities = {
    streaming: true,
    resume: true,
    concurrentConversations: false,
    approvals: true,
    questions: true,
    stop: true,
    cancellation: true,
    workspaceAccessModes: ['read_write'],
  };

  async health(): Promise<AgentProviderHealth> {
    return { status: 'available' };
  }
  async capabilities(): Promise<AgentProviderCapabilities> {
    return this.supported;
  }
  async start(input: AgentSessionStartInput): Promise<AgentResult<AgentProviderSession>> {
    this.starts.push(input);
    if (input.kind !== 'primary') {
      return { ok: false, error: { code: 'invalid_request', message: 'The UI fixture only starts a primary session.' } };
    }
    const reference: AgentSessionReference = {
      version: 1,
      providerId: 'codex',
      providerSessionId: 'ui-provider-' + randomUUID(),
      conversationId: 'ui-conversation-' + randomUUID(),
      projectId: input.projectId,
      role: input.role,
      kind: 'primary',
    };
    const session = new UiFixtureSession(reference);
    this.sessions.push(session);
    return { ok: true, value: session };
  }
  async resume(reference: AgentSessionReference, workspace?: AgentWorkspaceBinding): Promise<AgentResult<AgentProviderSession>> {
    this.resumes.push({ reference, workspace });
    const session = new UiFixtureSession(reference);
    this.sessions.push(session);
    return { ok: true, value: session };
  }
}

test('real Chromium starts and recovers a Dev session from the Studio Sessions page', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-sessions-ui-'));
  const screenshotDirectory = process.env.UMB_STUDIO_SCREENSHOT_DIR ?? root;
  await mkdir(screenshotDirectory, { recursive: true });
  const remote = path.join(root, 'remote.git');
  const checkout = path.join(root, 'checkout');
  await mkdir(checkout);
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['-C', checkout, 'init', '-b', 'main'], { stdio: 'ignore' });
  git(checkout, 'config', 'user.name', 'Sessions UI fixture');
  git(checkout, 'config', 'user.email', 'sessions-ui@example.invalid');
  await writeFile(path.join(checkout, 'README.md'), 'temporary UI test repository\n');
  git(checkout, 'add', 'README.md');
  git(checkout, 'commit', '-m', 'synthetic UI fixture');
  const remoteUrl = pathToFileURL(remote).href;
  git(checkout, 'remote', 'add', 'origin', remoteUrl);
  git(checkout, 'push', '-u', 'origin', 'main');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  const projectRoot = path.join(root, 'project');
  const knowledgeRoot = path.join(projectRoot, 'knowledge');
  await mkdir(knowledgeRoot, { recursive: true });
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const configPath = path.join(projectRoot, 'umb.config.yaml');
  const configYaml =
    'version: 1\n' +
    'project: {id: sessions-ui, name: Sessions UI fixture, base_url: http://127.0.0.1:3000}\n' +
    'server: {host: 127.0.0.1, port: ' + port + ', auth: {mode: none}}\n' +
    'repositories:\n  development: {path: ' + checkout + ', remote_name: origin, remote_url: ' + remoteUrl + ', base_branch: main}\n';
  await writeFile(configPath, configYaml);
  const config = parseConfigYaml(configYaml);
  const store = new Store(path.join(projectRoot, 'memory.sqlite'), 'sessions-ui');
  const operatorCode = 'sessions-ui-fixture-code';
  const provider = new UiFixtureCodexAdapter();
  let stop: (() => Promise<void>) | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

  try {
    stop = await serve(config, store, {} as never, {
      projectRoot,
      configPath,
      knowledgeRoot,
      studioRoot: path.resolve('dist/studio/browser'),
      studioOperatorCode: operatorCode,
      sessionWorktreeRoot: path.join(root, 'managed-worktrees'),
      studioSessionRoot: path.join(root, 'studio-session-state'),
      agentProviders: [provider],
    });
    browser = await chromium.launch({
      headless: true,
      ...(process.env.UMB_CHROMIUM_PATH ? { executablePath: process.env.UMB_CHROMIUM_PATH } : {}),
      args: ['--no-sandbox'],
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10_000);
    await page.goto(origin + '/studio/#sessions');
    await page.getByLabel('Operator code').fill(operatorCode);
    await page.getByRole('button', { name: 'Open Studio' }).click();
    await page.getByRole('heading', { name: 'Sessions', level: 1 }).waitFor();
    await page.getByRole('heading', { name: 'Start a project run', level: 3 }).waitFor();

    await page.getByLabel('New group name').fill('Dev handoff');
    await page.locator('form.group-create').getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('button', { name: 'Dev handoff 0', exact: true }).waitFor();
    await page.getByLabel('Session title').fill('Manual Dev through Studio');
    await page.getByLabel('Task and notes').fill('Inspect the synthetic temporary repository.');
    await page.locator('form.start-session').getByLabel('Role').selectOption('dev');
    await page.locator('form.start-session').getByLabel('Provider').selectOption('codex');
    await page.locator('form.start-session').getByLabel('Group').selectOption({ label: 'Dev handoff' });
    await page.getByRole('button', { name: 'Start session', exact: true }).click();
    await page.getByRole('heading', { name: 'Manual Dev through Studio', level: 3 }).waitFor();
    await page.getByText('Session started in its allocated worktree.', { exact: true }).waitFor();
    assert.equal(provider.starts.length, 1);
    const workspacePath = provider.starts[0]?.workspace?.workingDirectory;
    assert.ok(workspacePath);
    assert.equal(provider.starts[0]?.workspace?.accessMode, 'read_write');
    await page.getByText('Read and write workspace', { exact: true }).waitFor();

    const fixtureSession = provider.sessions[0]!;
    const primaryMessageId = 'ui-assistant-primary';
    const secondaryMessageId = 'ui-assistant-secondary';
    const fragments = Array.from({ length: 140 }, (_, index) => 'segment-' + index + '|');
    const primaryText = 'One complete answer: ' + fragments.join('');
    const secondaryText = 'A separate answer, preserved independently.';
    fixtureSession.emit({ type: 'message_delta', messageId: primaryMessageId, text: 'One complete answer: ' });
    for (let index = 0; index < fragments.length; index += 1) {
      if (index === 38) {
        fixtureSession.emit({ type: 'approval_requested', requestId: 'ui-approval-1', action: 'Apply the reviewed change?', rationale: 'The synthetic fixture requires explicit approval.' });
        fixtureSession.emit({ type: 'message_delta', messageId: secondaryMessageId, text: secondaryText });
        fixtureSession.emit({ type: 'question_requested', requestId: 'ui-question-1', question: 'Which local check should run?' });
      }
      fixtureSession.emit({ type: 'message_delta', messageId: primaryMessageId, text: fragments[index]! });
    }
    fixtureSession.emit({ type: 'turn_completed', messageId: 'ui-turn-1' });

    await page.getByText(primaryText, { exact: true }).waitFor();
    await page.getByText(secondaryText, { exact: true }).waitFor();
    await page.getByText('Apply the reviewed change?', { exact: true }).waitFor();
    await page.getByText('Which local check should run?', { exact: true }).waitFor();
    assert.equal(await page.locator('.event-row.agent-event').count(), 2);
    assert.equal(await page.getByRole('button', { name: 'Resolved', exact: true }).count(), 2);
    assert.equal(await page.getByRole('button', { name: 'Answer sent', exact: true }).count(), 1);

    const desktopLayout = await page.locator('.workbench-grid').evaluate(element => {
      const style = getComputedStyle(element);
      const detail = element.querySelector('.session-detail-panel')!.getBoundingClientRect();
      const list = element.querySelector('.session-list-panel')!.getBoundingClientRect();
      return { columns: style.gridTemplateColumns.split(' ').length, detailWidth: detail.width, listWidth: list.width };
    });
    assert.equal(desktopLayout.columns, 3);
    assert.ok(desktopLayout.detailWidth > desktopLayout.listWidth);
    await page.emulateMedia({ colorScheme: 'dark' });
    const desktopSurface = await page.evaluate(() => ({
      html: getComputedStyle(document.documentElement).backgroundColor,
      body: getComputedStyle(document.body).backgroundColor,
    }));
    const desktopSelects = await page.locator('.sessions-workbench select').evaluateAll(elements => elements.map(element => {
      const style = getComputedStyle(element);
      return { colorScheme: style.colorScheme, color: style.color, background: style.backgroundColor };
    }));
    assert.equal(desktopSurface.html, 'rgb(242, 240, 232)');
    assert.equal(desktopSurface.body, 'rgb(242, 240, 232)');
    assert.ok(desktopSelects.length >= 3);
    assert.ok(desktopSelects.every(select => select.colorScheme === 'light' && select.color === 'rgb(16, 45, 58)' && select.background === 'rgb(255, 254, 250)'));
    await page.screenshot({ path: path.join(screenshotDirectory, 'sessions-wide.png'), fullPage: true });

    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.locator('.detail-heading .status-chip').filter({ hasText: 'Paused' }).waitFor();
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await page.locator('.detail-heading .status-chip').filter({ hasText: 'Running' }).waitFor();
    assert.equal(provider.resumes.length, 1);
    assert.equal(provider.resumes[0]?.workspace?.workingDirectory, workspacePath);
    await page.getByText(primaryText, { exact: true }).waitFor();
    await page.getByText(secondaryText, { exact: true }).waitFor();
    assert.equal(await page.locator('.event-row.agent-event').count(), 2);

    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('.detail-heading .status-chip').filter({ hasText: 'Cancelled' }).waitFor();
    assert.equal(provider.sessions.at(-1)?.cancelCount, 1);
    assert.equal(await page.getByRole('button', { name: 'Resume', exact: true }).count(), 0);

    await page.setViewportSize({ width: 390, height: 844 });
    const narrowSelects = await page.locator('.sessions-workbench select').evaluateAll(elements => elements.map(element => {
      const style = getComputedStyle(element);
      return { colorScheme: style.colorScheme, color: style.color, background: style.backgroundColor };
    }));
    assert.ok(narrowSelects.length >= 3);
    assert.ok(narrowSelects.every(select => select.colorScheme === 'light' && select.color === 'rgb(16, 45, 58)' && select.background === 'rgb(255, 254, 250)'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const narrowConversationWidth = await page.locator('.conversation').evaluate(element => element.getBoundingClientRect().width);
    await page.screenshot({ path: path.join(screenshotDirectory, 'sessions-narrow.png'), fullPage: true });
    assert.ok(narrowConversationWidth >= 240, `narrow conversation width was ${narrowConversationWidth}px`);
    assert.equal(await page.getByText(primaryText, { exact: true }).count(), 1);
  } finally {
    await browser?.close();
    await stop?.();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
