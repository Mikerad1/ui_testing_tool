import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config/config.js';
import { McpServerConfigSchema, McpServersSchema, projectMcpProviderKey, type McpServerConfig } from '../config/mcp.js';
import {
  type AgentHarness,
  AgentProviderCapabilitiesSchema,
  AgentInteractionResponseSchema,
  AgentSessionEventSchema,
  AgentSessionReferenceSchema,
  type AgentProviderDiscovery,
  type AgentProviderSession,
  type AgentRole,
  type AgentSessionTermination,
} from '../agent/harness.js';
import type { SessionWorktreeManager } from './session-worktrees.js';

const idSchema = z.string().uuid();
const nameSchema = z.string().trim().min(1).max(80);
const groupSchema = z.object({
  id: idSchema,
  name: nameSchema,
  parent_id: idSchema.nullable(),
  sort_order: z.number().int().min(0),
}).strict();
const roleSchema = z.enum(['dev', 'test_qa', 'security_qa']);
const statusSchema = z.enum(['preparing', 'running', 'paused', 'completed', 'cancelled', 'failed']);
const worktreeSchema = z.object({
  path: z.string().min(1).max(4096),
  base_commit: z.string().min(1).max(80),
  head_commit: z.string().nullable(),
  access_mode: z.enum(['read_only', 'read_write']),
  environment_id: z.string().trim().min(1).max(120).nullable(),
}).strict();
const failureSchema = z.object({
  code: z.string().trim().min(1).max(80),
  message: z.string().trim().min(1).max(500),
}).strict();
export const MAX_STUDIO_ASSISTANT_MESSAGE_CHARS = 20_000;
const assistantMessageSchema = z.object({
  type: z.literal('assistant_message'),
  messageId: z.string().trim().min(1).max(256),
  text: z.string().max(MAX_STUDIO_ASSISTANT_MESSAGE_CHARS),
  truncated: z.boolean().default(false),
}).strict();
export const StudioSessionEventSchema = z.union([
  AgentSessionEventSchema,
  z.object({ type: z.literal('user_message'), messageId: z.string().uuid(), text: z.string().max(20_000) }).strict(),
  assistantMessageSchema,
]);
export type StudioSessionEvent = z.infer<typeof StudioSessionEventSchema>;

const boundedAssistantPrefix = (text: string): string => {
  let prefix = text.slice(0, MAX_STUDIO_ASSISTANT_MESSAGE_CHARS);
  if (prefix.length < text.length) {
    const last = prefix.charCodeAt(prefix.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) prefix = prefix.slice(0, -1);
  }
  return prefix;
};

export const normalizeStudioSessionEvents = (events: readonly StudioSessionEvent[]): StudioSessionEvent[] => {
  const normalized: StudioSessionEvent[] = [];
  const messagePositions = new Map<string, number>();
  const appendMessageText = (messageId: string, text: string, alreadyTruncated = false): void => {
    const position = messagePositions.get(messageId);
    if (position === undefined) {
      const truncated = alreadyTruncated || text.length > MAX_STUDIO_ASSISTANT_MESSAGE_CHARS;
      messagePositions.set(messageId, normalized.length);
      normalized.push({
        type: 'assistant_message',
        messageId,
        text: truncated ? boundedAssistantPrefix(text) : text,
        truncated,
      });
      return;
    }
    const previous = normalized[position];
    if (previous?.type !== 'assistant_message' || previous.truncated) return;
    const combined = previous.text + text;
    const truncated = alreadyTruncated || combined.length > MAX_STUDIO_ASSISTANT_MESSAGE_CHARS;
    normalized[position] = {
      type: 'assistant_message',
      messageId,
      text: truncated ? boundedAssistantPrefix(combined) : combined,
      truncated,
    };
  };

  for (const event of events) {
    if (event.type === 'message_delta') {
      appendMessageText(event.messageId, event.text);
    } else if (event.type === 'assistant_message') {
      appendMessageText(event.messageId, event.text, event.truncated);
    } else {
      normalized.push(event);
    }
  }
  return normalized.slice(-100);
};

export const appendStudioSessionEvent = (events: readonly StudioSessionEvent[], event: StudioSessionEvent): StudioSessionEvent[] =>
  normalizeStudioSessionEvents([...events, event]);

export const StudioSessionSchema = z.object({
  id: idSchema,
  project_id: z.string().trim().min(1).max(120),
  title: nameSchema,
  description: z.string().trim().max(12000),
  provider_id: z.string().trim().min(1).max(80),
  role: roleSchema,
  group_id: idSchema.nullable(),
  sort_order: z.number().int().min(0),
  worktree: worktreeSchema.nullable(),
  mcp_servers_snapshot: McpServersSchema.nullable().optional(),
  provider_reference: AgentSessionReferenceSchema.nullable(),
  capabilities: AgentProviderCapabilitiesSchema.nullable(),
  status: statusSchema,
  error: failureSchema.nullable(),
  events: z.array(StudioSessionEventSchema).max(100),
  resolved_requests: z.array(z.string().min(1).max(256)).max(200),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  started_at: z.string().datetime().nullable(),
  finished_at: z.string().datetime().nullable(),
}).strict();
export type StudioSession = z.infer<typeof StudioSessionSchema>;
function publicSession(item: StudioSession): StudioSession { const { mcp_servers_snapshot: _privateConfig, ...visible } = item; return visible as StudioSession; }
export type StudioSessionGroup = z.infer<typeof groupSchema>;
export type StudioSessionState = { schema_version: 1; project_id: string; groups: StudioSessionGroup[]; sessions: StudioSession[] };
const stateSchema = z.object({
  schema_version: z.literal(1),
  project_id: z.string().min(1),
  groups: z.array(groupSchema).max(2048),
  sessions: z.array(StudioSessionSchema).max(10000),
}).strict();

