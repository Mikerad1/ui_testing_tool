/** Shared definitions for the Studio tools panel and the desktop command worker. */
export type Field = { key: string; label: string; kind?: 'boolean' | 'number' | 'select' | 'lines'; flag?: string; options?: string[]; required?: boolean; default?: string | boolean; min?: number; max?: number };
export type DesktopCommand = { id: string; label: string; group: string; description: string; words: string[]; fields: Field[]; config?: boolean; stop?: boolean; confirm?: boolean; json?: boolean };
const runtime: Field = { key: 'runtime', label: 'Agent runtime', kind: 'select', options: ['codex', 'copilot', 'claude'], required: true };
const scope: Field = { key: 'scope', label: 'Scope', kind: 'select', options: ['project', 'user'], required: true };
const skill: Field = { key: 'skill', label: 'Skill', kind: 'select', flag: '--skill', options: ['umb-ui-testing', 'umb-qa-workflow'], default: 'umb-ui-testing' };
const positional = (key: string, label: string): Field => ({ key, label, required: true });
const flag = (key: string, label: string, value: string): Field => ({ key, label, flag: value, kind: 'boolean' });
const json = flag('json', 'Include JSON output', '--json');

export const desktopCommands: DesktopCommand[] = [
  { id: 'doctor', label: 'Project diagnostics', group: 'Diagnostics', description: 'Check configuration, database and browser readiness.', words: ['doctor'], fields: [json], config: true },
  { id: 'memory-doctor', label: 'Memory diagnostics', group: 'Diagnostics', description: 'Check the memory runtime and database.', words: ['memory', 'doctor'], fields: [json], config: true },
  { id: 'knowledge-validate', label: 'Validate knowledge', group: 'Knowledge', description: 'Validate the project YAML and references.', words: ['knowledge', 'validate'], fields: [json], config: true },
  { id: 'knowledge-reload', label: 'Reload knowledge', group: 'Knowledge', description: 'Reconcile the graph with the project YAML. Removed sources can tombstone records.', words: ['knowledge', 'reload'], fields: [], config: true, stop: true, confirm: true },
  { id: 'knowledge-proposals', label: 'Locator proposals', group: 'Knowledge', description: 'List pending and historical locator proposals.', words: ['knowledge', 'proposals'], fields: [], config: true, stop: true },
  { id: 'knowledge-confirm', label: 'Review locator proposal', group: 'Knowledge', description: 'Review a manually edited locator and validate the YAML before accepting.', words: ['knowledge', 'confirm-locator'], fields: [positional('proposal', 'Proposal ID')], config: true, stop: true, confirm: true },
  { id: 'workflow-verify', label: 'Verify workflow export', group: 'Workflows', description: 'Approve export eligibility for a successful run and the current workflow revision.', words: ['workflow', 'verify'], fields: [positional('workflow', 'Workflow ID'), { key: 'run', label: 'Run ID', flag: '--run-id', required: true }], config: true, stop: true, confirm: true },
  { id: 'workflow-export', label: 'Export Playwright spec', group: 'Workflows', description: 'Write a new verified spec in the project. Existing files are never overwritten.', words: ['workflow', 'export'], fields: [positional('workflow', 'Workflow ID'), { key: 'output', label: 'Project relative .spec.ts path', flag: '--output', required: true }], config: true, stop: true, confirm: true },
  { id: 'memory-reindex', label: 'Preview memory reindex', group: 'Memory', description: 'Run a bounded read only preview of memory reprocessing.', words: ['memory', 'reindex', '--dry-run'], fields: [{ key: 'limit', label: 'Record limit', kind: 'number', flag: '--limit', default: '100', min: 1, max: 1000 }], config: true },
  { id: 'memory-backfill', label: 'Memory backfill', group: 'Memory', description: 'Run the separately gated bulk maintenance operation. The existing gate still applies.', words: ['memory', 'backfill'], fields: [], config: true, stop: true, confirm: true },
  { id: 'agent-list', label: 'List agent skills', group: 'Agent skills', description: 'Show installed skills for all supported agent runtimes.', words: ['agent', 'list'], fields: [skill] },
  { id: 'agent-doctor', label: 'Agent diagnostics', group: 'Agent skills', description: 'Check the selected agent skill installation.', words: ['agent', 'doctor'], fields: [{ ...runtime, flag: '--runtime' }, { ...scope, flag: '--scope', required: false }, skill, json] },
  { id: 'agent-install', label: 'Install agent skill', group: 'Agent skills', description: 'Preview installation before changing the selected skill files.', words: ['agent', 'install'], fields: [{ ...runtime, flag: '--runtime' }, { ...scope, flag: '--scope' }, skill, flag('dryRun', 'Preview only', '--dry-run'), flag('force', 'Back up and replace a different skill', '--force')], confirm: true },
  { id: 'agent-uninstall', label: 'Uninstall agent skill', group: 'Agent skills', description: 'Remove only unchanged skill files.', words: ['agent', 'uninstall'], fields: [{ ...runtime, flag: '--runtime' }, { ...scope, flag: '--scope' }, skill, flag('dryRun', 'Preview only', '--dry-run')], confirm: true },
  { id: 'jira-comment', label: 'Jira screenshot comment', group: 'Jira', description: 'Preview a local screenshot comment. Publishing requires a separate confirmation.', words: ['jira', 'comment'], fields: [positional('issue', 'Issue key'), { key: 'site', label: 'Jira site origin', flag: '--site', required: true }, { key: 'images', label: 'Managed image paths, one per line', kind: 'lines', flag: '--image', required: true }, flag('write', 'Publish to Jira', '--write'), flag('wiki', 'Experimental inline wiki', '--experimental-inline-wiki'), flag('table', 'Experimental table', '--table'), { key: 'emailEnv', label: 'Email environment variable', flag: '--email-env', default: 'JIRA_EMAIL' }, { key: 'tokenEnv', label: 'Token environment variable', flag: '--token-env', default: 'JIRA_API_TOKEN' }], config: true, confirm: true },
];

