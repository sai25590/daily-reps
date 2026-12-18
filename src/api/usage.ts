import type { FastifyInstance } from 'fastify';
import { PlannerDirectory } from '../planner/directory';
import { usageReport } from '../usage/report';
import { requireApiKey } from './auth';
import type { ApiDeps } from './server';

/** What the AI models cost this month (or `?month=YYYY-MM`, UTC), per pact and member. README 3.8. */
export function registerUsageRoutes(app: FastifyInstance, { config, store }: ApiDeps) {
  app.get<{ Querystring: { month?: string } }>('/api/usage', { preHandler: requireApiKey(config.API_KEY) }, async (req, reply) => {
    const month = req.query.month ?? new Date().toISOString().slice(0, 7);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return reply.code(400).send({ error: 'invalid_month', message: 'month must be YYYY-MM' });
    // The weekly planner's people (src/planner) are one more group, charged as pact `planner`.
    const planner = await new PlannerDirectory(store).pact();
    const pacts = [...(await store.listPacts()), ...(planner ? [planner] : [])];
    const usage = await Promise.all(pacts.map((p) => store.getUsage(p.id, month)));
    return usageReport(
      month,
      pacts.map((pact, i) => ({ pact, usage: usage[i] })),
    );
  });
}
