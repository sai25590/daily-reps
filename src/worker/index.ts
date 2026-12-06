import type { Logger } from '../logger';
import { maskPhone } from '../logger';
import type { Queue } from '../queue/types';
import type { Store } from '../store/types';
import type { WhatsAppClient } from '../whatsapp/client';
import type { InboundEvent, OutboundNotification } from '../whatsapp/types';

const OPT_OUT = /^\s*(stop|unsubscribe|cancel|opt[\s-]?out)\s*$/i;
const OPT_IN = /^\s*(start|subscribe|opt[\s-]?in)\s*$/i;

export interface WorkerDeps {
  queue: Queue;
  store: Store;
  whatsapp: Pick<WhatsAppClient, 'sendTemplate'>;
  logger: Logger;
}

export function createHandlers({ store, whatsapp, logger }: Omit<WorkerDeps, 'queue'>) {
  async function handleOutbound(n: OutboundNotification) {
    const log = logger.child({ requestId: n.requestId, to: maskPhone(n.to), template: n.template.name });
    if (await store.isOptedOut(n.to)) {
      log.info('recipient opted out; skipping');
      return;
    }
    // Throws RetryableError (redeliver) or PermanentError (dead-letter).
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
      // Extension point: route inbound messages to business logic here.
      logger.info({ from: maskPhone(e.from), type: e.type, messageId: e.messageId }, 'inbound message received');
    }
  }

  return { handleOutbound, handleInbound };
}

export function startWorker(deps: WorkerDeps) {
  const { handleOutbound, handleInbound } = createHandlers(deps);
  deps.queue.subscribe<OutboundNotification>('outbound', handleOutbound);
  deps.queue.subscribe<InboundEvent>('inbound', handleInbound);
  deps.logger.info('worker subscribed to outbound and inbound queues');
}
