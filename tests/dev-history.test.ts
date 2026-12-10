import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../src/memory/store.js';

test('development reports persist, are retry-safe, and stay scoped by project and environment', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'umb-dev-history-'));
  const db = path.join(root, 'history.sqlite');
  const report = { run_id: randomUUID(), work_item: 'DEV-42', title: 'Invoice totals',
    criteria: [{ id: 'AC-1', text: 'Calculate invoice total', status: 'covered', evidence: 'Unit test passed' }] };
  try {
    const store = new Store(db, 'test', 'local');
    try {
      assert.equal(store.devHistory.record(report).duplicate, false);
      assert.equal(store.devHistory.record(report).duplicate, true);
      assert.throws(() => store.devHistory.record({ ...report, title: 'Different report' }), /different data/);
      assert.throws(() => store.devHistory.record({ ...report, criteria: [{ ...report.criteria[0], evidence: undefined }] }), /require evidence/);
      assert.throws(() => store.devHistory.record({ ...report, criteria: [report.criteria[0], report.criteria[0]] }), /must be unique/);
      for (let i = 0; i < 12; i++) store.devHistory.record({ ...report, run_id: randomUUID(), criteria: [] });
    } finally { store.close(); }
    const reopened = new Store(db, 'test', 'local');
    const otherEnvironment = new Store(db, 'test', 'staging');
    const otherProject = new Store(db, 'other', 'local');
    try {
      const first = reopened.devHistory.list(0);
      const next = reopened.devHistory.list(first.next_offset ?? -1);
      assert.equal(first.runs.length, 12);
      assert.equal(next.runs.length, 1);
      assert.equal(next.next_offset, null);
      assert.deepEqual([...first.runs, ...next.runs].find(run => run.run_id === report.run_id)?.criteria, report.criteria);
      assert.deepEqual(otherEnvironment.devHistory.list(0).runs, []);
      assert.deepEqual(otherProject.devHistory.list(0).runs, []);
    } finally {
      reopened.close(); otherEnvironment.close(); otherProject.close();
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
