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
    expect(c).toMatchObject({ ROLE: 'all', PORT: 8080, QUEUE_DRIVER: 'memory', GRAPH_API_VERSION: 'v23.0' });
  });

  it('requires Azure settings for Azure drivers', () => {
    expect(() => loadConfig({ ...base, ROLE: 'api', QUEUE_DRIVER: 'servicebus' })).toThrow(/SERVICEBUS_NAMESPACE/);
    expect(() => loadConfig({ ...base, STORE_DRIVER: 'cosmos' })).toThrow(/COSMOS_ENDPOINT/);
  });

  it('rejects split roles with the in-memory queue', () => {
    expect(() => loadConfig({ ...base, ROLE: 'worker' })).toThrow(/ROLE/);
  });
});
