import type Database from 'better-sqlite3';

/** Durable at-most-once creation claims. An unknown result does not clear a claim. */
export function migrateQaPersistenceV27(database: Database.Database): void {
  database.transaction(() => {
    database.exec(`
      CREATE TABLE qa_jira_test_issues (
        project_id TEXT NOT NULL, environment_id TEXT NOT NULL, run_id TEXT NOT NULL,
        destination TEXT NOT NULL, scenario_id TEXT NOT NULL, issue_type_id TEXT NOT NULL,
        issue_key TEXT, PRIMARY KEY(project_id, environment_id, run_id, destination, scenario_id),
        FOREIGN KEY(project_id, environment_id, run_id)
          REFERENCES qa_runs(project_id, environment_id, run_id) ON DELETE CASCADE
      )
    `);
    database.prepare('INSERT INTO schema_migrations VALUES(27,?)').run(new Date().toISOString());
  }).immediate();
}
