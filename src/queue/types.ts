export type QueueName = 'outbound' | 'inbound';

export interface MessageContext {
  messageId?: string;
  deliveryCount: number;
}

/**
 * Handler contract: return normally to complete the message, throw PermanentError to
 * dead-letter it, throw anything else to have it redelivered (up to the queue's max delivery count).
 */
export type Handler<T> = (body: T, ctx: MessageContext) => Promise<void>;

export interface Queue {
  /** `messageId` enables broker-side duplicate detection (Service Bus queues are created with it on). */
  send<T>(queue: QueueName, body: T, opts?: { messageId?: string }): Promise<void>;
  subscribe<T>(queue: QueueName, handler: Handler<T>): void;
  close(): Promise<void>;
}
