import path from 'node:path';
import { z } from 'zod';
import { McpServersSchema, type McpServerConfig } from '../config/mcp.js';

const stableId = z.string().trim().min(1).max(256);
const providerIdSchema = z.string().trim().min(1).max(80).regex(/^[a-z][a-z0-9._-]*$/);
const workspaceAccessModeSchema = z.enum(['read_only', 'read_write']);
const workspacePathSchema = z.string().trim().min(1).max(4_096).refine(value => path.isAbsolute(value) || path.win32.isAbsolute(value), 'Workspace path must be absolute.');

export const AgentWorkspaceBindingSchema = z.object({
  workingDirectory: workspacePathSchema,
  accessMode: workspaceAccessModeSchema,
}).strict();
export type AgentWorkspaceBinding = z.infer<typeof AgentWorkspaceBindingSchema>;

export const AGENT_PROVIDER_IDS = ['codex', 'copilot', 'claude'] as const;
export type PlannedAgentProviderId = (typeof AGENT_PROVIDER_IDS)[number];
export type AgentProviderId = string;

export const AGENT_ROLES = ['dev', 'test_qa', 'security_qa'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const AgentProviderDescriptorSchema = z.object({
  id: providerIdSchema,
  name: z.string().trim().min(1).max(120),
}).strict();
export type AgentProviderDescriptor = z.infer<typeof AgentProviderDescriptorSchema>;

export const AgentProviderHealthSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available') }).strict(),
  z.object({ status: z.literal('unavailable'), reason: z.string().trim().min(1).max(500) }).strict(),
  z.object({ status: z.literal('auth_required'), reason: z.string().trim().min(1).max(500) }).strict(),
]);
export type AgentProviderHealth = z.infer<typeof AgentProviderHealthSchema>;

export const AgentProviderCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  resume: z.boolean(),
  concurrentConversations: z.boolean(),
  approvals: z.boolean(),
  questions: z.boolean(),
  stop: z.boolean(),
  cancellation: z.boolean(),
  workspaceAccessModes: z.array(workspaceAccessModeSchema).max(2).default(['read_write']),
}).strict();
export type AgentProviderCapabilities = z.infer<typeof AgentProviderCapabilitiesSchema>;

export const AgentConversationKindSchema = z.enum(['primary', 'contextual']);
export type AgentConversationKind = z.infer<typeof AgentConversationKindSchema>;

const parentConversationSchema = z.object({
  providerSessionId: stableId,
  conversationId: stableId,
}).strict();

const agentSessionReferenceBaseSchema = z.object({
  version: z.literal(1),
  providerId: providerIdSchema,
  providerSessionId: stableId,
  conversationId: stableId,
  projectId: stableId,
  role: z.enum(AGENT_ROLES),
  kind: AgentConversationKindSchema,
  parent: parentConversationSchema.optional(),
}).strict();

export const AgentSessionReferenceSchema = agentSessionReferenceBaseSchema.superRefine((value, context) => {
  if (value.kind === 'primary' && value.parent) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['parent'], message: 'Primary conversations cannot have a parent.' });
  }
  if (value.kind === 'contextual' && !value.parent) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['parent'], message: 'Contextual conversations require a parent reference.' });
  }
  if (value.parent && value.conversationId === value.parent.conversationId) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['conversationId'], message: 'Contextual conversations must have their own provider conversation ID.' });
  }
});
export type AgentSessionReference = z.infer<typeof AgentSessionReferenceSchema>;

