import { beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server';
import type { Queue, QueueName } from '../src/queue/types';
import { sign, silentLogger, statusPayload, testConfig, textMessagePayload } from './helpers';

class RecordingQueue implements Queue {
  sent: Array<{ queue: QueueName; body: unknown; messageId?: string }> = [];
  async send<T>(queue: QueueName, body: T, opts?: { messageId?: string }) {
    this.sent.push({ queue, body, messageId: opts?.messageId });
  }
  subscribe() {}
  async close() {}
}

describe('API', () => {
  let queue: RecordingQueue;
  let app: ReturnType<typeof buildServer>;

  beforeEach(() => {
    queue = new RecordingQueue();
    app = buildServer({ config: testConfig, queue, logger: silentLogger });
  });

  it('GET /healthz', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
  });

  describe('webhook verification handshake', () => {
    it('echoes the challenge for the right token', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/webhooks/whatsapp',
        query: { 'hub.mode': 'subscribe', 'hub.verify_token': testConfig.WHATSAPP_VERIFY_TOKEN, 'hub.challenge': '12345' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe('12345');
    });

    it('rejects a wrong token', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/webhooks/whatsapp',
        query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '12345' },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  describe('webhook delivery', () => {
    it('rejects an invalid signature and enqueues nothing', async () => {
      const body = JSON.stringify(statusPayload('wamid.1', 'delivered'));
      const res = await app.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body, 'wrong') },
        payload: body,
      });
      expect(res.statusCode).toBe(401);
      expect(queue.sent).toHaveLength(0);
    });

    it('enqueues status events with a dedupe id', async () => {
      const body = JSON.stringify(statusPayload('wamid.1', 'delivered'));
      const res = await app.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
        payload: body,
      });
      expect(res.statusCode).toBe(200);
      expect(queue.sent).toEqual([
        {
          queue: 'inbound',
          messageId: 'status:wamid.1:delivered',
          body: expect.objectContaining({ kind: 'status', wamid: 'wamid.1', status: 'delivered' }),
        },
      ]);
    });

    it('enqueues inbound messages', async () => {
      const body = JSON.stringify(textMessagePayload('15551234567', 'STOP'));
      await app.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
        payload: body,
      });
      expect(queue.sent[0]?.body).toMatchObject({ kind: 'message', from: '15551234567', text: 'STOP' });
    });
  });

  describe('POST /api/notifications', () => {
    const valid = { to: '+1 (555) 123-4567', template: { name: 'hello_world', bodyParams: ['Sai'] } };

    it('requires the API key', async () => {
      const res = await app.inject({ method: 'POST', url: '/api/notifications', payload: valid });
      expect(res.statusCode).toBe(401);
    });

    it('validates the body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/notifications',
        headers: { 'x-api-key': testConfig.API_KEY },
        payload: { to: 'abc', template: {} },
      });
      expect(res.statusCode).toBe(400);
    });

    it('queues a normalized notification, honoring Idempotency-Key', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/notifications',
        headers: { 'x-api-key': testConfig.API_KEY, 'idempotency-key': 'order-42' },
        payload: valid,
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ requestId: 'order-42' });
      expect(queue.sent[0]).toEqual({
        queue: 'outbound',
        messageId: 'order-42',
        body: {
          requestId: 'order-42',
          to: '15551234567',
          template: {
            name: 'hello_world',
            language: 'en_US',
            components: [{ type: 'body', parameters: [{ type: 'text', text: 'Sai' }] }],
          },
        },
      });
    });
  });
});
