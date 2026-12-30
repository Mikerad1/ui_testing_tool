import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AgentFailureSchema,
  AgentMcpServerStatusSchema,
  type AgentMcpServerStatus,
  type AgentFailure,
  AgentInteractionResponseSchema,
  AgentProviderCapabilitiesSchema,
  AgentProviderHealthSchema,
  AgentQuestionSchema,
  AgentProviderSession,
  AgentQuestion,
  AgentSessionEvent,
  AgentSessionReference,
  AgentSessionStartInput,
  AgentSessionTermination,
  AgentWorkspaceBinding,
  AgentResult,
  AgentProviderAdapter,
} from './harness.js';
import { safePath } from '../config/config.js';
import { McpServersSchema, projectMcpProviderKey, type McpServerConfig } from '../config/mcp.js';

const execFileAsync = promisify(execFile);
const MINIMUM_CODEX_VERSION = [0, 146, 0] as const;
const PROBE_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 30_000;
const TERMINAL_CONFIRM_TIMEOUT_MS = 5_000;
const CLIENT_INFO = { name: 'lekola_studio', title: 'Lekola Studio', version: '4.2.0' };

type JsonObject = Record<string, unknown>;
type RpcId = string | number;
type RpcError = { code?: string | number; message?: string; data?: unknown };
type RpcMessage = { id?: RpcId; method?: string; params?: unknown; result?: unknown; error?: RpcError };
type ServerRequest = { id: RpcId; method: string; params: JsonObject };
type RpcResult = { ok: true; result: unknown } | { ok: false; error: RpcError };

export interface CodexAgentProviderOptions {
  /** Defaults to `codex`, resolved from PATH. */
  executable?: string;
  /** Prefix arguments are useful for managed launchers and protocol fixtures. */
  commandPrefix?: readonly string[];
  timeoutMs?: number;
}

type ProtocolCapabilities = {
  streaming: boolean;
  resume: boolean;
  concurrentConversations: boolean;
  approvals: boolean;
  questions: boolean;
  stop: boolean;
  cancellation: boolean;
  workspaceAccessModes: Array<'read_only' | 'read_write'>;
};

type Probe = {
  health: ReturnType<typeof AgentProviderHealthSchema.parse>;
  capabilities: ProtocolCapabilities;
  mcpStatus: boolean;
  version: string | null;
};

type PendingInteraction =
  | { kind: 'approval'; id: RpcId; method: string; permissionGrant?: JsonObject }
  | { kind: 'question'; id: RpcId; questionIds: string[]; method: string };

type CodexTurnTerminalState = 'completed' | 'interrupted' | 'failed';

type CodexProviderSessionInitialState = {
  verifiedIdle: boolean;
  activeTurnId?: string;
  lastTurnId?: string;
  lastTerminalState?: CodexTurnTerminalState;
};

function codexSessionInitialState(thread: JsonObject): CodexProviderSessionInitialState | undefined {
  const statusType = text(object(thread.status)?.type);
  if (!Array.isArray(thread.turns)) return undefined;
  const turns = thread.turns.map(object);
  if (turns.some(turn => !turn)) return undefined;
  const validTurns = turns as JsonObject[];
  const activeTurns = validTurns.filter(turn => text(turn.status) === 'inProgress');
  if (statusType === 'active') {
    if (activeTurns.length !== 1) return undefined;
    const activeTurnId = text(activeTurns[0]?.id);
    return activeTurnId ? { verifiedIdle: false, activeTurnId, lastTurnId: activeTurnId } : undefined;
  }
  if (statusType !== 'idle' || activeTurns.length > 0) return undefined;
  const lastTurn = validTurns[validTurns.length - 1];
  const lastTurnId = text(lastTurn?.id);
  const lastStatus = text(lastTurn?.status);
  const lastTerminalState = lastStatus === 'completed' || lastStatus === 'interrupted' || lastStatus === 'failed'
    ? lastStatus
    : undefined;
  return {
    verifiedIdle: true,
    ...(lastTurnId ? { lastTurnId } : {}),
    ...(lastTurnId && lastTerminalState ? { lastTerminalState } : {}),
  };
}

function failure(
  code: import('./harness.js').AgentFailure['code'],
  message: string,
  extra: { capability?: string; providerCode?: string } = {},
) {
  return AgentFailureSchema.parse({
    code,
    message: safeText(message),
    ...(extra.capability ? { capability: safeText(extra.capability).slice(0, 80) } : {}),
    ...(extra.providerCode ? { providerCode: safeText(extra.providerCode).slice(0, 80) } : {}),
  });
}

function safeText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{16,}\b/g, '[redacted]')
    .replace(/\b(OPENAI_API_KEY|CODEX_ACCESS_TOKEN)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500) || 'Codex returned an empty error.';
}

function appServerEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (/^(OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN)$/i.test(key)) delete environment[key];
  }
  return environment;
}

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// account/read's flag describes the provider's OpenAI auth requirement. A
// recognized account object is still evidence of configured credentials.
function hasSupportedAccountAuth(value: unknown): boolean {
  const response = object(value);
  if (!response || typeof response.requiresOpenaiAuth !== 'boolean') return false;
  const account = object(response.account);
  if (!account) return false;

  switch (account.type) {
    case 'chatgpt':
      return (account.email === null || typeof account.email === 'string')
        && typeof account.planType === 'string' && account.planType.length > 0;
    case 'apiKey':
      return true;
    case 'amazonBedrock':
      return response.requiresOpenaiAuth === false
        && (account.usesCodexManagedCredentials === undefined || typeof account.usesCodexManagedCredentials === 'boolean');
    default:
      return false;
  }
}

function rpcIdKey(id: RpcId): string { return `${typeof id}:${String(id)}`; }

function errorFromMessage(message: string, providerCode?: string): RpcError {
  return { message, ...(providerCode ? { code: providerCode } : {}) };
}

function providerFailure(error: unknown, code: 'start_failed' | 'resume_failed' | 'provider_error'): AgentFailure {
  if (error instanceof CodexRpcError) {
    if (error.code === 'auth_required') return failure('auth_required', error.message);
    if (/(?:model_not_found|model_not_in_accessible_catalog|not supported when using Codex with a ChatGPT account)/i.test(error.message)) {
      return failure(code, 'Codex is signed in, but its configured model is unavailable to this account. Choose a model from Codex’s available model list and retry.', {
        providerCode: error.code === undefined ? undefined : String(error.code),
      });
    }
    const detail = safeText(error.message);
    const offline = /offline|network|connect|socket|dns|timed out|timeout/i.test(detail);
    const message = offline
      ? `Codex could not reach its service. Check network access and sign-in, then retry. ${detail}`
      : `Codex ${code === 'resume_failed' ? 'could not resume' : code === 'start_failed' ? 'could not start' : 'reported an error'}: ${detail}`;
    return failure(code, message, { providerCode: error.code === undefined ? undefined : String(error.code) });
  }
  if (error instanceof Error && (error.message === 'codex_spawn_failed' || /\bENOENT\b/.test(error.message))) {
    return failure('provider_unavailable', 'The Codex app-server process could not be started. Check that Codex CLI is installed and on PATH.');
  }
  return failure(code, `The Codex app-server ${code === 'resume_failed' ? 'could not resume' : code === 'start_failed' ? 'could not start' : 'connection failed'}. Check the installed Codex CLI and try again.`);
}

