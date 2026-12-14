import type { ForgeContextResponse, ForgeContextScope } from './forge-context.js';
import type { QaPersistence } from './persistence.js';

/**
 * One advance per call. The host controls scheduling and can resume using the
 * stored correlation ID. Retries never allocate a fresh run or refresh revision.
 */
export async function advanceForgeContext(
  store: Pick<QaPersistence, 'getForgeContext' | 'recordForgeContext'>,
  request: (scope: ForgeContextScope, correlationId?: string) => Promise<ForgeContextResponse>,
  scope: ForgeContextScope,
): Promise<ForgeContextResponse> {
  const previous = store.getForgeContext(scope);
  if (previous?.status === 'ready' || (previous?.status === 'failed' && previous.errors.every(error => !error.retryable))) {
    return previous;
  }
  const next = await request(scope, previous?.correlation_id);
  return store.recordForgeContext(scope, next);
}
