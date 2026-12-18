import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { maskPhone } from '../logger';
import { pactInput, slug, toPact, type Pact, type StoredPact } from '../pact/model';
import { PLANNER_PACT_ID, type PlannerPerson } from '../planner/model';
import { requireApiKey } from './auth';
import type { ApiDeps } from './server';

// web/setup.html sits at the project root, next to src/ and dist/ (the Dockerfile copies it).
const SETUP_PAGE = join(__dirname, '..', '..', 'web', 'setup.html');
const PRIVACY_PAGE = join(__dirname, '..', '..', 'web', 'privacy.html');

export function issues(error: z.ZodError) {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

/**
 * A phone may belong to one pact only, or be on the weekly planner (src/planner), so a message from it always maps to
 * one person. Someone on the planner who joins a pact is removed from the planner first; a pact includes the planner.
 */
function phoneClash(pact: Pact, others: StoredPact[], planner: PlannerPerson[]) {
  for (const [i, m] of pact.members.entries()) {
    const other = others.find((o) => o.id !== pact.id && o.members.some((om) => om.phone === m.phone));
    if (other) return { path: `members.${i}.phone`, message: `This number is already in the pact "${other.name}"` };
    const person = planner.find((p) => p.phone === m.phone);
    if (person) return { path: `members.${i}.phone`, message: `This number is on the weekly planner (as ${person.name}). Remove them there first: a pact includes the planner` };
  }
  return undefined;
}

const plannerPeople = async (store: ApiDeps['store']) => (await store.getPlannerPeople())?.people ?? [];

export function registerPactRoutes(app: FastifyInstance, { config, store }: ApiDeps) {
  // The page itself holds no data: it asks for the API key and calls /api/pacts with it.
  let page: string | undefined;
  app.get('/setup', async (_req, reply) => {
    page ??= readFileSync(SETUP_PAGE, 'utf8');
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

  // Public: Meta asks for a privacy policy URL before the app can be published (README 1).
  let privacy: string | undefined;
  app.get('/privacy', async (_req, reply) => {
    privacy ??= readFileSync(PRIVACY_PAGE, 'utf8');
    return reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'public, max-age=3600')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'")
      .send(privacy);
  });

  const requireKey = requireApiKey(config.API_KEY);

  app.get('/api/pacts', { preHandler: requireKey }, async () => ({ pacts: await store.listPacts() }));

  app.get<{ Params: { id: string } }>('/api/pacts/:id', { preHandler: requireKey }, async (req, reply) => {
    const pact = await store.getPact(req.params.id);
    return pact ? pact : reply.code(404).send({ error: 'not_found' });
  });

  app.post('/api/pacts', { preHandler: requireKey }, async (req, reply) => {
    const parsed = pactInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', issues: issues(parsed.error) });

    const all = await store.listPacts();
    // "planner" is the weekly planner's own group id (src/planner), so no pact may have it.
    const base = (slug(parsed.data.name) || 'pact').replace(new RegExp(`^${PLANNER_PACT_ID}$`), `${PLANNER_PACT_ID}-pact`);
    let id = base;
    for (let n = 2; all.some((p) => p.id === id); n++) id = `${base}-${n}`;

    const pact = toPact(id, parsed.data);
    const clash = phoneClash(pact, all, await plannerPeople(store));
    if (clash) return reply.code(409).send({ error: 'phone_in_other_pact', issues: [clash] });
    if (!(await store.createPact(pact))) return reply.code(409).send({ error: 'exists' });

    req.log.info({ pact: id, members: pact.members.map((m) => maskPhone(m.phone)) }, 'pact created');
    return reply.code(201).send(await store.getPact(id));
  });

  app.put<{ Params: { id: string } }>('/api/pacts/:id', { preHandler: requireKey }, async (req, reply) => {
    const version = (req.body as { version?: unknown } | undefined)?.version;
    if (typeof version !== 'string') {
      return reply.code(400).send({ error: 'invalid_request', issues: [{ path: 'version', message: 'Send the version you loaded' }] });
    }
    const parsed = pactInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', issues: issues(parsed.error) });

    const previous = await store.getPact(req.params.id);
    if (!previous) return reply.code(404).send({ error: 'not_found' });

    const pact = toPact(previous.id, parsed.data, previous);
    const clash = phoneClash(pact, await store.listPacts(), await plannerPeople(store));
    if (clash) return reply.code(409).send({ error: 'phone_in_other_pact', issues: [clash] });

    const result = await store.replacePact(pact, version);
    if (result === 'missing') return reply.code(404).send({ error: 'not_found' });
    if (result === 'conflict') return reply.code(409).send({ error: 'changed', message: 'Someone saved this pact after you opened it. Reload, then make your change again.' });

    req.log.info({ pact: pact.id }, 'pact updated');
    return reply.send(await store.getPact(pact.id));
  });

  app.delete<{ Params: { id: string } }>('/api/pacts/:id', { preHandler: requireKey }, async (req, reply) => {
    if (!(await store.deletePact(req.params.id))) return reply.code(404).send({ error: 'not_found' });
    req.log.info({ pact: req.params.id }, 'pact deleted');
    return reply.code(204).send();
  });
}