export const AgentSessionStartInputSchema = z.discriminatedUnion('kind', [
  z.object({
    projectId: stableId,
    role: z.enum(AGENT_ROLES),
    task: z.string().trim().min(1).max(20_000),
    workingDirectory: workspacePathSchema.optional(),
    workspace: AgentWorkspaceBindingSchema.optional(),
    workspaceAccessMode: workspaceAccessModeSchema.optional(),
    mcp_servers: McpServersSchema.optional(),
    kind: z.literal('primary'),
  }).strict(),
  z.object({
    projectId: stableId,
    role: z.enum(AGENT_ROLES),
    task: z.string().trim().min(1).max(20_000),
    workingDirectory: workspacePathSchema.optional(),
    workspace: AgentWorkspaceBindingSchema.optional(),
    workspaceAccessMode: workspaceAccessModeSchema.optional(),
    mcp_servers: McpServersSchema.optional(),
    kind: z.literal('contextual'),
    parent: AgentSessionReferenceSchema,
  }).strict(),
]).superRefine((value, context) => {
  if (value.kind === 'contextual') {
    if (value.parent.kind !== 'primary') {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['parent', 'kind'], message: 'Contextual conversations must attach to a primary conversation.' });
    }
    if (value.parent.projectId !== value.projectId) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['parent', 'projectId'], message: 'Parent conversation must belong to the same project.' });
    }
    if (value.parent.role !== value.role) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['parent', 'role'], message: 'Parent conversation must use the same session role.' });
    }
  }
  if (value.workspace && value.workingDirectory && value.workspace.workingDirectory !== value.workingDirectory) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['workspace', 'workingDirectory'], message: 'The workspace path must match the requested working directory.' });
  }
  if (value.workspace && value.workspaceAccessMode && value.workspace.accessMode !== value.workspaceAccessMode) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['workspaceAccessMode'], message: 'The workspace access mode must match the workspace binding.' });
  }
});
export type AgentSessionStartInput = z.infer<typeof AgentSessionStartInputSchema>;

export const AgentSessionResumeInputSchema = z.object({
  reference: AgentSessionReferenceSchema,
  projectId: stableId,
  role: z.enum(AGENT_ROLES),
  workspace: AgentWorkspaceBindingSchema.optional(),
  mcp_servers: McpServersSchema.optional(),
}).strict();
export type AgentSessionResumeInput = z.infer<typeof AgentSessionResumeInputSchema>;

export const AgentFailureCodeSchema = z.enum([
  'invalid_request',
  'provider_unavailable',
  'auth_required',
  'unsupported_capability',
  'start_failed',
  'resume_failed',
  'invalid_session_reference',
  'session_closed',
  'provider_error',
]);
export type AgentFailureCode = z.infer<typeof AgentFailureCodeSchema>;

export const AgentFailureSchema = z.object({
  code: AgentFailureCodeSchema,
  message: z.string().trim().min(1).max(500),
  capability: z.string().trim().min(1).max(80).optional(),
  providerCode: z.string().trim().min(1).max(80).optional(),
}).strict();
export type AgentFailure = z.infer<typeof AgentFailureSchema>;

export type AgentResult<T> = { ok: true; value: T } | { ok: false; error: AgentFailure };

export const AgentQuestionOptionSchema = z.object({
  label: z.string().trim().min(1).max(200),
  description: z.string().trim().max(500).optional(),
}).strict();
export type AgentQuestionOption = z.infer<typeof AgentQuestionOptionSchema>;

export const AgentQuestionSchema = z.object({
  id: stableId,
  header: z.string().trim().max(120).optional(),
  question: z.string().trim().min(1).max(2_000),
  options: z.array(AgentQuestionOptionSchema).max(20).optional(),
  allowOther: z.boolean().default(false),
  secret: z.boolean().default(false),
}).strict();
export type AgentQuestion = z.infer<typeof AgentQuestionSchema>;

const AgentQuestionAnswerSchema = z.object({
  questionId: stableId,
  answers: z.array(z.string().trim().min(1).max(4_000)).min(1).max(20),
}).strict();
export type AgentQuestionAnswer = z.infer<typeof AgentQuestionAnswerSchema>;

export const AgentInteractionResponseSchema = z.union([
  z.object({ kind: z.literal('approval'), requestId: stableId, approved: z.boolean(), reason: z.string().trim().max(500).optional() }).strict(),
  z.object({
    kind: z.literal('question'),
    requestId: stableId,
    answer: z.string().trim().min(1).max(4_000).optional(),
    answers: z.array(AgentQuestionAnswerSchema).min(1).max(10).optional(),
  }).strict().superRefine((value, context) => {
    if ((value.answer === undefined) === (value.answers === undefined)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['answers'], message: 'Provide either one text answer or structured answers.' });
    }
  }),
]);
export type AgentInteractionResponse = z.infer<typeof AgentInteractionResponseSchema>;

