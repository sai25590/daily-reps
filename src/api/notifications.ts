import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { maskPhone } from '../logger';
import { safeEqual } from '../whatsapp/signature';
import type { OutboundNotification } from '../whatsapp/types';
import type { ApiDeps } from './server';

const bodySchema = z.object({
  // E.164 digits, with or without leading '+'.
  to: z
    .string()
    .transform((s) => s.replace(/[\s\-()]/g, '').replace(/^\+/, ''))
    .pipe(z.string().regex(/^\d{8,15}$/, 'must be an E.164 phone number')),
  template: z.object({
    name: z.string().min(1),
    language: z.string().default('en_US'),
    /** Shorthand: positional {{1}}, {{2}}... values for the template body. */
    bodyParams: z.array(z.string()).optional(),
    /** Full Graph API components array, for headers/buttons/etc. Overrides bodyParams. */
    components: z.array(z.unknown()).optional(),
  }),
  reference: z.string().max(200).optional(),
});

export function registerNotificationRoutes(app: FastifyInstance, { config, runner }: ApiDeps) {
  app.post('/api/notifications', async (req, reply) => {
    if (!safeEqual(req.headers['x-api-key'] as string | undefined, config.API_KEY)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    }
    const { to, template, reference } = parsed.data;

    // Callers can pass Idempotency-Key so retries don't send the same notification twice.
    const idemKey = req.headers['idempotency-key'];
    const requestId = typeof idemKey === 'string' && idemKey.length <= 128 ? idemKey : randomUUID();

    const components =
      template.components ??
      (template.bodyParams?.length
        ? [{ type: 'body', parameters: template.bodyParams.map((text) => ({ type: 'text', text })) }]
        : undefined);

    const msg: OutboundNotification = {
      requestId,
      to,
      template: { name: template.name, language: template.language, ...(components ? { components } : {}) },
      ...(reference ? { reference } : {}),
    };
    const created = await runner.submit('outbox', requestId, msg);
    req.log.info(
      { requestId, to: maskPhone(to), template: template.name },
      created ? 'notification queued' : 'duplicate Idempotency-Key; not sent again',
    );
    return reply.code(202).send({ requestId });
  });
}
