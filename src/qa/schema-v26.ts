import type Database from 'better-sqlite3';

/** Context receipts belong to an existing QA run, never to a second run store. */
export function migrateQaPersistenceV26(database: Database.Database): void {
  database.transaction(() => {
    database.exec(`
      CREATE TABLE qa_forge_context (
        project_id TEXT NOT NULL, environment_id TEXT NOT NULL, run_id TEXT NOT NULL,
        context_revision TEXT NOT NULL, request_key TEXT NOT NULL CHECK(length(request_key)=64),
        response_json TEXT NOT NULL CHECK(length(CAST(response_json AS BLOB))<=262144),
        PRIMARY KEY(project_id, environment_id, run_id, context_revision),
        FOREIGN KEY(project_id, environment_id, run_id)
          REFERENCES qa_runs(project_id, environment_id, run_id) ON DELETE CASCADE
      )
    `);
    database.prepare('INSERT INTO schema_migrations VALUES(26,?)').run(new Date().toISOString());
  }).immediate();
}
