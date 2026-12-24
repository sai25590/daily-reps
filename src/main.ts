import './telemetry'; // keep first
import OpenAI from 'openai';
import { DefaultAzureCredential, getBearerTokenProvider } from '@azure/identity';
import { buildServer } from './api/server';
import { GoalLinks, RecordLinks, WorkoutLinks } from './card/link';
import { CardService } from './card/service';
import { Catalog } from './exercise/catalog';
import { GptCoach, PLANNER_INSTRUCTIONS, unconfiguredCoach, type Coach } from './chat/coach';
import { GptRouter, unconfiguredRouter, type Router } from './chat/router';
import { PlannerDirectory } from './planner/directory';
import { GptGoalPlanner, unconfiguredGoalPlanner } from './goals/planner';
import { GoalService } from './goals/service';
import { Conversation } from './chat/conversation';
import { CheckInService } from './checkin/service';
import { Notifier } from './notify/notifier';
import { RoutineService } from './routine/service';
import { loadConfig, publicUrl } from './config';
import type { Member, Pact } from './pact/model';
import { localDate } from './plan/model';
import { createLogger } from './logger';
import { CosmosStore } from './store/cosmos';
import { GptPlanner, unconfiguredPlanner } from './plan/planner';
import { PlanService } from './plan/service';
import { MemoryStore } from './store/memory';
import { StoreUsageMeter } from './usage/meter';
import type { Store } from './store/types';
import { WhatsAppClient } from './whatsapp/client';
import type { OutboundNotification } from './whatsapp/types';
import { TodoConversation } from './todo/conversation';
import { createHandlers } from './work/handlers';
import { WorkRunner } from './work/runner';

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);

  const store: Store =
    config.STORE_DRIVER === 'cosmos'
      ? // Uses AZURE_CLIENT_ID (user-assigned managed identity) in Azure, `az login` locally.
        new CosmosStore(config.COSMOS_ENDPOINT!, config.COSMOS_DATABASE, new DefaultAzureCredential())
      : new MemoryStore();

  const whatsapp = new WhatsAppClient({
    graphApiVersion: config.GRAPH_API_VERSION,
    phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID,
    accessToken: config.WHATSAPP_ACCESS_TOKEN,
  });
  const openai = createOpenAI(config);
  // Counts every model call's tokens, per member and pact (src/usage, README 3.8).
  const meter = new StoreUsageMeter(store, logger);
  const coach: Coach = openai ? new GptCoach(openai, config.PLANNER_MODEL, meter) : unconfiguredCoach;
  // People on the weekly planner only, without a pact (src/planner, /setup/planner), and their coach.
  const plannerPeople = new PlannerDirectory(store);
  const plannerCoach: Coach = openai ? new GptCoach(openai, config.PLANNER_MODEL, meter, PLANNER_INSTRUCTIONS) : unconfiguredCoach;
  // Reads each chat message no exact command matched, and picks the feature it's for (README "How messages are routed").
  const router: Router = openai ? new GptRouter(openai, config.ROUTER_MODEL || config.PLANNER_MODEL, meter) : unconfiguredRouter;
  // The conversation queues its replies with the runner, which in turn runs the conversation: tie the knot lazily.
  let conversation: Conversation | undefined;
  let todoConversation: TodoConversation | undefined;
  const numbers = { reps: config.WHATSAPP_PHONE_NUMBER_ID, todo: config.WHATSAPP_TODO_PHONE_NUMBER_ID };
  const handlers = createHandlers({
    store,
    whatsapp,
    logger,
    numbers,
    conversation: () => conversation!,
    ...(numbers.todo ? { todoConversation: () => todoConversation! } : {}),
  });
  const runner = new WorkRunner(store, handlers, logger);
  const enqueue = (id: string, n: OutboundNotification) => runner.submit('outbox', id, n);
  if (numbers.todo) todoConversation = new TodoConversation(enqueue, logger);
  const notifier = new Notifier(store, enqueue, {
    language: config.TEMPLATE_LANGUAGE,
    partnerUpdate: config.PARTNER_UPDATE_TEMPLATE,
    eveningReminder: config.EVENING_REMINDER_TEMPLATE,
    weeklySummary: config.WEEKLY_SUMMARY_TEMPLATE,
  });
  // Track-record pages (/me/<code>): linked from "stats" in the chat and from the Sunday summary.
  const recordLinks = new RecordLinks(config.API_KEY);
  const base = publicUrl(config);
  const recordToken = (pact: Pact, member: Member, today: string) => recordLinks.token(pact.id, member.id, today);
  // Weekly goals beyond the workout, planned and logged in the same chat (src/goals).
  // Goals pages (/g/<code>): linked from "goals", the morning focus and the evening check-in.
  const goalLinks = new GoalLinks(config.API_KEY);
  const goals = new GoalService(
    store,
    openai ? new GptGoalPlanner(openai, config.PLANNER_MODEL, meter) : unconfiguredGoalPlanner,
    notifier,
    logger,
    undefined,
    {
      ...(config.GOALS_TEMPLATES.length
        ? {
            templates: {
              ...(config.GOALS_TEMPLATES.includes('focus') ? { focus: config.GOALS_FOCUS_TEMPLATE } : {}),
              ...(config.GOALS_TEMPLATES.includes('checkin') ? { checkIn: config.GOALS_CHECKIN_TEMPLATE } : {}),
              ...(config.GOALS_TEMPLATES.includes('summary') ? { summary: config.GOALS_SUMMARY_TEMPLATE } : {}),
            },
          }
        : {}),
      plannerPact: () => plannerPeople.pact(),
      link: { token: (pact, member, today) => goalLinks.token(pact.id, member.id, today), base },
    },
  );
  conversation = new Conversation(
    store,
    new CheckInService(store),
    coach,
    notifier,
    enqueue,
    logger,
    undefined,
    (pact, member) => `${base}/me/${recordToken(pact, member, localDate(new Date(), member.timeZone))}`,
    goals,
    plannerPeople,
    plannerCoach,
    router,
  );
  const routine = new RoutineService(store, notifier, logger, undefined, { token: recordToken, base, button: config.SUMMARY_LINK_BUTTON }, goals);

  const catalog = Catalog.load();
  const planner = openai ? new GptPlanner(openai, config.PLANNER_MODEL, catalog, meter) : unconfiguredPlanner;
  const plans = new PlanService(store, planner, logger, undefined, catalog);

  const cards = new CardService(
    store,
    runner,
    {
      name: config.MORNING_CARD_TEMPLATE,
      language: config.TEMPLATE_LANGUAGE,
      ...(config.CARD_LINK_BUTTON ? { links: new WorkoutLinks(config.API_KEY) } : {}),
    },
    logger,
  );

  const app = buildServer({ config, runner, store, plans, cards, routine, goals, catalog, logger });
  await app.listen({ host: '0.0.0.0', port: config.PORT });
  logger.info({ store: config.STORE_DRIVER, planner: plans.planner.model ?? 'off', coach: coach.configured ? config.PLANNER_MODEL : 'off', todoLine: numbers.todo ? 'on' : 'off', exercises: catalog.size, publicUrl: base }, 'started');

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    try {
      await app.close(); // stop taking requests
      await runner.drain(); // finish what's in progress; anything cut off stays pending for the next sweep
    } catch (err) {
      logger.error({ err }, 'error during shutdown');
    }
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

/** Azure OpenAI, used by the weekly planner and the chat coach. Undefined when no endpoint is set. */
function createOpenAI(config: ReturnType<typeof loadConfig>): OpenAI | undefined {
  if (!config.AZURE_OPENAI_ENDPOINT) return undefined;
  return new OpenAI({
    // Keyless: a Microsoft Entra token from the managed identity in Azure, or `az login` locally.
    apiKey: getBearerTokenProvider(new DefaultAzureCredential(), 'https://ai.azure.com/.default'),
    baseURL: new URL('openai/v1/', config.AZURE_OPENAI_ENDPOINT.replace(/\/?$/, '/')).toString(),
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
