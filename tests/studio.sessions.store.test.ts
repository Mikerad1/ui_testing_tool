import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StudioSessionError, StudioSessionStore, StudioSessionWorkbench, type StudioSession } from '../src/studio/sessions.js';
import { AgentHarness } from '../src/agent/harness.js';

function session(projectId: string, groupId: string | null, title: string): StudioSession {
  const now = new Date().toISOString();
  return {
    id: randomUUID(), project_id: projectId, title, description: 'Scoped project run',
    provider_id: 'codex', role: 'dev', group_id: groupId, sort_order: 0,
    worktree: null, provider_reference: null, capabilities: null, status: 'preparing', error: null, events: [], resolved_requests: [],
    created_at: now, updated_at: now, started_at: null, finished_at: null,
  };
}

test('session groups nest, reject cycles, reorder and preserve sessions on delete', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-session-store-'));
  try {
    const store = new StudioSessionStore(root, 'project-sessions');
    const parent = await store.createGroup('Release work', null);
    const sibling = await store.createGroup('Research', null);
    const child = await store.createGroup('Smoke checks', parent.id);
    await assert.rejects(() => store.updateGroup(parent.id, { parent_id: child.id }), (error: unknown) =>
      error instanceof Error && 'code' in error && error.code === 'group_cycle');
    await store.updateGroup(sibling.id, { sort_order: 0 });
    let state = await store.snapshot();
    assert.deepEqual(state.groups.filter(group => group.parent_id === null).sort((a,b) => a.sort_order-b.sort_order).map(group => group.id), [sibling.id, parent.id]);

    const inParent = session('project-sessions', parent.id, 'Dev history');
    const inChild = session('project-sessions', child.id, 'QA history');
    await store.saveSession(inParent);
    await store.saveSession(inChild);
    await store.deleteGroup(parent.id);

    state = await store.snapshot();
    assert.equal(state.groups.find(group => group.id === child.id)?.parent_id, null);
    assert.equal(state.sessions.length, 2);
    assert.equal(state.sessions.find(item => item.id === inParent.id)?.group_id, null);
    assert.equal(state.sessions.find(item => item.id === inChild.id)?.group_id, child.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('session metadata is isolated by project while sharing one private state root', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-session-isolation-'));
  try {
    const projectA = new StudioSessionStore(root, 'project-a');
    const projectB = new StudioSessionStore(root, 'project-b');
    const group = await projectA.createGroup('Dev', null);
    const item = session('project-a', group.id, 'Project A session');
    await projectA.saveSession(item);

    assert.deepEqual(await projectA.getSession(item.id), item);
    await Promise.all([
      projectA.resolveRequests(item.id, ['approval-a']),
      projectA.resolveRequests(item.id, ['question-b']),
    ]);
    assert.deepEqual((await projectA.getSession(item.id))?.resolved_requests.sort(), ['approval-a', 'question-b']);
    assert.equal(await projectB.getSession(item.id), undefined);
    assert.deepEqual((await projectB.snapshot()).groups, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('planned providers remain visible but cannot start without a real adapter', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-session-provider-'));
  try {
    const workbench = new StudioSessionWorkbench('project-unavailable', root, {} as never, new AgentHarness([]), undefined);
    const providers = await workbench.providers();
    assert.deepEqual(providers.map(item => [item.provider.id, item.available]), [
      ['codex', false], ['copilot', false], ['claude', false],
    ]);
    await assert.rejects(() => workbench.create({
      title: 'Unavailable provider', description: 'Do not fake a successful session.',
      provider_id: 'codex', role: 'dev', group_id: null,
    }), (error: unknown) => error instanceof StudioSessionError && error.code === 'provider_unavailable');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an orphaned resumable session becomes paused recovery state after Studio restarts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-session-recovery-'));
  try {
    const store = new StudioSessionStore(root, 'project-recovery');
    const orphaned = session('project-recovery', null, 'Interrupted run');
    orphaned.status = 'running';
    orphaned.provider_reference = {
      version: 1, providerId: 'codex', providerSessionId: 'provider-session', conversationId: 'conversation',
      projectId: 'project-recovery', role: 'dev', kind: 'primary',
    };
    orphaned.worktree = { path: root, base_commit: 'a'.repeat(40), head_commit: null, access_mode: 'read_write', environment_id: null };
    orphaned.capabilities = { streaming: true, resume: true, concurrentConversations: false, approvals: true, questions: true, stop: true, cancellation: true, workspaceAccessModes: ['read_write'] };
    await store.saveSession(orphaned);

    const workbench = new StudioSessionWorkbench('project-recovery', root, {} as never, new AgentHarness([]), undefined);
    const snapshot = await workbench.snapshot();
    assert.equal(snapshot.sessions[0]?.status, 'paused');
    assert.equal(snapshot.sessions[0]?.error?.code, 'session_process_restarted');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('concurrent session saves receive unique sibling order and group deletion never leaves an orphan', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-session-concurrency-'));
  try {
    const store = new StudioSessionStore(root, 'project-concurrency');
    const group = await store.createGroup('Parallel starts', null);
    const records = Array.from({ length: 12 }, (_, index) => {
      const item = session('project-concurrency', group.id, 'Concurrent ' + index);
      return item;
    });
    await Promise.all(records.map(item => store.saveSession(item)));
    const state = await store.snapshot();
    assert.deepEqual(
      state.sessions.map(item => item.sort_order).sort((a,b) => a-b),
      records.map((_, index) => index),
    );

    const removable = await store.createGroup('Removed while creating', null);
    const pending = session('project-concurrency', removable.id, 'Concurrent create and delete');
    const outcomes = await Promise.allSettled([
      store.saveSession(pending),
      store.deleteGroup(removable.id),
    ]);
    assert.equal(outcomes[1]?.status, 'fulfilled');
    const after = await store.snapshot();
    assert.equal(after.groups.some(item => item.id === removable.id), false);
    const saved = after.sessions.find(item => item.id === pending.id);
    if (outcomes[0]?.status === 'fulfilled') assert.equal(saved?.group_id, null);
    else {
      assert.equal((outcomes[0]?.reason as StudioSessionError).code, 'group_not_found');
      assert.equal(saved, undefined);
    }
    assert.equal(after.sessions.every(item => !item.group_id || after.groups.some(groupItem => groupItem.id === item.group_id)), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a session-store size rejection preserves the previous readable state', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-session-size-'));
  try {
    const store = new StudioSessionStore(root, 'project-size');
    const largeEvents = Array.from({ length: 100 }, (_, index) => ({
      type: 'user_message' as const,
      messageId: randomUUID(),
      text: 'x'.repeat(20_000 - String(index).length) + String(index),
    }));
    let saved = 0;
    let rejected: unknown;
    for (let index = 0; index < 5; index += 1) {
      const item = session('project-size', null, 'Large ' + index);
      item.events = largeEvents;
      try {
        await store.saveSession(item);
        saved += 1;
      } catch (error) {
        rejected = error;
        break;
      }
    }
    assert.ok(rejected instanceof StudioSessionError);
    assert.equal((rejected as StudioSessionError).code, 'session_store_too_large');
    assert.ok(saved > 0);
    const persisted = await store.snapshot();
    assert.equal(persisted.sessions.length, saved);
    assert.equal(persisted.sessions.every(item => item.events.length === 100), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
