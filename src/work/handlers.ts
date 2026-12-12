import type { Conversation } from '../chat/conversation';
import { PermanentError } from '../errors';
import type { Logger } from '../logger';
import { maskPhone } from '../logger';
import type { Store } from '../store/types';
import type { WhatsAppClient } from '../whatsapp/client';
import { contactId, lineOf, type Line, type LineNumbers } from '../whatsapp/lines';
import type { InboundEvent, OutboundNotification } from '../whatsapp/types';

const OPT_OUT = /^\s*(stop|unsubscribe|cancel|opt[\s-]?out)\s*$/i;
const OPT_IN = /^\s*(start|subscribe|opt[\s-]?in)\s*$/i;

type Handles = () => Pick<Conversation, 'handle'>;

export interface HandlerDeps {
  store: Store;
  whatsapp: Pick<WhatsAppClient, 'sendTemplate' | 'sendText' | 'sendButtons'>;
  logger: Logger;
  /** The phone number ids of the two lines. Without it, everything is workouts and sent from the client's number. */
  numbers?: LineNumbers;
  /** Workouts: check-ins, help and questions. Without it, incoming messages are only logged. */
  conversation?: Handles;
  /** The to-do number's conversation. Without it, its incoming messages are only logged. */
  todoConversation?: Handles;
}

/** What to do with one item from each box. Throw RetryableError (or any error) to retry later, PermanentError to give up. */
export interface Handlers {
  outbox(n: OutboundNotification): Promise<void>;
  inbox(e: InboundEvent): Promise<void>;
}

export function createHandlers({ store, whatsapp, logger, numbers, conversation, todoConversation }: HandlerDeps): Handlers {
  /** The phone number id to send from; undefined means the client's own (workouts). */
  function sender(line: Line): string | undefined {
    if (line === 'reps') return numbers?.reps;
    if (!numbers?.todo) throw new PermanentError('no phone number is set for the to-do line (WHATSAPP_TODO_PHONE_NUMBER_ID)');
    return numbers.todo;
  }

  async function handleOutbound(n: OutboundNotification) {
    const line = n.line ?? 'reps';
    const kind = n.template ? n.template.name : n.buttons?.length ? 'buttons' : 'text';
    const log = logger.child({ requestId: n.requestId, to: maskPhone(n.to), template: kind, line });
    if (await store.isOptedOut(contactId(line, n.to))) {
      log.info('recipient opted out; skipping');
      return;
    }
    const from = sender(line);
    // Throws RetryableError (try again at the next sweep) or PermanentError (give up).
    const wamid = n.template
      ? await whatsapp.sendTemplate(n.to, n.template, from)
      : n.buttons?.length
        ? await whatsapp.sendButtons(n.to, n.text, n.buttons, from)
        : await whatsapp.sendText(n.to, n.text, from);
    await store.recordSent({ wamid, to: n.to, requestId: n.requestId, template: kind, reference: n.reference });
    log.info({ wamid }, 'notification sent');
  }

  async function handleInbound(e: InboundEvent) {
    if (e.kind === 'status') {
      await store.recordStatus({ wamid: e.wamid, status: e.status, timestamp: e.timestamp, errors: e.errors });
      const level = e.status === 'failed' ? 'warn' : 'info';
      logger[level]({ wamid: e.wamid, status: e.status, errors: e.errors }, 'delivery status');
      return;
    }

    const line = numbers ? lineOf(numbers, e.phoneNumberId) : 'reps';
    const contact = contactId(line, e.from);
    const log = logger.child({ from: maskPhone(e.from), line });
    const at = new Date(Number(e.timestamp) * 1000).toISOString();
    await store.recordInbound(contact, at);
    if (e.text && OPT_OUT.test(e.text)) {
      await store.setOptOut(contact, true);
      log.info('contact opted out');
    } else if (e.text && OPT_IN.test(e.text)) {
      await store.setOptOut(contact, false);
      log.info('contact opted in');
    } else {
      log.info({ type: e.type, payload: e.payload, messageId: e.messageId }, 'inbound message received');
      // A failure here is retried; replies have ids per message, so nobody gets the same answer twice.
      await (line === 'todo' ? todoConversation : conversation)?.().handle(e);
    }
  }

  return { outbox: handleOutbound, inbox: handleInbound };
}
