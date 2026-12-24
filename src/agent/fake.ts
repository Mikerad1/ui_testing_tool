import {
  AgentFailure,
  AgentFailureSchema,
  AgentInteractionResponse,
  AgentInteractionResponseSchema,
  AgentProviderAdapter,
  AgentProviderCapabilities,
  AgentProviderCapabilitiesSchema,
  AgentProviderDescriptor,
  AgentProviderHealth,
  AgentProviderHealthSchema,
  AgentProviderSession,
  AgentResult,
  AgentSessionEvent,
  AgentSessionReference,
  AgentSessionStartInput,
  AgentSessionStartInputSchema,
  AgentSessionTermination,
  AgentWorkspaceBinding,
} from './harness.js';

export interface FakeAgentProviderOptions {
  id?: string;
  name?: string;
  health?: AgentProviderHealth;
  capabilities?: Partial<AgentProviderCapabilities>;
  events?: readonly AgentSessionEvent[];
  resumeEvents?: readonly AgentSessionEvent[];
  startFailure?: AgentFailure;
  resumeFailure?: AgentFailure;
}

export class FakeAgentProviderAdapter implements AgentProviderAdapter {
  readonly descriptor: AgentProviderDescriptor;
  readonly healthResult: AgentProviderHealth;
  readonly capabilityResult: AgentProviderCapabilities;
  readonly started: AgentSessionStartInput[] = [];
  readonly resumed: AgentSessionReference[] = [];
  readonly resumedWorkspaces: Array<AgentWorkspaceBinding | undefined> = [];
  readonly messages: string[] = [];
  readonly responses: Array<{ reference: AgentSessionReference; response: AgentInteractionResponse }> = [];
  private sessionSequence = 0;

  constructor(private readonly options: FakeAgentProviderOptions = {}) {
    this.descriptor = { id: options.id ?? 'fake', name: options.name ?? 'Fake agent provider' };
    this.healthResult = AgentProviderHealthSchema.parse(options.health ?? { status: 'available' });
    this.capabilityResult = AgentProviderCapabilitiesSchema.parse({
      streaming: true,
      resume: true,
      concurrentConversations: true,
      approvals: true,
      questions: true,
      stop: true,
      cancellation: true,
      workspaceAccessModes: ['read_only', 'read_write'],
      ...options.capabilities,
    });
    if (options.startFailure) AgentFailureSchema.parse(options.startFailure);
    if (options.resumeFailure) AgentFailureSchema.parse(options.resumeFailure);
  }

  async health(): Promise<AgentProviderHealth> { return this.healthResult; }
  async capabilities(): Promise<AgentProviderCapabilities> { return this.capabilityResult; }

  async start(input: AgentSessionStartInput): Promise<AgentResult<AgentProviderSession>> {
    const parsed = AgentSessionStartInputSchema.parse(input);
    if (this.options.startFailure) return { ok: false, error: this.options.startFailure };
    this.started.push(parsed);
    this.sessionSequence += 1;
    const sequence = this.sessionSequence;
    const reference: AgentSessionReference = {
      version: 1,
      providerId: this.descriptor.id,
      providerSessionId: `fake-session-${sequence}`,
      conversationId: `fake-conversation-${sequence}`,
      projectId: parsed.projectId,
      role: parsed.role,
      kind: parsed.kind,
      ...(parsed.kind === 'contextual' ? {
        parent: {
          providerSessionId: parsed.parent.providerSessionId,
          conversationId: parsed.parent.conversationId,
        },
      } : {}),
    };
    return { ok: true, value: this.makeSession(reference, this.options.events ?? []) };
  }

  async resume(reference: AgentSessionReference, workspace?: AgentWorkspaceBinding): Promise<AgentResult<AgentProviderSession>> {
    if (this.options.resumeFailure) return { ok: false, error: this.options.resumeFailure };
    this.resumed.push(reference);
    this.resumedWorkspaces.push(workspace);
    return { ok: true, value: this.makeSession(reference, this.options.resumeEvents ?? []) };
  }

  private makeSession(reference: AgentSessionReference, events: readonly AgentSessionEvent[]): AgentProviderSession {
    const queue = new FakeEventQueue();
    const requests = new Map<string, 'approval' | 'question'>();
    for (const event of events) {
      queue.push(event);
      if (event.type === 'approval_requested') requests.set(event.requestId, 'approval');
      if (event.type === 'question_requested') requests.set(event.requestId, 'question');
    }
    let state: 'running' | 'interrupted' | 'cancelled' = 'running';
    let messageSequence = 0;
    return {
      reference,
      events: queue,
      send: async message => {
        if (state !== 'running') return fail('session_closed', 'The fake provider session is no longer active.');
        if (typeof message !== 'string' || !message.trim() || message.length > 20_000) return fail('invalid_request', 'Enter a non-empty message of at most 20,000 characters.');
        this.messages.push(message);
        messageSequence += 1;
        const messageId = `fake-message-${messageSequence}`;
        queue.push({ type: 'message_delta', messageId, text: `Fake response: ${message}` });
        queue.push({ type: 'turn_completed', messageId });
        return ok(undefined);
      },
      respond: async response => {
        const parsed = AgentInteractionResponseSchema.safeParse(response);
        if (!parsed.success) return fail('invalid_request', 'The interaction response is invalid.');
        const expected = requests.get(parsed.data.requestId);
        if (!expected || expected !== parsed.data.kind) return fail('invalid_request', 'The response does not match a pending interaction.');
        this.responses.push({ reference, response: parsed.data });
        requests.delete(parsed.data.requestId);
        return ok(undefined);
      },
      stop: async () => {
        if (state !== 'running') return fail('session_closed', 'The fake provider session is no longer active.');
        state = 'interrupted';
        const termination: AgentSessionTermination = { state, resumable: this.capabilityResult.resume };
        queue.push({ type: 'state_changed', ...termination });
        queue.close();
        return ok(termination);
      },
      cancel: async () => {
        if (state !== 'running') return fail('session_closed', 'The fake provider session is no longer active.');
        state = 'cancelled';
        const termination: AgentSessionTermination = { state, resumable: this.capabilityResult.resume };
        queue.push({ type: 'state_changed', ...termination });
        queue.close();
        return ok(termination);
      },
    };
  }
}

function ok<T>(value: T): AgentResult<T> { return { ok: true, value }; }
function fail(code: 'invalid_request' | 'session_closed', message: string): AgentResult<never> { return { ok: false, error: { code, message } }; }

class FakeEventQueue implements AsyncIterable<AgentSessionEvent> {
  private readonly values: AgentSessionEvent[] = [];
  private readonly waiters: Array<(result: IteratorResult<AgentSessionEvent>) => void> = [];
  private closed = false;

  push(event: AgentSessionEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value: event });
    else this.values.push(event);
  }

  close(): void {
    this.closed = true;
    while (this.waiters.length) this.waiters.shift()?.({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentSessionEvent> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value) return Promise.resolve({ done: false, value });
        if (this.closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise(resolve => this.waiters.push(resolve));
      },
    };
  }
}