export const AgentSessionEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('message_delta'), messageId: stableId, text: z.string().max(20_000) }).strict(),
  z.object({ type: z.literal('approval_requested'), requestId: stableId, action: z.string().trim().min(1).max(500), rationale: z.string().trim().max(2_000).optional() }).strict(),
  z.object({
    type: z.literal('question_requested'),
    requestId: stableId,
    question: z.string().trim().min(1).max(2_000),
    questions: z.array(AgentQuestionSchema).min(1).max(10).optional(),
  }).strict(),
  z.object({ type: z.literal('turn_completed'), messageId: stableId }).strict(),
  z.object({ type: z.literal('state_changed'), state: z.enum(['interrupted', 'cancelled', 'completed', 'failed']), resumable: z.boolean() }).strict(),
  z.object({ type: z.literal('error'), error: AgentFailureSchema }).strict(),
]);
export type AgentSessionEvent = z.infer<typeof AgentSessionEventSchema>;

export const AgentSessionTerminationSchema = z.object({
  state: z.enum(['interrupted', 'cancelled', 'completed']),
  resumable: z.boolean(),
}).strict();
export type AgentSessionTermination = z.infer<typeof AgentSessionTerminationSchema>;

export const AgentMcpServerStatusSchema = z.object({
  name: z.string().trim().min(1).max(128),
  connection: z.enum(['notStarted', 'starting', 'connected', 'authenticationRequired', 'failed', 'cancelled', 'disabled', 'unknown']),
  capabilities: z.array(z.enum(['tools', 'resources', 'prompts', 'logging'])).max(4),
  server_version: z.string().trim().max(120).nullable(),
}).strict();
export type AgentMcpServerStatus = z.infer<typeof AgentMcpServerStatusSchema>;

export interface AgentProviderSession {
  readonly reference: AgentSessionReference;
  readonly events: AsyncIterable<AgentSessionEvent>;
  send(message: string): Promise<AgentResult<void>>;
  respond(response: AgentInteractionResponse): Promise<AgentResult<void>>;
  stop(): Promise<AgentResult<AgentSessionTermination>>;
  cancel(): Promise<AgentResult<AgentSessionTermination>>;
  checkMcpServer?(name: string): Promise<AgentResult<AgentMcpServerStatus>>;
}

/** Provider adapters receive project/session context, never a credential payload. */
export interface AgentProviderAdapter {
  readonly descriptor: AgentProviderDescriptor;
  health(): Promise<AgentProviderHealth>;
  capabilities(): Promise<AgentProviderCapabilities>;
  start(input: AgentSessionStartInput): Promise<AgentResult<AgentProviderSession>>;
  resume(reference: AgentSessionReference, workspace?: AgentWorkspaceBinding, mcpServers?: McpServerConfig[]): Promise<AgentResult<AgentProviderSession>>;
}

export interface AgentProviderDiscovery {
  provider: AgentProviderDescriptor;
  health: AgentProviderHealth;
  capabilities: AgentProviderCapabilities;
}

const noCapabilities: AgentProviderCapabilities = {
  streaming: false,
  resume: false,
  concurrentConversations: false,
  approvals: false,
  questions: false,
  stop: false,
  cancellation: false,
  workspaceAccessModes: [],
};

function failure(code: AgentFailureCode, message: string, capability?: string): AgentFailure {
  return { code, message, ...(capability ? { capability } : {}) };
}

function sameReference(left: AgentSessionReference, right: AgentSessionReference): boolean {
  return left.version === right.version
    && left.providerId === right.providerId
    && left.providerSessionId === right.providerSessionId
    && left.conversationId === right.conversationId
    && left.projectId === right.projectId
    && left.role === right.role
    && left.kind === right.kind
    && left.parent?.providerSessionId === right.parent?.providerSessionId
    && left.parent?.conversationId === right.parent?.conversationId;
}