function parseVersion(value: string): [number, number, number] | undefined {
  const match = value.match(/(?:^|\D)(\d+)\.(\d+)\.(\d+)(?:\D|$)/);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function atLeastVersion(value: [number, number, number], minimum: readonly [number, number, number]): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value[index]! > minimum[index]!) return true;
    if (value[index]! < minimum[index]!) return false;
  }
  return true;
}

function methodPresent(source: string, method: string): boolean {
  return source.includes(`"method": "${method}"`);
}

function emptyCapabilities(): ProtocolCapabilities {
  return {
    streaming: false,
    resume: false,
    concurrentConversations: false,
    approvals: false,
    questions: false,
    stop: false,
    cancellation: false,
    workspaceAccessModes: [],
  };
}

async function runCommand(executable: string, prefix: readonly string[], args: readonly string[], timeoutMs: number): Promise<string> {
  try {
    const result = await execFileAsync(executable, [...prefix, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1_000_000,
      env: appServerEnvironment(),
      windowsHide: true,
    });
    return String(result.stdout);
  } catch (error) {
    const candidate = error as NodeJS.ErrnoException & { killed?: boolean; stderr?: string };
    if (candidate.code === 'ENOENT') throw new Error('codex_spawn_failed');
    if (candidate.killed) throw new Error('Codex CLI inspection timed out.');
    const stderr = typeof candidate.stderr === 'string' ? safeText(candidate.stderr) : '';
    throw new Error(stderr ? `Codex CLI inspection failed: ${stderr}` : 'Codex CLI inspection failed.');
  }
}

async function inspectProtocol(executable: string, prefix: readonly string[], timeoutMs: number): Promise<{ version: string; capabilities: ProtocolCapabilities; mcpStatus: boolean }> {
  const versionOutput = await runCommand(executable, prefix, ['--version'], timeoutMs);
  const version = parseVersion(versionOutput);
  if (!version) throw new Error(`Codex CLI returned an unrecognized version: ${safeText(versionOutput)}`);
  if (!atLeastVersion(version, MINIMUM_CODEX_VERSION)) {
    throw new Error(`Codex CLI ${version.join('.')} is too old for native sessions. Install Codex CLI 0.146.0 or newer.`);
  }

  const generated = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-protocol-'));
  try {
    await runCommand(executable, prefix, ['app-server', 'generate-ts', '--experimental', '--out', generated], timeoutMs);
    const [client, server, notifications, sandbox, startParams, resumeParams, forkParams, commandDecision, fileDecision, permissionResponse, questionResponse] = await Promise.all([
      readFile(path.join(generated, 'ClientRequest.ts'), 'utf8'),
      readFile(path.join(generated, 'ServerRequest.ts'), 'utf8'),
      readFile(path.join(generated, 'ServerNotification.ts'), 'utf8'),
      readFile(path.join(generated, 'v2', 'SandboxMode.ts'), 'utf8').catch(() => ''),
      readFile(path.join(generated, 'v2', 'ThreadStartParams.ts'), 'utf8').catch(() => ''),
      readFile(path.join(generated, 'v2', 'ThreadResumeParams.ts'), 'utf8').catch(() => ''),
      readFile(path.join(generated, 'v2', 'ThreadForkParams.ts'), 'utf8').catch(() => ''),
      readFile(path.join(generated, 'v2', 'CommandExecutionApprovalDecision.ts'), 'utf8').catch(() => ''),
      readFile(path.join(generated, 'v2', 'FileChangeApprovalDecision.ts'), 'utf8').catch(() => ''),
      readFile(path.join(generated, 'v2', 'PermissionsRequestApprovalResponse.ts'), 'utf8').catch(() => ''),
      readFile(path.join(generated, 'v2', 'ToolRequestUserInputResponse.ts'), 'utf8').catch(() => ''),
    ]);
    const capabilities = emptyCapabilities();
    const hasThreadStart = methodPresent(client, 'thread/start');
    const hasTurnStart = methodPresent(client, 'turn/start');
    const canBindStartWorkspace = hasThreadStart && startParams.includes('cwd?: string') && startParams.includes('sandbox?: SandboxMode');
    const canBindResumeWorkspace = methodPresent(client, 'thread/resume') && resumeParams.includes('cwd?: string') && resumeParams.includes('sandbox?: SandboxMode');
    const canBindForkWorkspace = methodPresent(client, 'thread/fork') && forkParams.includes('cwd?: string') && forkParams.includes('sandbox?: SandboxMode');
    capabilities.streaming = hasThreadStart && hasTurnStart
      && methodPresent(notifications, 'item/agentMessage/delta')
      && methodPresent(notifications, 'turn/completed');
    capabilities.resume = canBindResumeWorkspace && hasTurnStart;
    capabilities.concurrentConversations = canBindForkWorkspace && hasTurnStart;
    const commandApproval = methodPresent(server, 'item/commandExecution/requestApproval')
      && commandDecision.includes('"accept"') && commandDecision.includes('"decline"');
    const fileApproval = methodPresent(server, 'item/fileChange/requestApproval')
      && fileDecision.includes('"accept"') && fileDecision.includes('"decline"');
    const permissionApproval = methodPresent(server, 'item/permissions/requestApproval')
      && permissionResponse.includes('permissions') && permissionResponse.includes('"turn"');
    capabilities.approvals = commandApproval || fileApproval || permissionApproval;
    capabilities.questions = methodPresent(server, 'item/tool/requestUserInput') && questionResponse.includes('answers');
    capabilities.stop = methodPresent(client, 'turn/interrupt');
    capabilities.cancellation = capabilities.stop;
    if (canBindStartWorkspace && canBindResumeWorkspace && sandbox.includes('"read-only"')) {
      capabilities.workspaceAccessModes.push('read_only');
    }
    if (canBindStartWorkspace && canBindResumeWorkspace && sandbox.includes('"workspace-write"')) {
      capabilities.workspaceAccessModes.push('read_write');
    }
    return { version: version.join('.'), capabilities, mcpStatus: methodPresent(client, 'mcpServerStatus/list') };
  } finally {
    await rm(generated, { recursive: true, force: true });
  }
}

class CodexRpcError extends Error {
  constructor(message: string, readonly code?: string | number) {
    super(message);
    this.name = 'CodexRpcError';
  }
}

