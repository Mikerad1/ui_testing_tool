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
import { parseConfigYaml } from '../src/config/config.js';
import { AgentHarness } from '../src/agent/harness.js';
import { StudioSessionWorkbench } from '../src/studio/sessions.js';
import { Store } from '../src/memory/store.js';
import { serve, type ServeProject } from '../src/mcp/server.js';
import type {
  AgentInteractionResponse,
  AgentProviderAdapter,
  AgentProviderCapabilities,
  AgentProviderHealth,
  AgentProviderSession,
  AgentResult,
  AgentSessionEvent,
  AgentSessionReference,
  AgentSessionStartInput,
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

class FakeProviderSession implements AgentProviderSession {
  readonly messages: string[] = [];
  readonly responses: AgentInteractionResponse[] = [];
  stopCount = 0;
  cancelCount = 0;
  stopState: 'interrupted' | 'completed' = 'interrupted';
  private readonly pending: Array<(value: IteratorResult<AgentSessionEvent>) => void> = [];
  private readonly queued: AgentSessionEvent[] = [];
  readonly events: AsyncIterable<AgentSessionEvent> = {
    [Symbol.asyncIterator]: () => ({ next: () => this.nextEvent() }),
  };

  constructor(readonly reference: AgentSessionReference) {}

  private nextEvent(): Promise<IteratorResult<AgentSessionEvent>> {
    const value = this.queued.shift();
    if (value) return Promise.resolve({ done: false, value });
    return new Promise(resolve => this.pending.push(resolve));
  }

  emit(event: AgentSessionEvent): void {
    const waiter = this.pending.shift();
    if (waiter) waiter({ done: false, value: event });
    else this.queued.push(event);
  }

  async send(message: string): Promise<AgentResult<void>> {
    this.messages.push(message);
    return { ok: true, value: undefined };
  }

  async respond(response: AgentInteractionResponse): Promise<AgentResult<void>> {
    this.responses.push(response);
    return { ok: true, value: undefined };
  }

  async stop(): Promise<AgentResult<{ state: 'interrupted' | 'completed'; resumable: true }>> {
    this.stopCount += 1;
    return { ok: true, value: { state: this.stopState, resumable: true } };
  }

  async cancel(): Promise<AgentResult<{ state: 'cancelled'; resumable: false }>> {
    this.cancelCount += 1;
    return { ok: true, value: { state: 'cancelled', resumable: false } };
  }
}

class FakeCodexAdapter implements AgentProviderAdapter {
  readonly descriptor = { id: 'codex', name: 'Codex fixture' };
  readonly starts: AgentSessionStartInput[] = [];
  readonly resumes: Array<{ reference: AgentSessionReference; workspace?: AgentWorkspaceBinding }> = [];
  readonly sessions: FakeProviderSession[] = [];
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
      return { ok: false, error: { code: 'invalid_request', message: 'The fixture only starts primary sessions.' } };
    }
    const reference: AgentSessionReference = {
      version: 1,
      providerId: 'codex',
      providerSessionId: 'provider-' + randomUUID(),
      conversationId: 'conversation-' + randomUUID(),
      projectId: input.projectId,
      role: input.role,
      kind: 'primary',
    };
    const session = new FakeProviderSession(reference);
    this.sessions.push(session);
    return { ok: true, value: session };
  }

  async resume(reference: AgentSessionReference, workspace?: AgentWorkspaceBinding): Promise<AgentResult<AgentProviderSession>> {
    this.resumes.push({ reference, workspace });
    const session = new FakeProviderSession(reference);
    this.sessions.push(session);
    return { ok: true, value: session };
  }
}

type ApiSession = {
  id: string;
  status: string;
  worktree: { path: string; access_mode: string } | null;
  events: Array<Record<string, unknown>>;
  resolved_requests: string[];
};
type ApiEnvelope = { project_id?: string; session?: ApiSession; sessions?: ApiSession[]; groups?: Array<{ id: string; name: string }>; result?: unknown };

