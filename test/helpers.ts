import { createHmac } from 'node:crypto';
import pino from 'pino';

export const silentLogger = pino({ level: 'silent' });

export const testConfig = {
  WHATSAPP_APP_SECRET: 'test-app-secret',
  WHATSAPP_VERIFY_TOKEN: 'test-verify-token',
  API_KEY: 'test-api-key-0123456789',
};

export function sign(body: string, secret = testConfig.WHATSAPP_APP_SECRET) {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

export function statusPayload(wamid: string, status: string, timestamp = '1700000000') {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_ID',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: 'PNID' },
              statuses: [{ id: wamid, status, timestamp, recipient_id: '15551234567' }],
            },
          },
        ],
      },
    ],
  };
}

export function textMessagePayload(from: string, body: string, id = 'wamid.IN1') {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_ID',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: 'PNID' },
              contacts: [{ wa_id: from, profile: { name: 'Test' } }],
              messages: [{ id, from, timestamp: '1700000000', type: 'text', text: { body } }],
            },
          },
        ],
      },
    ],
  };
}

/** For tests that build the server but don't exercise the daily routine. */
export const noRoutine = {
  async run() {
    return { reminders: 0, misses: 0, summaries: 0 };
  },
};

/** For tests that build the server but don't exercise morning cards. */
export const noCards = {
  async sendDue() {
    return { queued: 0, waiting: 0 };
  },
  async sendTest() {
    return { status: 'no_member' as const };
  },
};