class CodexAppServerClient {
  private readonly lines: ReadlineInterface;
  private readonly pending = new Map<string, { resolve: (result: RpcResult) => void; timer: NodeJS.Timeout }>();
  private readonly notificationListeners = new Set<(message: RpcMessage) => void>();
  private readonly requestListeners = new Set<(request: ServerRequest) => void>();
  private readonly exitListeners = new Set<(error: Error) => void>();
  private nextId = 1;
  private closed = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly timeoutMs: number) {
    this.lines = createInterface({ input: child.stdout });
    child.stderr.on('data', () => undefined);
    this.lines.on('line', line => this.onLine(line));
    child.once('error', error => this.failPending(error));
    child.stdin.on('error', error => this.failPending(error));
    child.once('exit', (code, signal) => {
      const error = new Error(`Codex app-server exited${code === null ? ` (${signal ?? 'unknown signal'})` : ` with code ${code}`}.`);
      this.failPending(error);
      for (const listener of this.exitListeners) listener(error);
    });
  }

  onNotification(listener: (message: RpcMessage) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onServerRequest(listener: (request: ServerRequest) => void): () => void {
    this.requestListeners.add(listener);
    return () => this.requestListeners.delete(listener);
  }

  onExit(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  async initialize(questions: boolean): Promise<void> {
    await this.request('initialize', {
      clientInfo: CLIENT_INFO,
      capabilities: { experimentalApi: questions },
    });
    this.notify('initialized', {});
  }

  async request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) throw new CodexRpcError('Codex app-server connection is closed.', 'connection_closed');
    const id = this.nextId++;
    const key = rpcIdKey(id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new CodexRpcError(`Codex app-server request ${method} timed out.`, 'request_timeout'));
      }, this.timeoutMs);
      this.pending.set(key, {
        timer,
        resolve: result => {
          if (result.ok) resolve(result.result);
          else reject(new CodexRpcError(result.error.message ?? `Codex app-server request ${method} failed.`, result.error.code));
        },
      });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(key);
        reject(error);
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed) throw new CodexRpcError('Codex app-server connection is closed.', 'connection_closed');
    this.write({ method, params });
  }

  respond(id: RpcId, result: unknown): void {
    if (!this.closed) this.write({ id, result });
  }

  reject(id: RpcId, code: number, message: string): void {
    if (!this.closed) this.write({ id, error: { code, message } });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lines.close();
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: { code: 'connection_closed', message: 'Codex app-server connection closed.' } });
    }
    this.pending.clear();
    if (this.child.stdin.writable) this.child.stdin.end();
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>(resolve => {
      let gracefulTimer: NodeJS.Timeout;
      let finalTimer: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(gracefulTimer);
        if (finalTimer) clearTimeout(finalTimer);
        this.child.removeListener('exit', finish);
        resolve();
      };
      this.child.once('exit', finish);
      gracefulTimer = setTimeout(() => {
        if (this.child.exitCode !== null || this.child.signalCode !== null) return finish();
        try {
          if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, 'SIGKILL');
          else this.child.kill('SIGKILL');
        } catch {
          try { this.child.kill('SIGKILL'); } catch { /* The exit listener or final timer completes cleanup. */ }
        }
        finalTimer = setTimeout(finish, 3_000);
      }, 1_000);
    });
  }

  private write(message: unknown): void {
    if (!this.child.stdin.writable) throw new CodexRpcError('Codex app-server input is unavailable.', 'connection_closed');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try { parsed = JSON.parse(line); }
    catch {
      this.failPending(new CodexRpcError('Codex app-server sent malformed JSON.', 'malformed_response'));
      return;
    }
    const message = object(parsed) as RpcMessage | undefined;
    if (!message) {
      this.failPending(new CodexRpcError('Codex app-server sent an invalid response.', 'malformed_response'));
      return;
    }
    if (typeof message.id === 'string' || typeof message.id === 'number') {
      const pending = this.pending.get(rpcIdKey(message.id));
      if (pending) {
        this.pending.delete(rpcIdKey(message.id));
        clearTimeout(pending.timer);
        pending.resolve(message.error ? { ok: false, error: message.error } : { ok: true, result: message.result });
        return;
      }
      if (typeof message.method === 'string') {
        const params = object(message.params) ?? {};
        const request = { id: message.id, method: message.method, params };
        for (const listener of this.requestListeners) listener(request);
      }
      return;
    }
    if (typeof message.method === 'string') {
      for (const listener of this.notificationListeners) listener(message);
    }
  }

  private failPending(error: Error): void {
    if (this.closed) return;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: errorFromMessage(error.message, 'transport_error') });
    }
    this.pending.clear();
  }
}

class AgentEventQueue implements AsyncIterable<AgentSessionEvent>, AsyncIterator<AgentSessionEvent> {
  private values: AgentSessionEvent[] = [];
  private waiters: Array<(value: IteratorResult<AgentSessionEvent>) => void> = [];
  private ended = false;

  [Symbol.asyncIterator](): AsyncIterator<AgentSessionEvent> { return this; }

  next(): Promise<IteratorResult<AgentSessionEvent>> {
    const value = this.values.shift();
    if (value) return Promise.resolve({ done: false, value });
    if (this.ended) return Promise.resolve({ done: true, value: undefined });
    return new Promise(resolve => this.waiters.push(resolve));
  }

  push(value: AgentSessionEvent): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }
}

class CodexAppServerHost {
  readonly sessions = new Map<string, CodexProviderSession>();
  private readonly offNotification: () => void;
  private readonly offRequest: () => void;
  private readonly offExit: () => void;
  private closePromise: Promise<void> | undefined;

  constructor(
    readonly rootSessionId: string,
    readonly client: CodexAppServerClient,
    private readonly onEmpty: (host: CodexAppServerHost) => Promise<void>,
  ) {
    this.offNotification = client.onNotification(message => {
      const params = object(message.params);
      const threadId = text(params?.threadId);
      if (!threadId) return;
      this.sessions.get(threadId)?.onNotification(message);
    });
    this.offRequest = client.onServerRequest(request => {
      const threadId = text(request.params.threadId) ?? text(request.params.conversationId);
      const session = threadId ? this.sessions.get(threadId) : undefined;
      if (session) session.onServerRequest(request);
      else client.reject(request.id, -32601, 'No active session is listening for this Codex request.');
    });
    this.offExit = client.onExit(error => {
      for (const session of this.sessions.values()) session.onHostExit(error);
      this.sessions.clear();
      void onEmpty(this).catch(() => undefined);
    });
  }

  add(session: CodexProviderSession): void { this.sessions.set(session.reference.conversationId, session); }

  async remove(session: CodexProviderSession): Promise<void> {
    this.sessions.delete(session.reference.conversationId);
    if (!this.sessions.size) await this.onEmpty(this);
  }

  close(): Promise<void> {
    this.closePromise ??= this.closeInternal();
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    for (const session of this.sessions.values()) session.onHostExit(new Error('The Codex app-server session was closed.'));
    this.sessions.clear();
    this.offNotification();
    this.offRequest();
    this.offExit();
    await this.client.close();
  }
}

