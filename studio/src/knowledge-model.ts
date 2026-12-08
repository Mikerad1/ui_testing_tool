import { dumpWorkflow, parseKnowledgeFile, type WorkflowDoc } from './flow-model';
import { stringify } from 'yaml';

export type KnowledgeFile = { path: string; content: string; is_draft: boolean };
export type KnowledgeRecord = { path: string; doc: any; isDraft: boolean };
export type KnowledgeReference = { path: string; field: string; kind: 'screen' | 'role' | 'workflow' | 'element'; value: string };

export function mergeDraftChanges(snapshot: { files: Array<{ path: string; content: string; is_draft: boolean }>; deletions: string[]; source_paths: string[] }, overrides: Map<string, string | null>): Array<{ path: string; content: string | null }> {
  const changes = new Map<string, string | null>();
  for (const file of snapshot.files) if (file.is_draft) changes.set(file.path, file.content);
  for (const pathname of snapshot.deletions) changes.set(pathname, null);
  for (const [pathname, content] of overrides) {
    // A draft-only path has no source to delete. Dropping it from the outgoing changes
    // also handles create-then-delete without leaving a broken tombstone in the draft.
    if (content === null && !snapshot.source_paths.includes(pathname)) changes.delete(pathname);
    else changes.set(pathname, content);
  }
  return [...changes].sort(([a], [b]) => a.localeCompare(b)).map(([pathname, content]) => ({ path: pathname, content }));
}

export function readKnowledgeRecords(files: KnowledgeFile[]): KnowledgeRecord[] {
  const rows: KnowledgeRecord[] = [];
  for (const file of files) {
    if (!file.path.startsWith('knowledge/')) continue;
    try {
      const doc = parseKnowledgeFile(file.path, file.content) as unknown;
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
      const record = doc as any;
      if (!['application', 'role', 'screen', 'workflow', 'navigation_rules'].includes(record.kind) || typeof record.id !== 'string') continue;
      rows.push({ path: file.path, doc: record, isDraft: file.is_draft });
    } catch { /* invalid YAML remains visible in project validation */ }
  }
  return rows.sort((a, b) => String(a.doc.kind).localeCompare(String(b.doc.kind)) || String(a.doc.name ?? a.doc.id).localeCompare(String(b.doc.name ?? b.doc.id)));
}

function matches(value: unknown, kind: string, id: string): value is string {
  return typeof value === 'string' && (value === id || value === kind + ':' + id);
}
function replaceRef(value: string, kind: string, oldId: string, newId: string): string {
  return value === kind + ':' + oldId ? kind + ':' + newId : newId;
}

/** Only inspect known typed reference fields. Arbitrary user-authored condition payloads remain opaque. */
export function findKnowledgeReferences(records: KnowledgeRecord[], kind: 'screen' | 'role' | 'workflow' | 'element', id: string, ownerScreen?: string): KnowledgeReference[] {
  const refs: KnowledgeReference[] = [];
  const add = (record: KnowledgeRecord, field: string, value: unknown, refKind: string, refId: string, valueKind: KnowledgeReference['kind'] = refKind as KnowledgeReference['kind']) => {
    if (matches(value, refKind, refId)) refs.push({ path: record.path, field, kind: valueKind, value: value as string });
  };
  for (const row of records) {
    const d = row.doc;
    if (kind === 'screen') {
      if (d.kind === 'application') {
        add(row, 'start_screen', d.start_screen, 'screen', id);
        (d.route_patterns ?? []).forEach((route: any, i: number) => add(row, 'route_patterns[' + i + '].screen', route?.screen, 'screen', id));
      }
      if (d.kind === 'screen') (d.actions ?? []).forEach((action: any, i: number) => add(row, 'actions[' + i + '].effect.navigates_to', action?.effect?.navigates_to, 'screen', id));
      if (d.kind === 'workflow') {
        add(row, 'start_screen', d.start_screen, 'screen', id);
        add(row, 'end_screen', d.end_screen, 'screen', id);
        const target = (value: any, field: string) => { if (value && typeof value === 'object') add(row, field, value.screen, 'screen', id); };
        (d.preconditions ?? []).forEach((check: any, i: number) => target(check?.target, 'preconditions[' + i + '].target.screen'));
        (d.steps ?? []).forEach((step: any, i: number) => target(step?.target, 'steps[' + i + '].target.screen'));
      }
      if (d.kind === 'navigation_rules') (d.rules ?? []).forEach((rule: any, i: number) => {
        add(row, 'rules[' + i + '].from', rule?.from, 'screen', id);
        add(row, 'rules[' + i + '].to', rule?.to, 'screen', id);
      });
    }
    if (kind === 'role' && d.kind === 'workflow') add(row, 'requires.role', d.requires?.role, 'role', id);
    if (kind === 'workflow' && d.kind === 'workflow') (d.steps ?? []).forEach((step: any, i: number) => {
      if (step?.action === 'run_flow') add(row, 'steps[' + i + '].workflow_id', step.workflow_id, 'workflow', id);
    });
    if (kind === 'element') {
      if (d.kind === 'screen') (d.actions ?? []).forEach((action: any, i: number) => {
        if (action?.element === id && (!ownerScreen || d.id === ownerScreen)) refs.push({ path: row.path, field: 'actions[' + i + '].element', kind: 'element', value: id });
      });
      if (d.kind === 'workflow') {
        const target = (value: any, field: string) => {
          if (value && typeof value === 'object' && typeof value.screen === 'string' && (!ownerScreen || matches(value.screen, 'screen', ownerScreen)) && value.element === id)
            refs.push({ path: row.path, field, kind: 'element', value: id });
        };
        (d.preconditions ?? []).forEach((check: any, i: number) => target(check?.target, 'preconditions[' + i + '].target.element'));
        (d.steps ?? []).forEach((step: any, i: number) => target(step?.target, 'steps[' + i + '].target.element'));
      }
    }
  }
  return refs;
}

