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

  it('reads GOALS_TEMPLATES as none, all, or a list of the approved ones', () => {
    expect(loadConfig(base).GOALS_TEMPLATES).toEqual([]);
    expect(loadConfig({ ...base, GOALS_TEMPLATES: 'false' }).GOALS_TEMPLATES).toEqual([]);
    expect(loadConfig({ ...base, GOALS_TEMPLATES: 'true' }).GOALS_TEMPLATES).toEqual(['focus', 'checkin', 'summary']);
    expect(loadConfig({ ...base, GOALS_TEMPLATES: ' Focus, checkin ' }).GOALS_TEMPLATES).toEqual(['focus', 'checkin']);
    expect(() => loadConfig({ ...base, GOALS_TEMPLATES: 'focus,sumary' })).toThrow(/sumary/);
  });

  it('ignores settings left over from the Service Bus version', () => {
    expect(() => loadConfig({ ...base, ROLE: 'worker', QUEUE_DRIVER: 'servicebus' })).not.toThrow();
  });
});
