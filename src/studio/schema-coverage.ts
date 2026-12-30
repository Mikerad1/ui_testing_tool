/** Auditable GUI paths for supported config surfaces. Stable IDs and fixed discriminators are listed as read-only. */
export const QA_FORM_COVERAGE = [
  'qa.enabled', 'qa.sources.allowed_providers[]', 'qa.sources.providers[].id', 'qa.sources.providers[].endpoint',
  'qa.sources.providers[].credential_env', 'qa.sources.providers[].acceptance_criteria_field_ids[]',
  'qa.sources.project_repository_mappings[].project_id', 'qa.sources.project_repository_mappings[].repositories[].provider',
  'qa.sources.project_repository_mappings[].repositories[].project_id', 'qa.sources.project_repository_mappings[].repositories[].repository',
  'qa.github_projects.owner', 'qa.github_projects.owner_type', 'qa.github_projects.number', 'qa.github_projects.repositories[]', 'qa.github_projects.report_credential_env',
  'qa.limits.max_active_runs', 'qa.limits.per_run_deadline_ms', 'qa.limits.max_result_page_size', 'qa.limits.max_result_page_bytes',
  'qa.limits.max_context_tokens', 'qa.limits.reserved_output_tokens', 'qa.limits.max_input_tokens_per_run', 'qa.retention_days',
  'qa.model.endpoint', 'qa.model.credential_env', 'qa.model.external_data_policy.allow_source_data',
  'qa.xray.enabled', 'qa.xray.endpoint', 'qa.xray.client_id_env', 'qa.xray.api_key_env',
  'qa.execution.environments[].id', 'qa.execution.environments[].base_url',
  'qa.execution.environments[].classification', 'qa.execution.environments[].safe_test_data',
] as const;

export const PROJECT_CONFIG_FORM_COVERAGE = [
  'project.name', 'project.base_url',
  'repositories.development.path', 'repositories.development.remote_name', 'repositories.development.remote_url', 'repositories.development.base_branch',
  'repositories.test_qa.path', 'repositories.test_qa.remote_name', 'repositories.test_qa.remote_url',
  'repositories.security_qa.path', 'repositories.security_qa.remote_name', 'repositories.security_qa.remote_url',
  'server.host', 'server.port', 'server.auth.mode', 'server.auth.token_env',
  'browser.engine', 'browser.headless', 'browser.ignore_https_errors', 'browser.viewport.width', 'browser.viewport.height',
  'browser.allowed_origins[]', 'browser.diagnostics.console_errors', 'browser.diagnostics.page_errors',
  'browser.diagnostics.failed_requests', 'browser.diagnostics.http_errors', 'browser.diagnostics.capacity',
  'browser.snapshot.redact_selectors[]', 'application_auth.mode', 'application_auth.workflow_id',
  'artifacts.directory', 'artifacts.max_file_bytes', 'artifacts.max_total_bytes', 'artifacts.max_count', 'artifacts.max_age_days',
  'security.high_risk[].action', 'security.high_risk[].target.by', 'security.high_risk[].target.value',
  'security.high_risk[].target.role', 'security.high_risk[].target.name', 'security.high_risk[].origin', 'security.high_risk[].description',
  'memory.database', 'memory.environment', 'memory.python_executable', 'memory.patterns_file',
  'memory.persistent_learning_writes', 'memory.trust_yaml_seeds', 'knowledge.path',
  'mcp_servers[].name', 'mcp_servers[].enabled', 'mcp_servers[].transport',
  'mcp_servers[].command', 'mcp_servers[].args[]', 'mcp_servers[].cwd', 'mcp_servers[].env_vars[]',
  'mcp_servers[].url', 'mcp_servers[].bearer_token_env_var',
  'mcp_servers[].env_http_headers[].header', 'mcp_servers[].env_http_headers[].env_var',
] as const;
export const PROJECT_CONFIG_READ_ONLY = ['version', 'project.id'] as const;

/** Coordination maps are dynamic project-local keys, so wildcard marks their user-authored IDs. */
export const COORDINATION_FORM_COVERAGE = [
  'coordination.path', 'coordination.resources[]',
  'coordination.screens.*.uses[].resource', 'coordination.screens.*.uses[].mode',
  'coordination.actions.*.*.uses[].resource', 'coordination.actions.*.*.uses[].mode',
  'coordination.workflows.*.uses[].resource', 'coordination.workflows.*.uses[].mode',
  'coordination.scopes.*.screens[]', 'coordination.scopes.*.uses[].resource', 'coordination.scopes.*.uses[].mode',
] as const;

/** Shared instance view. Membership choices map to already-loaded project IDs, never arbitrary paths. */
export const INSTANCE_MANIFEST_FORM_COVERAGE = [
  'server.host', 'server.port', 'server.auth.mode', 'server.auth.token_env', 'max_browser_contexts', 'projects[]',
] as const;
export const INSTANCE_MANIFEST_READ_ONLY = ['version'] as const;

