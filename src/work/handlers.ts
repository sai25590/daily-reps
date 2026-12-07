import type { Logger } from '../logger';
import { maskPhone } from '../logger';
import type { Store } from '../store/types';
import type { WhatsAppClient } from '../whatsapp/client';
import type { InboundEvent, OutboundNotification } from '../whatsapp/types';

const OPT_OUT = /^\s*(stop|unsubscribe|cancel|opt[\s-]?out)\s*$/i;
const OPT_IN = /^\s*(start|subscribe|opt[\s-]?in)\s*$/i;

export interface HandlerDeps {
  store: Store;
  whatsapp: Pick<WhatsAppClient, 'sendTemplate'>;
  logger: Logger;
}

/** What to do with one item from each box. Throw RetryableError (or any error) to retry later, PermanentError to give up. */
export interface Handlers {
  outbox(n: OutboundNotification): Promise<void>;
  inbox(e: InboundEvent): Promise<void>;
}

export function createHandlers({ store, whatsapp, logger }: HandlerDeps): Handlers {
  async function handleOutbound(n: OutboundNotification) {
    const log = logger.child({ requestId: n.requestId, to: maskPhone(n.to), template: n.template.name });
    if (await store.isOptedOut(n.to)) {
      log.info('recipient opted out; skipping');
      return;
    }
    // Throws RetryableError (try again at the next sweep) or PermanentError (give up).
    const wamid = await whatsapp.sendTemplate(n.to, n.template);
    await store.recordSent({ wamid, to: n.to, requestId: n.requestId, template: n.template.name, reference: n.reference });
    log.info({ wamid }, 'notification sent');
  }

  async function handleInbound(e: InboundEvent) {
    if (e.kind === 'status') {
      await store.recordStatus({ wamid: e.wamid, status: e.status, timestamp: e.timestamp, errors: e.errors });
      const level = e.status === 'failed' ? 'warn' : 'info';
      logger[level]({ wamid: e.wamid, status: e.status, errors: e.errors }, 'delivery status');
      return;
    }

    const at = new Date(Number(e.timestamp) * 1000).toISOString();
    await store.recordInbound(e.from, at);
    if (e.text && OPT_OUT.test(e.text)) {
      await store.setOptOut(e.from, true);
      logger.info({ from: maskPhone(e.from) }, 'contact opted out');
    } else if (e.text && OPT_IN.test(e.text)) {
      await store.setOptOut(e.from, false);
      logger.info({ from: maskPhone(e.from) }, 'contact opted in');
    } else {
      // Extension point: check-ins (the morning card's Done / Swap / Excuse) are handled here next.
      logger.info({ from: maskPhone(e.from), type: e.type, payload: e.payload, messageId: e.messageId }, 'inbound message received');
    }
  }

  return { outbox: handleOutbound, inbox: handleInbound };
}