class CodexProviderSession implements AgentProviderSession {
  readonly events = new AgentEventQueue();
  private readonly pendingInteractions = new Map<string, PendingInteraction>();
  private readonly terminalTurns = new Map<string, CodexTurnTerminalState>();
  private readonly terminalWaiters = new Map<string, Set<(state: CodexTurnTerminalState | undefined) => void>>();
  private activeTurnId: string | undefined;
  private lastTurnId: string | undefined;
  private verifiedIdle: boolean;
  private sendInFlight: Promise<AgentResult<void>> | undefined;
  private terminatingState: 'interrupted' | 'cancelled' | undefined;
  private stopped = false;

  constructor(
    readonly reference: AgentSessionReference,
    private readonly host: CodexAppServerHost,
    private readonly workspace: AgentWorkspaceBinding,
    readonly mcpStatusSupported: boolean,
    initialState: CodexProviderSessionInitialState = { verifiedIdle: false },
  ) {
    this.verifiedIdle = initialState.verifiedIdle;
    this.activeTurnId = initialState.activeTurnId;
    this.lastTurnId = initialState.lastTurnId ?? initialState.activeTurnId;
    if (initialState.lastTurnId && initialState.lastTerminalState) {
      this.terminalTurns.set(initialState.lastTurnId, initialState.lastTerminalState);
    }
  }

  get workspaceBinding(): AgentWorkspaceBinding { return this.workspace; }

  async checkMcpServer(name: string): Promise<AgentResult<AgentMcpServerStatus>> {
    if (this.stopped) return { ok: false, error: failure('session_closed', 'This Codex session has been stopped.') };
    if (!this.mcpStatusSupported) return { ok: false, error: failure('unsupported_capability', 'This Codex CLI version cannot report MCP server connection status.', { capability: 'mcpServerStatus' }) };
    try {
      const response = object(await this.host.client.request('mcpServerStatus/list', { threadId: this.reference.conversationId, serverName: name, detail: 'toolsAndAuthOnly' }));
      const statuses = Array.isArray(response?.data) ? response.data.map(object).filter((item): item is JsonObject => !!item) : [];
      const server = statuses.find(item => item.name === name);
      if (!server) return { ok: true, value: AgentMcpServerStatusSchema.parse({ name, connection: 'unknown', capabilities: [], server_version: null }) };
      const rawCapabilities = object(server.serverCapabilities);
      const capabilities = rawCapabilities ? (['tools', 'resources', 'prompts', 'logging'] as const).filter(key => rawCapabilities[key] !== undefined && rawCapabilities[key] !== null) : [];
      const serverInfo = object(server.serverInfo);
      const version = text(serverInfo?.version);
      const rawConnection = server.runtimeStatus;
      const connection = ['notStarted', 'starting', 'connected', 'authenticationRequired', 'failed', 'cancelled', 'disabled'].includes(String(rawConnection)) ? rawConnection as AgentMcpServerStatus['connection'] : 'unknown';
      return { ok: true, value: AgentMcpServerStatusSchema.parse({ name, connection, capabilities, server_version: version ? safeText(version).slice(0, 120) : null }) };
    } catch {
      return { ok: false, error: failure('provider_error', 'Codex could not report this MCP server status.') };
    }
  }

  async send(message: string): Promise<AgentResult<void>> {
    if (this.stopped || this.terminatingState) return { ok: false, error: failure('session_closed', 'This Codex session is stopping or has been stopped.') };
    if (typeof message !== 'string' || !message.trim() || message.length > 20_000) {
      return { ok: false, error: failure('invalid_request', 'Enter a non-empty message of at most 20,000 characters.') };
    }
    if (this.sendInFlight) return { ok: false, error: failure('provider_error', 'A Codex turn request is already in progress.') };

    const activeTurnId = this.activeTurnId;
    const request = this.sendRequest(message, activeTurnId);
    this.sendInFlight = request;
    try {
      return await request;
    } finally {
      if (this.sendInFlight === request) this.sendInFlight = undefined;
    }
  }

