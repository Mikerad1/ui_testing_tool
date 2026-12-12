import { parse, stringify } from 'yaml';

export type WorkflowDoc = { schema_version: 1; kind: 'workflow'; id: string; name: string; steps: any[]; start_screen?: string; end_screen?: string; requires?: { role?: string; environment?: string[] }; preconditions?: any[]; on_failure?: { capture?: ('snapshot' | 'screenshot' | 'console_errors')[]; stop?: true }; control_flow?: { start: string }; inputs?: Record<string, any>; outputs?: Record<string, any>; variables?: Record<string, any>; [key: string]: any };
export type WorkflowFile = { path: string; doc: WorkflowDoc; isDraft: boolean };
export type FlowEdge = { from: string; to: string; label?: string };
export type DiagramPoint = { x: number; y: number };

export function readWorkflowFiles(files: Array<{ path: string; content: string; is_draft?: boolean }>): WorkflowFile[] {
  const result: WorkflowFile[] = [];
  for (const file of files) {
    let raw: unknown;
    try { raw = parseKnowledgeFile(file.path, file.content); } catch { continue; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as any).kind !== 'workflow') continue;
    const doc = raw as WorkflowDoc;
    if (typeof doc.id !== 'string' || typeof doc.name !== 'string' || !Array.isArray(doc.steps) || doc.steps.some(step=>!step||typeof step!=='object'||typeof step.id!=='string')) continue;
    result.push({ path: file.path, doc, isDraft: file.is_draft === true });
  }
  return result.sort((a, b) => a.doc.name.localeCompare(b.doc.name) || a.doc.id.localeCompare(b.doc.id));
}

export function parseKnowledgeFile(path: string, content: string): unknown {
  return /\.json$/i.test(path) ? JSON.parse(content) : parse(content, { uniqueKeys: true, maxAliasCount: 25 });
}

export function dumpWorkflow(doc: WorkflowDoc, path = 'workflow.yaml'): string {
  return /\.json$/i.test(path) ? JSON.stringify(doc, null, 2) + '\n' : stringify(doc, { indent: 2, lineWidth: 108 });
}

export function nodeKind(step: any): 'action' | 'decision' | 'choice' | 'run_flow' | 'verify' | 'unsupported' {
  if (step.action === 'decision') return 'decision';
  if (step.action === 'choice') return 'choice';
  if (step.action === 'run_flow') return 'run_flow';
  if (step.action === 'assert') return 'verify';
  if (['navigate', 'click', 'fill', 'type', 'press', 'select', 'scroll', 'wait'].includes(step.action)) return 'action';
  return 'unsupported';
}

export function nodeTitle(step: any): string {
  if (typeof step.label === 'string' && step.label.trim()) return step.label.trim();
  if (step.action === 'decision') return 'Decision';
  if (step.action === 'choice') return 'Branch on choice';
  if (step.action === 'run_flow') return 'Run flow';
  if (step.action === 'assert') return 'Verify';
  const labels: Record<string, string> = { navigate: 'Navigate', click: 'Click', fill: 'Fill field', type: 'Type text', press: 'Press key', select: 'Select option', scroll: 'Scroll', wait: 'Wait' };
  return labels[step.action] ?? 'Unsupported step';
}

export function changeWorkflowAction(step: Record<string, any>, action: string): void {
  const defaults: Record<string, Record<string, any>> = { navigate: { path: '/' }, click: { target: { by: 'label', value: 'Button' } }, fill: { target: { by: 'label', value: 'Field' }, value: '' }, type: { target: { by: 'label', value: 'Field' }, value: '' }, press: { target: { by: 'label', value: 'Field' }, key: 'Enter' }, select: { target: { by: 'label', value: 'Field' }, value: '' }, scroll: { direction: 'down' }, wait: { condition: 'visible', target: { by: 'label', value: 'Element' } }, choice: { target: { by: 'role', role: 'combobox', name: 'Choice control' }, branches: [{ id: 'choice-a', label: 'First option', match: { value: 'first' }, next: 'continue' }, { id: 'choice-b', label: 'Second option', match: { value: 'second' }, next: 'continue' }] } };
  const knownStepFields = ['action', 'path', 'target', 'value', 'key', 'direction', 'amount', 'condition', 'max_attempts', 'expected', 'match', 'capture_as', 'variable', 'operator', 'on_true', 'on_false', 'branches', 'fallback', 'workflow_id', 'inputs', 'outputs'];
  for (const key of knownStepFields) delete step[key];
  Object.assign(step, { action }, defaults[action] ?? {});
}

export function flowEdges(doc: WorkflowDoc): FlowEdge[] {
  if (doc.control_flow) return doc.steps.flatMap(step => step.action === 'decision'
    ? [{ from: step.id, to: step.on_true, label: 'Yes' }, { from: step.id, to: step.on_false, label: 'No' }]
    : step.action === 'choice'
      ? [...(Array.isArray(step.branches)?step.branches:[]).filter(Boolean).map((branch: any) => ({ from: step.id, to: branch.next, label: branch.label })), ...(step.fallback ? [{ from: step.id, to: step.fallback.next, label: step.fallback.label }] : [])]
    : step.next ? [{ from: step.id, to: step.next }] : []);
  return doc.steps.slice(0, -1).map((step, index) => ({ from: step.id, to: doc.steps[index + 1]!.id }));
}

