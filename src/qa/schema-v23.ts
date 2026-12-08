import type Database from 'better-sqlite3';

/** Claims and receipts for one GitHub issue comment per QA attempt. */
export function migrateQaPersistenceV23(database: Database.Database): void {
  database.transaction(() => {
    database.exec(
      'CREATE TABLE qa_github_publications (' +
      'project_id TEXT NOT NULL, environment_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,' +
      'body_sha256 TEXT NOT NULL CHECK(length(body_sha256)=64), comment_id INTEGER,' +
      'PRIMARY KEY(project_id,environment_id,run_id,attempt_id),' +
      'FOREIGN KEY(project_id,environment_id,run_id) REFERENCES qa_runs(project_id,environment_id,run_id) ON DELETE CASCADE' +
      ')',
    );
    database.prepare('INSERT INTO schema_migrations VALUES(23,?)').run(new Date().toISOString());
  }).immediate();
}