function validOpenedReference(reference: AgentSessionReference, providerId: AgentProviderId, input: AgentSessionStartInput): boolean {
  if (reference.providerId !== providerId || reference.projectId !== input.projectId || reference.role !== input.role || reference.kind !== input.kind) return false;
  if (input.kind === 'primary') return reference.parent === undefined;
  return reference.parent?.providerSessionId === input.parent.providerSessionId
    && reference.parent.conversationId === input.parent.conversationId
    && reference.conversationId !== input.parent.conversationId;
}

class NegotiatedSession implements AgentProviderSession {
  constructor(private readonly session: AgentProviderSession, private readonly supported: AgentProviderCapabilities) {}

  get reference(): AgentSessionReference { return this.session.reference; }
  get events(): AsyncIterable<AgentSessionEvent> {
    const source = this.session.events;
    return {
      async *[Symbol.asyncIterator]() {
        try {
          for await (const event of source) {
            const parsed = AgentSessionEventSchema.safeParse(event);
            if (!parsed.success) {
              yield { type: 'error', error: failure('provider_error', 'The provider emitted an invalid session event.') };
              return;
            }
            yield parsed.data;
          }
        } catch {
          yield { type: 'error', error: failure('provider_error', 'The provider session event stream failed.') };
        }
      },
    };
  }

  async send(message: string): Promise<AgentResult<void>> {
    if (typeof message !== 'string' || !message.trim() || message.length > 20_000) {
      return { ok: false, error: failure('invalid_request', 'Enter a non-empty message of at most 20,000 characters.') };
    }
    try { return await this.session.send(message); }
    catch { return { ok: false, error: failure('provider_error', 'The provider failed to accept the message.') }; }
  }

  async checkMcpServer(name: string): Promise<AgentResult<AgentMcpServerStatus>> {
    if (!this.session.checkMcpServer) return { ok: false, error: failure('unsupported_capability', 'This provider cannot report per-session MCP connection status.', 'mcpServerStatus') };
    try { return await this.session.checkMcpServer(name); }
    catch { return { ok: false, error: failure('provider_error', 'The provider could not check this MCP server status.') }; }
  }

  async respond(response: AgentInteractionResponse): Promise<AgentResult<void>> {
    const parsed = AgentInteractionResponseSchema.safeParse(response);
    if (!parsed.success) return { ok: false, error: failure('invalid_request', 'The interaction response is invalid.') };
    response = parsed.data;
    if (response.kind === 'approval' && !this.supported.approvals) {
      return { ok: false, error: failure('unsupported_capability', 'This provider cannot handle approval requests.', 'approvals') };
    }
    if (response.kind === 'question' && !this.supported.questions) {
      return { ok: false, error: failure('unsupported_capability', 'This provider cannot handle question requests.', 'questions') };
    }
    try { return await this.session.respond(response); }
    catch { return { ok: false, error: failure('provider_error', 'The provider failed to accept the interaction response.') }; }
  }
  stop(): Promise<AgentResult<AgentSessionTermination>> {
    if (!this.supported.stop) return Promise.resolve({ ok: false, error: failure('unsupported_capability', 'This provider cannot stop a session cooperatively.', 'stop') });
    return this.terminate('stop');
  }
  cancel(): Promise<AgentResult<AgentSessionTermination>> {
    if (!this.supported.cancellation) return Promise.resolve({ ok: false, error: failure('unsupported_capability', 'This provider cannot cancel an active session.', 'cancellation') });
    return this.terminate('cancel');
  }

  private async terminate(action: 'stop' | 'cancel'): Promise<AgentResult<AgentSessionTermination>> {
    let result: AgentResult<AgentSessionTermination>;
    try { result = await this.session[action](); }
    catch { return { ok: false, error: failure('provider_error', `The provider failed to ${action} the session.`) }; }
    if (!result.ok) return result;
    const parsed = AgentSessionTerminationSchema.safeParse(result.value);
    if (!parsed.success) return { ok: false, error: failure('provider_error', 'The provider returned an invalid session termination state.') };
    return { ok: true, value: { ...parsed.data, resumable: parsed.data.resumable && this.supported.resume } };
  }
}

