import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfigYaml } from '../src/config/config.js';
import { applyRuntimeEditsToYaml, broadensProjectEnvironmentAccess, serializeRuntimeConfig } from '../src/studio/runtime-config.js';
import { resolveSessionEnvironment, StudioSessionError } from '../src/studio/sessions.js';
import { eligibleFlowTestEnvironments, resolveFlowTestEnvironment } from '../src/studio/flow-test-environments.js';

const baseConfig = parseConfigYaml('version: 1\nproject:\n  id: env-fixture\n  name: Environment fixture\n  base_url: http://127.0.0.1:3000\nbrowser:\n  allowed_origins:\n    - https://qa.example.test\n    - https://uat.example.test\n');
const local = {
  id: 'local-fixture', name: 'Local fixture', type: 'local' as const,
  base_url: 'http://127.0.0.1:3000', safe_test_data: true, active_test_authorized: true,
  flow_replay_authorized: true, credential_envs: [],
};
const development = { id: 'development-fixture', name: 'Development fixture', type: 'development' as const };
const qa = {
  id: 'qa-fixture', name: 'QA fixture', type: 'qa' as const,
  base_url: 'https://qa.example.test/app', safe_test_data: true, active_test_authorized: true,
  flow_replay_authorized: true, credential_envs: ['APP_TEST_TOKEN'],
};
const uat = {
  id: 'uat-fixture', name: 'UAT fixture', type: 'uat' as const,
  base_url: 'https://uat.example.test/app', safe_test_data: true, active_test_authorized: true,
  flow_replay_authorized: false, credential_envs: [],
};
function configured(environments: unknown[]) {
  return parseConfigYaml(serializeRuntimeConfig({
    ...baseConfig,
    project: { ...baseConfig.project, environments } as typeof baseConfig.project,
  }));
}

test('project environments validate Local, Development, QA and UAT with explicit data and capability policy', () => {
  const config = configured([local, development, qa, uat]);
  assert.deepEqual(config.project.environments.map(environment => environment.type), ['local', 'development', 'qa', 'uat']);
  assert.equal(config.project.environments[1]?.base_url, undefined, 'source-only Development works without an application URL');
  assert.deepEqual(config.project.environments[2]?.credential_envs, ['APP_TEST_TOKEN'], 'only the reference name is configuration data');
  assert.equal(config.project.environments[0]?.active_test_authorized, true);
});

test('project target validation rejects production, foreign, cleartext remote, credential and process escapes', () => {
  for (const environment of [
    { ...qa, id: 'production', name: 'Production', base_url: 'https://qa.example.test' },
    { ...qa, id: 'foreign', base_url: 'https://foreign.example.test/app' },
    { ...qa, id: 'cleartext', base_url: 'http://qa.example.test/app' },
    { ...qa, id: 'credential', base_url: 'https://user:pass@qa.example.test/app' },
    { ...qa, id: 'missing-safe', safe_test_data: false },
    { ...development, id: 'dev-active', active_test_authorized: true },
    { ...local, id: 'shell-command', local_command: { executable: 'bash', args: ['-c', 'echo never'] } },
    { ...local, id: 'parent-command', local_command: { executable: '../run', args: [] } },
    { ...local, id: 'bad-credential-reference', credential_envs: ['TOKEN=secret'] },
  ]) {
    assert.throws(() => configured([environment]), 'Invalid environment was accepted');
  }
  assert.throws(() => configured([local, { ...local, name: 'Duplicate ID' }]), 'Project environment IDs must be unique');
});

test('runtime edits round-trip environment metadata and require review when access expands', () => {
  const before = configured([]);
  const after = configured([qa]);
  const edited = applyRuntimeEditsToYaml(serializeRuntimeConfig(before), { 'project.environments': [qa] });
  assert.equal(edited.config.project.environments[0]?.id, 'qa-fixture');
  assert.equal(edited.config.project.environments[0]?.credential_envs[0], 'APP_TEST_TOKEN');
  assert.equal(broadensProjectEnvironmentAccess(before.project.environments, after.project.environments), true);
  assert.equal(broadensProjectEnvironmentAccess(after.project.environments, []), false, 'removing a configured target only tightens access');
  assert.equal(broadensProjectEnvironmentAccess([local], [{ ...local, flow_replay_authorized: false }]), false);
});

test('session environment selection is project scoped, role compatible, and fail closed for unapproved active QA', () => {
  const config = configured([local, development, { ...qa, active_test_authorized: false }]);
  assert.equal(resolveSessionEnvironment(config, 'dev', null), null, 'source-only Dev does not need a URL or environment');
  assert.equal(resolveSessionEnvironment(config, 'dev', 'local-fixture')?.id, 'local-fixture');
  assert.throws(() => resolveSessionEnvironment(config, 'dev', 'qa-fixture'), (error: unknown) =>
    error instanceof StudioSessionError && error.code === 'environment_incompatible');
  assert.throws(() => resolveSessionEnvironment(config, 'test_qa', 'qa-fixture'), (error: unknown) =>
    error instanceof StudioSessionError && error.code === 'environment_not_authorized');
  assert.throws(() => resolveSessionEnvironment(config, 'security_qa', 'local-fixture'), (error: unknown) =>
    error instanceof StudioSessionError && error.code === 'environment_incompatible');
  assert.throws(() => resolveSessionEnvironment(configured([]), 'dev', 'local-fixture'), (error: unknown) =>
    error instanceof StudioSessionError && error.code === 'environment_not_configured', 'Another project cannot select this ID');
  assert.equal(resolveSessionEnvironment(configured([qa]), 'test_qa', 'qa-fixture')?.id, 'qa-fixture');
});

test('Test Flow replay uses an explicitly authorized project environment while QA remains disabled', () => {
  const config = configured([local]);
  assert.equal(config.qa, undefined);
  const empty = { revision: 'a'.repeat(64), environments: [] };
  assert.deepEqual(eligibleFlowTestEnvironments(config, empty).map(item => item.id), ['local-fixture']);
  assert.equal(resolveFlowTestEnvironment(config, empty, 'local-fixture').classification, 'local');
  const blocked = configured([{ ...local, flow_replay_authorized: false }]);
  assert.deepEqual(eligibleFlowTestEnvironments(blocked, empty), []);
  assert.throws(() => resolveFlowTestEnvironment(blocked, empty, 'local-fixture'), /explicitly allow flow replay/);
});
