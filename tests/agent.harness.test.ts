import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AgentHarness,
  AgentSessionReferenceSchema,
  AgentSessionStartInput,
} from '../src/agent/harness.js';
import { FakeAgentProviderAdapter } from '../src/agent/fake.js';

const primaryInput: AgentSessionStartInput = {
  projectId: 'project-a',
  role: 'dev',
  kind: 'primary',
  task: 'Implement the requested change.',
  workingDirectory: '/work/project-a',
};

test('provider discovery reports availability and capabilities without hiding auth requirements', async () => {
  const available = new FakeAgentProviderAdapter({ id: 'codex' });
  const needsAuth = new FakeAgentProviderAdapter({ id: 'claude', health: { status: 'auth_required', reason: 'Sign in to Claude Code.' } });
  const unavailable = new FakeAgentProviderAdapter({ id: 'copilot', health: { status: 'unavailable', reason: 'Copilot CLI was not found.' } });
  class BrokenProvider extends FakeAgentProviderAdapter {
    override async health() { throw new Error('must not expose provider output'); }
    override async capabilities() { throw new Error('must not expose provider output'); }
  }
  const broken = new BrokenProvider({ id: 'broken' });
  const providers = await new AgentHarness([available, needsAuth, unavailable, broken]).discover();

  assert.deepEqual(providers.map(item => [item.provider.id, item.health.status]), [
    ['codex', 'available'],
    ['claude', 'auth_required'],
    ['copilot', 'unavailable'],
    ['broken', 'unavailable'],
  ]);
  assert.equal(providers[0]?.capabilities.concurrentConversations, true);
  assert.equal(providers[1]?.health.status === 'auth_required' && providers[1].health.reason, 'Sign in to Claude Code.');
  assert.equal(providers[3]?.health.status === 'unavailable' && providers[3].health.reason, 'Provider health could not be checked.');
  assert.equal(providers[3]?.capabilities.streaming, false);
});

