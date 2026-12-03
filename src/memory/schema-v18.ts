import type Database from 'better-sqlite3';

/** Rename legacy fields now that learning content is stored and processed as supplied. */
export function migrateRawContentV18(database: Database.Database): void {
  database.transaction(() => {
    const columns=(table:string)=>new Set((database.pragma(`table_info(${table})`) as Array<{name:string}>).map(column=>column.name));
    const rename=(table:string,oldName:string,newName:string)=>{const names=columns(table);if(names.has(oldName)&&!names.has(newName))database.exec(`ALTER TABLE ${table} RENAME COLUMN ${oldName} TO ${newName}`);};
    rename('yaml_record_fingerprints','redacted_hash','content_hash');
    rename('memory_backfill_items','redacted_hash','content_hash');
    rename('memory_candidate_observations','redacted_source_text','source_text');
    if(columns('memory_candidate_observations').has('redaction_policy_fingerprint'))database.exec('ALTER TABLE memory_candidate_observations DROP COLUMN redaction_policy_fingerprint');
    database.prepare('INSERT INTO schema_migrations(version,applied_at) VALUES(18,?)').run(new Date().toISOString());
  })();
}
