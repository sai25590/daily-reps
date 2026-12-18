import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { maskPhone } from '../logger';
import { newPlannerPerson, plannerPersonInput, type PlannerPerson } from '../planner/model';
import type { StoredPact } from '../pact/model';
import { requireApiKey } from './auth';
import { issues } from './pacts';
import type { ApiDeps } from './server';

// web/planner.html sits at the project root, next to src/ and dist/ (the Dockerfile copies web/).
const PLANNER_PAGE = join(__dirname, '..', '..', 'web', 'planner.html');

/** A phone may be in one pact or on the planner, never both: each message must map to one person. */
function clash(phone: string, pacts: StoredPact[], people: PlannerPerson[], self?: string) {
  const pact = pacts.find((p) => p.members.some((m) => m.phone === phone));
  if (pact) return { path: 'phone', message: `This number is in the workout pact "${pact.name}", which already includes the weekly planner` };
  const other = people.find((p) => p.phone === phone && p.id !== self);
  if (other) return { path: 'phone', message: `This number is already on the planner, as ${other.name}` };
  return undefined;
}

/**
 * The Weekly planner setup page (/setup/planner) and its API, behind API_KEY like /setup and /api/pacts. Everyone
 * on the planner is one document, so every change sends back the `version` it loaded: a stale one gets 409.
 */
export function registerPlannerRoutes(app: FastifyInstance, { config, store }: ApiDeps) {
  let page: string | undefined;
  app.get('/setup/planner', async (_req, reply) => {
    page ??= readFileSync(PLANNER_PAGE, 'utf8');
    return reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .header('X-Frame-Options', 'DENY')
      .header('Referrer-Policy', 'no-referrer')
      .header(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      )
      .send(page);
  });

  const requireKey = requireApiKey(config.API_KEY);
  const load = async () => (await store.getPlannerPeople()) ?? { people: [] as PlannerPerson[], version: undefined as string | undefined };
  const stale = { error: 'changed', message: 'Someone changed the planner after you opened it. Reload, then make your change again.' };
  const versionOf = (body: unknown) => {
    const v = (body as { version?: unknown } | undefined)?.version;
    return typeof v === 'string' ? v : undefined;
  };

  app.get('/api/planner/people', { preHandler: requireKey }, async () => {
    const { people, version } = await load();
    return { people, ...(version ? { version } : {}) };
  });

  app.post('/api/planner/people', { preHandler: requireKey }, async (req, reply) => {
    const parsed = plannerPersonInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', issues: issues(parsed.error) });
    const cur = await load();
    if (versionOf(req.body) !== cur.version) return reply.code(409).send(stale);
    const problem = clash(parsed.data.phone, await store.listPacts(), cur.people);
    if (problem) return reply.code(409).send({ error: 'phone_taken', issues: [problem] });

    const person = newPlannerPerson(parsed.data, cur.people);
    const result = await store.savePlannerPeople({ people: [...cur.people, person] }, cur.version);
    if (result !== 'ok') return reply.code(409).send(stale);
    req.log.info({ planner: person.id, phone: maskPhone(person.phone) }, 'planner person added');
    const after = await load();
    return reply.code(201).send({ person, people: after.people, version: after.version });
  });

  app.put<{ Params: { id: string } }>('/api/planner/people/:id', { preHandler: requireKey }, async (req, reply) => {
    const parsed = plannerPersonInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', issues: issues(parsed.error) });
    const cur = await load();
    const old = cur.people.find((p) => p.id === req.params.id);
    if (!old) return reply.code(404).send({ error: 'not_found' });
    if (versionOf(req.body) !== cur.version) return reply.code(409).send(stale);
    const problem = clash(parsed.data.phone, await store.listPacts(), cur.people, old.id);
    if (problem) return reply.code(409).send({ error: 'phone_taken', issues: [problem] });

    const person: PlannerPerson = { ...old, ...parsed.data, updatedAt: new Date().toISOString() };
    const result = await store.savePlannerPeople({ people: cur.people.map((p) => (p.id === old.id ? person : p)) }, cur.version);
    if (result !== 'ok') return reply.code(409).send(stale);
    req.log.info({ planner: person.id }, 'planner person updated');
    const after = await load();
    return reply.send({ person, people: after.people, version: after.version });
  });

  // Their goal weeks stay: added again under the same name, they get the same id and find them again.
  app.delete<{ Params: { id: string }; Querystring: { version?: string } }>('/api/planner/people/:id', { preHandler: requireKey }, async (req, reply) => {
    const cur = await load();
    if (!cur.people.some((p) => p.id === req.params.id)) return reply.code(404).send({ error: 'not_found' });
    if (req.query.version !== cur.version) return reply.code(409).send(stale);
    const result = await store.savePlannerPeople({ people: cur.people.filter((p) => p.id !== req.params.id) }, cur.version);
    if (result !== 'ok') return reply.code(409).send(stale);
    req.log.info({ planner: req.params.id }, 'planner person removed');
    const after = await load();
    return reply.send({ people: after.people, version: after.version });
  });
}