  private async sendRequest(message: string, activeTurnId?: string): Promise<AgentResult<void>> {
    try {
      const response = object(await this.host.client.request(activeTurnId ? 'turn/steer' : 'turn/start', activeTurnId
        ? { threadId: this.reference.conversationId, expectedTurnId: activeTurnId, input: [{ type: 'text', text: message }] }
        : { threadId: this.reference.conversationId, input: [{ type: 'text', text: message }] }));
      const turn = object(response?.turn);
      const turnId = text(turn?.id) ?? text(response?.turnId) ?? activeTurnId;
      const status = text(turn?.status);
      if (turnId) {
        this.lastTurnId = turnId;
        if (status === 'completed' || status === 'interrupted' || status === 'failed') this.recordTerminalTurn(turnId, status);
        else this.setActiveTurn(turnId);
      }
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, error: providerFailure(error, 'provider_error') };
    }
  }

  private setActiveTurn(turnId: string): void {
    if (this.stopped || this.terminalTurns.has(turnId)) return;
    this.lastTurnId = turnId;
    this.activeTurnId = turnId;
    this.verifiedIdle = false;
  }

  private recordTerminalTurn(turnId: string, state: CodexTurnTerminalState): void {
    if (this.terminalTurns.has(turnId)) return;
    this.terminalTurns.set(turnId, state);
    this.lastTurnId = turnId;
    if (this.activeTurnId === turnId) this.activeTurnId = undefined;
    if (!this.activeTurnId) this.verifiedIdle = true;
    if (this.terminalTurns.size > 32) {
      const oldest = this.terminalTurns.keys().next().value as string | undefined;
      if (oldest && oldest !== turnId) this.terminalTurns.delete(oldest);
    }
    const waiters = this.terminalWaiters.get(turnId);
    if (waiters) {
      this.terminalWaiters.delete(turnId);
      for (const resolve of [...waiters]) resolve(state);
    }
  }

  private waitForTerminalTurn(turnId: string, timeoutMs: number): Promise<CodexTurnTerminalState | undefined> {
    const terminal = this.terminalTurns.get(turnId);
    if (terminal) return Promise.resolve(terminal);
    return new Promise(resolve => {
      const waiters = this.terminalWaiters.get(turnId) ?? new Set();
      let timer: NodeJS.Timeout | undefined;
      const finish = (state: CodexTurnTerminalState | undefined) => {
        if (timer) clearTimeout(timer);
        waiters.delete(finish);
        if (!waiters.size && this.terminalWaiters.get(turnId) === waiters) this.terminalWaiters.delete(turnId);
        resolve(state);
      };
      waiters.add(finish);
      this.terminalWaiters.set(turnId, waiters);
      timer = setTimeout(() => finish(undefined), timeoutMs);
    });
  }

  async respond(response: Parameters<AgentProviderSession['respond']>[0]): Promise<AgentResult<void>> {
    if (this.stopped) return { ok: false, error: failure('session_closed', 'This Codex session has been stopped.') };
    const parsed = AgentInteractionResponseSchema.safeParse(response);
    if (!parsed.success) return { ok: false, error: failure('invalid_request', 'The interaction response is invalid.') };
    const interaction = this.pendingInteractions.get(parsed.data.requestId);
    if (!interaction) return { ok: false, error: failure('invalid_request', 'That Codex interaction is no longer pending.') };

    let result: unknown;
    if (parsed.data.kind === 'approval') {
      if (interaction.kind !== 'approval') return { ok: false, error: failure('invalid_request', 'The response does not match the pending Codex interaction.') };
      if (interaction.method === 'item/permissions/requestApproval') {
        result = {
          permissions: parsed.data.approved ? (interaction.permissionGrant ?? {}) : {},
          scope: 'turn',
        };
      } else {
        result = interaction.method === 'execCommandApproval' || interaction.method === 'applyPatchApproval'
          ? { decision: parsed.data.approved ? 'approved' : { denied: { rejection: parsed.data.reason ?? 'Declined by the user.' } } }
          : { decision: parsed.data.approved ? 'accept' : 'decline' };
      }
    } else {
      if (interaction.kind !== 'question') return { ok: false, error: failure('invalid_request', 'The response does not match the pending Codex interaction.') };
      const provided = parsed.data.answers;
      const answers = provided ?? (interaction.questionIds.length === 1 && parsed.data.answer
        ? [{ questionId: interaction.questionIds[0]!, answers: [parsed.data.answer] }]
        : undefined);
      if (!answers) return { ok: false, error: failure('invalid_request', 'Answer every Codex question before submitting.') };
      const byId = new Map(answers.map(item => [item.questionId, item.answers]));
      if (byId.size !== interaction.questionIds.length || interaction.questionIds.some(id => !byId.has(id))) {
        return { ok: false, error: failure('invalid_request', 'Answers must match every pending Codex question exactly once.') };
      }
      result = { answers: Object.fromEntries([...byId.entries()].map(([id, values]) => [id, { answers: values }])) };
    }

    try {
      this.host.client.respond(interaction.id, result);
      this.pendingInteractions.delete(parsed.data.requestId);
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, error: providerFailure(error, 'provider_error') };
    }
  }

  async stop(): Promise<AgentResult<AgentSessionTermination>> { return this.terminate('interrupted'); }
  async cancel(): Promise<AgentResult<AgentSessionTermination>> { return this.terminate('cancelled'); }

  async terminate(state: 'interrupted' | 'cancelled'): Promise<AgentResult<AgentSessionTermination>> {
    if (this.stopped) return { ok: false, error: failure('session_closed', 'This Codex session has already stopped.') };
    const pendingSend = this.sendInFlight;
    if (pendingSend) {
      const sent = await pendingSend;
      if (!sent.ok && !this.activeTurnId) return { ok: false, error: sent.error };
    }

    const turnId = this.activeTurnId;
    if (!turnId) {
      if (!this.verifiedIdle) {
        return { ok: false, error: failure('provider_error', 'Codex has no verified active or idle turn state. The session remains available.') };
      }
      if (state === 'cancelled') return this.finishTermination('cancelled');
      const terminal = this.lastTurnId ? this.terminalTurns.get(this.lastTurnId) : undefined;
      return this.finishTermination(terminal === 'interrupted' ? 'interrupted' : 'completed');
    }

    this.terminatingState = state;
    let requestError: unknown;
    try {
      await this.host.client.request('turn/interrupt', { threadId: this.reference.conversationId, turnId });
    } catch (error) {
      requestError = error;
    }

    let terminal: CodexTurnTerminalState | undefined;
    if (requestError) {
      if (requestError instanceof CodexRpcError && /no active turn to interrupt/i.test(requestError.message)) {
        terminal = await this.waitForTerminalTurn(turnId, TERMINAL_CONFIRM_TIMEOUT_MS);
      }
      if (terminal !== 'completed' && terminal !== 'interrupted') {
        this.terminatingState = undefined;
        return { ok: false, error: providerFailure(requestError, 'provider_error') };
      }
    } else {
      terminal = await this.waitForTerminalTurn(turnId, TERMINAL_CONFIRM_TIMEOUT_MS);
    }

    if (terminal === 'completed') return this.finishTermination('completed');
    if (terminal === 'interrupted') return this.finishTermination(state);
    this.terminatingState = undefined;
    return {
      ok: false,
      error: failure('provider_error', terminal === 'failed'
        ? 'Codex turn failed before its interruption was confirmed.'
        : 'Codex accepted the interrupt request but did not confirm a terminal turn state.'),
    };
  }

  private async finishTermination(state: AgentSessionTermination['state']): Promise<AgentResult<AgentSessionTermination>> {
    this.activeTurnId = undefined;
    this.verifiedIdle = true;
    this.terminatingState = undefined;
    this.stopped = true;
    for (const interaction of this.pendingInteractions.values()) {
      this.host.client.reject(interaction.id, -32800, 'The Codex interaction was cancelled.');
    }
    this.pendingInteractions.clear();
    const termination = { state, resumable: true } as AgentSessionTermination;
    this.events.push({ type: 'state_changed', ...termination });
    this.events.close();
    await this.host.remove(this);
    return { ok: true, value: termination };
  }

  onNotification(message: RpcMessage): void {
    const params = object(message.params);
    if (!params || text(params.threadId) !== this.reference.conversationId) return;
    if (message.method === 'item/agentMessage/delta') {
      const messageId = text(params.itemId);
      const delta = typeof params.delta === 'string' ? params.delta : undefined;
      if (messageId && delta !== undefined) this.events.push({ type: 'message_delta', messageId, text: delta });
      return;
    }
    if (message.method === 'turn/started') {
      const turnId = text(object(params.turn)?.id);
      if (turnId) this.setActiveTurn(turnId);
      return;
    }
    if (message.method === 'turn/completed') {
      const turn = object(params.turn);
      const turnId = text(turn?.id) ?? this.activeTurnId;
      if (!turnId) return;
      const status = text(turn?.status);
      const terminal: CodexTurnTerminalState = status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed';
      this.recordTerminalTurn(turnId, terminal);
      if (terminal === 'completed') {
        this.events.push({ type: 'turn_completed', messageId: turnId });
      } else if (terminal === 'interrupted') {
        if (!this.terminatingState) this.events.push({ type: 'state_changed', state: 'interrupted', resumable: true });
      } else {
        const providerError = object(turn?.error);
        this.events.push({ type: 'error', error: failure('provider_error', text(providerError?.message) ?? 'The Codex turn failed.', { providerCode: providerError?.code === undefined ? undefined : String(providerError.code) }) });
        this.events.push({ type: 'state_changed', state: 'failed', resumable: true });
      }
    }
  }

  onServerRequest(request: ServerRequest): void {
    const key = `${typeof request.id}:${String(request.id)}`;
    const requestId = `codex:${key}`;
    const params = request.params;
    if (request.method === 'item/commandExecution/requestApproval' || request.method === 'item/fileChange/requestApproval'
      || request.method === 'execCommandApproval' || request.method === 'applyPatchApproval'
      || request.method === 'item/permissions/requestApproval') {
      const command = text(params.command);
      const cwd = text(params.cwd);
      const changes = object(params.fileChanges);
      const requestedPermissions = object(params.permissions);
      const permissionGrant: JsonObject = {
        ...(object(requestedPermissions?.network) ? { network: requestedPermissions?.network } : {}),
        ...(object(requestedPermissions?.fileSystem) ? { fileSystem: requestedPermissions?.fileSystem } : {}),
      };
      const action = request.method === 'item/permissions/requestApproval'
        ? `Grant additional Codex permissions for this turn: ${safeText(JSON.stringify(requestedPermissions ?? {}))}`
        : command ? `Run command: ${command}${cwd ? ` (in ${cwd})` : ''}`
        : changes ? `Apply file changes: ${Object.keys(changes).slice(0, 20).join(', ')}`
          : 'Approve the requested Codex action.';
      const rationale = text(params.reason);
      this.pendingInteractions.set(requestId, {
        kind: 'approval',
        id: request.id,
        method: request.method,
        ...(request.method === 'item/permissions/requestApproval' ? { permissionGrant } : {}),
      });
      this.events.push({ type: 'approval_requested', requestId, action: safeText(action), ...(rationale ? { rationale: safeText(rationale) } : {}) });
      return;
    }
    if (request.method === 'item/tool/requestUserInput') {
      const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
      const questions: AgentQuestion[] = [];
      for (const item of rawQuestions) {
        const question = object(item);
        const id = text(question?.id);
        const prompt = text(question?.question);
        if (!id || !prompt) {
          this.host.client.reject(request.id, -32602, 'Codex sent a question that Lekola Studio could not display.');
          return;
        }
        const options = Array.isArray(question?.options) ? question.options.flatMap(optionValue => {
          const option = object(optionValue);
          const label = text(option?.label);
          if (!label) return [];
          const description = text(option?.description);
          return [{ label: safeText(label).slice(0, 200), ...(description ? { description: safeText(description).slice(0, 500) } : {}) }];
        }) : undefined;
        const parsed = AgentQuestionSchema.safeParse({
          id,
          ...(text(question?.header) ? { header: safeText(text(question?.header)!).slice(0, 120) } : {}),
          question: safeText(prompt).slice(0, 2_000),
          ...(options?.length ? { options: options.slice(0, 20) } : {}),
          allowOther: question?.isOther === true,
          secret: question?.isSecret === true,
        });
        if (!parsed.success) {
          this.host.client.reject(request.id, -32602, 'Codex sent a question that Lekola Studio could not display.');
          return;
        }
        questions.push(parsed.data);
      }
      if (!questions.length || questions.length > 10 || new Set(questions.map(question => question.id)).size !== questions.length) {
        this.host.client.reject(request.id, -32602, 'Codex sent a question that Lekola Studio could not display.');
        return;
      }
      this.pendingInteractions.set(requestId, { kind: 'question', id: request.id, questionIds: questions.map(question => question.id), method: request.method });
      this.events.push({
        type: 'question_requested',
        requestId,
        question: questions.map(question => `${question.header ? `${question.header}: ` : ''}${question.question}`).join('\n'),
        questions,
      });
      return;
    }
    this.host.client.reject(request.id, -32601, 'This Codex interaction is not supported by Lekola Studio.');
    this.events.push({ type: 'error', error: failure('unsupported_capability', 'Codex requested an interaction this client cannot safely handle.') });
  }

  onHostExit(error: Error): void {
    if (this.stopped) return;
    this.stopped = true;
    this.events.push({ type: 'error', error: providerFailure(error, 'provider_error') });
    this.events.push({ type: 'state_changed', state: 'interrupted', resumable: true });
    this.events.close();
  }
}

