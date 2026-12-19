import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { commandArguments } from './commands.js';
import * as updater from './update.js';

const compiled = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.UMB_DESKTOP_DATA!;
const version = process.env.UMB_DESKTOP_VERSION || '0.0.0';
type Workspace = { kind: 'project' | 'instance'; path: string; watch?: boolean };
type Connection = { origin: string; operatorCode: string; token: string; projects: { id: string; name: string; configPath: string }[] };
type Reply = { resolve: (value: any) => void; reject: (error: Error) => void };
let host: ChildProcess | undefined, current: Workspace | undefined, connection: Connection | undefined;
let endpoint: { endpoint: string; token: string } | undefined, release: updater.DesktopRelease | undefined;
let sessions = 0, busy = false, nextId = 0, lastEngine = 'chromium', progress = '', lastResult: unknown;
let recent: Workspace[] = [];
const hostPending = new Map<number, Reply>(), nativePending = new Map<number, Reply>();
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Desktop operation failed.';
function native(method: string, data: unknown = {}) {
  const id = ++nextId;
  return new Promise<any>((resolve, reject) => { nativePending.set(id, { resolve, reject }); send({ nativeId: id, method, data }); });
}
function hostRequest(method: string, data: unknown = {}) {
  if (!host?.connected) return Promise.reject(Error('The local UMB service is not running.'));
  const id = ++nextId;
  return new Promise<any>((resolve, reject) => {
    hostPending.set(id, { resolve, reject });
    host!.send({ id, method, data }, error => { if (error) { hostPending.delete(id); reject(error); } });
  });
}
function spawnHost() {
  const child = spawn(process.execPath, [path.join(compiled, 'desktop', 'host.js')], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  host = child;
  child.stdout?.resume(); child.stderr?.resume();
  child.on('message', (raw: any) => {
    if (raw.event === 'progress') progress = String(raw.data).slice(-2000);
    if (raw.event === 'sessions') sessions = Number(raw.data);
    if (raw.event === 'browser') lastEngine = String(raw.data);
    if (raw.event === 'approval') {
      const { approvalId, prompt } = raw.data;
      void native('confirm', { title: 'Approve browser action?', message: String(prompt).slice(0, 4000), accept: 'Approve', cancel: 'Deny' })
        .then(approved => { if (child.connected) child.send({ type: 'approval', approvalId, approved: approved === true }); },
          () => { if (child.connected) child.send({ type: 'approval', approvalId, approved: false }); });
    }
    const waiter = hostPending.get(raw.id);
    if (waiter) { hostPending.delete(raw.id); if (raw.error) waiter.reject(Error(raw.error)); else waiter.resolve(raw.result); }
  });
  const ended = () => {
    if (host !== child) return;
    host = undefined; connection = undefined; endpoint = undefined; sessions = 0;
    for (const [id, waiter] of hostPending) { hostPending.delete(id); waiter.reject(Error('The local UMB service stopped.')); }
  };
  child.once('error', ended); child.once('exit', ended);
}
async function stopHost() {
  const child = host;
  if (child) {
    try { if (child.connected) await hostRequest('stop'); }
    finally { if (child.connected) child.disconnect(); child.kill(); if (host === child) host = undefined; }
  }
  sessions = 0; connection = undefined; endpoint = undefined;
}
async function confirmStop(message: string) {
  return native('confirm', { title: 'Stop the local service?', message,
    detail: sessions ? `${sessions} connected agent session(s) will be disconnected. Unsaved Studio work may be lost.` : 'Unsaved Studio work may be lost.',
    accept: 'Continue', cancel: 'Cancel' });
}
async function fallbackToken() {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, 'mcp-token');
  try { const token = (await readFile(file, 'utf8')).trim(); if (/^[a-f0-9]{64}$/.test(token)) return token; } catch {}
  const token = randomBytes(32).toString('hex');
  await writeFile(file, token, { mode: 0o600 });
  return token;
}
async function remember(item: Workspace) {
  recent = [item, ...recent.filter(entry => entry.path !== item.path || entry.kind !== item.kind)].slice(0, 12);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dataDir, 'projects.json'), JSON.stringify(recent), { mode: 0o600 });
}
async function navigate(hash = '') {
  if (!connection) throw Error('Open a workspace first.');
  // A fresh query forces a full navigation after the local service restarts.
  const revision = randomBytes(8).toString('hex');
  await native('navigate', { url: `${connection.origin}/studio/?desktop=${revision}${hash ? `#${hash}` : ''}`, origin: connection.origin });
}
async function openWorkspace(item: Workspace, show = true) {
  if (host && !(await confirmStop('Switching workspaces will stop the local MCP service.'))) return false;
  await stopHost();
  current = item; progress = 'Starting the local service…'; spawnHost();
  try {
    connection = await hostRequest('start', { configPath: item.path, instance: item.kind === 'instance', fallbackToken: await fallbackToken(), watch: Boolean(item.watch) });
    await remember(item);
    if (show) await navigate();
    progress = '';
    return true;
  } catch (error) { await stopHost().catch(() => {}); throw error; }
}
function runNode(script: string, args: string[], cwd: string, input = '') {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { if (out.length < 3_000_000) out += chunk.toString().slice(0, 3_000_000 - out.length); });
    child.stderr.on('data', chunk => { if (err.length < 100_000) err += chunk.toString().slice(0, 100_000 - err.length); });
    child.once('error', reject); child.once('close', code => resolve({ code, out, err }));
    child.stdin.on('error', () => {}); child.stdin.end(input);
  });
}
async function worker(id: string, values: unknown, configPath: string, mode: string, fingerprint?: string) {
  const result = await runNode(path.join(compiled, 'desktop', 'command.js'), [], path.dirname(configPath), JSON.stringify({ id, values, configPath, mode, fingerprint }));
  try { return JSON.parse(result.out); } catch { return { ok: false, output: result.err || 'The command could not complete.' }; }
}
function projectPath(id: string) {
  const project = connection?.projects.find(p => p.id === id) || (connection?.projects.length === 1 ? connection.projects[0] : undefined);
  if (!project?.configPath) throw Error('Select an open project first.');
  return project.configPath;
}
async function runTool(id: string, values: Record<string, unknown>, projectId: string) {
  const { command } = commandArguments(id, values);
  const configPath = projectPath(projectId), item = current;
  if (command.stop && !(await confirmStop(`${command.label} needs exclusive project access. Temporarily stop MCP?`))) return { ok: false, output: 'Cancelled.' };
  if (command.stop) await stopHost();
  try {
    const confirm = command.confirm && !values['dryRun'] && (id !== 'jira-comment' || values['write'] === true);
    let fingerprint: string | undefined;
    if (confirm) {
      const preview = await worker(id, values, configPath, 'preview');
      if (!preview.ok) return preview;
      fingerprint = preview.fingerprint;
      if (!(await native('confirm', { title: command.label, message: `Confirm ${command.label.toLowerCase()}?`, detail: String(preview.output).slice(0, 6000), accept: 'Confirm', cancel: 'Cancel' }))) return { ok: false, output: 'Cancelled.' };
    }
    return await worker(id, values, configPath, 'run', fingerprint);
  } finally {
    if (command.stop && item) {
      try { await openWorkspace(item, false); setTimeout(() => { void navigate('tools').catch(error => { progress = errorText(error); }); }, 500); }
      catch (error) { progress = `Could not reopen the project. ${errorText(error)}`; await native('home'); }
    }
  }
}
async function checkUpdate() {
  if (process.env.UMB_DESKTOP_PACKAGED !== '1' || process.env.UMB_NO_UPDATE_CHECK === '1') return { message: 'Release checks are disabled in this session.' };
  try { release = await updater.latest(version); }
  catch (error) { release = undefined; return { message: errorText(error) }; }
  return release ? { version: release.version } : { message: 'UMB is up to date.' };
}
async function dispatch(method: string, args: any[]): Promise<unknown> {
  switch (method) {
    case 'recent': return recent;
    case 'status': return { sessions, watch: Boolean(current?.watch), endpoint: Boolean(endpoint), progress };
    case 'last-result': return lastResult;
    case 'update': return checkUpdate();
    case 'ensure-session': if (!connection) throw Error('The local service is not running.'); return connection.operatorCode;
    case 'open': {
      const kind = args[0]; if (!['project', 'instance'].includes(kind)) throw Error('Invalid workspace type.');
      const selected = await native('pick', { kind });
      return selected ? openWorkspace({ kind, path: selected }) : false;
    }
    case 'open-recent': if (!Number.isSafeInteger(args[0]) || !recent[args[0]]) throw Error('Unknown workspace.'); return openWorkspace(recent[args[0]]!);
    case 'diagnose': {
      if (!['doctor', 'memory-doctor', 'knowledge-validate'].includes(args[0])) throw Error('Unknown diagnostic.');
      const selected = await native('pick', { kind: 'project' }); if (!selected) return false;
      const { args: command } = commandArguments(args[0], {});
      const result = await runNode(path.join(compiled, 'cli', 'index.js'), [...command, '--config', selected], path.dirname(selected));
      return result.out + result.err || 'The diagnostic produced no output.';
    }
    case 'create': {
      const values = args[0];
      if (!values || typeof values.project !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(values.project) || typeof values.url !== 'string') throw Error('Enter a valid project ID and URL.');
      const url = new URL(values.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('Use an HTTP or HTTPS URL without credentials.');
      const folder = await native('pick', { kind: 'folder' }); if (!folder) return false;
      const result = await runNode(path.join(compiled, 'cli', 'index.js'), ['init', '--project', values.project, '--url', url.href, '--yes', ...(values.starter === true ? ['--starter-knowledge'] : [])], folder);
      if (result.code !== 0) throw Error(result.err || result.out || 'Project creation failed.');
      return openWorkspace({ kind: 'project', path: path.join(folder, 'umb.config.yaml') });
    }
    case 'home':
      if (host && !(await confirmStop('Return to the workspace launcher and stop MCP?'))) return false;
      await stopHost(); current = undefined; await native('home'); return true;
    case 'dependencies': {
      if (process.platform !== 'linux') throw Error('This action is available on Linux.');
      if (!(await native('confirm', { title: 'Install browser dependencies?', message: 'Your system may request administrator access.', accept: 'Continue', cancel: 'Cancel' }))) return false;
      if (!host) spawnHost();
      try { await hostRequest('install-deps', { engine: lastEngine }); } finally { if (!connection) await stopHost(); }
      return true;
    }
    case 'run': lastResult = await runTool(args[0], args[1], args[2]); return lastResult;
    case 'connection': {
      if (!connection) throw Error('Open a project first.');
      const kind = args[0]; let value;
      if (kind === 'http') value = { type: 'http', url: `${connection.origin}/mcp`, headers: { Authorization: `Bearer ${connection.token}` } };
      else if (kind === 'stdio') value = { command: process.env.UMB_DESKTOP_EXECUTABLE, args: ['--umb-mcp-stdio', '--config', projectPath(args[1])] };
      else if (kind === 'playwright' && endpoint) value = endpoint;
      else throw Error('Start the endpoint before copying its connection details.');
      await native('clipboard', { text: JSON.stringify(value, null, 2) }); return { copied: true };
    }
    case 'endpoint': {
      if (args[0] === 'start') { if (endpoint) throw Error('An endpoint is already running.'); endpoint = await hostRequest('endpoint-start', { projectId: args[1], tokenEnv: args[2] || undefined }); }
      else if (args[0] === 'stop') { await hostRequest('endpoint-stop'); endpoint = undefined; }
      else throw Error('Unknown endpoint action.');
      return { active: Boolean(endpoint) };
    }
    case 'watch': {
      if (!current || typeof args[0] !== 'boolean') throw Error('Open a project first.');
      if (!(await confirmStop('Changing knowledge watching restarts the local service.'))) return false;
      const item = { ...current, watch: args[0] }; await stopHost(); return openWorkspace(item);
    }
    case 'install-update': {
      if (!release) throw Error('Check for an available update first.');
      if (!(await native('confirm', { title: 'Install update?', message: `Install UMB ${release.version}?`, detail: 'UMB will close and disconnect active agents.', accept: 'Download and install', cancel: 'Cancel' }))) return false;
      const downloaded = await updater.download(release, os.tmpdir(), message => { progress = message; });
      if (process.platform === 'linux') {
        if (!process.env.APPIMAGE) throw Error('Run the installed AppImage to update it.');
        await stopHost();
        try { await updater.replaceAppImage(downloaded, process.env.APPIMAGE); } catch (error) { if (current) await openWorkspace(current, false).catch(() => {}); throw error; }
      } else if (process.platform === 'win32') {
        await stopHost();
        const installer = spawn(downloaded, [], { detached: true, stdio: 'ignore' });
        try { await new Promise<void>((resolve, reject) => { installer.once('spawn', resolve); installer.once('error', reject); }); }
        catch (error) { if (current) await openWorkspace(current, false).catch(() => {}); throw error; }
        installer.unref();
      }
      await native('exit'); return true;
    }
    case 'shutdown':
      if (host && sessions && !(await confirmStop('Closing UMB will stop MCP.'))) return false;
      await stopHost(); return true;
    default: throw Error('Unknown desktop operation.');
  }
}
async function main() {
  if (!dataDir) throw Error('Desktop data directory is unavailable.');
  try { const items = JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8')); if (Array.isArray(items)) recent = items.filter(x => x && ['project', 'instance'].includes(x.kind) && typeof x.path === 'string').slice(0, 12); } catch {}
  const input = createInterface({ input: process.stdin });
  input.on('line', line => {
    let message: any; try { message = JSON.parse(line); } catch { return; }
    if (Number.isSafeInteger(message.nativeId)) {
      const waiter = nativePending.get(message.nativeId); if (!waiter) return;
      nativePending.delete(message.nativeId); if (message.error) waiter.reject(Error(message.error)); else waiter.resolve(message.result); return;
    }
    const { id, method } = message;
    const readOnly = ['recent', 'status', 'last-result', 'update', 'ensure-session'].includes(method);
    if (busy && !readOnly) { send({ id, error: 'Another desktop operation is in progress.' }); return; }
    if (!readOnly) busy = true;
    void dispatch(method, Array.isArray(message.args) ? message.args : []).then(result => send({ id, result }), error => send({ id, error: errorText(error) }))
      .finally(() => { if (!readOnly) busy = false; });
  });
  input.once('close', () => { void stopHost().finally(() => process.exit()); });
}
void main().catch(error => { process.stderr.write(errorText(error)); process.exit(1); });
