import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { maskPhone } from '../logger';
import { pactInput, slug, toPact, type Pact, type StoredPact } from '../pact/model';
import { safeEqual } from '../whatsapp/signature';
import type { ApiDeps } from './server';

// web/setup.html sits at the project root, next to src/ and dist/ (the Dockerfile copies it).
const SETUP_PAGE = join(__dirname, '..', '..', 'web', 'setup.html');

function issues(error: z.ZodError) {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

/** A phone may belong to one pact only, so a message from it always maps to one pact. */
function phoneClash(pact: Pact, others: StoredPact[]) {
  for (const [i, m] of pact.members.entries()) {
    const other = others.find((o) => o.id !== pact.id && o.members.some((om) => om.phone === m.phone));
    if (other) return { path: `members.${i}.phone`, message: `This number is already in the pact "${other.name}"` };
  }
  return undefined;
}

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

  const requireKey = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!safeEqual(req.headers['x-api-key'] as string | undefined, config.API_KEY)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  };

  app.get('/api/pacts', { preHandler: requireKey }, async () => ({ pacts: await store.listPacts() }));

  app.get<{ Params: { id: string } }>('/api/pacts/:id', { preHandler: requireKey }, async (req, reply) => {
    const pact = await store.getPact(req.params.id);
    return pact ? pact : reply.code(404).send({ error: 'not_found' });
  });

  app.post('/api/pacts', { preHandler: requireKey }, async (req, reply) => {
    const parsed = pactInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', issues: issues(parsed.error) });

    const all = await store.listPacts();
    const base = slug(parsed.data.name) || 'pact';
    let id = base;
    for (let n = 2; all.some((p) => p.id === id); n++) id = `${base}-${n}`;

    const pact = toPact(id, parsed.data);
    const clash = phoneClash(pact, all);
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
    const clash = phoneClash(pact, await store.listPacts());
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