export class StudioSessionError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

const emptyState = (projectId: string): StudioSessionState => ({ schema_version: 1, project_id: projectId, groups: [], sessions: [] });
const timestamp = () => new Date().toISOString();
const MAX_SESSION_STORE_BYTES = 8 * 1024 * 1024;

const mcpApprovalSchema = z.object({ version:z.literal(1), project_id:z.string().min(1).max(120), project_root_hash:z.string().regex(/^[a-f0-9]{64}$/), servers:z.array(z.object({name:z.string().min(1).max(64),hash:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).max(64) }).strict();

export class StudioMcpApprovalStore {
  private readonly filePath: string;
  private readonly rootHash: string;
  private queue: Promise<void> = Promise.resolve();
  constructor(stateRoot: string, private readonly projectId: string, projectRoot: string) {
    this.rootHash = createHash('sha256').update(path.resolve(projectRoot)).digest('hex');
    const key = createHash('sha256').update(`mcp-approval\\0${projectId}\\0${path.resolve(projectRoot)}`).digest('hex');
    this.filePath = path.join(stateRoot, `${key}.json`);
  }
  private hash(server: McpServerConfig): string {
    return createHash('sha256').update(JSON.stringify(McpServerConfigSchema.parse(server))).digest('hex');
  }
  private async read(): Promise<Map<string,string>> {
    let content: string;
    try { content = await readFile(this.filePath, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map(); throw new StudioSessionError('mcp_approval_store_unavailable', 'Local MCP approvals could not be read safely.', 503); }
    let parsed: ReturnType<typeof mcpApprovalSchema.parse>;
    try { parsed = mcpApprovalSchema.parse(JSON.parse(content)); } catch { throw new StudioSessionError('mcp_approval_store_unavailable', 'Local MCP approvals could not be read safely.', 503); }
    if (parsed.project_id !== this.projectId || parsed.project_root_hash !== this.rootHash) throw new StudioSessionError('mcp_approval_store_unavailable', 'Local MCP approvals do not match this project.', 503);
    return new Map(parsed.servers.map(item => [item.name,item.hash]));
  }
  private async write(values: Map<string,string>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive:true, mode:0o700 });
    const content = JSON.stringify({ version:1, project_id:this.projectId, project_root_hash:this.rootHash, servers:[...values].map(([name,hash])=>({name,hash})) });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, content, { encoding:'utf8', mode:0o600, flag:'wx' }); await rename(temporary,this.filePath); }
    catch { await unlink(temporary).catch(()=>undefined); throw new StudioSessionError('mcp_approval_store_unavailable', 'Local MCP approvals could not be saved safely.', 503); }
  }
  private async serialize<T>(action:()=>Promise<T>):Promise<T> {
    const previous=this.queue;let release:()=>void=()=>undefined;const current=new Promise<void>(resolve=>{release=resolve;});this.queue=current;await previous;
    try{return await action();}finally{release();if(this.queue===current)this.queue=Promise.resolve();}
  }
  async approvedNames(servers: readonly McpServerConfig[]): Promise<string[]> {
    const approved=await this.read();
    return servers.filter(server=>server.enabled&&approved.get(server.name)===this.hash(server)).map(server=>server.name);
  }
  async unapprovedNames(servers: readonly McpServerConfig[]): Promise<string[]> {
    const approved=await this.read();
    return servers.filter(server=>server.enabled&&approved.get(server.name)!==this.hash(server)).map(server=>server.name);
  }
  async filterApproved(servers: readonly McpServerConfig[]): Promise<McpServerConfig[]> {
    const names=new Set(await this.approvedNames(servers));
    return servers.filter(server=>server.enabled&&names.has(server.name)).map(server=>structuredClone(server));
  }
  async withApproved<T>(servers: readonly McpServerConfig[], action:(approved: McpServerConfig[])=>Promise<T>): Promise<T> {
    return this.serialize(async()=>{
      const enabled=servers.filter(server=>server.enabled);
      const approved=await this.read();
      const unapproved=enabled.filter(server=>approved.get(server.name)!==this.hash(server));
      if(unapproved.length)throw new StudioSessionError(
        'mcp_approval_required',
        `Project MCP approval changed or was revoked for: ${unapproved.map(server=>server.name).join(', ')}. Review the current definition and approve it again before starting or resuming this session.`,
        409,
      );
      return action(enabled.map(server=>structuredClone(server)));
    });
  }
  async approve(server: McpServerConfig): Promise<void> {
    await this.serialize(async()=>{const parsed=McpServerConfigSchema.parse(server);if(!parsed.enabled)throw new StudioSessionError('mcp_not_enabled','Enable this project MCP server before approving it.',409);const values=await this.read();values.set(parsed.name,this.hash(parsed));await this.write(values);});
  }
  async synchronize(servers: readonly McpServerConfig[]): Promise<void> {
    await this.serialize(async()=>{const previous=await this.read(),next=new Map<string,string>();for(const server of servers){if(server.enabled&&previous.get(server.name)===this.hash(server))next.set(server.name,previous.get(server.name)!);}await this.write(next);});
  }
}


