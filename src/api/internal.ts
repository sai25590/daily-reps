import type { FastifyInstance } from 'fastify';
import { safeEqual } from '../whatsapp/signature';
import type { ApiDeps } from './server';

export function registerInternalRoutes(app: FastifyInstance, { config, runner, plans }: ApiDeps) {
  // Called every 15 minutes by the scheduled job (src/tick.ts). Retries pending inbox and outbox items,
  // then writes any week plan that's due (this week's if missing, next week's from 2 days before it starts).
  app.post('/internal/tick', async (req, reply) => {
    if (!safeEqual(req.headers['x-api-key'] as string | undefined, config.API_KEY)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const result = await runner.sweep();
    // Not awaited: writing a week with the AI planner can take a minute, longer than the job should wait.
    void plans.ensureUpcoming().then(
      (planned) => (planned.generated || planned.failed) && req.log.info({ planned }, 'week plans'),
      (err) => req.log.error({ err }, 'planning failed'),
    );
    req.log.info({ result }, 'tick');
    return reply.code(200).send(result);
  });
}
