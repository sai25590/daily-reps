import './telemetry'; // keep first
import { DefaultAzureCredential } from '@azure/identity';
import { buildServer } from './api/server';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { CosmosStore } from './store/cosmos';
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

  const app = buildServer({ config, runner, store, logger });
  await app.listen({ host: '0.0.0.0', port: config.PORT });
  logger.info({ store: config.STORE_DRIVER }, 'started');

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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