/** Knowledge records use typed fields and bounded JSON controls for nested locator/assertion structures. */
export const KNOWLEDGE_FORM_COVERAGE = [
  'application.schema_version', 'application.kind', 'application.id', 'application.name', 'application.base_url',
  'application.start_screen', 'application.route_patterns[].screen', 'application.route_patterns[].path',
  'role.schema_version', 'role.kind', 'role.id', 'role.name', 'role.permissions[]',
  'screen.schema_version', 'screen.kind', 'screen.id', 'screen.name', 'screen.route', 'screen.landmarks[].locator',
  'screen.elements[].id', 'screen.elements[].description', 'screen.elements[].locator', 'screen.elements[].fallback_locators[]',
  'screen.elements[].state.visible', 'screen.elements[].state.enabled', 'screen.elements[].options[].id', 'screen.elements[].options[].label',
  'screen.elements[].options[].value', 'screen.elements[].options[].locator', 'screen.elements[].options[].selected', 'screen.elements[].options[].disabled',
  'screen.actions[].id', 'screen.actions[].element', 'screen.actions[].effect.navigates_to',
  'navigation_rules.schema_version', 'navigation_rules.kind', 'navigation_rules.id', 'navigation_rules.name',
  'navigation_rules.rules[].id', 'navigation_rules.rules[].from', 'navigation_rules.rules[].to',
  'navigation_rules.rules[].via.action', 'navigation_rules.rules[].via.target', 'navigation_rules.rules[].preconditions[]',
  'navigation_rules.rules[].verify.condition', 'navigation_rules.rules[].verify.pattern',
  'workflow.name', 'workflow.start_screen', 'workflow.end_screen', 'workflow.requires.role', 'workflow.requires.environment[]',
  'workflow.inputs.*.type', 'workflow.inputs.*.required', 'workflow.outputs.*.type', 'workflow.outputs.*.from_variable',
  'workflow.variables.*.from_env', 'workflow.variables.*.source', 'workflow.variables.*.type',
  'workflow.preconditions[]', 'workflow.control_flow.start', 'workflow.steps[].id', 'workflow.steps[].label', 'workflow.steps[].notes',
  'workflow.steps[].timeout_ms', 'workflow.steps[].next', 'workflow.steps[].action', 'workflow.steps[].target',
  'workflow.steps[].value', 'workflow.steps[].path', 'workflow.steps[].key', 'workflow.steps[].direction',
  'workflow.steps[].amount', 'workflow.steps[].condition', 'workflow.steps[].expected', 'workflow.steps[].match',
  'workflow.steps[].capture_as', 'workflow.steps[].max_attempts', 'workflow.steps[].variable', 'workflow.steps[].operator',
  'workflow.steps[].on_true', 'workflow.steps[].on_false', 'workflow.steps[].workflow_id',
  'workflow.steps[].branches[].id', 'workflow.steps[].branches[].label', 'workflow.steps[].branches[].match.value', 'workflow.steps[].branches[].match.target.by', 'workflow.steps[].branches[].match.target.value', 'workflow.steps[].branches[].next',
  'workflow.steps[].fallback.label', 'workflow.steps[].fallback.next', 'workflow.steps[].fallback.reviewed',
  'workflow.steps[].inputs.*', 'workflow.steps[].outputs.*', 'workflow.on_failure.capture[]',
] as const;
export const KNOWLEDGE_FIXED_OR_GENERATED = [
  'application.schema_version', 'application.kind',
  'role.schema_version', 'role.kind',
  'screen.schema_version', 'screen.kind',
  'navigation_rules.schema_version', 'navigation_rules.kind',
  'workflow.schema_version', 'workflow.kind', 'workflow.id', 'workflow.on_failure.stop',
  // Locator alternatives are generated from the exact recorded control; Studio previews or selects them instead of editing this metadata by hand.
  'workflow.steps[].locator_candidates[].description',
  'workflow.steps[].locator_candidates[].target.by', 'workflow.steps[].locator_candidates[].target.value',
  'workflow.steps[].locator_candidates[].target.role', 'workflow.steps[].locator_candidates[].target.name',
  'workflow.steps[].locator_candidates[].target.scope[].by', 'workflow.steps[].locator_candidates[].target.scope[].value',
  'workflow.steps[].locator_candidates[].target.scope[].role', 'workflow.steps[].locator_candidates[].target.scope[].name',
  'workflow.steps[].locator_candidates[].target.frame.route', 'workflow.steps[].locator_candidates[].target.frame.name',
  'workflow.steps[].locator_candidates[].verified',
] as const;
