import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, safePath } from '../config/config.js';
import { acquireProjectLock } from '../security/project-lock.js';
import { Store } from '../memory/store.js';
import { createProjectLearningWriter } from '../memory/runtime.js';
import { reconcile } from '../knowledge/reconcile.js';
import { confirmWorkflowLocatorProposal } from '../knowledge/locator-proposals.js';
import { StudioDraftManager } from '../studio/drafts.js';
import { commandArguments } from './commands.js';

type Request = { id: string; values: Record<string, unknown>; configPath: string; mode: 'preview' | 'run'; fingerprint?: string };
const cli = fileURLToPath(new URL('../cli/index.js', import.meta.url));
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function cliCommand(args: string[], cwd: string) {
  return new Promise<{ ok: boolean; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', truncated = false;
    const collect = (chunk: Buffer) => { if (output.length < 2_000_000) output += chunk.toString('utf8').slice(0, 2_000_000 - output.length); else truncated = true; };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    child.once('error', reject);
    child.once('close', code => resolve({ ok: code === 0, output: output + (truncated ? '\nOutput was truncated.' : '') }));
  });
}

async function reviewOperation(request: Request, root: string) {
  const { config } = await loadConfig(request.configPath);
  const lock = await acquireProjectLock(root, config.project.id, config.memory.database);
  let store: Store | undefined;
  let writer: Awaited<ReturnType<typeof createProjectLearningWriter>> | undefined;
  try {
    const knowledge = await safePath(root, config.knowledge.path);
    if (await new StudioDraftManager({ projectRoot: root, configPath: path.resolve(request.configPath), knowledgeRoot: knowledge }).recoverBeforeStartup()) throw Error('Studio recovery completed. Reopen the project before continuing.');
    const db = await safePath(root, config.memory.database);
    await mkdir(path.dirname(db), { recursive: true });
    store = await Store.open(db, config.project.id, config.memory.environment ?? 'legacy');
    writer = await createProjectLearningWriter(store, config, root);
    if (request.id === 'workflow-verify') {
      await reconcile(knowledge, store, writer);
      const eligible = store.workflowExportEligibility(String(request.values.workflow), String(request.values.run));
      if (!eligible) throw Error('Workflow and run are not eligible for export verification.');
      const fingerprint = digest(eligible);
      if (request.mode === 'preview') return { ok: true, fingerprint, output: `Workflow ${request.values.workflow}, run ${request.values.run}\nSource ${eligible.contentHash.slice(0, 12)}\nVerify export eligibility for the current revision? Generated source still requires review.` };
      if (fingerprint !== request.fingerprint) throw Error('Workflow changed. Review it again before verifying.');
      if (!store.verifyWorkflowExport(String(request.values.workflow), String(request.values.run))) throw Error('Workflow verification became stale.');
      return { ok: true, output: 'Workflow export verification recorded for the current YAML hash.' };
    }
    const proposal = store.getWorkflowLocatorProposal(String(request.values.proposal)) as Record<string, unknown> | undefined;
    if (!proposal) throw Error('Unknown locator proposal.');
    const fingerprint = digest(proposal);
    if (request.mode === 'preview') return { ok: true, fingerprint, output: `Proposal ${request.values.proposal}\nStatus: ${proposal.status}\nSource: ${proposal.source_path}\nPrior: ${proposal.previous_locator_json}\nCandidate: ${proposal.candidate_locator_json}\nThe source must already contain the reviewed edit. This action validates and reconciles it.` };
    if (fingerprint !== request.fingerprint) throw Error('Locator proposal changed. Review it again.');
    const result = await confirmWorkflowLocatorProposal(store, String(request.values.proposal), knowledge, writer);
    return { ok: result.status === 'accepted', output: `Locator proposal ${result.status}.` };
  } finally {
    try { await writer?.close(); } finally { try { store?.close(); } finally { await lock.release(); } }
  }
}

async function execute(request: Request) {
  const { command, args } = commandArguments(request.id, request.values);
  if (!path.isAbsolute(request.configPath) || !['preview', 'run'].includes(request.mode)) throw Error('Invalid desktop command request.');
  const root = path.dirname(request.configPath);
  if (request.id === 'workflow-verify' || request.id === 'knowledge-confirm') return reviewOperation(request, root);
  if (request.mode === 'preview') {
    if (request.id === 'jira-comment') {
      const previewArgs = args.filter(arg => arg !== '--write');
      return cliCommand([...previewArgs, '--config', request.configPath], root);
    }
    if (request.id === 'agent-install' || request.id === 'agent-uninstall') {
      return cliCommand(args.includes('--dry-run') ? args : [...args, '--dry-run'], root);
    }
    return { ok: true, output: `${command.label}\n${command.description}\n${args.join(' ')}` };
  }
  return cliCommand(command.config ? [...args, '--config', request.configPath] : args, root);
}

let input = '';
for await (const chunk of process.stdin) {
  input += chunk.toString();
  if (input.length > 64_000) throw Error('Desktop command request is too large.');
}
try { process.stdout.write(JSON.stringify(await execute(JSON.parse(input) as Request))); }
catch (error) { process.stdout.write(JSON.stringify({ ok: false, output: error instanceof Error ? error.message : 'Desktop command failed.' })); process.exitCode = 1; }
