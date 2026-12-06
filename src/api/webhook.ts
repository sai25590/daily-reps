import type { FastifyInstance } from 'fastify';
import { maskPhone } from '../logger';
import { isValidSignature, safeEqual } from '../whatsapp/signature';
import { extractEvents, type WebhookPayload } from '../whatsapp/types';
import type { ApiDeps } from './server';

export function registerWebhookRoutes(app: FastifyInstance, { config, runner }: ApiDeps) {
  // Meta's one-time verification handshake when you save the webhook URL.
  app.get<{ Querystring: Record<string, string | undefined> }>('/webhooks/whatsapp', async (req, reply) => {
    const q = req.query;
    if (q['hub.mode'] === 'subscribe' && safeEqual(q['hub.verify_token'], config.WHATSAPP_VERIFY_TOKEN)) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    return reply.code(403).send();
  });

  // Event delivery. Verify, save to the inbox, answer 200; each event is then handled in the background.
  app.post('/webhooks/whatsapp', async (req, reply) => {
    if (!req.rawBody || !isValidSignature(req.rawBody, req.headers['x-hub-signature-256'] as string | undefined, config.WHATSAPP_APP_SECRET)) {
      req.log.warn('rejected webhook with invalid signature');
      return reply.code(401).send();
    }

    const payload = req.body as WebhookPayload;
    if (payload?.object !== 'whatsapp_business_account') return reply.code(200).send();

    const events = extractEvents(payload);
    // If saving fails we return 5xx so Meta retries the delivery. A repeat delivery has the same ids and is saved once.
    await Promise.all(events.map(({ dedupeId, event }) => runner.submit('inbox', dedupeId, event)));
    req.log.info(
      { count: events.length, kinds: events.map((e) => e.event.kind), from: events.map((e) => (e.event.kind === 'message' ? maskPhone(e.event.from) : undefined)).filter(Boolean) },
      'webhook events saved',
    );
    return reply.code(200).send();
  });
}