export class CodexAgentProviderAdapter implements AgentProviderAdapter {
  readonly descriptor = { id: 'codex', name: 'OpenAI Codex' };
  private probePromise?: Promise<Probe>;
  private probeAt = 0;
  private readonly hosts = new Map<string, CodexAppServerHost>();
  private readonly closingHosts = new Set<Promise<void>>();
  private readonly executable: string;
  private readonly commandPrefix: readonly string[];
  private readonly timeoutMs: number;

  constructor(options: CodexAgentProviderOptions = {}) {
    this.executable = options.executable ?? 'codex';
    this.commandPrefix = options.commandPrefix ?? [];
    this.timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  }

  async health() { return (await this.probe()).health; }
  async capabilities() { return AgentProviderCapabilitiesSchema.parse((await this.probe()).capabilities); }

  async start(input: AgentSessionStartInput): Promise<AgentResult<AgentProviderSession>> {
    const probe = await this.probe();
    if (probe.health.status === 'auth_required') return { ok: false, error: failure('auth_required', probe.health.reason) };
    if (probe.health.status === 'unavailable') return { ok: false, error: failure('provider_unavailable', probe.health.reason) };
    if (!probe.capabilities.streaming) return { ok: false, error: failure('unsupported_capability', 'This Codex CLI version cannot stream agent events.', { capability: 'streaming' }) };
    if (input.kind === 'contextual') {
      const parentHost = this.hosts.get(input.parent.providerSessionId);
      const parentSession = parentHost?.sessions.get(input.parent.conversationId);
      if (!parentSession) return { ok: false, error: failure('invalid_session_reference', 'Resume the primary Codex session before starting its contextual conversation.') };
      const inherited = parentSession.workspaceBinding;
      const requested = input.workspace ?? (input.workingDirectory ? { workingDirectory: input.workingDirectory, accessMode: inherited.accessMode } : inherited);
      if (!sameWorkspacePath(requested.workingDirectory, inherited.workingDirectory)) {
        return { ok: false, error: failure('invalid_session_reference', 'A contextual Codex conversation must use its parent session worktree.') };
      }
      if (!probe.capabilities.workspaceAccessModes.includes(requested.accessMode)) {
        return { ok: false, error: failure('unsupported_capability', `This Codex CLI version cannot enforce ${requested.accessMode.replace('_', ' ')} workspace access.`, { capability: 'workspaceAccessModes' }) };
      }
      return this.startContextual(input, requested);
    }
    const workspace = input.workspace ?? (input.workingDirectory ? { workingDirectory: input.workingDirectory, accessMode: input.workspaceAccessMode ?? (input.role === 'dev' ? 'read_write' : 'read_only') } : undefined);
    if (!workspace) return { ok: false, error: failure('invalid_request', 'A Codex session requires its allocated workspace path.') };
    if (!probe.capabilities.workspaceAccessModes.includes(workspace.accessMode)) {
      return { ok: false, error: failure('unsupported_capability', `This Codex CLI version cannot enforce ${workspace.accessMode.replace('_', ' ')} workspace access.`, { capability: 'workspaceAccessModes' }) };
    }

    let host: CodexAppServerHost | undefined;
    try {
      const client = await this.createAuthenticatedClient(workspace.workingDirectory, probe.capabilities.questions, input.projectId, input.mcp_servers ?? []);
      const response = object(await client.request('thread/start', {
        cwd: workspace.workingDirectory,
        sandbox: sandboxFor(workspace.accessMode),
      }));
      const thread = object(response?.thread);
      const conversationId = text(thread?.id);
      const providerSessionId = text(thread?.sessionId) ?? conversationId;
      const returnedCwd = text(thread?.cwd) ?? text(response?.cwd);
      if (!conversationId || !providerSessionId || !returnedCwd || !sameWorkspacePath(returnedCwd, workspace.workingDirectory)) {
        await client.close();
        return { ok: false, error: failure('start_failed', 'Codex did not start in the exact allocated worktree. Check the workspace path and retry.') };
      }
      host = this.createHost(providerSessionId, client);
      const reference: AgentSessionReference = {
        version: 1,
        providerId: 'codex',
        providerSessionId,
        conversationId,
        projectId: input.projectId,
        role: input.role,
        kind: 'primary',
      };
      const initialState = thread ? codexSessionInitialState(thread) : undefined;
      const session = new CodexProviderSession(reference, host, workspace, probe.mcpStatus, initialState);
      host.add(session);
      const sent = await session.send(input.task);
      if (!sent.ok) {
        await host.remove(session);
        await this.removeHostIfEmpty(host);
        return { ok: false, error: failure('start_failed', sent.error.message, { providerCode: sent.error.providerCode }) };
      }
      return { ok: true, value: session };
    } catch (error) {
      if (host) await this.removeHostIfEmpty(host);
      return { ok: false, error: providerFailure(error, 'start_failed') };
    }
  }