export function rewriteKnowledgeReferences(records: KnowledgeRecord[], kind: 'screen' | 'role' | 'workflow' | 'element', oldId: string, newId: string, ownerScreen?: string): Map<string, string> {
  const changed = new Map<string, string>();
  for (const row of records) {
    const d = structuredClone(row.doc);
    const change = (value: unknown): string | undefined => matches(value, kind, oldId) ? replaceRef(value as string, kind, oldId, newId) : undefined;
    if (kind === 'screen') {
      if (d.kind === 'application') {
        d.start_screen = change(d.start_screen) ?? d.start_screen;
        for (const route of d.route_patterns ?? []) route.screen = change(route.screen) ?? route.screen;
      }
      if (d.kind === 'screen') for (const action of d.actions ?? []) if (action.effect) action.effect.navigates_to = change(action.effect.navigates_to) ?? action.effect.navigates_to;
      if (d.kind === 'workflow') {
        d.start_screen = change(d.start_screen) ?? d.start_screen;
        d.end_screen = change(d.end_screen) ?? d.end_screen;
        for (const check of d.preconditions ?? []) if (check.target) check.target.screen = change(check.target.screen) ?? check.target.screen;
        for (const step of d.steps ?? []) if (step.target && typeof step.target === 'object') step.target.screen = change(step.target.screen) ?? step.target.screen;
      }
      if (d.kind === 'navigation_rules') for (const rule of d.rules ?? []) {
        rule.from = change(rule.from) ?? rule.from;
        rule.to = change(rule.to) ?? rule.to;
      }
    }
    if (kind === 'role' && d.kind === 'workflow' && d.requires) d.requires.role = change(d.requires.role) ?? d.requires.role;
    if (kind === 'workflow' && d.kind === 'workflow') for (const step of d.steps ?? []) if (step.action === 'run_flow') step.workflow_id = change(step.workflow_id) ?? step.workflow_id;
    if (kind === 'element') {
      if (d.kind === 'screen' && (!ownerScreen || d.id === ownerScreen)) for (const action of d.actions ?? []) if (action.element === oldId) action.element = newId;
      if (d.kind === 'workflow') {
        const target = (value: any) => { if (value && typeof value === 'object' && value.element === oldId && (!ownerScreen || matches(value.screen, 'screen', ownerScreen))) value.element = newId; };
        for (const check of d.preconditions ?? []) target(check.target);
        for (const step of d.steps ?? []) target(step.target);
      }
    }
    if (JSON.stringify(d) !== JSON.stringify(row.doc)) changed.set(row.path, d.kind === 'workflow' ? dumpWorkflow(d as WorkflowDoc, row.path) : stringify(d, { indent: 2, lineWidth: 108 }));
  }
  return changed;
}

export function newKnowledgeDocument(kind: 'application' | 'role' | 'screen' | 'navigation_rules', id: string): any {
  const common = { schema_version: 1, id, name: id };
  if (kind === 'application') return { ...common, kind, route_patterns: [] };
  if (kind === 'role') return { ...common, kind, permissions: [] };
  if (kind === 'screen') return { ...common, kind, elements: [], actions: [], landmarks: [] };
  return { schema_version: 1, kind, id, name: id, rules: [] };
}