async function waitFor<T>(read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const value = await read();
    if (matches(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for the Studio session API fixture.');
}

test('Studio session API uses the injected provider and allocated worktree across create, pause, resume, responses, and cancel', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-studio-sessions-api-'));
  const remote = path.join(root, 'remote.git');
  const checkout = path.join(root, 'checkout');
  await mkdir(checkout);
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
  execFileSync('git', ['-C', checkout, 'init', '-b', 'main'], { stdio: 'ignore' });
  git(checkout, 'config', 'user.name', 'Studio session API');
  git(checkout, 'config', 'user.email', 'studio-session-api@example.invalid');
  await writeFile(path.join(checkout, 'README.md'), 'synthetic Studio API fixture\n');
  git(checkout, 'add', 'README.md');
  git(checkout, 'commit', '-m', 'fixture');
  const remoteUrl = pathToFileURL(remote).href;
  git(checkout, 'remote', 'add', 'origin', remoteUrl);
  git(checkout, 'push', '-u', 'origin', 'main');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  const projects: ServeProject[] = [];
  const stores: Store[] = [];
  for (const id of ['project-a', 'project-b']) {
    const projectRoot = path.join(root, id);
    const knowledgeRoot = path.join(projectRoot, 'knowledge');
    await mkdir(knowledgeRoot, { recursive: true });
    const config = parseConfigYaml(
      'version: 1\n' +
      'project: {id: ' + id + ', name: ' + id + ', base_url: http://127.0.0.1:3000}\n' +
      'server: {auth: {mode: none}}\n' +
      'repositories:\n  development: {path: ' + checkout + ', remote_name: origin, remote_url: ' + remoteUrl + ', base_branch: main}\n',
    );
    const store = new Store(path.join(projectRoot, 'memory.sqlite'), id);
    stores.push(store);
    projects.push({
      config,
      store,
      projectRoot,
      configPath: path.join(projectRoot, 'umb.config.yaml'),
      knowledgeRoot,
      createBrowser: () => ({} as never),
    });
  }

  const port = await freePort();
  projects[0]!.config.server.port = port;
  const origin = 'http://127.0.0.1:' + port;
  const operatorCode = 'studio-session-api-fixture-code';
  const studioRoot = path.join(root, 'studio');
  await mkdir(studioRoot);
  await writeFile(path.join(studioRoot, 'index.html'), '<html>Studio fixture</html>');
  const provider = new FakeCodexAdapter();
  let stop: (() => Promise<void>) | undefined;

  try {
    stop = await serve(projects[0]!.config, stores[0]!, {} as never, {
      projects,
      studioRoot,
      studioOperatorCode: operatorCode,
      sessionWorktreeRoot: path.join(root, 'managed-worktrees'),
      studioSessionRoot: path.join(root, 'studio-session-state'),
      agentProviders: [provider],
    });

    const login = await fetch(origin + '/studio/api/session', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ operator_code: operatorCode }),
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
    const post = (route: string, body: unknown) => fetch(origin + route, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const get = (route: string) => fetch(origin + route, { headers: { cookie } });
    const selectProject = (project_id: string) => post('/studio/api/project', { project_id });

    assert.equal((await selectProject('project-a')).status, 200);
    const groupResponse = await post('/studio/api/session-groups', {
      project_id: 'project-a', action: 'create', name: 'Dev handoff', parent_id: null,
    });
    assert.equal(groupResponse.status, 200);
    const group = (await groupResponse.json() as ApiEnvelope).result as { id: string };
    const staleProjectCreate = await post('/studio/api/sessions', {
      project_id: 'project-b', title: 'Must stay isolated', description: '', provider_id: 'codex', role: 'dev', group_id: null,
    });
    assert.equal(staleProjectCreate.status, 409);
    assert.equal(provider.starts.length, 0);

    const createdResponse = await post('/studio/api/sessions', {
      project_id: 'project-a', title: 'Manual Dev session', description: 'Synthetic fixture task',
      provider_id: 'codex', role: 'dev', group_id: group.id,
    });
    assert.equal(createdResponse.status, 201);
    const created = (await createdResponse.json() as ApiEnvelope).session!;
    assert.equal(created.status, 'running');
    assert.equal(created.worktree?.access_mode, 'read_write');
    assert.equal(provider.starts.length, 1);
    assert.equal(provider.starts[0]?.workspace?.workingDirectory, created.worktree?.path);
    assert.equal(provider.starts[0]?.workspace?.accessMode, 'read_write');

    const wrongProjectList = await get('/studio/api/sessions?project_id=project-b');
    assert.equal(wrongProjectList.status, 409);
    assert.equal((await selectProject('project-b')).status, 200);
    const projectBList = await get('/studio/api/sessions');
    assert.equal(projectBList.status, 200);
    assert.deepEqual((await projectBList.json() as ApiEnvelope).sessions, []);
    const staleAction = await post('/studio/api/sessions/' + created.id + '/action', {
      project_id: 'project-a', action: 'cancel',
    });
    assert.equal(staleAction.status, 409);
    assert.equal(provider.sessions[0]?.cancelCount, 0);

    assert.equal((await selectProject('project-a')).status, 200);
    const action = (name: string, fields: Record<string, unknown> = {}) =>
      post('/studio/api/sessions/' + created.id + '/action', { project_id: 'project-a', action: name, ...fields });
    provider.sessions[0]!.stopState = 'completed';
    const pausedResponse = await action('pause');
    assert.equal(pausedResponse.status, 200);
    assert.equal((await pausedResponse.json() as ApiEnvelope).session?.status, 'paused');
    assert.equal(provider.sessions[0]?.stopCount, 1);

    const resumedResponse = await action('resume');
    assert.equal(resumedResponse.status, 200);
    const resumed = (await resumedResponse.json() as ApiEnvelope).session!;
    assert.equal(resumed.status, 'running');
    assert.equal(provider.resumes.length, 1);
    assert.equal(provider.resumes[0]?.workspace?.workingDirectory, created.worktree?.path);
    const resumedProvider = provider.sessions[1]!;
    provider.sessions[0]!.emit({ type: 'message_delta', messageId: 'old-session-event', text: 'stale consumer event' });
    await new Promise(resolve => setTimeout(resolve, 20));
    const detailAfterOldEvent = await (await get('/studio/api/sessions/' + created.id)).json() as ApiEnvelope;
    assert.equal(detailAfterOldEvent.session?.status, 'running');
    assert.equal(JSON.stringify(detailAfterOldEvent.session?.events).includes('stale consumer event'), false);

    const sent = await action('send', { message: 'Inspect the synthetic repository.' });
    assert.equal(sent.status, 200);
    assert.deepEqual(resumedProvider.messages, ['Inspect the synthetic repository.']);

    resumedProvider.emit({
      type: 'approval_requested', requestId: 'approval-one', action: 'write a fixture file', rationale: 'Explicit decision required',
    });
    resumedProvider.emit({
      type: 'question_requested', requestId: 'question-one', question: 'Which synthetic label should be used?',
    });
    const detailUrl = '/studio/api/sessions/' + created.id;
    await waitFor(async () => await (await get(detailUrl)).json() as ApiEnvelope, value =>
      value.session?.events.some(event => event.type === 'question_requested') === true,
    );

    const approvalResponse = await action('respond', {
      response: { kind: 'approval', requestId: 'approval-one', approved: false },
    });
    assert.equal(approvalResponse.status, 200);
    const questionResponse = await action('respond', {
      response: { kind: 'question', requestId: 'question-one', answer: 'synthetic private answer' },
    });
    assert.equal(questionResponse.status, 200);
    const afterReplies = (await (await get(detailUrl)).json() as ApiEnvelope).session!;
    assert.deepEqual(afterReplies.resolved_requests.sort(), ['approval-one', 'question-one']);
    assert.equal(JSON.stringify(afterReplies.events).includes('synthetic private answer'), false);
    assert.equal(provider.sessions[1]?.responses.length, 2);

    resumedProvider.emit({
      type: 'approval_requested', requestId: 'approval-completed-turn', action: 'finish the turn',
    });
    resumedProvider.emit({ type: 'turn_completed', messageId: 'turn-one' });
    const afterTurn = await waitFor(async () => await (await get(detailUrl)).json() as ApiEnvelope, value =>
      value.session?.resolved_requests.includes('approval-completed-turn') === true,
    );
    assert.equal(afterTurn.session?.status, 'running');
    const duplicateReply = await action('respond', {
      response: { kind: 'approval', requestId: 'approval-completed-turn', approved: true },
    });
    assert.equal(duplicateReply.status, 409);

    const cancelResponse = await action('cancel');
    assert.equal(cancelResponse.status, 200);
    assert.equal((await cancelResponse.json() as ApiEnvelope).session?.status, 'cancelled');
    assert.equal(provider.sessions[1]?.cancelCount, 1);
    const resumeCancelled = await action('resume');
    assert.equal(resumeCancelled.status, 409);
    assert.equal(provider.resumes.length, 1);

    const idleCreatedResponse = await post('/studio/api/sessions', {
      project_id: 'project-a', title: 'Paused idle conversation', description: '',
      provider_id: 'codex', role: 'dev', group_id: group.id,
    });
    assert.equal(idleCreatedResponse.status, 201);
    const idleCreated = (await idleCreatedResponse.json() as ApiEnvelope).session!;
    provider.sessions[2]!.stopState = 'completed';
    const idleAction = (name: string, fields: Record<string, unknown> = {}) =>
      post('/studio/api/sessions/' + idleCreated.id + '/action', { project_id: 'project-a', action: name, ...fields });
    const idlePause = await idleAction('pause');
    assert.equal(idlePause.status, 200);
    assert.equal((await idlePause.json() as ApiEnvelope).session?.status, 'paused');
    const idleCancel = await idleAction('cancel');
    assert.equal(idleCancel.status, 200);
    assert.equal((await idleCancel.json() as ApiEnvelope).session?.status, 'cancelled');
    assert.equal(provider.resumes.length, 2);
    assert.equal(provider.sessions[3]?.cancelCount, 1);
  } finally {
    await stop?.();
    for (const store of stores) store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('revoked project MCP approval blocks paused-session resume while live sessions keep their captured provider process', async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'umb-studio-mcp-revocation-'));
  const worktreePath=path.join(root,'worktree');
  await mkdir(worktreePath);
  const server={name:'inert-fixture',enabled:true,transport:'stdio' as const,command:'fixture-mcp',args:['--mode','inert'],cwd:'.',env_vars:[]};
  const config=parseConfigYaml(
    'version: 1\n'+
    'project: {id: project-mcp, name: project-mcp, base_url: http://127.0.0.1:3000}\n'+
    'server: {auth: {mode: none}}\n',
  );
  config.mcp_servers=[server];
  const provider=new FakeCodexAdapter();
  const worktrees={
    allocate:async()=>({worktree_path:worktreePath,base_commit:'a'.repeat(40),head_commit:null,access_mode:'read_write'}),
    reopen:async()=>({worktree_path:worktreePath,base_commit:'a'.repeat(40),head_commit:null,access_mode:'read_write'}),
  };
  const workbench=new StudioSessionWorkbench('project-mcp',path.join(root,'state'),config,new AgentHarness([provider]),worktrees as never,root);
  try {
    await workbench.approveMcpServer(server);
    const paused=await workbench.create({title:'Paused MCP session',description:'synthetic fixture',provider_id:'codex',role:'dev',group_id:null});
    assert.equal(paused.status,'running');
    const pausedRecord=await workbench.pause(paused.id);
    assert.equal(pausedRecord.status,'paused');
    await workbench.synchronizeMcpApprovals([]);
    await assert.rejects(workbench.resume(paused.id),(error:unknown)=>
      typeof error==='object'&&error!==null&&(error as {code?:string;message?:string}).code==='mcp_approval_required'
      &&/approve it again/.test((error as {message:string}).message),
    );
    assert.equal(provider.resumes.length,0,'revoked configuration never starts a replacement app-server process');

    await workbench.approveMcpServer(server);
    const live=await workbench.create({title:'Live MCP session',description:'synthetic fixture',provider_id:'codex',role:'dev',group_id:null});
    assert.equal(live.status,'running');
    const liveProvider=provider.sessions[1]!;
    await workbench.synchronizeMcpApprovals([]);
    assert.equal((await workbench.session(live.id)).status,'running','revocation does not alter an already-running session');
    assert.equal(liveProvider.stopCount,0);
    assert.equal(provider.resumes.length,0);
  } finally { await rm(root,{recursive:true,force:true}); }
});
