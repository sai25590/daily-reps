import { beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server';
import { createLogger } from '../src/logger';
import { unconfiguredPlanner } from '../src/plan/planner';
import { PlanService } from '../src/plan/service';
import { MemoryStore } from '../src/store/memory';
import type { Box } from '../src/store/types';
import type { SweepResult } from '../src/work/runner';
import { sign, silentLogger, statusPayload, testConfig, textMessagePayload, noCards, noRoutine } from './helpers';

class RecordingRunner {
  sent: Array<{ box: Box; id: string; body: unknown }> = [];
  sweeps = 0;
  fail = false;
  async submit(box: Box, id: string, body: unknown) {
    if (this.fail) throw new Error('cosmos unavailable');
    const dup = this.sent.some((s) => s.box === box && s.id === id);
    if (!dup) this.sent.push({ box, id, body });
    return !dup;
  }
  async sweep(): Promise<SweepResult> {
    this.sweeps++;
    const zero = { done: 0, pending: 0, failed: 0 };
    return { inbox: zero, outbox: { ...zero, done: 1 } };
  }
}

describe('API', () => {
  let queue: RecordingRunner;
  let app: ReturnType<typeof buildServer>;

  beforeEach(() => {
    queue = new RecordingRunner();
    app = buildServer({ config: testConfig, runner: queue, store: new MemoryStore(), plans: new PlanService(new MemoryStore(), unconfiguredPlanner, silentLogger), cards: noCards, routine: noRoutine, logger: silentLogger });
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

    it('never writes the verify token to the logs, even on a mistyped path', async () => {
      const lines: string[] = [];
      const logger = createLogger('debug', { write: (s: string) => void lines.push(s) });
      const logged = buildServer({ config: testConfig, runner: queue, store: new MemoryStore(), plans: new PlanService(new MemoryStore(), unconfiguredPlanner, silentLogger), cards: noCards, routine: noRoutine, logger });
      const token = testConfig.WHATSAPP_VERIFY_TOKEN;
      const qs = `hub.mode=subscribe&hub.challenge=1&hub.verify_token=${token}&hub_verify_token=${token}`;

      expect((await logged.inject({ method: 'GET', url: `/webhooks/whatsapp?${qs}` })).statusCode).toBe(200);
      expect((await logged.inject({ method: 'GET', url: `/webhooks/whatsap?${qs}` })).statusCode).toBe(404);

      const out = lines.join('');
      expect(out).toContain('incoming request');
      expect(out).toContain('[redacted]');
      expect(out).not.toContain(token);
    });
  });

  describe('webhook delivery', () => {
    it('rejects an invalid signature and saves nothing', async () => {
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

    it('saves status events to the inbox with a dedupe id', async () => {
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
          box: 'inbox',
          id: 'status:wamid.1:delivered',
          body: expect.objectContaining({ kind: 'status', wamid: 'wamid.1', status: 'delivered' }),
        },
      ]);
    });

    it('saves inbound messages to the inbox', async () => {
      const body = JSON.stringify(textMessagePayload('15551234567', 'STOP'));
      await app.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
        payload: body,
      });
      expect(queue.sent[0]?.body).toMatchObject({ kind: 'message', from: '15551234567', text: 'STOP' });
    });

    it('answers 500 when the inbox cannot be written, so Meta retries', async () => {
      queue.fail = true;
      const body = JSON.stringify(statusPayload('wamid.1', 'delivered'));
      const res = await app.inject({
        method: 'POST',
        url: '/webhooks/whatsapp',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
        payload: body,
      });
      expect(res.statusCode).toBe(500);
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

    it('puts a normalized notification in the outbox, honoring Idempotency-Key', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/notifications',
        headers: { 'x-api-key': testConfig.API_KEY, 'idempotency-key': 'order-42' },
        payload: valid,
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ requestId: 'order-42' });
      expect(queue.sent[0]).toEqual({
        box: 'outbox',
        id: 'order-42',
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

  describe('POST /internal/tick', () => {
    it('requires the API key', async () => {
      const res = await app.inject({ method: 'POST', url: '/internal/tick' });
      expect(res.statusCode).toBe(401);
      expect(queue.sweeps).toBe(0);
    });

    it('runs a sweep and returns the counts', async () => {
      const res = await app.inject({ method: 'POST', url: '/internal/tick', headers: { 'x-api-key': testConfig.API_KEY } });
      expect(res.statusCode).toBe(200);
      expect(queue.sweeps).toBe(1);
      expect(res.json()).toMatchObject({ outbox: { done: 1 } });
    });
  });
});
