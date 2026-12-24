import type { FastifyInstance } from 'fastify';
import { safeEqual } from '../whatsapp/signature';
import type { ApiDeps } from './server';

export function registerInternalRoutes(app: FastifyInstance, { config, runner, plans, cards, routine, goals }: ApiDeps) {
  // Called every 15 minutes by the scheduled job (src/tick.ts). Retries pending inbox and outbox items,
  // queues the morning cards (then each member's goals focus and evening goals check-in), evening reminders, missed days and weekly summaries that are due, then writes any week plan that's due (this week's if
  // missing, next week's from 2 days before it starts).
  app.post('/internal/tick', async (req, reply) => {
    if (!safeEqual(req.headers['x-api-key'] as string | undefined, config.API_KEY)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const swept = await runner.sweep();
    // Cards are queued after the sweep and sent straight away; a failed send is retried by the next sweep.
    const result = { ...swept, cards: await cards.sendDue(), ...(goals ? { goals: await goals.sendFocus(), goalsCheckIn: await goals.sendCheckIn(), goalsSummary: await goals.sendSummary(), yearReview: await goals.sendYearReview() } : {}), routine: await routine.run() };
    // Not awaited: writing a week with the AI planner can take a minute, longer than the job should wait.
    void plans.ensureUpcoming().then(
      (planned) => (planned.generated || planned.failed) && req.log.info({ planned }, 'week plans'),
      (err) => req.log.error({ err }, 'planning failed'),
    );
    req.log.info({ result }, 'tick');
    return reply.code(200).send(result);
  });
}
