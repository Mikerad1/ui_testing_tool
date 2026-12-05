import type Database from 'better-sqlite3';

/** Host generated QA revisions and restart-safe Xray import outcomes. */
export function migrateQaPersistenceV20(database: Database.Database): void {
  database.transaction(() => {
    database.exec(`
      ALTER TABLE qa_runs ADD COLUMN host_generation_pending INTEGER NOT NULL DEFAULT 0 CHECK(host_generation_pending IN (0,1));
      CREATE TABLE qa_xray_imports (
        project_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        scenario_set_revision TEXT NOT NULL,
        selection_hash TEXT NOT NULL CHECK(length(selection_hash)=64),
        status TEXT NOT NULL CHECK(status IN ('in_flight','completed','ambiguous','failed')),
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(project_id,environment_id,run_id,scenario_set_revision,selection_hash),
        FOREIGN KEY(project_id,environment_id,run_id) REFERENCES qa_runs(project_id,environment_id,run_id) ON DELETE CASCADE
      );
      CREATE INDEX qa_xray_imports_retention ON qa_xray_imports(project_id,environment_id,updated_at);
    `);
    database.prepare('INSERT INTO schema_migrations VALUES(20,?)').run(new Date().toISOString());
  })();
}
