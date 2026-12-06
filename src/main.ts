import './telemetry'; // keep first
import { betaRefusalFallbackMiddleware } from '@anthropic-ai/sdk';
import { AnthropicFoundry } from '@anthropic-ai/foundry-sdk';
import { DefaultAzureCredential, getBearerTokenProvider } from '@azure/identity';
import { buildServer } from './api/server';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { CosmosStore } from './store/cosmos';
import { ClaudePlanner, unconfiguredPlanner, type Planner } from './plan/planner';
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

  const app = buildServer({ config, runner, store, plans, logger });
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
  if (!config.ANTHROPIC_FOUNDRY_RESOURCE) return unconfiguredPlanner;
  const client = new AnthropicFoundry({
    resource: config.ANTHROPIC_FOUNDRY_RESOURCE,
    ...(config.ANTHROPIC_FOUNDRY_API_KEY
      ? { apiKey: config.ANTHROPIC_FOUNDRY_API_KEY }
      : { azureADTokenProvider: getBearerTokenProvider(new DefaultAzureCredential(), 'https://ai.azure.com/.default') }),
    // Foundry has no server-side fallback; this retries a declined request on a second deployment, if there is one.
    ...(config.CLAUDE_FALLBACK_MODEL ? { middleware: [betaRefusalFallbackMiddleware([{ model: config.CLAUDE_FALLBACK_MODEL }])] } : {}),
  });
  return new ClaudePlanner(client, config.CLAUDE_MODEL);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
