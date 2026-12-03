import {
  EmbeddingPort,
  EmbeddingRequest,
  EmbeddingRequestSchema,
  EmbeddingResult,
  EmbeddingResultSchema,
  QaPortResult,
  RerankingPort,
  RerankingRequest,
  RerankingRequestSchema,
  RerankingResult,
  RerankingResultSchema,
} from './contracts/index.js';

export type HttpSemanticProviderOptions = {
  endpoint: string;
  credential?: string;
  fetch?: typeof globalThis.fetch;
  timeout_ms?: number;
  max_response_bytes?: number;
};

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;

export function createHttpEmbeddingPort(options: HttpSemanticProviderOptions): EmbeddingPort {
  const client = createHttpClient(options);
  return {
    async embed(input: EmbeddingRequest): Promise<QaPortResult<EmbeddingResult>> {
      const parsedInput = EmbeddingRequestSchema.safeParse(input);
      if (!parsedInput.success) return invalidInput('Embedding request is invalid.');
      return client.request(parsedInput.data, EmbeddingResultSchema, 'Embedding endpoint');
    },
  };
}

export function createHttpRerankingPort(options: HttpSemanticProviderOptions): RerankingPort {
  const client = createHttpClient(options);
  return {
    async rerank(input: RerankingRequest): Promise<QaPortResult<RerankingResult>> {
      const parsedInput = RerankingRequestSchema.safeParse(input);
      if (!parsedInput.success) return invalidInput('Reranking request is invalid.');
      return client.request(parsedInput.data, RerankingResultSchema, 'Reranking endpoint');
    },
  };
}

function createHttpClient(options: HttpSemanticProviderOptions): {
  request<TInput extends object, TOutput>(input: TInput, schema: { safeParse(value: unknown): { success: true; data: TOutput } | { success: false } }, label: string): Promise<QaPortResult<TOutput>>;
} {
  const endpoint = validateEndpoint(options.endpoint);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.max_response_bytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required for semantic HTTP providers');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw new Error('timeout_ms must be an integer from 1 to 300000');
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 4 * 1024 * 1024) throw new Error('max_response_bytes must be an integer from 1 to 4194304');

  return {
    async request<TInput extends object, TOutput>(input: TInput, schema: { safeParse(value: unknown): { success: true; data: TOutput } | { success: false } }, label: string): Promise<QaPortResult<TOutput>> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(options.credential ? { authorization: `Bearer ${options.credential}` } : {}),
          },
          body: JSON.stringify(input),
          signal: controller.signal,
        });
        if (!response.ok) {
          return responseFailure(response.status, label, response.status === 408 || response.status === 429 || response.status >= 500);
        }
        const body = await response.text();
        if (Buffer.byteLength(body, 'utf8') > maxResponseBytes) return internalFailure(`${label} response exceeds the configured size limit.`);
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          return internalFailure(`${label} returned invalid JSON.`);
        }
        const validated = schema.safeParse(parsed);
        if (!validated.success) return internalFailure(`${label} returned an invalid response.`);
        return { ok: true, value: validated.data };
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          return unavailable(`${label} timed out.`, true);
        }
        return unavailable(`${label} request failed.`, true);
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
    throw new Error('Semantic provider endpoint must be a valid URL');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('Semantic provider endpoint cannot contain credentials, query, or fragment');
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('Semantic provider endpoint must use HTTPS or loopback HTTP');
  return url.toString();
}

function invalidInput(message: string): { ok: false; error: { code: 'invalid_request'; message: string; retryable: false; provider: 'retrieval' } } {
  return { ok: false, error: { code: 'invalid_request', message, retryable: false, provider: 'retrieval' } };
}

function unavailable(message: string, retryable: boolean): { ok: false; error: { code: 'provider_unavailable'; message: string; retryable: boolean; provider: 'retrieval' } } {
  return { ok: false, error: { code: 'provider_unavailable', message, retryable, provider: 'retrieval' } };
}

function internalFailure(message: string): { ok: false; error: { code: 'internal_error'; message: string; retryable: false; provider: 'retrieval' } } {
  return { ok: false, error: { code: 'internal_error', message, retryable: false, provider: 'retrieval' } };
}

function responseFailure(status: number, label: string, retryable: boolean): { ok: false; error: { code: 'provider_unavailable'; message: string; retryable: boolean; provider: 'retrieval' } | { code: 'invalid_request'; message: string; retryable: false; provider: 'retrieval' } } {
  if (status === 408) return unavailable(`${label} timed out.`, true);
  if (retryable) return unavailable(`${label} returned HTTP ${status}.`, true);
  return invalidInput(`${label} rejected the request with HTTP ${status}.`);
}
