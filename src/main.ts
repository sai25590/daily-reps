import './telemetry'; // keep first
import { DefaultAzureCredential } from '@azure/identity';
import { buildServer } from './api/server';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { MemoryQueue } from './queue/memory';
import { ServiceBusQueue } from './queue/servicebus';
import type { Queue } from './queue/types';
import { CosmosStore } from './store/cosmos';
import { MemoryStore } from './store/memory';
import type { Store } from './store/types';
import { WhatsAppClient } from './whatsapp/client';
import { startWorker } from './worker';

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  // Uses AZURE_CLIENT_ID (user-assigned managed identity) in Azure, `az login` locally.
  const credential = new DefaultAzureCredential();

  const queue: Queue =
    config.QUEUE_DRIVER === 'servicebus'
      ? new ServiceBusQueue(config.SERVICEBUS_NAMESPACE!, credential, { outbound: config.OUTBOUND_QUEUE, inbound: config.INBOUND_QUEUE }, logger)
      : new MemoryQueue(logger);

  const store: Store =
    config.STORE_DRIVER === 'cosmos' ? new CosmosStore(config.COSMOS_ENDPOINT!, config.COSMOS_DATABASE, credential) : new MemoryStore();

  const closers: Array<() => Promise<unknown>> = [];

  if (config.ROLE === 'worker' || config.ROLE === 'all') {
    const whatsapp = new WhatsAppClient({
      graphApiVersion: config.GRAPH_API_VERSION,
      phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID,
      accessToken: config.WHATSAPP_ACCESS_TOKEN,
    });
    startWorker({ queue, store, whatsapp, logger });
  }

  if (config.ROLE === 'api' || config.ROLE === 'all') {
    const app = buildServer({ config, queue, logger });
    await app.listen({ host: '0.0.0.0', port: config.PORT });
    closers.push(() => app.close());
  }
  closers.push(() => queue.close());

  logger.info({ role: config.ROLE, queue: config.QUEUE_DRIVER, store: config.STORE_DRIVER }, 'started');

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    for (const close of closers) await close().catch((err) => logger.error({ err }, 'error during shutdown'));
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
