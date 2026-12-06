import type { TokenCredential } from '@azure/identity';
import { ServiceBusClient, type ServiceBusReceiver, type ServiceBusSender } from '@azure/service-bus';
import { PermanentError } from '../errors';
import type { Logger } from '../logger';
import type { Handler, Queue, QueueName } from './types';

/** Azure Service Bus queue using Entra ID (managed identity) auth. */
export class ServiceBusQueue implements Queue {
  private readonly client: ServiceBusClient;
  private readonly senders = new Map<QueueName, ServiceBusSender>();
  private readonly receivers: ServiceBusReceiver[] = [];

  constructor(
    namespace: string,
    credential: TokenCredential,
    private readonly queueNames: Record<QueueName, string>,
    private readonly log: Logger,
  ) {
    this.client = new ServiceBusClient(namespace, credential);
  }

  async send<T>(queue: QueueName, body: T, opts?: { messageId?: string }): Promise<void> {
    let sender = this.senders.get(queue);
    if (!sender) {
      sender = this.client.createSender(this.queueNames[queue]);
      this.senders.set(queue, sender);
    }
    await sender.sendMessages({ body, contentType: 'application/json', messageId: opts?.messageId });
  }

  subscribe<T>(queue: QueueName, handler: Handler<T>): void {
    const receiver = this.client.createReceiver(this.queueNames[queue]);
    this.receivers.push(receiver);
    receiver.subscribe(
      {
        processMessage: async (msg) => {
          const ctx = { messageId: msg.messageId?.toString(), deliveryCount: msg.deliveryCount ?? 1 };
          try {
            await handler(msg.body as T, ctx);
            await receiver.completeMessage(msg);
          } catch (err) {
            if (err instanceof PermanentError) {
              this.log.error({ err, queue, ...ctx }, 'dead-lettering message');
              await receiver.deadLetterMessage(msg, {
                deadLetterReason: err.name,
                deadLetterErrorDescription: err.message.slice(0, 1000),
              });
            } else {
              this.log.warn({ err, queue, ...ctx }, 'handler failed; abandoning for redelivery');
              await receiver.abandonMessage(msg);
            }
          }
        },
        processError: async (args) => {
          this.log.error({ err: args.error, source: args.errorSource, queue }, 'service bus receiver error');
        },
      },
      { autoCompleteMessages: false, maxConcurrentCalls: 8 },
    );
  }

  async close(): Promise<void> {
    await Promise.all([...this.receivers.map((r) => r.close()), ...[...this.senders.values()].map((s) => s.close())]);
    await this.client.close();
  }
}