export class StudioSessionStore {
  private queue: Promise<void> = Promise.resolve();
  private readonly filePath: string;
  constructor(private readonly stateRoot: string, readonly projectId: string) {
    const projectKey = createHash('sha256').update(projectId).digest('hex');
    this.filePath = path.join(stateRoot, projectKey + '.json');
  }
  private async read(): Promise<StudioSessionState> {
    let text: string;
    try { text = await readFile(this.filePath, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState(this.projectId);
      throw new StudioSessionError('session_store_unavailable', 'Session storage could not be read.', 503);
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_SESSION_STORE_BYTES) throw new StudioSessionError('session_store_too_large', 'Session storage is too large to open safely.', 503);
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { throw new StudioSessionError('session_store_corrupt', 'Session storage is invalid. It was left unchanged for recovery.', 503); }
    const parsed = stateSchema.safeParse(raw);
    if (!parsed.success || parsed.data.project_id !== this.projectId || !validStateReferences(parsed.data)) throw new StudioSessionError('session_store_corrupt', 'Session storage does not match the selected project. It was left unchanged for recovery.', 503);
    return {
      ...parsed.data,
      sessions: parsed.data.sessions.map(session => ({ ...session, events: normalizeStudioSessionEvents(session.events) })),
    };
  }
  private async write(state: StudioSessionState): Promise<void> {
    const normalizedState: StudioSessionState = {
      ...state,
      sessions: state.sessions.map(session => ({ ...session, events: normalizeStudioSessionEvents(session.events) })),
    };
    const parsed = stateSchema.safeParse(normalizedState);
    if (!parsed.success || parsed.data.project_id !== this.projectId || !validStateReferences(parsed.data)) {
      throw new StudioSessionError('session_store_invalid', 'Session changes would leave invalid project state. No changes were written.', 409);
    }
    const serialized = JSON.stringify(parsed.data);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SESSION_STORE_BYTES) {
      throw new StudioSessionError('session_store_too_large', 'Session history reached the project storage limit. No changes were written.', 413);
    }
    const folder = this.stateRoot;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const temp = this.filePath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temp, this.filePath);
    } catch {
      await unlink(temp).catch(() => undefined);
      throw new StudioSessionError('session_store_unavailable', 'Session changes could not be saved.', 503);
    }
  }
  private mutate<T>(fn: (state: StudioSessionState) => T): Promise<T> {
    const work = this.queue.then(async () => {
      const state = await this.read();
      const result = fn(state);
      await this.write(state);
      return result;
    });
    this.queue = work.then(() => undefined, () => undefined);
    return work;
  }
  async snapshot(): Promise<StudioSessionState> { await this.queue; return this.read(); }
  async getSession(id: string): Promise<StudioSession | undefined> { return (await this.snapshot()).sessions.find(item => item.id === id); }
  async saveSession(session: StudioSession): Promise<void> {
    const value = StudioSessionSchema.parse(session);
    if (value.project_id !== this.projectId) throw new StudioSessionError('project_mismatch', 'Session belongs to a different project.', 409);
    await this.mutate(state => {
      if (value.group_id && !state.groups.some(group => group.id === value.group_id)) throw new StudioSessionError('group_not_found', 'Choose an existing session group.', 404);
      const index = state.sessions.findIndex(item => item.id === value.id);
      if (index < 0) {
        value.sort_order = state.sessions.filter(item => item.group_id === value.group_id).length;
        state.sessions.push(value);
      } else state.sessions[index] = value;
    });
  }
  async updateSession(id: string, patch: Partial<StudioSession>): Promise<StudioSession> {
    return this.mutate(state => {
      const index = state.sessions.findIndex(item => item.id === id);
      if (index < 0) throw new StudioSessionError('session_not_found', 'That session does not exist in this project.', 404);
      const current = state.sessions[index]!;
      if (current.project_id !== this.projectId) throw new StudioSessionError('project_mismatch', 'Session belongs to a different project.', 409);
      const next = StudioSessionSchema.parse({ ...current, ...patch, updated_at: timestamp() });
      state.sessions[index] = next;
      return next;
    });
  }
  async resolveRequests(id: string, requestIds: string[]): Promise<StudioSession> {
    return this.mutate(state => {
      const index = state.sessions.findIndex(item => item.id === id);
      if (index < 0) throw new StudioSessionError('session_not_found', 'That session does not exist in this project.', 404);
      const current = state.sessions[index]!;
      const next = StudioSessionSchema.parse({
        ...current,
        resolved_requests:[...new Set([...current.resolved_requests, ...requestIds])].slice(-200),
        updated_at:timestamp(),
      });
      state.sessions[index] = next;
      return next;
    });
  }
  async createGroup(name: string, parentId: string | null): Promise<StudioSessionGroup> {
    const cleanName = nameSchema.safeParse(name);
    if (!cleanName.success) throw new StudioSessionError('invalid_group_name', 'Enter a group name up to 80 characters.');
    return this.mutate(state => {
      if (parentId && !state.groups.some(group => group.id === parentId)) throw new StudioSessionError('group_not_found', 'Choose an existing parent group.', 404);
      const group = { id: randomUUID(), name: cleanName.data, parent_id: parentId, sort_order: state.groups.filter(item => item.parent_id === parentId).length };
      state.groups.push(group); return group;
    });
  }
  async updateGroup(id: string, changes: { name?: string; parent_id?: string | null; sort_order?: number }): Promise<StudioSessionGroup> {
    return this.mutate(state => {
      const group = state.groups.find(item => item.id === id);
      if (!group) throw new StudioSessionError('group_not_found', 'That group no longer exists.', 404);
      if (changes.name !== undefined) {
        const clean = nameSchema.safeParse(changes.name);
        if (!clean.success) throw new StudioSessionError('invalid_group_name', 'Enter a group name up to 80 characters.');
        group.name = clean.data;
      }
      if (changes.parent_id !== undefined && changes.parent_id !== group.parent_id) {
        const parent = changes.parent_id;
        if (parent && !state.groups.some(item => item.id === parent)) throw new StudioSessionError('group_not_found', 'Choose an existing destination group.', 404);
        const descendants = new Set<string>([id]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const item of state.groups) if (item.parent_id && descendants.has(item.parent_id) && !descendants.has(item.id)) { descendants.add(item.id); changed = true; }
        }
        if (parent && descendants.has(parent)) throw new StudioSessionError('group_cycle', 'A group cannot be moved inside itself or one of its subgroups.');
        const previousParent = group.parent_id;
        group.parent_id = parent;
        normalizeGroupOrder(state.groups.filter(item => item.id !== id && item.parent_id === previousParent));
      }
      if (changes.sort_order !== undefined || changes.parent_id !== undefined) {
        const siblings = state.groups.filter(item => item.parent_id === group.parent_id && item.id !== id).sort((a,b) => a.sort_order-b.sort_order);
        const order = changes.sort_order ?? siblings.length;
        siblings.splice(Math.max(0, Math.min(order, siblings.length)), 0, group);
        siblings.forEach((item,index) => { item.sort_order = index; });
      }
      return group;
    });
  }
  async deleteGroup(id: string): Promise<void> {
    await this.mutate(state => {
      const group = state.groups.find(item => item.id === id);
      if (!group) throw new StudioSessionError('group_not_found', 'That group no longer exists.', 404);
      for (const child of state.groups) if (child.parent_id === id) child.parent_id = group.parent_id;
      for (const session of state.sessions) if (session.group_id === id) session.group_id = group.parent_id;
      state.groups = state.groups.filter(item => item.id !== id);
      normalizeGroupOrder(state.groups);
      normalizeSessionOrder(state.sessions);
    });
  }
  async moveSession(id: string, groupId: string | null): Promise<StudioSession> {
    return this.mutate(state => {
      const session = state.sessions.find(item => item.id === id);
      if (!session) throw new StudioSessionError('session_not_found', 'That session no longer exists.', 404);
      if (groupId && !state.groups.some(group => group.id === groupId)) throw new StudioSessionError('group_not_found', 'Choose an existing destination group.', 404);
      const previousGroup = session.group_id;
      session.group_id = groupId;
      const destination = state.sessions.filter(item => item.group_id === groupId && item.id !== id).sort((a,b) => a.sort_order-b.sort_order);
      destination.push(session);
      destination.forEach((item,index) => { item.sort_order = index; });
      state.sessions.filter(item => item.group_id === previousGroup).sort((a,b) => a.sort_order-b.sort_order).forEach((item,index) => { item.sort_order = index; });
      session.updated_at = timestamp();
      return session;
    });
  }
  async reorderSession(id: string, order: number): Promise<StudioSession> {
    return this.mutate(state => {
      const session = state.sessions.find(item => item.id === id);
      if (!session) throw new StudioSessionError('session_not_found', 'That session no longer exists.', 404);
      const siblings = state.sessions.filter(item => item.group_id === session.group_id && item.id !== id).sort((a,b) => a.sort_order-b.sort_order);
      siblings.splice(Math.max(0, Math.min(order, siblings.length)), 0, session);
      siblings.forEach((item,index) => { item.sort_order = index; });
      session.updated_at = timestamp();
      return session;
    });
  }
}
function validStateReferences(state: StudioSessionState): boolean {
  const groups = new Map(state.groups.map(group => [group.id, group]));
  if (groups.size !== state.groups.length || new Set(state.sessions.map(session => session.id)).size !== state.sessions.length) return false;
  for (const group of state.groups) {
    if (group.parent_id && !groups.has(group.parent_id)) return false;
    const visited = new Set<string>([group.id]);
    let parent = group.parent_id;
    while (parent) {
      if (visited.has(parent)) return false;
      visited.add(parent);
      parent = groups.get(parent)?.parent_id ?? null;
    }
  }
  return state.sessions.every(session => session.group_id === null || groups.has(session.group_id));
}

