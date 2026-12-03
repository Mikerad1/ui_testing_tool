import {
  DecisionProviderAnswerSchema,
  DecisionProviderRequestSchema,
  type DecisionProvider,
  type DecisionProviderRequest,
  type DecisionProviderResult,
  type DecisionProviderResponse,
} from './decision-gates.js';

import {z} from 'zod';

export type HttpJevDecisionProviderOptions = {
  endpoint: string;
  model: string;
  model_revision: string;
  credential?: string;
  provider?: string;
  path?: '/v1/systemone' | '/v1/decisions';
  fetch?: typeof globalThis.fetch;
  timeout_ms?: number;
  max_response_bytes?: number;
};

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_STATE_BYTES = 1_000_000;

const JevUsageSchema = z.object({
  input_tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  output_tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();

const JevAnswerSchema = z.object({
  type: z.literal('choice'),
  choice: z.string().min(1).max(128),
  confidence: z.number().finite().min(0).max(1),
  probabilities: z.record(z.number().finite().min(0).max(1)).optional(),
}).strict();

const JevResponseSchema = z.object({
  model: z.string().min(1).max(256),
  answers: z.record(JevAnswerSchema),
  usage: JevUsageSchema.optional(),
}).strict();

export function createHttpJevDecisionProvider(options: HttpJevDecisionProviderOptions): DecisionProvider {
  const endpoint = resolveEndpoint(options.endpoint, options.path ?? '/v1/systemone');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.max_response_bytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required for Jev decision providers');
  if (!options.model.trim() || options.model.length > 256) throw new Error('model must be a non-empty string of at most 256 characters');
  if (!options.model_revision.trim() || options.model_revision.length > 256) throw new Error('model_revision must be a non-empty string of at most 256 characters');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw new Error('timeout_ms must be an integer from 1 to 300000');
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 4 * 1024 * 1024) throw new Error('max_response_bytes must be an integer from 1 to 4194304');

  const metadata = {
    provider: options.provider ?? 'jev',
    model: options.model,
    model_revision: options.model_revision,
  } as const;

  return {
    metadata,
    async decide(input: DecisionProviderRequest): Promise<DecisionProviderResult> {
      const parsedInput = DecisionProviderRequestSchema.safeParse(input);
      if (!parsedInput.success) return invalidRequest('Jev decision request is invalid.');
      if (Buffer.byteLength(parsedInput.data.state, 'utf8') > MAX_STATE_BYTES) return inputTooLarge('Jev decision state exceeds the configured size limit.');
      const body = {
        model: options.model,
        state: parsedInput.data.state,
        questions: Object.fromEntries(parsedInput.data.questions.map(question => [question.question_id, {
          type: 'choice' as const,
          instructions: question.instructions,
          criteria: question.criteria,
        }])),
      };
      const controller = new AbortController();
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timeoutTimer = setTimeout(() => {
          controller.abort();
          reject(new RequestTimeoutError());
        }, timeoutMs);
      });
      try {
        const response = await Promise.race([
          fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(options.credential ? {authorization: `Bearer ${options.credential}`} : {}),
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          }),
          timeout,
        ]);
        if (!response.ok) return responseFailure(response.status);
        const text = await response.text();
        if (Buffer.byteLength(text, 'utf8') > maxResponseBytes) return malformed('Jev response exceeds the configured size limit.');
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch {
          return malformed('Jev returned invalid JSON.');
        }
        const parsed = JevResponseSchema.safeParse(raw);
        if (!parsed.success) return malformed('Jev returned an invalid response.');
        const answers: Record<string, ReturnType<typeof DecisionProviderAnswerSchema.parse>> = {};
        for (const [questionId, answer] of Object.entries(parsed.data.answers)) {
          if (answer.choice !== 'yes' && answer.choice !== 'no' && answer.choice !== 'unsure') return malformed('Jev returned an unsupported choice.');
          const normalized = DecisionProviderAnswerSchema.safeParse({choice: answer.choice, confidence: answer.confidence, probabilities: answer.probabilities});
          if (!normalized.success) return malformed('Jev returned an invalid choice answer.');
          answers[questionId] = normalized.data;
        }
        const requestId = response.headers.get('x-typesafe-request-id') ?? undefined;
        const value: DecisionProviderResponse = {
          ...metadata,
          model: parsed.data.model,
          answers,
          ...(parsed.data.usage ? {usage: parsed.data.usage} : {}),
          ...(requestId ? {request_id: requestId} : {}),
        };
        return {ok: true, value};
      } catch (error) {
        if (error instanceof RequestTimeoutError || error instanceof DOMException && error.name === 'AbortError') return failed('timeout', 'Jev decision request timed out.', true);
        return failed('provider_unavailable', 'Jev decision request failed.', true);
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
      }
    },
  };
}

class RequestTimeoutError extends Error {
  constructor() {
    super('Request timed out');
    this.name = 'RequestTimeoutError';
  }
}

function resolveEndpoint(value: string, path: '/v1/systemone' | '/v1/decisions'): string {
  if (/(^|\/)(?:\.|\.\.|%2e|%2e%2e)(?:\/|$)/i.test(value.split(/[?#]/, 1)[0] ?? '')) throw new Error('Jev endpoint path cannot contain traversal segments');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Jev endpoint must be a valid URL');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('Jev endpoint cannot contain credentials, query, or fragment');
  if (url.pathname.split('/').some(segment => segment === '.' || segment === '..' || /%2f|%5c|%2e/i.test(segment))) throw new Error('Jev endpoint path cannot contain traversal segments');
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('Jev endpoint must use HTTPS or loopback HTTP');
  const normalizedPath = url.pathname.replace(/\/+$/, '');
  if (normalizedPath.endsWith('/v1/systemone') || normalizedPath.endsWith('/v1/decisions')) return url.toString();
  if (normalizedPath.endsWith('/v1')) url.pathname = `${normalizedPath}${path.slice(3)}`;
  else url.pathname = `${normalizedPath}${path}`;
  return url.toString();
}

function responseFailure(status: number): DecisionProviderResult {
  if (status === 408) return failed('timeout', 'Jev returned a timeout response.', true);
  if (status === 404) return failed('provider_unavailable', 'Jev model is unavailable.', false);
  if (status === 429 || status >= 500) return failed('provider_unavailable', `Jev returned HTTP ${status}.`, true);
  return malformed(`Jev rejected the request with HTTP ${status}.`);
}

function invalidRequest(message: string): DecisionProviderResult {
  return {ok: false, error: {reason: 'invalid_request', message, retryable: false}};
}

function inputTooLarge(message: string): DecisionProviderResult {
  return {ok: false, error: {reason: 'input_too_large', message, retryable: false}};
}

function malformed(message: string): DecisionProviderResult {
  return {ok: false, error: {reason: 'malformed_response', message, retryable: false}};
}

function failed(reason: 'timeout' | 'provider_unavailable', message: string, retryable: boolean): DecisionProviderResult {
  return {ok: false, error: {reason, message, retryable}};
}