export function commandArguments(id: string, values: Record<string, unknown>): { command: DesktopCommand; args: string[] } {
  const command = desktopCommands.find(item => item.id === id);
  if (!command || !values || typeof values !== 'object' || Array.isArray(values)) throw Error('Unknown desktop command.');
  if (Object.keys(values).some(key => !command.fields.some(field => field.key === key))) throw Error('Unknown command option.');
  const args = [...command.words];
  for (const field of command.fields) {
    const raw = values[field.key] ?? field.default;
    if (field.kind === 'boolean') { if (raw !== undefined && typeof raw !== 'boolean') throw Error(`Invalid ${field.label}.`); if (raw) args.push(field.flag!); continue; }
    const value = raw === undefined ? '' : String(raw).trim();
    if (!value) { if (field.required) throw Error(`${field.label} is required.`); continue; }
    if (value.length > 4096 || value.startsWith('-') || /[\0\r]/.test(value)) throw Error(`Invalid ${field.label}.`);
    if (field.options && !field.options.includes(value)) throw Error(`Invalid ${field.label}.`);
    if (field.kind === 'number' && (!/^\d+$/.test(value) || Number(value) < (field.min ?? 0) || Number(value) > (field.max ?? Number.MAX_SAFE_INTEGER))) throw Error(`Invalid ${field.label}.`);
    const parts = field.kind === 'lines' ? value.split('\n').map(item => item.trim()).filter(Boolean) : [value];
    if (!parts.length || parts.length > 100 || parts.some(part => part.startsWith('-'))) throw Error(`Invalid ${field.label}.`);
    for (const part of parts) { if (field.flag) args.push(field.flag); args.push(part); }
  }
  return { command, args };
}
