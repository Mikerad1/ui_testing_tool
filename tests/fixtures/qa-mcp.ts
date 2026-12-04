import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Config } from '../../src/config/config.js';
import { qaConfigSchema } from '../../src/config/qa.js';
import type { QaRuntimeOverrides, QaExecutionBridge } from '../../src/qa/runtime.js';
import type { ContextPack, CoverageReport, QaProjectIdentity, Scenario, SourceRef } from '../../src/qa/contracts/index.js';

export const QA_ENVIRONMENT = 'staging';

export function qaFixtureConfig(root: string, projectId: string, appPort: number, mcpPort: number, tokenEnv: string): Config {
  const qa = qaConfigSchema.parse({
    enabled: true,
    sources: {
      allowed_providers: ['jira', 'azure_devops'],
      providers: [
        { id: 'jira', endpoint: 'https://jira.example.atlassian.net', credential_env: 'QA_FIXTURE_JIRA_TOKEN', acceptance_criteria_field_ids: ['customfield_10000'] },
        { id: 'azure_devops', endpoint: 'https://dev.azure.com/fabrikam', credential_env: 'QA_FIXTURE_ADO_TOKEN' },
      ],
      project_repository_mappings: [{ project_id: 'DEMO', repositories: [{ provider: 'azure_devops', project_id: 'Fixture Project', repository: 'checkout' }] }],
    },
    model: { endpoint: 'http://127.0.0.1:9124/generate' },
    execution: { environments: [{ id: QA_ENVIRONMENT, base_url: `http://127.0.0.1:${appPort}`, classification: 'staging', safe_test_data: true }] },
  });
  return {
    version: 1,
    project: { id: projectId, name: projectId, base_url: `http://127.0.0.1:${appPort}` },
    server: { host: '127.0.0.1', port: mcpPort, auth: { mode: 'token', token_env: tokenEnv } },
    browser: { headless: true, ignore_https_errors: false, viewport: { width: 800, height: 600 }, allowed_origins: [`http://127.0.0.1:${appPort}`], diagnostics: { console_errors: false, page_errors: false, failed_requests: false, http_errors: false, capacity: 100 } },
    memory: { database: path.join(root, '.umb', 'memory.sqlite'), environment: QA_ENVIRONMENT, persistent_learning_writes: false, trust_yaml_seeds: false },
    knowledge: { path: path.join(root, 'knowledge') },
    artifacts: { directory: './.umb/artifacts', max_file_bytes: 1_000_000, max_total_bytes: 5_000_000, max_count: 20, max_age_days: 7 },
    qa,
  } as Config;
}

export function qaFixtureOverrides(options: { bridge?: QaExecutionBridge } = {}): QaRuntimeOverrides {
  const sourceRef: SourceRef = { source_id: 'DEMO-1', source_type: 'requirement', revision: 'jira-revision-1', locator: 'fields.acceptanceCriteria' };
  const environment = { ...process.env, QA_FIXTURE_JIRA_TOKEN: 'jira-fixture-secret', QA_FIXTURE_ADO_TOKEN: 'ado-fixture-secret' };
  return {
    environment,
    collector: {
      async collect() {
        return {
          ok: true as const,
          value: {
            requirement_sources: [{ source_id: sourceRef.source_id, revision: sourceRef.revision, kind: 'acceptance_criteria' as const, field_id: 'customfield_10000', text: 'The checkout must display a confirmation after a valid order.' }],
            source_refs: [sourceRef],
            changed_symbols: ['checkout/confirmation'],
          },
        };
      },
    },
    retrieval: {
      async retrieve(input) {
        const provenance = { method: 'derived' as const, recorded_at: '2026-12-03T10:00:00.000Z', source_refs: [...input.source_refs] };
        const context: ContextPack = {
          project: input.project,
          created_at: provenance.recorded_at,
          requirements: [...input.requirements],
          evidence: [],
          source_refs: [...input.source_refs],
          confidence: 1,
          provenance,
          retrieval: { strategy: 'lexical', fallback_reason: 'semantic_disabled' },
        };
        return { ok: true as const, value: context };
      },
    },
    generation: {
      async generate(input) {
        const targeted = new Set(input.feedback.map(item => item.scenario_id));
        const scenarios = input.context.requirements.map((requirement, index) => {
          const generated = makeScenario(input.project, requirement.requirement_id, input.context.source_refs, index + 1);
          generated.scenario_id = `scenario-${createHash('sha256').update(requirement.requirement_id).digest('hex').slice(0, 12)}`;
          if (input.context.evidence.length > 0) generated.evidence_ids = input.context.evidence.map(item => item.evidence_id).slice(0, 100);
          generated.steps = generated.steps.map((step, stepIndex) => ({ ...step, step_id: `${generated.scenario_id}-step-${stepIndex + 1}` }));
          const prior = input.prior_scenarios.find(item => item.scenario_id === generated.scenario_id);
          if (!prior || !targeted.has(generated.scenario_id)) return generated;
          return {
            ...generated,
            revision: prior.revision + 1,
            title: `${generated.title} (revised)`,
            description: `${generated.description} Incorporates reviewer feedback: ${input.feedback.find(item => item.scenario_id === generated.scenario_id)?.comment ?? ''}`.slice(0, 4_000),
            content_hash: createHash('sha256').update(`${generated.content_hash}:revision:${prior.revision + 1}`).digest('hex'),
          };
        });
        const covered = scenarios.flatMap(scenario => [...scenario.requirement_ids]);
        const coverage: CoverageReport = { total_requirements: input.context.requirements.length, covered_requirement_ids: covered, uncovered_requirement_ids: [], coverage_percent: 100 };
        return { ok: true as const, value: { scenario_set_revision: `fixture-revision-${input.feedback.length + 1}`, scenarios, coverage } };
      },
    },
    ...(options.bridge ? { executionBridge: options.bridge } : {}),
  };
}

export function makeScenario(project: QaProjectIdentity, requirementId: string, refs: readonly SourceRef[], index = 1): Scenario {
  const scenarioId = `scenario-${index}`;
  const hash = createHash('sha256').update(`${project.project_id}:${requirementId}:${index}`).digest('hex');
  const sourceRefs = [...refs];
  return {
    scenario_id: scenarioId,
    revision: 1,
    content_hash: hash,
    project,
    title: 'Valid checkout shows confirmation',
    description: 'Verify a completed valid checkout displays its confirmation.',
    requirement_ids: [requirementId],
    source_refs: sourceRefs,
    steps: [
      { step_id: `${scenarioId}-given`, keyword: 'given', instruction: 'A valid checkout is ready to submit.', requirement_ids: [requirementId] },
      { step_id: `${scenarioId}-when`, keyword: 'when', instruction: 'The user completes the checkout.', requirement_ids: [requirementId] },
      { step_id: `${scenarioId}-then`, keyword: 'then', instruction: 'A confirmation is displayed.', requirement_ids: [requirementId] },
    ],
    tags: ['@qa21'],
    test_type: 'positive',
    confidence: 0.95,
    provenance: { method: 'derived', recorded_at: '2026-12-03T10:00:00.000Z', source_refs: sourceRefs },
  };
}
