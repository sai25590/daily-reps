import type { FastifyInstance } from 'fastify';
import { Catalog } from '../exercise/catalog';
import { issues } from './pacts';
import { weekDays } from '../plan/model';
import { PlannerError } from '../plan/planner';
import { requireApiKey } from './auth';
import type { ApiDeps } from './server';

type Params = { id: string; week: string };

const CONFLICT = {
  error: 'changed',
  message: 'This week was saved by someone else (or by the weekly planner) after you opened it. Reload, then make your change again.',
};

export function registerPlanRoutes(app: FastifyInstance, { config, store, plans, catalog = Catalog.empty }: ApiDeps) {
  const requireKey = requireApiKey(config.API_KEY);

  // The exercise library's names, for the setup page's suggestions. Empty until the dataset is imported.
  app.get('/api/exercises', { preHandler: requireKey }, async () => ({
    exercises: catalog.entries.map((e) => ({ id: e.id, name: e.name, equipment: e.equipment })),
  }));

  /** Load the pact and check the week is this week or next week (the only ones that can be planned or edited). */
  async function resolve(params: Params) {
    const pact = await store.getPact(params.id);
    if (!pact) return { error: { status: 404, body: { error: 'not_found' } } } as const;
    const { current, next } = plans.weeks(pact);
    if (params.week !== current && params.week !== next) {
      return { error: { status: 400, body: { error: 'invalid_week', message: `Only this week (${current}) or next week (${next}) can be changed.` } } } as const;
    }
    return { pact } as const;
  }

  app.get<{ Params: { id: string } }>('/api/pacts/:id/plans', { preHandler: requireKey }, async (req, reply) => {
    const pact = await store.getPact(req.params.id);
    if (!pact) return reply.code(404).send({ error: 'not_found' });
    const { current, next } = plans.weeks(pact);
    const [a, b] = await Promise.all([plans.get(pact, current), plans.get(pact, next)]);
    return {
      planner: { configured: plans.planner.configured, model: plans.planner.model ?? null },
      current,
      next,
      plans: { [current]: a ?? null, [next]: b ?? null },
    };
  });

  app.post<{ Params: Params; Body: { version?: string } | undefined }>(
    '/api/pacts/:id/plans/:week/generate',
    { preHandler: requireKey },
    async (req, reply) => {
      const r = await resolve(req.params);
      if (r.error) return reply.code(r.error.status).send(r.error.body);
      const version = typeof req.body?.version === 'string' ? req.body.version : undefined;
      try {
        const saved = await plans.generate(r.pact, req.params.week, version);
        if (!saved.ok) return reply.code(409).send(CONFLICT);
        return reply.send(saved.plan);
      } catch (err) {
        if (err instanceof PlannerError) return reply.code(err.status).send({ error: 'planner', message: err.message });
        req.log.error({ err, pact: r.pact.id }, 'week plan failed');
        return reply.code(502).send({ error: 'planner', message: 'The AI planner could not write the plan just now. Try again in a minute.' });
      }
    },
  );

  app.put<{ Params: Params; Body: { days?: unknown; version?: unknown } | undefined }>(
    '/api/pacts/:id/plans/:week',
    { preHandler: requireKey },
    async (req, reply) => {
      const r = await resolve(req.params);
      if (r.error) return reply.code(r.error.status).send(r.error.body);
      const parsed = weekDays.safeParse(req.body?.days);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', issues: issues(parsed.error).map((i) => ({ ...i, path: `days.${i.path}` })) });
      }
      const version = typeof req.body?.version === 'string' ? req.body.version : undefined;
      const saved = await plans.saveEdited(r.pact, req.params.week, parsed.data, version);
      if (!saved.ok) return reply.code(409).send(CONFLICT);
      req.log.info({ pact: r.pact.id, week: req.params.week }, 'week plan edited');
      return reply.send(saved.plan);
    },
  );
}