  async resume(reference: AgentSessionReference, workspace?: AgentWorkspaceBinding, mcpServers: McpServerConfig[] = []): Promise<AgentResult<AgentProviderSession>> {
    const probe = await this.probe();
    if (probe.health.status === 'auth_required') return { ok: false, error: failure('auth_required', probe.health.reason) };
    if (probe.health.status === 'unavailable') return { ok: false, error: failure('provider_unavailable', probe.health.reason) };
    if (!probe.capabilities.resume) return { ok: false, error: failure('unsupported_capability', 'This Codex CLI version cannot resume saved threads.', { capability: 'resume' }) };
    if (!workspace) return { ok: false, error: failure('invalid_request', 'Resuming a Codex session requires its exact allocated workspace path.') };
    if (!probe.capabilities.workspaceAccessModes.includes(workspace.accessMode)) {
      return { ok: false, error: failure('unsupported_capability', `This Codex CLI version cannot enforce ${workspace.accessMode.replace('_', ' ')} workspace access.`, { capability: 'workspaceAccessModes' }) };
    }

    let host = this.hosts.get(reference.providerSessionId);
    let createdHost = false;
    try {
      if (!host) {
          const client = await this.createAuthenticatedClient(workspace.workingDirectory, probe.capabilities.questions, reference.projectId, mcpServers);
        host = this.createHost(reference.providerSessionId, client);
        createdHost = true;
      }
      const response = object(await host.client.request('thread/resume', {
        threadId: reference.conversationId,
        cwd: workspace.workingDirectory,
        sandbox: sandboxFor(workspace.accessMode),
      }));
      const thread = object(response?.thread);
      const conversationId = text(thread?.id);
      const providerSessionId = text(thread?.sessionId);
      const returnedCwd = text(thread?.cwd) ?? text(response?.cwd);
      if (!thread || conversationId !== reference.conversationId || providerSessionId !== reference.providerSessionId
        || !returnedCwd || !sameWorkspacePath(returnedCwd, workspace.workingDirectory)) {
        if (createdHost && host) await this.removeHostIfEmpty(host);
        return { ok: false, error: failure('resume_failed', 'The saved Codex thread does not match the exact allocated worktree. Reopen the recorded session worktree and retry.') };
      }
      const initialState = codexSessionInitialState(thread);
      if (!initialState) {
        if (createdHost && host) await this.removeHostIfEmpty(host);
        return { ok: false, error: failure('resume_failed', 'Codex did not provide a verified idle or active turn state for the saved thread. No session state was changed.') };
      }
      const session = new CodexProviderSession(reference, host, workspace, probe.mcpStatus, initialState);
      host.add(session);
      return { ok: true, value: session };
    } catch (error) {
      if (createdHost && host) await this.removeHostIfEmpty(host);
      return { ok: false, error: providerFailure(error, 'resume_failed') };
    }
  }

  async close(): Promise<void> {
    const hosts = [...this.hosts.values()];
    this.hosts.clear();
    await Promise.all([...hosts.map(host => host.close()), ...this.closingHosts]);
  }

  private async startContextual(input: Extract<AgentSessionStartInput, { kind: 'contextual' }>, workspace: AgentWorkspaceBinding): Promise<AgentResult<AgentProviderSession>> {
    const host = this.hosts.get(input.parent.providerSessionId);
    if (!host) return { ok: false, error: failure('resume_failed', 'Resume the primary Codex session before starting its contextual conversation.') };
    const parent = host.sessions.get(input.parent.conversationId);
    if (!parent || !sameWorkspacePath(parent.workspaceBinding.workingDirectory, workspace.workingDirectory)) {
      return { ok: false, error: failure('invalid_session_reference', 'The parent Codex conversation is not active in this allocated worktree.') };
    }
    try {
      const response = object(await host.client.request('thread/fork', {
        threadId: input.parent.conversationId,
        cwd: workspace.workingDirectory,
        sandbox: sandboxFor(workspace.accessMode),
      }));
      const thread = object(response?.thread);
      const conversationId = text(thread?.id);
      const providerSessionId = text(thread?.sessionId) ?? input.parent.providerSessionId;
      const returnedCwd = text(thread?.cwd) ?? text(response?.cwd);
      if (!conversationId || providerSessionId !== input.parent.providerSessionId || !returnedCwd || !sameWorkspacePath(returnedCwd, workspace.workingDirectory)) {
        return { ok: false, error: failure('start_failed', 'Codex could not fork the parent conversation into the allocated worktree.') };
      }
      const reference: AgentSessionReference = {
        version: 1,
        providerId: 'codex',
        providerSessionId,
        conversationId,
        projectId: input.projectId,
        role: input.role,
        kind: 'contextual',
        parent: { providerSessionId: input.parent.providerSessionId, conversationId: input.parent.conversationId },
      };
      const session = new CodexProviderSession(reference, host, workspace, parent.mcpStatusSupported);
      host.add(session);
      const sent = await session.send(input.task);
      if (!sent.ok) {
        await host.remove(session);
        return { ok: false, error: failure('start_failed', sent.error.message, { providerCode: sent.error.providerCode }) };
      }
      return { ok: true, value: session };
    } catch (error) {
      return { ok: false, error: providerFailure(error, 'start_failed') };
    }
  }

  private async probe(): Promise<Probe> {
    if (!this.probePromise || Date.now() - this.probeAt > 5_000) {
      this.probeAt = Date.now();
      this.probePromise = this.inspect().catch(error => ({
        health: AgentProviderHealthSchema.parse({
          status: 'unavailable',
          reason: error instanceof Error && error.message === 'codex_spawn_failed'
            ? 'Codex CLI was not found. Install it and make sure `codex` is on PATH.'
            : error instanceof Error ? safeText(error.message) : 'Codex CLI could not be inspected.',
        }),
        capabilities: emptyCapabilities(),
        mcpStatus: false,
        version: null,
      }));
    }
    return this.probePromise;
  }

