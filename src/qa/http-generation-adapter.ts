import { Buffer } from 'node:buffer';
import {
  GenerationOutputSchema,
  QaPortResult,
  type GenerationOutput,
  type GenerationPort,
  type GenerationPortInput,
} from './contracts/index.js';

export type HttpGenerationProviderOptions = {
  endpoint: string;
  credential?: string;
  fetch?: typeof globalThis.fetch;
  timeout_ms?: number;
  max_response_bytes?: number;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024;

export function createHttpGenerationPort(options: HttpGenerationProviderOptions): GenerationPort {
  const endpoint = validateEndpoint(options.endpoint);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.max_response_bytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required for HTTP generation providers');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw new Error('timeout_ms must be an integer from 1 to 300000');
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 4 * 1024 * 1024) throw new Error('max_response_bytes must be an integer from 1 to 4194304');

  return {
    async generate(input: GenerationPortInput): Promise<QaPortResult<GenerationOutput>> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(options.credential ? { authorization: `Bearer ${options.credential}` } : {}),
          },
          body: JSON.stringify({
            contract_version: 1,
            request: input.request,
            context: input.context,
            ...(input.instructions ? { instructions: input.instructions } : {}),
            ...(input.max_output_tokens === undefined ? {} : { max_output_tokens: input.max_output_tokens }),
            ...(input.feedback?.length ? { feedback: input.feedback } : {}),
            ...(input.selected_scenarios?.length ? { selected_scenarios: input.selected_scenarios } : {}),
          }),
          signal: controller.signal,
        });
        if (!response.ok) return responseFailure(response.status);
        const body = await response.text();
        if (Buffer.byteLength(body, 'utf8') > maxResponseBytes) return failure('capacity_exceeded', 'Generation provider response exceeds the configured size limit.', false);
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          return failure('generation_failed', 'Generation provider returned invalid JSON.', false);
        }
        if (isRefusal(parsed)) return failure('generation_failed', 'Generation provider refused the request.', false);
        const validated = GenerationOutputSchema.safeParse(parsed);
        if (!validated.success) return failure('generation_failed', 'Generation provider returned malformed scenario output.', false);
        return { ok: true, value: validated.data };
      } catch (error) {
        if (isAbortError(error)) return failure('provider_unavailable', 'Generation provider timed out.', true, 1000);
        return failure('provider_unavailable', 'Generation provider request failed.', true);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function validateEndpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Generation provider endpoint must be a valid URL');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('Generation provider endpoint cannot contain credentials, query, or fragment');
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('Generation provider endpoint must use HTTPS or loopback HTTP');
  return url.toString();
}

function isRefusal(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && typeof (value as Record<string, unknown>).refusal === 'string');
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && ((error as {name?: unknown}).name === 'AbortError' || error instanceof DOMException && error.name === 'AbortError'));
}

function failure(code: 'capacity_exceeded' | 'generation_failed' | 'provider_unavailable' | 'invalid_request', message: string, retryable: boolean, retryAfterMs?: number): {ok: false; error: {code: typeof code; message: string; retryable: boolean; provider: 'generation'; retry_after_ms?: number}} {
  return { ok: false, error: { code, message, retryable, provider: 'generation', ...(retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs }) } };
}

function responseFailure(status: number): ReturnType<typeof failure> {
  if (status === 408 || status === 429 || status >= 500) return failure('provider_unavailable', `Generation provider returned HTTP ${status}.`, true, status === 429 ? 1000 : undefined);
  if (status >= 400) return failure('invalid_request', `Generation provider rejected the request with HTTP ${status}.`, false);
  return failure('provider_unavailable', 'Generation provider request failed.', true);
}
