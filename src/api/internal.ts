import type { FastifyInstance } from 'fastify';
import { safeEqual } from '../whatsapp/signature';
import type { ApiDeps } from './server';

export function registerInternalRoutes(app: FastifyInstance, { config, runner }: ApiDeps) {
  // Called every 15 minutes by the scheduled job (src/tick.ts). Retries pending inbox and outbox items.
  app.post('/internal/tick', async (req, reply) => {
    if (!safeEqual(req.headers['x-api-key'] as string | undefined, config.API_KEY)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const result = await runner.sweep();
    req.log.info({ result }, 'tick');
    return reply.code(200).send(result);
  });
}