  private async inspect(): Promise<Probe> {
    const protocol = await inspectProtocol(this.executable, this.commandPrefix, this.timeoutMs);
    const probeWorkspace = await mkdtemp(path.join(os.tmpdir(), 'umb-codex-probe-'));
    try {
      const client = await this.createClient(probeWorkspace, protocol.capabilities.questions);
      try {
        const account = await client.request('account/read', {});
        if (!hasSupportedAccountAuth(account)) {
          return {
            version: protocol.version,
            capabilities: protocol.capabilities,
            mcpStatus: protocol.mcpStatus,
            health: AgentProviderHealthSchema.parse({ status: 'auth_required', reason: 'Sign in with Codex CLI using your existing authorized account, then retry.' }),
          };
        }
        return { version: protocol.version, capabilities: protocol.capabilities, mcpStatus: protocol.mcpStatus, health: AgentProviderHealthSchema.parse({ status: 'available' }) };
      } finally {
        await client.close();
      }
    } finally {
      await rm(probeWorkspace, { recursive:true, force:true });
    }
  }

  private async mcpConfigArguments(projectId: string, input: McpServerConfig[], worktree: string): Promise<string[]> {
    const parsed = McpServersSchema.safeParse(input);
    if (!parsed.success) throw new Error('The project MCP configuration is invalid.');
    const canonicalWorktree = await safePath(worktree, '.', false);
    const configuredCodexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
    let codexHome = path.resolve(configuredCodexHome);
    try { codexHome = await realpath(codexHome); } catch { /* Codex creates its home during app-server startup. */ }
    const pathKey = (value: string) => {
      const resolved = path.resolve(value);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const ancestorRoots: string[] = [];
    for (let directory = canonicalWorktree; ; directory = path.dirname(directory)) {
      ancestorRoots.push(directory);
      const projectConfigDirectory = path.join(directory, '.codex');
      let canonicalConfigDirectory = path.resolve(projectConfigDirectory);
      try { canonicalConfigDirectory = await realpath(projectConfigDirectory); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new CodexRpcError('Codex project configuration layers could not be checked safely; no MCP process was started.', 'project_config_unavailable');
        }
      }
      if (pathKey(canonicalConfigDirectory) !== pathKey(codexHome)) {
        try {
          await stat(path.join(projectConfigDirectory, 'config.toml'));
          throw new CodexRpcError(
            'A Codex project config layer exists in the worktree or an ancestor. Lekola will not start a new session from project-level Codex config; remove those .codex/config.toml files or configure approved MCP servers in Runtime Config.',
            'project_config_unapproved',
          );
        } catch (error) {
          if (error instanceof CodexRpcError) throw error;
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new CodexRpcError('Codex project configuration layers could not be checked safely; no MCP process was started.', 'project_config_unavailable');
          }
        }
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
    }
    const overrides: string[] = [];
    const set = (key: string, value: string) => { overrides.push('--config', `${key}=${value}`); };
    const projectTrust = ancestorRoots.map(root => `${JSON.stringify(root)}={trust_level="untrusted"}`).join(',');
    set('projects', `{${projectTrust}}`);
    for (const server of parsed.data) {
      const key = `mcp_servers.${projectMcpProviderKey(projectId, server.name)}`;
      set(`${key}.enabled`, String(server.enabled));
      if (!server.enabled) continue;
      set(`${key}.environment_id`, JSON.stringify('local'));
      if (server.transport === 'stdio') {
        const target = server.cwd ?? '.';
        const safeDirectory = await safePath(worktree, target, false);
        if (!(await stat(safeDirectory)).isDirectory()) throw new Error('The configured MCP working directory is not a directory.');
        set(`${key}.command`, JSON.stringify(server.command));
        set(`${key}.args`, JSON.stringify(server.args));
        set(`${key}.cwd`, JSON.stringify(safeDirectory));
        if (server.env_vars.length) set(`${key}.env_vars`, JSON.stringify(server.env_vars));
      } else {
        set(`${key}.url`, JSON.stringify(server.url));
        if (server.bearer_token_env_var) set(`${key}.bearer_token_env_var`, JSON.stringify(server.bearer_token_env_var));
        if (server.env_http_headers.length) {
          const headers = server.env_http_headers.map((item: { header: string; env_var: string }) => `${JSON.stringify(item.header)}=${JSON.stringify(item.env_var)}`).join(',');
          set(`${key}.env_http_headers`, `{${headers}}`);
        }
      }
    }
    return overrides;
  }

  private async createAuthenticatedClient(cwd: string, questions: boolean, projectId?: string, mcpServers: McpServerConfig[] = []): Promise<CodexAppServerClient> {
    const client = await this.createClient(cwd, questions, projectId, mcpServers);
    try {
      const account = await client.request('account/read', {});
      if (!hasSupportedAccountAuth(account)) {
        await client.close();
        throw new CodexRpcError('Sign in with Codex CLI using your existing authorized account, then retry.', 'auth_required');
      }
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  private async createClient(cwd: string, questions: boolean, projectId?: string, mcpServers: McpServerConfig[] = []): Promise<CodexAppServerClient> {
    const mcpArguments = projectId ? await this.mcpConfigArguments(projectId, mcpServers, cwd) : [];
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.executable, [...this.commandPrefix, 'app-server', '--listen', 'stdio://', ...mcpArguments], {
        cwd,
        env: appServerEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch { throw new Error('codex_spawn_failed'); }
    const client = new CodexAppServerClient(child, Math.max(this.timeoutMs, RPC_TIMEOUT_MS));
    try {
      await client.initialize(questions);
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  private createHost(rootSessionId: string, client: CodexAppServerClient): CodexAppServerHost {
    const host = new CodexAppServerHost(rootSessionId, client, empty => {
      if (this.hosts.get(rootSessionId) === empty) this.hosts.delete(rootSessionId);
      const closing = empty.close();
      this.closingHosts.add(closing);
      void closing.then(() => this.closingHosts.delete(closing), () => this.closingHosts.delete(closing));
      return closing;
    });
    this.hosts.set(rootSessionId, host);
    return host;
  }

  private async removeHostIfEmpty(host: CodexAppServerHost): Promise<void> {
    if (host.sessions.size) return;
    if (this.hosts.get(host.rootSessionId) === host) this.hosts.delete(host.rootSessionId);
    await host.close();
  }
}

function sandboxFor(accessMode: AgentWorkspaceBinding['accessMode']): 'read-only' | 'workspace-write' {
  return accessMode === 'read_only' ? 'read-only' : 'workspace-write';
}

function normalizedWorkspacePath(value: string): string {
  if (path.win32.isAbsolute(value) && !path.isAbsolute(value)) return path.win32.normalize(value).toLowerCase();
  return path.resolve(value);
}

function sameWorkspacePath(left: string, right: string): boolean {
  return normalizedWorkspacePath(left) === normalizedWorkspacePath(right);
}