test('workspace paths and access modes reach providers, and unsupported read-only workspaces fail before start', async () => {
  const missingWorkspaceProvider = new FakeAgentProviderAdapter({ id: 'missing-workspace' });
  const missingWorkspace = await new AgentHarness([missingWorkspaceProvider]).start('missing-workspace', {
    projectId: 'project-a', role: 'dev', kind: 'primary', task: 'Start without an allocated workspace.',
  });
  assert.equal(missingWorkspace.ok, false);
  if (!missingWorkspace.ok) assert.equal(missingWorkspace.error.code, 'invalid_request');
  assert.equal(missingWorkspaceProvider.started.length, 0);

  const unsupported = new FakeAgentProviderAdapter({ id: 'unsupported', capabilities: { workspaceAccessModes: ['read_write'] } });
  const rejected = await new AgentHarness([unsupported]).start('unsupported', {
    projectId: 'project-a', role: 'test_qa', kind: 'primary', task: 'Inspect the isolated snapshot.',
    workspace: { workingDirectory: '/managed/project-a/qa-1', accessMode: 'read_only' },
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.equal(rejected.error.code, 'unsupported_capability');
  assert.equal(unsupported.started.length, 0);

  const adapter = new FakeAgentProviderAdapter({ id: 'codex' });
  const harness = new AgentHarness([adapter]);
  const opened = await harness.start('codex', {
    projectId: 'project-a', role: 'test_qa', kind: 'primary', task: 'Inspect the isolated snapshot.',
    workspace: { workingDirectory: '/managed/project-a/qa-1', accessMode: 'read_only' },
  });
  assert.equal(opened.ok, true);
  assert.deepEqual(adapter.started[0]?.workspace, { workingDirectory: '/managed/project-a/qa-1', accessMode: 'read_only' });
  if (!opened.ok) return;
  const missingResume = await harness.resume({ reference: opened.value.reference, projectId: 'project-a', role: 'test_qa' });
  assert.equal(missingResume.ok, false);
  if (!missingResume.ok) assert.equal(missingResume.error.code, 'invalid_request');
  assert.equal(adapter.resumed.length, 0);
  const resumed = await harness.resume({ reference: opened.value.reference, projectId: 'project-a', role: 'test_qa', workspace: { workingDirectory: '/managed/project-a/qa-1', accessMode: 'read_only' } });
  assert.equal(resumed.ok, true);
  assert.deepEqual(adapter.resumedWorkspaces[0], { workingDirectory: '/managed/project-a/qa-1', accessMode: 'read_only' });
});

test('a primary session starts, streams, stops as resumable, and resumes from a serialized reference', async () => {
  const adapter = new FakeAgentProviderAdapter({
    id: 'codex',
    events: [
      { type: 'approval_requested', requestId: 'approve-1', action: 'Run the reviewed command.' },
      { type: 'question_requested', requestId: 'question-1', question: 'Which test command should be used?' },
    ],
  });
  const harness = new AgentHarness([adapter]);
  const opened = await harness.start('codex', primaryInput);
  assert.equal(opened.ok, true);
  if (!opened.ok) return;

  assert.equal(opened.value.reference.kind, 'primary');
  assert.deepEqual(await opened.value.send('Continue with the safe change.'), { ok: true, value: undefined });
  assert.deepEqual(await opened.value.respond({ kind: 'approval', requestId: 'approve-1', approved: true }), { ok: true, value: undefined });
  assert.deepEqual(await opened.value.respond({ kind: 'question', requestId: 'question-1', answer: 'Use the focused unit tests.' }), { ok: true, value: undefined });

  const iterator = opened.value.events[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.type, 'approval_requested');
  assert.equal((await iterator.next()).value?.type, 'question_requested');
  const message = await iterator.next();
  assert.equal(message.value?.type, 'message_delta');
  if (message.value?.type === 'message_delta') assert.equal(message.value.text, 'Fake response: Continue with the safe change.');
  assert.equal((await iterator.next()).value?.type, 'turn_completed');

  const stopped = await opened.value.stop();
  assert.deepEqual(stopped, { ok: true, value: { state: 'interrupted', resumable: true } });
  const terminal = await iterator.next();
  assert.deepEqual(terminal.value, { type: 'state_changed', state: 'interrupted', resumable: true });
  assert.equal((await iterator.next()).done, true);

  const serialized = JSON.parse(JSON.stringify(opened.value.reference));
  assert.deepEqual(AgentSessionReferenceSchema.parse(serialized), opened.value.reference);
  const resumed = await harness.resume({ reference: serialized, projectId: 'project-a', role: 'dev', workspace: { workingDirectory: '/work/project-a', accessMode: 'read_write' } });
  assert.equal(resumed.ok, true);
  assert.equal(adapter.resumed.length, 1);
  assert.deepEqual(adapter.resumed[0], serialized);
});

test('contextual conversations use their own provider conversation ID and retain primary-session scope', async () => {
  const adapter = new FakeAgentProviderAdapter({ id: 'copilot' });
  const harness = new AgentHarness([adapter]);
  const primary = await harness.start('copilot', primaryInput);
  assert.equal(primary.ok, true);
  if (!primary.ok) return;

  const side = await harness.start('copilot', {
    projectId: 'project-a',
    role: 'dev',
    kind: 'contextual',
    task: 'Explain the current implementation.',
    parent: primary.value.reference,
  });
  assert.equal(side.ok, true);
  if (!side.ok) return;

  assert.equal(side.value.reference.kind, 'contextual');
  assert.notEqual(side.value.reference.conversationId, primary.value.reference.conversationId);
  assert.deepEqual(side.value.reference.parent, {
    providerSessionId: primary.value.reference.providerSessionId,
    conversationId: primary.value.reference.conversationId,
  });
  assert.equal(adapter.started.length, 2);
});

test('contextual sessions are rejected before provider start when concurrent conversations are unsupported', async () => {
  const adapter = new FakeAgentProviderAdapter({ id: 'codex', capabilities: { concurrentConversations: false } });
  const harness = new AgentHarness([adapter]);
  const primary = await harness.start('codex', primaryInput);
  assert.equal(primary.ok, true);
  if (!primary.ok) return;

  const side = await harness.start('codex', {
    projectId: 'project-a',
    role: 'dev',
    kind: 'contextual',
    task: 'Ask a side question.',
    parent: primary.value.reference,
  });
  assert.equal(side.ok, false);
  if (!side.ok) {
    assert.equal(side.error.code, 'unsupported_capability');
    assert.equal(side.error.capability, 'concurrentConversations');
  }
  assert.equal(adapter.started.length, 1);
});

test('unavailable and auth-required providers and failed starts return honest outcomes', async () => {
  const unavailable = new FakeAgentProviderAdapter({ id: 'missing', health: { status: 'unavailable', reason: 'The runtime is not installed.' } });
  const needsAuth = new FakeAgentProviderAdapter({ id: 'needs-auth', health: { status: 'auth_required', reason: 'Authentication is required.' } });
  const fails = new FakeAgentProviderAdapter({ id: 'fails', startFailure: { code: 'provider_error', message: 'The provider rejected the start request.' } });
  const harness = new AgentHarness([unavailable, needsAuth, fails]);

  const missing = await harness.start('missing', primaryInput);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.code, 'provider_unavailable');
  const auth = await harness.start('needs-auth', primaryInput);
  assert.equal(auth.ok, false);
  if (!auth.ok) assert.equal(auth.error.code, 'auth_required');
  const failed = await harness.start('fails', primaryInput);
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.error.code, 'start_failed');
  assert.equal(unavailable.started.length, 0);
  assert.equal(needsAuth.started.length, 0);
});