function normalizeGroupOrder(groups: StudioSessionGroup[]): void {
  const parents = new Set(groups.map(group => group.parent_id));
  for (const parent of parents) groups.filter(group => group.parent_id === parent).sort((a,b) => a.sort_order-b.sort_order).forEach((group,index) => { group.sort_order = index; });
}
function normalizeSessionOrder(sessions: StudioSession[]): void {
  const groups = new Set(sessions.map(session => session.group_id));
  for (const groupId of groups) sessions.filter(session => session.group_id === groupId).sort((a,b) => a.sort_order-b.sort_order).forEach((session,index) => { session.sort_order = index; });
}
function terminationStatus(termination: AgentSessionTermination): StudioSession['status'] {
  if (termination.state === 'cancelled') return 'cancelled';
  if (termination.state === 'completed') return termination.resumable ? 'paused' : 'completed';
  return termination.resumable ? 'paused' : 'failed';
}

export type SessionCreateInput = { title: string; description: string; provider_id: string; role: AgentRole; group_id: string | null };
export type StudioProviderStatus = AgentProviderDiscovery & { available: boolean };

export class StudioSessionWorkbench {
  private readonly store: StudioSessionStore;
  private readonly active = new Map<string, AgentProviderSession>();
  private readonly starting = new Set<string>();
  private readonly sessionQueues = new Map<string, Promise<void>>();
  private readonly mcpApprovals: StudioMcpApprovalStore;
  private readonly eventBuffer = new Map<string, StudioSessionEvent[]>();
  private async serialize<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = this.sessionQueues.get(id) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.sessionQueues.set(id, current);
    await previous;
    try { return await action(); }
    finally { release(); if (this.sessionQueues.get(id) === current) this.sessionQueues.delete(id); }
  }
  constructor(
    readonly projectId: string,
    stateRoot: string,
    private readonly config: Config,
    private readonly harness: AgentHarness,
    private readonly worktrees: SessionWorktreeManager | undefined,
    projectRoot = projectId,
  ) {
    this.store = new StudioSessionStore(stateRoot, projectId);
    this.mcpApprovals = new StudioMcpApprovalStore(stateRoot, projectId, projectRoot);
  }
  async providers(): Promise<StudioProviderStatus[]> {
    const found = await this.harness.discover();
    const byId = new Map(found.map(item => [item.provider.id, item]));
    const out: StudioProviderStatus[] = [];
    for (const [id, name] of [['codex','Codex'],['copilot','GitHub Copilot'],['claude','Claude Code']] as const) {
      const item = byId.get(id);
      out.push(item
        ? { ...item, available: item.health.status === 'available' }
        : { provider: { id, name }, health: { status: 'unavailable', reason: 'This provider adapter is not available in this Studio build.' }, capabilities: { streaming:false,resume:false,concurrentConversations:false,approvals:false,questions:false,stop:false,cancellation:false,workspaceAccessModes:[] }, available:false });
    }
    return out;
  }
  async snapshot(query: { search?: string; role?: string; provider?: string; status?: string; group_id?: string } = {}) {
    const state = await this.store.snapshot();
    for (const item of [...state.sessions]) {
      if ((item.status !== 'running' && item.status !== 'preparing') || this.active.has(item.id) || this.starting.has(item.id)) continue;
      const recoverable = item.status === 'running' && !!item.provider_reference && !!item.worktree && !!item.capabilities?.resume;
      const next = await this.update(item.id, {
        status:recoverable ? 'paused' : 'failed',
        error:{ code:'session_process_restarted', message:recoverable ? 'Studio restarted. Resume this saved provider session to continue.' : 'Studio restarted before this session could be recovered.' },
        finished_at:recoverable ? null : timestamp(),
      });
      const index = state.sessions.findIndex(session => session.id === item.id);
      if (index >= 0) state.sessions[index] = next;
    }
    const q = query.search?.trim().toLocaleLowerCase() ?? '';
    const sessions = state.sessions.filter(item =>
      (!q || [item.title,item.description,item.provider_id,item.role,item.status].some(value => value.toLocaleLowerCase().includes(q))) &&
      (!query.role || item.role === query.role) &&
      (!query.provider || item.provider_id === query.provider) &&
      (!query.status || item.status === query.status) &&
      (query.group_id === undefined || item.group_id === query.group_id || this.isDescendantGroup(state.groups, item.group_id, query.group_id)),
    ).sort((a,b) => a.group_id === b.group_id ? a.sort_order-b.sort_order : (a.group_id ?? '').localeCompare(b.group_id ?? ''));
    return { project_id: this.projectId, groups: state.groups, sessions: sessions.map(item => publicSession({ ...item, events: this.eventBuffer.get(item.id) ?? item.events })) };
  }
  private isDescendantGroup(groups: StudioSessionGroup[], childId: string | null, parentId: string): boolean {
    const byId = new Map(groups.map(group => [group.id, group])); let current = childId;
    while (current) { if (current === parentId) return true; current = byId.get(current)?.parent_id ?? null; }
    return false;
  }
  async session(id: string) {
    const item = await this.store.getSession(id);
    if (!item || item.project_id !== this.projectId) throw new StudioSessionError('session_not_found', 'That session does not exist in this project.', 404);
    return publicSession({ ...item, events: this.eventBuffer.get(item.id) ?? item.events });
  }
  private async update(id: string, patch: Partial<StudioSession>): Promise<StudioSession> {
    return this.store.updateSession(id, patch);
  }
  async create(input: SessionCreateInput): Promise<StudioSession> {
    const parsed = z.object({ title:nameSchema,description:z.string().trim().max(12000).default(''),provider_id:z.string().trim().min(1).max(80),role:roleSchema,group_id:idSchema.nullable() }).strict().safeParse(input);
    if (!parsed.success) throw new StudioSessionError('invalid_request', 'Enter a title, role, provider, and valid session group.');
    const provider = (await this.providers()).find(item => item.provider.id === parsed.data.provider_id);
    if (!provider || !provider.available) throw new StudioSessionError('provider_unavailable', provider?.health.status === 'unavailable' ? provider.health.reason : 'The selected provider is unavailable.', 503);
    const configuredMcpServers=structuredClone(this.config.mcp_servers??[]);
    const unapprovedMcpServers=await this.mcpApprovals.unapprovedNames(configuredMcpServers);
    if(unapprovedMcpServers.length)throw new StudioSessionError('mcp_approval_required',`Approve project MCP servers on this device before starting Codex: ${unapprovedMcpServers.join(', ')}.`,409);
    const now = timestamp(), id = randomUUID();
    const state = await this.store.snapshot();
    const record: StudioSession = {
      id, project_id:this.projectId, title:parsed.data.title, description:parsed.data.description, provider_id:parsed.data.provider_id,
      role:parsed.data.role, group_id:parsed.data.group_id, sort_order:state.sessions.filter(item=>item.group_id===parsed.data.group_id).length,
      worktree:null, mcp_servers_snapshot:[], provider_reference:null, capabilities:provider.capabilities, status:'preparing', error:null, events:[], resolved_requests:[],
      created_at:now, updated_at:now, started_at:null, finished_at:null,
    };
    return this.serialize(id, async () => {
      this.starting.add(id);
      let saved = false;
      try {
        await this.store.saveSession(record);
        saved = true;
        if (!this.worktrees) throw new StudioSessionError('worktree_store_unavailable', 'Session worktree storage is unavailable for this project.', 503);
        const worktree = await this.worktrees.allocate(this.config, { session_id:id, role:parsed.data.role });
        const binding = { workingDirectory:worktree.worktree_path, accessMode:worktree.access_mode };
        const workspace = { path:worktree.worktree_path, base_commit:worktree.base_commit, head_commit:worktree.head_commit, access_mode:worktree.access_mode, environment_id:null };
        await this.update(id, { worktree:workspace });
        const task = parsed.data.description || parsed.data.title;
        const started = await this.mcpApprovals.withApproved(configuredMcpServers, async mcp_servers_snapshot => {
          await this.update(id, { mcp_servers_snapshot });
          return this.harness.start(parsed.data.provider_id, { projectId:this.projectId, role:parsed.data.role, task, workspace:binding, kind:'primary', mcp_servers:mcp_servers_snapshot });
        });
        if (!started.ok) return publicSession(await this.update(id, { status:'failed', error:{ code:started.error.code, message:started.error.message }, finished_at:timestamp() }));
        const running = await this.update(id, { provider_reference:started.value.reference, status:'running', started_at:timestamp(), error:null });
        this.attach(id, started.value);
        return publicSession(running);
      } catch (error) {
        if (!saved) throw error;
        const failure = error instanceof StudioSessionError ? error : new StudioSessionError('start_failed', 'The session could not be started. Its allocated worktree was preserved for recovery.', 500);
        return publicSession(await this.update(id, { status:'failed', error:{ code:failure.code, message:failure.message }, finished_at:timestamp() }));
      } finally {
        this.starting.delete(id);
      }
    });
  }
  private attach(id: string, session: AgentProviderSession): void {
    this.active.set(id, session);
    const events = normalizeStudioSessionEvents(this.eventBuffer.get(id) ?? []);
    this.eventBuffer.set(id, events);
    void (async () => {
      try {
        for await (const event of session.events) {
          if (this.active.get(id) !== session) break;
          events.splice(0, events.length, ...appendStudioSessionEvent(events, event));
          await this.update(id, { events:[...events] }).catch(() => undefined);
          if (event.type === 'state_changed') {
            const status = event.state === 'interrupted' && event.resumable ? 'paused' : event.state === 'cancelled' ? 'cancelled' : event.state === 'completed' ? 'completed' : 'failed';
            if (this.active.get(id) === session) {
              this.active.delete(id);
              await this.update(id, {
                status,
                error:status === 'failed' ? { code:'provider_terminated', message:'The provider session ended without a resumable state.' } : null,
                finished_at:status === 'paused' ? null : timestamp(),
              }).catch(() => undefined);
            }
          } else if (event.type === 'turn_completed' && this.active.get(id) === session) {
            const current = await this.store.getSession(id);
            if (current && this.active.get(id) === session) {
              const ids = current.events.filter(item => item.type === 'approval_requested' || item.type === 'question_requested').map(item => item.requestId);
              await this.store.resolveRequests(id, ids).catch(() => undefined);
            }
          }
        }
        if (this.active.get(id) === session) {
          this.active.delete(id);
          await this.update(id, { status:'failed', error:{ code:'provider_stream_closed',message:'The provider event stream closed without a terminal session state.' }, finished_at:timestamp() }).catch(() => undefined);
        }
      } catch {
        if (this.active.get(id) === session) {
          this.active.delete(id);
          await this.update(id, { status:'failed', error:{ code:'provider_error',message:'The provider event stream ended unexpectedly.' }, finished_at:timestamp() }).catch(() => undefined);
        }
      }
      finally { if (this.active.get(id) === session) this.active.delete(id); }
    })();
  }
  async resume(id: string): Promise<StudioSession> {
    return this.serialize(id, () => this.resumeInternal(id));
  }
  private async resumeInternal(id: string): Promise<StudioSession> {
    const item = await this.store.getSession(id);
    if (!item || item.project_id !== this.projectId) throw new StudioSessionError('session_not_found', 'That session does not exist in this project.', 404);
    if (this.active.has(id)) return publicSession(item);
    if (item.status !== 'paused' && item.status !== 'failed') throw new StudioSessionError('session_not_resumable', 'Only a paused or recoverable failed session can be resumed.', 409);
    if (!item.provider_reference || !item.worktree) throw new StudioSessionError('session_not_recoverable', 'The session has no saved provider or worktree reference to resume.', 409);
    if (!this.worktrees) throw new StudioSessionError('worktree_store_unavailable', 'Session worktree storage is unavailable.', 503);
    const worktree = await this.worktrees.reopen(id);
    if (path.resolve(worktree.worktree_path) !== path.resolve(item.worktree.path)) throw new StudioSessionError('worktree_changed', 'The recorded worktree path changed. No fallback worktree was opened.', 409);
    const opened = await this.mcpApprovals.withApproved(item.mcp_servers_snapshot ?? [], mcp_servers_snapshot =>
      this.harness.resume({ reference:item.provider_reference!, projectId:this.projectId, role:item.role, workspace:{workingDirectory:worktree.worktree_path,accessMode:worktree.access_mode}, mcp_servers:mcp_servers_snapshot }),
    );
    if (!opened.ok) throw new StudioSessionError(opened.error.code, opened.error.message, 409);
    this.eventBuffer.set(id, item.events);
    const updated = await this.update(id, { status:'running', error:null, finished_at:null });
    this.attach(id, opened.value); return publicSession(updated);
  }
  async pause(id: string): Promise<StudioSession> {
    return this.serialize(id, async () => {
      const session = this.active.get(id);
      if (!session) throw new StudioSessionError('session_not_active', 'This session is not active. Resume it before pausing.', 409);
      const result = await session.stop();
      if (!result.ok) throw new StudioSessionError(result.error.code, result.error.message, 409);
      if (this.active.get(id) === session) this.active.delete(id);
      const status = terminationStatus(result.value);
      return publicSession(await this.update(id, { status, error:status === 'failed' ? { code:'provider_terminated', message:'The provider did not leave a resumable paused session.' } : null, finished_at:status === 'paused' ? null : timestamp() }));
    });
  }
  async cancel(id: string): Promise<StudioSession> {
    return this.serialize(id, async () => {
      let session = this.active.get(id);
      if (!session) { await this.resumeInternal(id); session = this.active.get(id); }
      if (!session) throw new StudioSessionError('session_not_active', 'The provider session could not be resumed to cancel.', 409);
      const result = await session.cancel();
      if (!result.ok) throw new StudioSessionError(result.error.code, result.error.message, 409);
      if (this.active.get(id) === session) this.active.delete(id);
      const status = terminationStatus(result.value);
      return publicSession(await this.update(id, { status, error:status === 'failed' ? { code:'provider_terminated', message:'The provider did not confirm a terminal session state.' } : null, finished_at:status === 'paused' ? null : timestamp() }));
    });
  }
  async updateMetadata(id: string, changes: { title?: string; description?: string }): Promise<StudioSession> {
    const item = await this.store.getSession(id);
    if (!item || item.project_id !== this.projectId) throw new StudioSessionError('session_not_found', 'That session does not exist in this project.', 404);
    const patch: Partial<StudioSession> = {};
    if (changes.title !== undefined) {
      const title = nameSchema.safeParse(changes.title);
      if (!title.success) throw new StudioSessionError('invalid_session_title', 'Enter a session title up to 80 characters.');
      patch.title = title.data;
    }
    if (changes.description !== undefined) {
      const description = z.string().trim().max(12000).safeParse(changes.description);
      if (!description.success) throw new StudioSessionError('invalid_session_description', 'Session details must be 12,000 characters or fewer.');
      patch.description = description.data;
    }
    return publicSession(await this.update(id, patch));
  }
  async send(id: string, message: string): Promise<void> {
    return this.serialize(id, async () => {
      const session=this.active.get(id); if(!session)throw new StudioSessionError('session_not_active','Resume this session before sending a message.',409);
      const parsed = z.string().trim().min(1).max(20_000).safeParse(message);
      if (!parsed.success) throw new StudioSessionError('invalid_message', 'Enter a message up to 20,000 characters.');
      const events = this.eventBuffer.get(id) ?? [];
      events.splice(0, events.length, ...appendStudioSessionEvent(events, { type:'user_message', messageId:randomUUID(), text:parsed.data }));
      this.eventBuffer.set(id, events);
      await this.update(id, { events:[...events] });
      if (this.active.get(id) !== session) throw new StudioSessionError('session_not_active','The provider session ended before the message could be sent.',409);
      const result=await session.send(parsed.data); if(!result.ok)throw new StudioSessionError(result.error.code,result.error.message,409);
    });
  }
  async respond(id: string, response: unknown): Promise<void> {
    return this.serialize(id, async () => {
      const parsed = AgentInteractionResponseSchema.safeParse(response);
      if (!parsed.success) throw new StudioSessionError('invalid_interaction_response', 'The approval or question response is invalid.');
      const session=this.active.get(id); if(!session)throw new StudioSessionError('session_not_active','Resume this session before responding to a provider request.',409);
      const record = await this.store.getSession(id);
      if (!record || record.project_id !== this.projectId) throw new StudioSessionError('session_not_found', 'That session does not exist in this project.', 404);
      if (record.resolved_requests.includes(parsed.data.requestId)) throw new StudioSessionError('interaction_already_resolved', 'That provider request was already resolved.', 409);
      if (this.active.get(id) !== session) throw new StudioSessionError('session_not_active','The provider session ended before the response could be sent.',409);
      const result=await session.respond(parsed.data); if(!result.ok)throw new StudioSessionError(result.error.code,result.error.message,409);
      await this.store.resolveRequests(id, [parsed.data.requestId]);
    });
  }
  async approvedMcpServerNames(servers: readonly McpServerConfig[] = this.config.mcp_servers ?? []): Promise<string[]> { return this.mcpApprovals.approvedNames(servers); }
  async approveMcpServer(server: McpServerConfig): Promise<void> { await this.mcpApprovals.approve(server); }
  async synchronizeMcpApprovals(servers: readonly McpServerConfig[]): Promise<void> { await this.mcpApprovals.synchronize(servers); }
  async activeMcpSessions(): Promise<Array<{ id: string; title: string; server_names: string[] }>> {
    const state = await this.store.snapshot();
    return state.sessions
      .filter(item => item.provider_id === 'codex' && item.status === 'running' && this.active.has(item.id) && (item.mcp_servers_snapshot ?? []).some(server => server.enabled))
      .map(item => ({ id: item.id, title: item.title, server_names: (item.mcp_servers_snapshot ?? []).filter(server => server.enabled).map(server => server.name) }));
  }
  async checkMcpServerStatus(id: string, name: string) {
    const item = await this.store.getSession(id);
    if (!item || item.project_id !== this.projectId) throw new StudioSessionError('session_not_found', 'That session does not exist in this project.', 404);
    if (item.provider_id !== 'codex' || item.status !== 'running') throw new StudioSessionError('session_not_active', 'Start an active Codex session with this project MCP enabled before checking its connection.', 409);
    const configured = (item.mcp_servers_snapshot ?? []).find(server => server.name === name);
    if (!configured?.enabled) throw new StudioSessionError('mcp_not_enabled', 'This MCP server was not enabled when the selected session started. Start a new session after enabling it.', 409);
    const active = this.active.get(id);
    if (!active) throw new StudioSessionError('session_not_active', 'The Codex session is no longer active. Resume it before checking MCP status.', 409);
    if (!active.checkMcpServer) throw new StudioSessionError('unsupported_capability', 'This provider cannot report MCP connection status.', 422);
    const result = await active.checkMcpServer(projectMcpProviderKey(this.projectId, name));
    if (!result.ok) throw new StudioSessionError(result.error.code, result.error.message, 422);
    return { ...result.value, name };
  }
  async moveSession(id: string, groupId: string | null): Promise<StudioSession> { return publicSession(await this.store.moveSession(id,groupId)); }
  async reorderSession(id: string, order: number): Promise<StudioSession> { return publicSession(await this.store.reorderSession(id,order)); }
  async createGroup(name: string, parentId: string | null) { return this.store.createGroup(name,parentId); }
  async updateGroup(id: string, changes: { name?: string; parent_id?: string | null; sort_order?: number }) { return this.store.updateGroup(id,changes); }
  async deleteGroup(id: string) { return this.store.deleteGroup(id); }
}
