import { PermanentError } from '../errors';
import type { Logger } from '../logger';
import type { Handler, Queue, QueueName } from './types';

/** In-process queue for local development and tests. Not durable. */
export class MemoryQueue implements Queue {
  private handlers = new Map<QueueName, Handler<unknown>>();
  private seen = new Set<string>();
  private pending = new Set<Promise<void>>();

  constructor(
    private readonly log: Logger,
    private readonly maxDeliveries = 3,
  ) {}

  async send<T>(queue: QueueName, body: T, opts?: { messageId?: string }): Promise<void> {
    if (opts?.messageId) {
      const key = `${queue}:${opts.messageId}`;
      if (this.seen.has(key)) {
        this.log.info({ queue, messageId: opts.messageId }, 'duplicate messageId; not delivered again');
        return;
      }
      this.seen.add(key);
    }
    const p = this.deliver(queue, body, opts?.messageId).finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  subscribe<T>(queue: QueueName, handler: Handler<T>): void {
    this.handlers.set(queue, handler as Handler<unknown>);
  }

  /** Wait for all in-flight messages (useful in tests). */
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  async close(): Promise<void> {
    await this.drain();
  }

  private async deliver(queue: QueueName, body: unknown, messageId?: string): Promise<void> {
    await new Promise((r) => setImmediate(r));
    const handler = this.handlers.get(queue);
    if (!handler) {
      this.log.warn({ queue }, 'no subscriber for queue; message dropped');
      return;
    }
    for (let deliveryCount = 1; deliveryCount <= this.maxDeliveries; deliveryCount++) {
      try {
        await handler(body, { messageId, deliveryCount });
        return;
      } catch (err) {
        if (err instanceof PermanentError || deliveryCount === this.maxDeliveries) {
          this.log.error({ err, queue, messageId }, 'message dead-lettered');
          return;
        }
        this.log.warn({ err, queue, messageId, deliveryCount }, 'handler failed; redelivering');
      }
    }
  }
}
