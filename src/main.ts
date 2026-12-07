import './telemetry'; // keep first
import OpenAI from 'openai';
import { DefaultAzureCredential, getBearerTokenProvider } from '@azure/identity';
import { buildServer } from './api/server';
import { CardService } from './card/service';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { CosmosStore } from './store/cosmos';
import { GptPlanner, unconfiguredPlanner, type Planner } from './plan/planner';
import { PlanService } from './plan/service';
import { MemoryStore } from './store/memory';
import type { Store } from './store/types';
import { WhatsAppClient } from './whatsapp/client';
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
  const runner = new WorkRunner(store, createHandlers({ store, whatsapp, logger }), logger);

  const plans = new PlanService(store, createPlanner(config), logger);

  const cards = new CardService(store, runner, { name: config.MORNING_CARD_TEMPLATE, language: config.TEMPLATE_LANGUAGE }, logger);

  const app = buildServer({ config, runner, store, plans, cards, logger });
  await app.listen({ host: '0.0.0.0', port: config.PORT });
  logger.info({ store: config.STORE_DRIVER, planner: plans.planner.model ?? 'off' }, 'started');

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

function createPlanner(config: ReturnType<typeof loadConfig>): Planner {
  if (!config.AZURE_OPENAI_ENDPOINT) return unconfiguredPlanner;
  const client = new OpenAI({
    // Keyless: a Microsoft Entra token from the managed identity in Azure, or `az login` locally.
    apiKey: getBearerTokenProvider(new DefaultAzureCredential(), 'https://ai.azure.com/.default'),
    baseURL: new URL('openai/v1/', config.AZURE_OPENAI_ENDPOINT.replace(/\/?$/, '/')).toString(),
  });
  return new GptPlanner(client, config.PLANNER_MODEL);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
