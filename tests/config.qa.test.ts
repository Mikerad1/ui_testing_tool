import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, loadInstanceManifest, permittedQaExecutionEnvironment } from '../src/config/config.js';
import { qaSourceRequirements, requiresAzureDevOpsWorkItemId } from '../src/config/qa.js';
import { runDoctor } from '../src/cli/doctor.js';

const base = 'version: 1\nproject: {id: qa-demo, name: QA Demo, base_url: http://127.0.0.1:3000}\n';
const sourceConfig = `
qa:
  enabled: true
  sources:
    allowed_providers: [jira, github]
    providers:
      - {id: jira, endpoint: https://jira.example.test}
      - {id: github, endpoint: https://github.example.test, credential_env: QA_GITHUB_TOKEN}
    project_repository_mappings:
      - project_id: QA
        repositories:
          - {provider: github, project_id: Mikerad1, repository: ui_testing_tool}
`;

async function withConfig(configText: string, run: (configPath: string, root: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-qa-config-'));
  const configPath = path.join(root, 'umb.config.yaml');
  try {
    await writeFile(configPath, configText);
    await run(configPath, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('legacy configs remain valid and QA defaults to disabled with bounded defaults', async () => {
  await withConfig(base, async configPath => {
    const { config } = await loadConfig(configPath);
    assert.equal(config.qa, undefined);
    assert.throws(() => permittedQaExecutionEnvironment(config, 'staging'), /not enabled/);
  });
  await withConfig(`${base}qa: {}\n`, async configPath => {
    const { config } = await loadConfig(configPath);
    assert.equal(config.qa?.enabled, false);
    assert.deepEqual(config.qa?.limits, {
      max_active_runs: 4,
      per_run_deadline_ms: 120000,
      max_result_page_size: 20,
      max_result_page_bytes: 65536,
      max_context_tokens: 16384,
      reserved_output_tokens: 2000,
      max_input_tokens_per_run: 16384,
    });
    assert.equal(config.qa?.retention_days, 30);
    assert.deepEqual(config.qa?.execution.environments, []);
  });
});

test('QA can be enabled with explicit source, provider, project, and repository allowlists', async () => {
  await withConfig(`${base}${sourceConfig}`, async configPath => {
    const { config } = await loadConfig(configPath);
    assert.equal(config.qa?.enabled, true);
    assert.deepEqual(config.qa?.sources?.allowed_providers, ['jira', 'github']);
    assert.equal(config.qa?.sources?.project_repository_mappings[0]?.repositories[0]?.repository, 'ui_testing_tool');
  });
});

test('work-item requirement follows the effective Jira project repository mapping', async () => {
  const adoConfig = sourceConfig
    .replace('allowed_providers: [jira, github]', 'allowed_providers: [jira, github, azure_devops]')
    .replace('      - {id: github, endpoint: https://github.example.test, credential_env: QA_GITHUB_TOKEN}', '      - {id: github, endpoint: https://github.example.test, credential_env: QA_GITHUB_TOKEN}\n      - {id: azure_devops, endpoint: https://dev.azure.com/fabrikam, credential_env: QA_ADO_TOKEN}')
    .replace('          - {provider: github, project_id: Mikerad1, repository: ui_testing_tool}', '          - {provider: github, project_id: Mikerad1, repository: ui_testing_tool}\n          - {provider: azure_devops, project_id: ADO Project, repository: checkout}');
  await withConfig(`${base}${adoConfig}`, async configPath => {
    const { config } = await loadConfig(configPath);
    assert.equal(requiresAzureDevOpsWorkItemId(config.qa, 'QA'), true);
    assert.equal(requiresAzureDevOpsWorkItemId(config.qa, 'OTHER'), false);
    assert.deepEqual(qaSourceRequirements(config.qa), [{ jira_project_key: 'QA', azure_devops_work_item_id_required: true }]);
  });
  await withConfig(`${base}${sourceConfig}`, async configPath => {
    const { config } = await loadConfig(configPath);
    assert.equal(requiresAzureDevOpsWorkItemId(config.qa, 'QA'), false, 'GitHub-only Jira projects do not require an Azure DevOps ID');
  });
});

test('Jira acceptance-criteria custom fields are optional, bounded, unique numeric field IDs', async () => {
  const configured = sourceConfig.replace(
    'id: jira, endpoint: https://jira.example.test',
    'id: jira, endpoint: https://jira.example.test, acceptance_criteria_field_ids: [customfield_10001, customfield_10002]',
  );
  await withConfig(`${base}${configured}`, async configPath => {
    const { config } = await loadConfig(configPath);
    const jira = config.qa?.sources?.providers.find(provider => provider.id === 'jira');
    assert.deepEqual(jira?.id === 'jira' ? jira.acceptance_criteria_field_ids : undefined, ['customfield_10001', 'customfield_10002']);
  });
  for (const fields of [
    '[]',
    '[customfield_0]',
    '[customfield_name]',
    '[customfield_10001, customfield_10001]',
    `[${Array.from({ length: 21 }, (_, index) => `customfield_${index + 1}`).join(', ')}]`,
  ]) {
    const invalid = sourceConfig.replace(
      'id: jira, endpoint: https://jira.example.test',
      `id: jira, endpoint: https://jira.example.test, acceptance_criteria_field_ids: ${fields}`,
    );
    await withConfig(`${base}${invalid}`, async configPath => assert.rejects(loadConfig(configPath)));
  }
  const otherProvider = sourceConfig.replace(
    'id: github, endpoint: https://github.example.test, credential_env: QA_GITHUB_TOKEN',
    'id: github, endpoint: https://github.example.test, credential_env: QA_GITHUB_TOKEN, acceptance_criteria_field_ids: [customfield_10001]',
  );
  await withConfig(`${base}${otherProvider}`, async configPath => assert.rejects(loadConfig(configPath)));
});

test('enabled QA requires explicit provider and project/repository allowlists', async () => {
  for (const invalid of [
    `${base}qa: {enabled: true}\n`,
    `${base}qa:\n  enabled: true\n  sources: {allowed_providers: [jira]}\n`,
    `${base}${sourceConfig.replace('allowed_providers: [jira, github]', 'allowed_providers: [jira]')}`,
    `${base}${sourceConfig.replace('provider: github, project_id: Mikerad1', 'provider: azure_devops, project_id: Mikerad1')}`,
    `${base}${sourceConfig.replace('id: github, endpoint:', 'id: azure_devops, endpoint:')}`,
  ]) {
    await withConfig(invalid, async configPath => assert.rejects(loadConfig(configPath)));
  }
});

test('QA rejects unknown keys, literal credentials, invalid budgets, unsafe endpoints, and unsafe mappings', async () => {
  const invalidConfigs = [
    `${base}qa: {enabled: false, unknown: true}\n`,
    `${base}${sourceConfig.replace('credential_env: QA_GITHUB_TOKEN', 'credential_env: literal-value')}`,
    `${base}${sourceConfig}\n  model: {endpoint: http://models.example.test}\n`,
    `${base}${sourceConfig}\n  model: {endpoint: https://user:placeholder@models.example.test, external_data_policy: {allow_source_data: true}}\n`,
    `${base}${sourceConfig}\n  model: {endpoint: https://models.example.test/v1?token=placeholder, external_data_policy: {allow_source_data: true}}\n`,
    `${base}${sourceConfig}\n  model: {endpoint: https://models.example.test/v1/../admin, external_data_policy: {allow_source_data: true}}\n`,
    `${base}${sourceConfig}\n  model: {endpoint: https://models.example.test/v1/%252e%252e/admin, external_data_policy: {allow_source_data: true}}\n`,
    `${base}${sourceConfig}\n  limits: {max_active_runs: 0}\n`,
    `${base}${sourceConfig}\n  limits: {per_run_deadline_ms: 900001}\n`,
    `${base}${sourceConfig}\n  limits: {max_result_page_size: 101}\n`,
    `${base}${sourceConfig}\n  limits: {reserved_output_tokens: 0}\n`,
    `${base}${sourceConfig}\n  limits: {max_context_tokens: 1000, reserved_output_tokens: 1000}\n`,
    `${base}${sourceConfig}\n  retention_days: 0\n`,
    `${base}${sourceConfig.replace('project_id: QA', 'project_id: ../outside')}`,
  ];
  for (const invalid of invalidConfigs) {
    await withConfig(invalid, async configPath => assert.rejects(loadConfig(configPath)));
  }
});

test('remote model source-data transfer requires explicit opt-in while loopback HTTP is allowed', async () => {
  await withConfig(`${base}${sourceConfig}\n  model: {endpoint: https://models.example.test/v1}\n`, async configPath => {
    await assert.rejects(loadConfig(configPath));
  });
  await withConfig(`${base}${sourceConfig}\n  model:\n    endpoint: https://models.example.test/v1\n    credential_env: QA_MODEL_TOKEN\n    external_data_policy: {allow_source_data: true}\n`, async configPath => {
    const { config } = await loadConfig(configPath);
    assert.equal(config.qa?.model?.external_data_policy?.allow_source_data, true);
  });
  await withConfig(`${base}${sourceConfig}\n  model: {endpoint: http://127.0.0.1:11434/v1}\n`, async configPath => {
    const { config } = await loadConfig(configPath);
    assert.equal(config.qa?.model?.endpoint, 'http://127.0.0.1:11434/v1');
  });
});

test('execution needs an explicit safe nonproduction environment; generation config does not', async () => {
  await withConfig(`${base}${sourceConfig}`, async configPath => {
    const { config } = await loadConfig(configPath);
    assert.throws(() => permittedQaExecutionEnvironment(config, 'staging'), /not configured and permitted/);
  });
  await withConfig(`${base}${sourceConfig}\n  execution:\n    environments:\n      - {id: staging, base_url: https://staging.example.test, classification: staging, safe_test_data: true}\n`, async configPath => {
    const { config } = await loadConfig(configPath);
    assert.equal(permittedQaExecutionEnvironment(config, 'staging').base_url, 'https://staging.example.test');
    assert.throws(() => permittedQaExecutionEnvironment(config, 'production'), /not configured and permitted/);
  });
  for (const invalid of [
    `${base}${sourceConfig}\n  execution:\n    environments:\n      - {id: production, base_url: https://app.example.test, classification: staging, safe_test_data: true}\n`,
    `${base}${sourceConfig}\n  execution:\n    environments:\n      - {id: staging, base_url: http://app.example.test, classification: staging, safe_test_data: true}\n`,
    `${base}${sourceConfig}\n  execution:\n    environments:\n      - {id: staging, base_url: https://staging.example.test, classification: production, safe_test_data: true}\n`,
    `${base}${sourceConfig}\n  execution:\n    environments:\n      - {id: staging, base_url: https://staging.example.test, classification: staging, safe_test_data: false}\n`,
  ]) {
    await withConfig(invalid, async configPath => assert.rejects(loadConfig(configPath)));
  }
});

test('QA credential environment names use the existing project versus instance .env loading rules', async () => {
  const envName = 'QA_CONFIG_ENV_FILE_MARKER';
  const original = process.env[envName];
  try {
    delete process.env[envName];
    await withConfig(`${base}${sourceConfig.replace('credential_env: QA_GITHUB_TOKEN', `credential_env: ${envName}`)}`, async (configPath, root) => {
      await writeFile(path.join(root, '.env'), `${envName}=project-file-marker\n`);
      await loadConfig(configPath);
      assert.equal(process.env[envName], 'project-file-marker');
    });

    delete process.env[envName];
    await withConfig(base, async (manifestPath, root) => {
      const projectDir = path.join(root, 'project');
      await mkdir(projectDir);
      const projectConfig = path.join(projectDir, 'umb.config.yaml');
      await writeFile(projectConfig, `${base}${sourceConfig.replace('credential_env: QA_GITHUB_TOKEN', `credential_env: ${envName}`)}`);
      await writeFile(path.join(projectDir, '.env'), `${envName}=project-file-marker\n`);
      await writeFile(manifestPath, 'version: 1\nprojects: [./project/umb.config.yaml]\n');
      await writeFile(path.join(root, '.env'), `${envName}=manifest-file-marker\n`);
      await loadInstanceManifest(manifestPath);
      assert.equal(process.env[envName], 'manifest-file-marker');
    });
  } finally {
    if (original === undefined) delete process.env[envName];
    else process.env[envName] = original;
  }
});

test('doctor config diagnostics do not echo invalid credential-like values', async () => {
  const marker = 'literal-value-must-not-be-echoed';
  await withConfig(`${base}${sourceConfig.replace('credential_env: QA_GITHUB_TOKEN', `credential_env: ${marker}`)}`, async configPath => {
    await assert.rejects(loadConfig(configPath), error => {
      assert.equal((error as Error).message.includes(marker), false);
      return true;
    });
    const result = await runDoctor(configPath);
    const diagnostic = JSON.stringify(result);
    assert.equal(result.ok, false);
    assert.equal(diagnostic.includes(marker), false);
  });
});
