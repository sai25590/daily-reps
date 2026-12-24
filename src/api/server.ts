import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { GoalLinks, RecordLinks, WorkoutLinks } from '../card/link';
import type { CardService } from '../card/service';
import type { Config } from '../config';
import { Catalog } from '../exercise/catalog';
import type { Logger } from '../logger';
import type { PlanService } from '../plan/service';
import type { RoutineService } from '../routine/service';
import type { Store } from '../store/types';
import type { WorkRunner } from '../work/runner';
import { registerCardRoutes } from './cards';
import { registerIconRoutes } from './icons';
import { registerInternalRoutes } from './internal';
import { registerNotificationRoutes } from './notifications';
import { registerPactRoutes } from './pacts';
import { registerPlanRoutes } from './plans';
import { registerUsageRoutes } from './usage';
import { registerWebhookRoutes } from './webhook';
import { registerGoalsPageRoutes } from './goals-page';
import { registerPlannerRoutes } from './planner';
import { PlannerDirectory } from '../planner/directory';
import { registerRecordPageRoutes } from './record-page';
import { registerWorkoutPageRoutes } from './workout-page';
import type { GoalService } from '../goals/service';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface ApiDeps {
  config: Pick<Config, 'WHATSAPP_APP_SECRET' | 'WHATSAPP_VERIFY_TOKEN' | 'API_KEY'>;
  runner: Pick<WorkRunner, 'submit' | 'sweep'>;
  store: Pick<Store, 'listPacts' | 'getPact' | 'createPact' | 'replacePact' | 'deletePact' | 'getPlan' | 'listCheckIns' | 'getUsage' | 'getPlannerPeople' | 'savePlannerPeople'>;
  plans: Pick<PlanService, 'planner' | 'weeks' | 'get' | 'generate' | 'saveEdited' | 'ensureUpcoming'>;
  cards: Pick<CardService, 'sendDue' | 'sendTest'>;
  routine: Pick<RoutineService, 'run'>;
  /**
   * Weekly goals (src/goals): the morning focus and evening check-in on each tick, the Goals section of the track
   * record, and the goals page (/g/<code>).
   */
  goals?: Pick<GoalService, 'sendFocus' | 'sendCheckIn' | 'sendSummary' | 'sendYearReview' | 'record' | 'view' | 'saveFromPage' | 'saveYearFromPage'>;
  /** The exercise library, for the workout page's animations and the setup page's exercise suggestions. Default: empty. */
  catalog?: Catalog;
  logger: Logger;
}

export function buildServer(deps: ApiDeps): FastifyInstance {
  const app = Fastify({ loggerInstance: deps.logger as FastifyBaseLogger, bodyLimit: 1024 * 1024, trustProxy: true });

  // Keep the raw bytes: the webhook signature is computed over them.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body as Buffer;
    try {
      done(null, (body as Buffer).length ? JSON.parse((body as Buffer).toString('utf8')) : {});
    } catch (err) {
      (err as { statusCode?: number }).statusCode = 400;
      done(err as Error, undefined);
    }
  });

  app.get('/healthz', { logLevel: 'silent' }, async () => ({ status: 'ok' }));

  // Fastify's default 404 logs the full URL, query string included; a mistyped webhook path would log the verify token.
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not found' }));

  registerWebhookRoutes(app, deps);
  registerNotificationRoutes(app, deps);
  registerInternalRoutes(app, deps);
  registerIconRoutes(app);
  registerPactRoutes(app, deps);
  registerPlanRoutes(app, deps);
  registerCardRoutes(app, deps);
  registerUsageRoutes(app, deps);
  registerPlannerRoutes(app, deps);
  registerWorkoutPageRoutes(app, { links: new WorkoutLinks(deps.config.API_KEY), catalog: deps.catalog ?? Catalog.empty, store: deps.store });
  const goalLinks = new GoalLinks(deps.config.API_KEY);
  registerRecordPageRoutes(app, {
    links: new RecordLinks(deps.config.API_KEY),
    store: deps.store,
    ...(deps.goals ? { goals: deps.goals, goalsToken: (pactId: string, memberId: string, today: string) => goalLinks.token(pactId, memberId, today) } : {}),
  });
  const planner = new PlannerDirectory(deps.store);
  if (deps.goals) registerGoalsPageRoutes(app, { links: goalLinks, findPact: (id) => planner.resolve(id, (x) => deps.store.getPact(x)), goals: deps.goals });
  return app;
}
