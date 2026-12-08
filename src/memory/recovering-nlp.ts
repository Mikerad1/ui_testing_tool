import { NLP_GENERIC_ERROR } from './nlp-protocol.js';
import type { NlpProcessor } from './learning-writer.js';

type Connection = NlpProcessor & { abort(): void };

/** One private child at a time. A subsequent health check can replace a failed child. */
export class RecoveringNlp implements NlpProcessor {
  private client?: Connection;
  private closed = false;
  constructor(private readonly connect: () => Connection | undefined) {}

  async health(): ReturnType<NlpProcessor['health']> {
    if (this.closed) throw new Error(NLP_GENERIC_ERROR);
    const client = this.client ??= this.connect();
    if (!client) throw new Error(NLP_GENERIC_ERROR);
    return this.run(client, () => client.health());
  }

  async analyze(text: string): ReturnType<NlpProcessor['analyze']> {
    const client = this.client;
    if (this.closed || !client) throw new Error(NLP_GENERIC_ERROR);
    return this.run(client, () => client.analyze(text));
  }

  private async run<T>(client: Connection, request: () => Promise<T>): Promise<T> {
    try { return await request(); }
    catch {
      if (this.client === client) { this.client = undefined; client.abort(); }
      throw new Error(NLP_GENERIC_ERROR);
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    client?.abort();
  }
}
