import type { FastifyInstance } from 'fastify';
import { requireApiKey } from './auth';
import type { ApiDeps } from './server';

const MESSAGES = {
  no_member: 'There is no such member in this pact. Save the pact first.',
  no_plan: "There's no plan for this week yet. Open Workouts and generate or write one, then try again.",
  opted_out: 'This number replied STOP, so nothing is sent to it. A reply of START turns messages back on.',
} as const;

export function registerCardRoutes(app: FastifyInstance, { config, store, cards }: ApiDeps) {
  const requireKey = requireApiKey(config.API_KEY);

  // Sends one member today's morning card now, to check the template works. Waits for Meta's answer.
  app.post<{ Params: { id: string; memberId: string } }>(
    '/api/pacts/:id/members/:memberId/test-card',
    { preHandler: requireKey },
    async (req, reply) => {
      const pact = await store.getPact(req.params.id);
      if (!pact) return reply.code(404).send({ error: 'not_found' });
      const result = await cards.sendTest(pact, req.params.memberId);
      switch (result.status) {
        case 'sent':
          req.log.info({ pact: pact.id, member: req.params.memberId }, 'test card sent');
          return reply.send({ status: 'sent' });
        case 'no_member':
          return reply.code(404).send({ error: result.status, message: MESSAGES[result.status] });
        case 'no_plan':
        case 'opted_out':
          return reply.code(409).send({ error: result.status, message: MESSAGES[result.status] });
        default:
          return reply.code(502).send({
            error: result.status,
            message:
              result.status === 'retrying'
                ? `Meta didn't take it yet (${result.error}). It will be tried again at the next tick.`
                : `Meta refused it: ${result.error}`,
          });
      }
    },
  );
}
