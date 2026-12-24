import type Database from 'better-sqlite3';

/** Remove the QA-03 namespace when a migration fixture simulates a pre-v19 database. */
export function resetQaPersistenceSchemaForLegacyFixture(database: Database.Database): void {
  database.exec('DROP TABLE IF EXISTS session_worktrees');
  database.exec(`
    DROP TABLE IF EXISTS workflow_run_state;
    DROP TABLE IF EXISTS qa_execution_reconciliations;
    DROP TABLE IF EXISTS qa_execution_results;
    DROP TABLE IF EXISTS qa_execution_attempts;
    DROP TABLE IF EXISTS qa_xray_imports;
    DROP TABLE IF EXISTS qa_jira_test_issues;
    DROP TABLE IF EXISTS qa_forge_context;
    DROP TABLE IF EXISTS qa_github_publications;
    DROP TABLE IF EXISTS qa_validated_references;
    DROP TABLE IF EXISTS qa_decisions;
    DROP TABLE IF EXISTS qa_scenario_sets;
    DROP TABLE IF EXISTS qa_scenarios;
    DROP TABLE IF EXISTS qa_run_stages;
    DROP TABLE IF EXISTS qa_stage_dependencies;
    DROP TABLE IF EXISTS qa_stage_results;
    DROP TABLE IF EXISTS qa_evidence;
    DROP TABLE IF EXISTS qa_run_sources;
    DROP TABLE IF EXISTS qa_runs;
  `);
  database.exec('DROP TABLE IF EXISTS dev_history');
  database.prepare('DELETE FROM schema_migrations WHERE version IN (19,20,21,22,23,24,25,26,27,28)').run();
}
