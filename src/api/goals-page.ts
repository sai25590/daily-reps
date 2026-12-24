import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { GOALS_LINK_DAYS, type GoalLinks } from '../card/link';
import type { GoalService } from '../goals/service';
import type { Pact } from '../pact/model';

// web/goals.html sits at the project root, next to src/ and dist/ (the Dockerfile copies web/).
const GOALS_PAGE = join(__dirname, '..', '..', 'web', 'goals.html');

export interface GoalsPageDeps {
  links: GoalLinks;
  /** A pact by id, the weekly planner's pseudo pact (src/planner) included. */
  findPact: (id: string) => Promise<Pact | undefined>;
  goals: Pick<GoalService, 'view' | 'saveFromPage' | 'saveYearFromPage'>;
  now?: () => Date;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const EXPIRED = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Link expired · Daily Reps</title><link rel="icon" href="/icons/icon.svg" type="image/svg+xml">
<style>body{margin:0;font:16px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f5f2;color:#1d1d1f}main{max-width:600px;margin:0 auto;padding:24px 16px}
@media (prefers-color-scheme:dark){body{background:#0b0b0b;color:#efefef}}</style></head>
<body><main><h1>This link has expired</h1><p>Goals links work for ${GOALS_LINK_DAYS} days. Text "goals" to the number for a fresh one.</p></main></body></html>
`;

const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('X-Content-Type-Options', 'nosniff');

/**
 * GET /g/:token: a member's goals page, where they see and change their weekly goals. No key: the signed token
 * is the key, and it opens only that member's goals. The page itself holds no data; its script reads and saves
 * the week through /api/goals/:token.
 */
export function registerGoalsPageRoutes(app: FastifyInstance, deps: GoalsPageDeps) {
  const now = deps.now ?? (() => new Date());

  /** The pact and member a token names, if it's still good. */
  const resolve = async (token: string) => {
    const link = deps.links.read(token, now().toISOString().slice(0, 10));
    if (!link) return undefined;
    const pact = await deps.findPact(link.pactId);
    const member = pact?.members.find((m) => m.id === link.memberId);
    return pact && member ? { pact, member } : undefined;
  };

  let page: string | undefined;
  app.get<{ Params: { token: string } }>('/g/:token', async (req, reply) => {
    noStore(reply).header('X-Frame-Options', 'DENY').type('text/html; charset=utf-8');
    if (!(await resolve(req.params.token))) {
      return reply.code(404).header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'").send(EXPIRED);
    }
    page ??= readFileSync(GOALS_PAGE, 'utf8');
    return reply
      .header(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      )
      .send(page);
  });

  app.get<{ Params: { token: string }; Querystring: { week?: string } }>('/api/goals/:token', async (req, reply) => {
    noStore(reply);
    const who = await resolve(req.params.token);
    if (!who) return reply.code(404).send({ error: 'expired' });
    const week = req.query.week;
    if (week !== undefined && !DATE.test(week)) return reply.code(400).send({ error: 'week must be YYYY-MM-DD' });
    return reply.send(await deps.goals.view(who.pact, who.member, week));
  });

  app.put<{ Params: { token: string; weekStart: string }; Body: { version?: unknown } | undefined }>('/api/goals/:token/weeks/:weekStart', async (req, reply) => {
    noStore(reply);
    const who = await resolve(req.params.token);
    if (!who) return reply.code(404).send({ error: 'expired' });
    if (!DATE.test(req.params.weekStart)) return reply.code(400).send({ error: 'week must be YYYY-MM-DD' });
    const version = typeof req.body?.version === 'string' ? req.body.version : undefined;
    const result = await deps.goals.saveFromPage(who.pact, who.member, req.params.weekStart, req.body, version);
    switch (result.status) {
      case 'ok':
        return reply.send(result.view);
      case 'conflict':
        return reply.code(409).send({ error: 'This week changed since you opened it (maybe from the chat). Reload to see the latest, then make your change again.' });
      case 'readonly':
        return reply.code(400).send({ error: 'Only this week and next week can be changed.' });
      case 'invalid':
        return reply.code(400).send({ error: result.error });
    }
  });

  // A year's resolutions: { resolutions, version }.
  app.put<{ Params: { token: string; year: string }; Body: { version?: unknown } | undefined }>('/api/goals/:token/year/:year', async (req, reply) => {
    noStore(reply);
    const who = await resolve(req.params.token);
    if (!who) return reply.code(404).send({ error: 'expired' });
    if (!/^\d{4}$/.test(req.params.year)) return reply.code(400).send({ error: 'year must be YYYY' });
    const version = typeof req.body?.version === 'string' ? req.body.version : undefined;
    const result = await deps.goals.saveYearFromPage(who.pact, who.member, Number(req.params.year), req.body, version);
    switch (result.status) {
      case 'ok':
        return reply.send(result.view);
      case 'conflict':
        return reply.code(409).send({ error: 'Your resolutions changed since you opened this page (maybe from the chat). Reload to see the latest, then make your change again.' });
      case 'readonly':
        return reply.code(400).send({ error: 'Only this year\'s resolutions (and next year\'s, from December 15) can be changed.' });
      case 'invalid':
        return reply.code(400).send({ error: result.error });
    }
  });
}
