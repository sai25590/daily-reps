import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';

const base = {
  WHATSAPP_PHONE_NUMBER_ID: '1',
  WHATSAPP_ACCESS_TOKEN: 't',
  WHATSAPP_APP_SECRET: 's',
  WHATSAPP_VERIFY_TOKEN: 'v',
  API_KEY: '0123456789abcdef',
};

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({ PORT: 8080, STORE_DRIVER: 'memory', GRAPH_API_VERSION: 'v23.0' });
  });

  it('requires the Cosmos endpoint for the Cosmos store', () => {
    expect(() => loadConfig({ ...base, STORE_DRIVER: 'cosmos' })).toThrow(/COSMOS_ENDPOINT/);
  });

  it('ignores settings left over from the Service Bus version', () => {
    expect(() => loadConfig({ ...base, ROLE: 'worker', QUEUE_DRIVER: 'servicebus' })).not.toThrow();
  });
});