/** Coordinates provider discovery and enforces shared capability and scope rules. */
export class AgentHarness {
  private readonly adapters = new Map<AgentProviderId, AgentProviderAdapter>();

  constructor(adapters: readonly AgentProviderAdapter[]) {
    for (const adapter of adapters) {
      const parsed = AgentProviderDescriptorSchema.parse(adapter.descriptor);
      if (this.adapters.has(parsed.id)) throw new Error(`Duplicate agent provider adapter: ${parsed.id}`);
      this.adapters.set(parsed.id, adapter);
    }
  }

  async discover(): Promise<AgentProviderDiscovery[]> {
    return Promise.all([...this.adapters.values()].map(async adapter => {
      const [health, capabilities] = await Promise.all([
        Promise.resolve().then(() => adapter.health()).catch((): AgentProviderHealth => ({ status: 'unavailable', reason: 'Provider health could not be checked.' })),
        Promise.resolve().then(() => adapter.capabilities()).catch((): AgentProviderCapabilities => noCapabilities),
      ]);
      const parsedHealth = AgentProviderHealthSchema.safeParse(health);
      const parsedCapabilities = AgentProviderCapabilitiesSchema.safeParse(capabilities);
      return {
        provider: adapter.descriptor,
        health: parsedHealth.success ? parsedHealth.data : { status: 'unavailable', reason: 'Provider health returned an invalid result.' },
        capabilities: parsedCapabilities.success ? parsedCapabilities.data : noCapabilities,
      };
    }));
  }

