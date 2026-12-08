import { InputPreparationError } from '../memory/learning-writer.js';
import { NLP_GENERIC_ERROR } from '../memory/nlp-protocol.js';

export function isDeferredKnowledgeLoad(error: unknown): boolean {
  return error instanceof Error && !(error instanceof InputPreparationError) && error.message === NLP_GENERIC_ERROR;
}

/** Retry a delayed startup load without overlapping runs or holding shutdown open between attempts. */
export function retryDeferredKnowledge(
  load: () => Promise<unknown>, onComplete: () => void, onInvalid: () => void,
  { initialMs = 2_000, maxMs = 30_000 }: { initialMs?: number; maxMs?: number } = {},
): () => Promise<void> {
  let stopped = false, delay = initialMs;
  let timer: ReturnType<typeof setTimeout> | undefined, active: Promise<void> | undefined;
  const schedule = () => {
    timer = setTimeout(() => {
      timer = undefined;
      active = Promise.resolve().then(load).then(() => { if (!stopped) onComplete(); }, error => {
        if (stopped) return;
        if (!isDeferredKnowledgeLoad(error)) { onInvalid(); return; }
        delay = Math.min(maxMs, delay * 2);
        schedule();
      });
    }, delay);
    timer.unref();
  };
  schedule();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await active;
  };
}
