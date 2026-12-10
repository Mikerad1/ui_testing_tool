import type Database from 'better-sqlite3';
import { z } from 'zod';

const text = (limit: number) => z.string().trim().min(1).max(limit);
const criterion = z.object({
  id: text(60),
  text: text(600),
  status: z.enum(['covered', 'partial', 'not_covered', 'unverified']),
  evidence: text(600).optional(),
}).strict();

export const devRunSchema = z.object({
  run_id: z.string().uuid(),
  work_item: text(128),
  title: text(160),
  changes_ref: text(260).optional(),
  criteria: z.array(criterion).max(30),
}).strict();

type Report = z.infer<typeof devRunSchema>;
type Row = { report: string; recorded_at: string };

export function migrateDevHistory(db: Database.Database): void {
  db.exec('CREATE TABLE dev_history (project_id TEXT NOT NULL, environment TEXT NOT NULL, run_id TEXT NOT NULL, recorded_at TEXT NOT NULL, report TEXT NOT NULL, PRIMARY KEY (project_id, environment, run_id)); CREATE INDEX dev_history_recency ON dev_history(project_id, environment, recorded_at DESC, run_id DESC);');
}

export class DevHistory {
  constructor(private readonly db: Database.Database, private readonly projectId: string, private readonly environment: string) {}

  record(input: unknown) {
    const parsed = devRunSchema.safeParse(input);
    if (!parsed.success) throw new Error('Invalid development report.');
    const report = parsed.data;
    if (new Set(report.criteria.map(item => item.id.toLowerCase())).size !== report.criteria.length) {
      throw new Error('Invalid development report: criterion IDs must be unique.');
    }
    if (report.criteria.some(item => (item.status === 'covered' || item.status === 'partial') && !item.evidence)) {
      throw new Error('Invalid development report: covered and partial criteria require evidence.');
    }
    const serialized = JSON.stringify(report);
    if (Buffer.byteLength(serialized, 'utf8') > 32 * 1024) throw new Error('Invalid development report: report exceeds 32 KiB.');
    const inserted = this.db.prepare('INSERT OR IGNORE INTO dev_history(project_id, environment, run_id, recorded_at, report) VALUES (?, ?, ?, ?, ?)')
      .run(this.projectId, this.environment, report.run_id, new Date().toISOString(), serialized);
    const saved = this.db.prepare('SELECT report, recorded_at FROM dev_history WHERE project_id=? AND environment=? AND run_id=?')
      .get(this.projectId, this.environment, report.run_id) as Row;
    if (saved.report !== serialized) throw new Error('Invalid development report: run ID already exists with different data.');
    return { run_id: report.run_id, recorded_at: saved.recorded_at, duplicate: inserted.changes === 0 };
  }

  list(offset: number) {
    const limit = 12;
    const rows = this.db.prepare('SELECT report, recorded_at FROM dev_history WHERE project_id=? AND environment=? ORDER BY recorded_at DESC, run_id DESC LIMIT ? OFFSET ?')
      .all(this.projectId, this.environment, limit + 1, offset) as Row[];
    return {
      runs: rows.slice(0, limit).map(row => ({ ...JSON.parse(row.report) as Report, recorded_at: row.recorded_at })),
      next_offset: rows.length > limit ? offset + limit : null,
    };
  }
}