  async start(providerId: AgentProviderId, input: AgentSessionStartInput): Promise<AgentResult<AgentProviderSession>> {
    const parsed = AgentSessionStartInputSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: failure('invalid_request', 'The agent session request is invalid.') };
    if (parsed.data.kind === 'contextual' && parsed.data.parent.providerId !== providerId) {
      return { ok: false, error: failure('invalid_session_reference', 'A contextual conversation must use the primary session provider.') };
    }
    const workspaceAccessMode = parsed.data.workspace?.accessMode ?? parsed.data.workspaceAccessMode ?? (parsed.data.role === 'dev' ? 'read_write' : 'read_only');
    const workspace = parsed.data.workspace ?? (parsed.data.workingDirectory ? { workingDirectory: parsed.data.workingDirectory, accessMode: workspaceAccessMode } : undefined);
    if (parsed.data.kind === 'primary' && !workspace) return { ok: false, error: failure('invalid_request', 'A primary agent session requires its allocated workspace path.') };
    const requested = { ...parsed.data, workspaceAccessMode, ...(workspace ? { workspace } : {}) } as AgentSessionStartInput;
    const adapter = this.adapters.get(providerId);
    if (!adapter) return { ok: false, error: failure('provider_unavailable', 'The requested agent provider is not installed.') };
    const gate = await this.openGate(adapter);
    if (!gate.ok) return gate;
    if (!gate.value.streaming) return { ok: false, error: failure('unsupported_capability', 'This provider cannot stream session events.', 'streaming') };
    if (parsed.data.kind === 'contextual' && !gate.value.concurrentConversations) {
      return { ok: false, error: failure('unsupported_capability', 'This provider cannot run a contextual conversation beside the primary session.', 'concurrentConversations') };
    }
    if (workspaceAccessMode && !gate.value.workspaceAccessModes.includes(workspaceAccessMode)) {
      return { ok: false, error: failure('unsupported_capability', `This provider cannot honor ${workspaceAccessMode.replace('_', ' ')} workspace access.`, 'workspaceAccessModes') };
    }
    let opened: AgentResult<AgentProviderSession>;
    try { opened = await adapter.start(requested); }
    catch { return { ok: false, error: failure('start_failed', 'The provider failed to start the agent session.') }; }
    return this.validateOpenedSession(opened, providerId, parsed.data, gate.value, 'start_failed');
  }

  async resume(input: AgentSessionResumeInput): Promise<AgentResult<AgentProviderSession>> {
    const parsed = AgentSessionResumeInputSchema.safeParse(input);
    if (!parsed.success) return { ok: false, error: failure('invalid_session_reference', 'The saved provider session reference is invalid.') };
    const { reference, projectId, role } = parsed.data;
    if (reference.projectId !== projectId || reference.role !== role) {
      return { ok: false, error: failure('invalid_session_reference', 'The saved provider session does not belong to the selected project and role.') };
    }
    if (reference.kind === 'primary' && !parsed.data.workspace) return { ok: false, error: failure('invalid_request', 'Resuming a primary agent session requires its exact recorded workspace path.') };
    const adapter = this.adapters.get(reference.providerId);
    if (!adapter) return { ok: false, error: failure('provider_unavailable', 'The provider for this saved session is not installed.') };
    const gate = await this.openGate(adapter);
    if (!gate.ok) return gate;
    if (!gate.value.resume) return { ok: false, error: failure('unsupported_capability', 'This provider cannot resume saved sessions.', 'resume') };
    if (!gate.value.streaming) return { ok: false, error: failure('unsupported_capability', 'This provider cannot stream resumed session events.', 'streaming') };
    if (parsed.data.workspace && !gate.value.workspaceAccessModes.includes(parsed.data.workspace.accessMode)) {
      return { ok: false, error: failure('unsupported_capability', `This provider cannot honor ${parsed.data.workspace.accessMode.replace('_', ' ')} workspace access.`, 'workspaceAccessModes') };
    }
    let opened: AgentResult<AgentProviderSession>;
    try { opened = await adapter.resume(reference, parsed.data.workspace, parsed.data.mcp_servers); }
    catch { return { ok: false, error: failure('resume_failed', 'The provider failed to resume the saved session.') }; }
    if (!opened.ok) return { ok: false, error: opened.error.code === 'provider_error' ? failure('resume_failed', 'The provider failed to resume the saved session.') : opened.error };
    const returned = AgentSessionReferenceSchema.safeParse(opened.value.reference);
    if (!returned.success || !sameReference(returned.data, reference)) {
      void opened.value.cancel().catch(() => undefined);
      return { ok: false, error: failure('resume_failed', 'The provider resumed a different session reference.') };
    }
    return { ok: true, value: new NegotiatedSession(opened.value, gate.value) };
  }

  private async openGate(adapter: AgentProviderAdapter): Promise<AgentResult<AgentProviderCapabilities>> {
    let health: AgentProviderHealth;
    let capabilities: AgentProviderCapabilities;
    try { health = AgentProviderHealthSchema.parse(await adapter.health()); }
    catch { return { ok: false, error: failure('provider_unavailable', 'Provider availability could not be verified.') }; }
    if (health.status === 'auth_required') return { ok: false, error: failure('auth_required', health.reason) };
    if (health.status === 'unavailable') return { ok: false, error: failure('provider_unavailable', health.reason) };
    try { capabilities = AgentProviderCapabilitiesSchema.parse(await adapter.capabilities()); }
    catch { return { ok: false, error: failure('provider_unavailable', 'Provider capabilities could not be checked.') }; }
    return { ok: true, value: capabilities };
  }

  private validateOpenedSession(
    opened: AgentResult<AgentProviderSession>,
    providerId: AgentProviderId,
    input: AgentSessionStartInput,
    capabilities: AgentProviderCapabilities,
    failureCode: 'start_failed',
  ): AgentResult<AgentProviderSession> {
    if (!opened.ok) return { ok: false, error: opened.error.code === 'provider_error' ? failure(failureCode, 'The provider failed to start the agent session.') : opened.error };
    const reference = AgentSessionReferenceSchema.safeParse(opened.value.reference);
    if (!reference.success || !validOpenedReference(reference.data, providerId, input)) {
      void opened.value.cancel().catch(() => undefined);
      return { ok: false, error: failure(failureCode, 'The provider returned a session reference outside the requested scope.') };
    }
    return { ok: true, value: new NegotiatedSession(opened.value, capabilities) };
  }
}
