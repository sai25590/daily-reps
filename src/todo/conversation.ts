import type { Logger } from '../logger';
import { maskPhone } from '../logger';
import type { OutboundNotification } from '../whatsapp/types';
import type { IncomingMessage } from '../chat/conversation';

export const TODO_HELP = `This number will send you a to-do list each morning, built from your calendar and inbox. Connecting your mailbox is coming soon.
- Send STOP to pause messages from this number, START to resume. Your workout messages aren't affected.`;

type Enqueue = (id: string, n: OutboundNotification) => Promise<unknown>;

/** Everything said to the to-do number that isn't STOP / START. Replies go out from the to-do number. */
export class TodoConversation {
  constructor(
    private readonly enqueue: Enqueue,
    private readonly logger: Logger,
  ) {}

  async handle(m: IncomingMessage): Promise<void> {
    this.logger.info({ from: maskPhone(m.from), messageId: m.messageId }, 'to-do line message');
    const id = `reply:${m.messageId}`;
    await this.enqueue(id, { requestId: id, to: m.from, text: TODO_HELP, reference: id, line: 'todo' });
  }
}