export function connectGraph(doc: WorkflowDoc, startIfMissing = true): void {
  if (!doc.control_flow) {
    const steps = doc.steps;
    doc.control_flow = { start: steps[0]?.id ?? '' };
    for (let index = 0; index < steps.length - 1; index++) steps[index]!.next = steps[index + 1]!.id;
  }
  if (startIfMissing && !doc.control_flow.start && doc.steps[0]) doc.control_flow.start = doc.steps[0].id;
}

/** Replace a recorder's fixed select action with a value-free, read-only choice router. */
export function replaceFixedSelectWithChoice(doc: WorkflowDoc, stepId: string): boolean {
  const step=doc.steps.find(item=>item.id===stepId) as any;if(!step||step.action!=='select')return false;
  connectGraph(doc);const target=structuredClone(step.target);let next=step.next;
  if(!next){let n=1;do{next=`step_${n++}`;}while(doc.steps.some(item=>item.id===next));doc.steps.push({id:next,label:'Continue after choice',action:'assert',condition:'visible',target} as any);}
  const branchIds=new Set(doc.steps.flatMap(item=>item.action==='choice'?item.branches.map((branch:any)=>branch.id):[]));let n=1,first='',second='';do{first=`branch_${n++}`;}while(branchIds.has(first));do{second=`branch_${n++}`;}while(branchIds.has(second));
  step.action='choice';delete step.value;delete step.next;
  step.branches=[{id:first,label:'First option (edit annotation)',match:{value:'REPLACE_WITH_STABLE_VALUE'},next},{id:second,label:'Second option (edit annotation)',match:{value:'REPLACE_WITH_STABLE_VALUE'},next}];
  delete step.fallback;step.notes=[step.notes,'Read-only branch point. Restore alternate test states manually; this node never selects an option.'].filter(Boolean).join(' ').slice(0,1000);
  return true;
}

export function automaticLayout(doc: WorkflowDoc): Record<string, DiagramPoint> {
  const ids = new Set(doc.steps.map(step => step.id));
  const edges = flowEdges(doc).filter(edge => ids.has(edge.from) && ids.has(edge.to));
  const start = ids.has(doc.control_flow?.start ?? '') ? doc.control_flow!.start : doc.steps[0]?.id;
  const levels = new Map<string, number>();
  if (start) levels.set(start, 0);
  const queues: string[][] = start ? [[start]] : [];
  while (queues.length) {
    const current = queues.shift()!;
    const source = current[0]!;
    const level = levels.get(source) ?? 0;
    for (const edge of edges.filter(item => item.from === source)) {
      if (levels.has(edge.to)) continue;
      levels.set(edge.to, level + 1);
      queues.push([edge.to]);
    }
  }
  const byLevel = new Map<number, string[]>();
  for (const step of doc.steps) {
    const level = levels.get(step.id) ?? Math.max(0, levels.size);
    const group = byLevel.get(level) ?? []; group.push(step.id); byLevel.set(level, group);
  }
  const points: Record<string, DiagramPoint> = {};
  for (const [level, idsAtLevel] of byLevel) idsAtLevel.forEach((id, row) => { points[id] = { x: 64 + level * 330, y: 64 + row * 180 }; });
  return points;
}

const layoutPrefix = 'umb-studio-flow-layout:';
export function readLayout(projectId: string, flowId: string, doc: WorkflowDoc): Record<string, DiagramPoint> {
  const automatic = automaticLayout(doc);
  try {
    const raw = localStorage.getItem(`${layoutPrefix}${projectId}:${flowId}`);
    if (!raw || raw.length > 64_000) return automatic;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const [id, value] of Object.entries(parsed)) {
      if (!doc.steps.some(step => step.id === id) || !value || typeof value !== 'object') continue;
      const point = value as Record<string, unknown>;
      if (Number.isFinite(point['x']) && Number.isFinite(point['y']) && Number(point['x']) >= 0 && Number(point['y']) >= 0 && Number(point['x']) <= 20_000 && Number(point['y']) <= 20_000) automatic[id] = { x: Number(point['x']), y: Number(point['y']) };
    }
  } catch { /* Layout is optional presentation metadata; malformed data cannot change a workflow. */ }
  return automatic;
}

export function writeLayout(projectId: string, flowId: string, points: Record<string, DiagramPoint>): void {
  try { localStorage.setItem(`${layoutPrefix}${projectId}:${flowId}`, JSON.stringify(points)); } catch { /* Storage may be disabled or full. */ }
}

export function createWorkflow(id: string): WorkflowDoc {
  const first = 'start';
  return { schema_version: 1, kind: 'workflow', id, name: 'New workflow', steps: [{ id: first, label: 'Open the app', action: 'navigate', path: '/' }], control_flow: { start: first } };
}