test('resume and interaction methods report unsupported capabilities explicitly', async () => {
  const adapter = new FakeAgentProviderAdapter({
    id: 'limited',
    capabilities: { resume: false, approvals: false, questions: false, stop: false, cancellation: false },
    events: [
      { type: 'approval_requested', requestId: 'approve-1', action: 'Run a command.' },
      { type: 'question_requested', requestId: 'question-1', question: 'Provide a value.' },
    ],
  });
  const harness = new AgentHarness([adapter]);
  const opened = await harness.start('limited', primaryInput);
  assert.equal(opened.ok, true);
  if (!opened.ok) return;

  const approval = await opened.value.respond({ kind: 'approval', requestId: 'approve-1', approved: true });
  const question = await opened.value.respond({ kind: 'question', requestId: 'question-1', answer: 'answer' });
  const stop = await opened.value.stop();
  const cancel = await opened.value.cancel();
  assert.equal(!approval.ok && approval.error.capability, 'approvals');
  assert.equal(!question.ok && question.error.capability, 'questions');
  assert.equal(!stop.ok && stop.error.capability, 'stop');
  assert.equal(!cancel.ok && cancel.error.capability, 'cancellation');

  const resume = await harness.resume({ reference: opened.value.reference, projectId: 'project-a', role: 'dev', workspace: { workingDirectory: '/work/project-a', accessMode: 'read_write' } });
  assert.equal(resume.ok, false);
  if (!resume.ok) {
    assert.equal(resume.error.code, 'unsupported_capability');
    assert.equal(resume.error.capability, 'resume');
  }
});

test('cancelling a session has a separate terminal state and can advertise resume support', async () => {
  const adapter = new FakeAgentProviderAdapter({ id: 'fake' });
  const opened = await new AgentHarness([adapter]).start('fake', primaryInput);
  assert.equal(opened.ok, true);
  if (!opened.ok) return;

  const cancelled = await opened.value.cancel();
  assert.deepEqual(cancelled, { ok: true, value: { state: 'cancelled', resumable: true } });
});

test('duplicate provider registrations and invalid contextual scope are rejected', async () => {
  const first = new FakeAgentProviderAdapter({ id: 'duplicate' });
  const second = new FakeAgentProviderAdapter({ id: 'duplicate' });
  assert.throws(() => new AgentHarness([first, second]), /Duplicate agent provider adapter/);

  const adapter = new FakeAgentProviderAdapter({ id: 'codex' });
  const harness = new AgentHarness([adapter]);
  const primary = await harness.start('codex', primaryInput);
  assert.equal(primary.ok, true);
  if (!primary.ok) return;
  const invalidSide = await harness.start('codex', {
    projectId: 'project-b',
    role: 'dev',
    kind: 'contextual',
    task: 'This must not cross project boundaries.',
    parent: primary.value.reference,
  });
  assert.equal(invalidSide.ok, false);
  if (!invalidSide.ok) assert.equal(invalidSide.error.code, 'invalid_request');
  assert.equal(adapter.started.length, 1);
  const invalidResume = await harness.resume({ reference: primary.value.reference, projectId: 'project-b', role: 'dev', workspace: { workingDirectory: '/work/project-a', accessMode: 'read_write' } });
  assert.equal(invalidResume.ok, false);
  if (!invalidResume.ok) assert.equal(invalidResume.error.code, 'invalid_session_reference');
  assert.equal(adapter.resumed.length, 0);
});
