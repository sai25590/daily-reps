import { describe, expect, it, vi } from 'vitest';
import { PermanentError, RetryableError } from '../src/errors';
import { MemoryStore } from '../src/store/memory';
import { createHandlers } from '../src/work/handlers';
import { WorkRunner } from '../src/work/runner';
import type { InboundEvent, OutboundNotification } from '../src/whatsapp/types';
import { silentLogger } from './helpers';

function setup(sendTemplate: () => Promise<string> = async () => 'wamid.1') {
  let clock = new Date('2026-12-07T06:30:00Z');
  const now = () => clock;
  const store = new MemoryStore(now);
  const whatsapp = { sendTemplate: vi.fn(sendTemplate), sendText: vi.fn(async () => 'wamid.t'), sendButtons: vi.fn(async () => 'wamid.b') };
  const runner = new WorkRunner(store, createHandlers({ store, whatsapp, logger: silentLogger }), silentLogger, {
    now,
    maxAttempts: 3,
    staleAfterMs: 5 * 60_000,
  });
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  return { store, whatsapp, runner, advance };
}

const notification: OutboundNotification = {
  requestId: 'r1',
  to: '15551234567',
  template: { name: 'hello_world', language: 'en_US' },
};

const stop: InboundEvent = { kind: 'message', messageId: 'm1', from: '15551234567', timestamp: '1700000000', type: 'text', text: 'Stop' };

describe('work runner', () => {
  it('sends an outbox item straight away and records it', async () => {
    const { store, whatsapp, runner } = setup();
    expect(await runner.submit('outbox', 'r1', notification)).toBe(true);
    await runner.drain();
    expect(whatsapp.sendTemplate).toHaveBeenCalledWith('15551234567', notification.template, undefined);
    expect(await store.getMessage('wamid.1')).toMatchObject({ to: '15551234567', requestId: 'r1' });
    expect(await store.getWork('outbox', 'r1')).toMatchObject({ state: 'done', attempts: 1 });
  });

  it('never sends the same id twice', async () => {
    const { whatsapp, runner } = setup();
    await runner.submit('outbox', 'r1', notification);
    expect(await runner.submit('outbox', 'r1', notification)).toBe(false);
    await runner.drain();
    await runner.sweep();
    expect(whatsapp.sendTemplate).toHaveBeenCalledTimes(1);
  });

  it('leaves a failed send pending, and the sweep retries it once it is stale', async () => {
    const { store, whatsapp, runner, advance } = setup();
    whatsapp.sendTemplate.mockRejectedValueOnce(new RetryableError('Graph API 503'));
    await runner.submit('outbox', 'r1', notification);
    await runner.drain();
    expect(await store.getWork('outbox', 'r1')).toMatchObject({ state: 'pending', attempts: 1, lastError: 'Graph API 503' });

    // Too recent: a sweep right now leaves it alone.
    expect((await runner.sweep()).outbox).toEqual({ done: 0, pending: 0, failed: 0 });

    advance(15);
    expect((await runner.sweep()).outbox).toEqual({ done: 1, pending: 0, failed: 0 });
    expect(whatsapp.sendTemplate).toHaveBeenCalledTimes(2);
    expect(await store.getWork('outbox', 'r1')).toMatchObject({ state: 'done', attempts: 2 });
    expect((await store.getWork('outbox', 'r1'))?.lastError).toBeUndefined();
  });

  it('marks an item failed after the last attempt', async () => {
    const { store, runner, advance } = setup(async () => {
      throw new RetryableError('Graph API 503');
    });
    await runner.submit('outbox', 'r1', notification);
    await runner.drain();
    advance(15);
    await runner.sweep();
    advance(15);
    expect((await runner.sweep()).outbox).toEqual({ done: 0, pending: 0, failed: 1 });
    expect(await store.getWork('outbox', 'r1')).toMatchObject({ state: 'failed', attempts: 3 });
    advance(15);
    expect((await runner.sweep()).outbox).toEqual({ done: 0, pending: 0, failed: 0 });
  });

  it('gives up straight away on a permanent error', async () => {
    const { store, whatsapp, runner, advance } = setup(async () => {
      throw new PermanentError('(#131030) Recipient phone number not in allowed list');
    });
    await runner.submit('outbox', 'r1', notification);
    await runner.drain();
    expect(await store.getWork('outbox', 'r1')).toMatchObject({ state: 'failed', attempts: 1 });
    advance(15);
    await runner.sweep();
    expect(whatsapp.sendTemplate).toHaveBeenCalledTimes(1);
  });

  it('finishes an inbox item that a restart cut off', async () => {
    const { store, runner, advance } = setup();
    // Saved, but the process died before handling it: no submit(), so nothing ran.
    await store.addWork('inbox', 'message:m1', stop);
    advance(15);
    expect((await runner.sweep()).inbox).toEqual({ done: 1, pending: 0, failed: 0 });
    expect(await store.isOptedOut('15551234567')).toBe(true);
  });

  it('leaves an attempt in progress alone until it is stale', async () => {
    const { store, whatsapp, runner, advance } = setup();
    await store.addWork('outbox', 'r1', notification);
    await store.claimWork('outbox', 'r1', new Date(0).toISOString()); // another copy started sending
    expect(await runner.run('outbox', 'r1')).toBe('skipped');
    expect(whatsapp.sendTemplate).not.toHaveBeenCalled();

    advance(15); // that copy died without finishing
    expect(await runner.run('outbox', 'r1')).toBe('done');
    expect(await store.getWork('outbox', 'r1')).toMatchObject({ state: 'done', attempts: 2 });
  });
});

describe('handlers', () => {
  it('honors STOP / START opt-out', async () => {
    const { store, whatsapp, runner } = setup();
    await runner.submit('inbox', 'message:m1', stop);
    await runner.drain();
    expect(await store.isOptedOut('15551234567')).toBe(true);

    await runner.submit('outbox', 'r1', notification);
    await runner.drain();
    expect(whatsapp.sendTemplate).not.toHaveBeenCalled();

    await runner.submit('inbox', 'message:m2', { ...stop, messageId: 'm2', text: 'START' });
    await runner.drain();
    expect(await store.isOptedOut('15551234567')).toBe(false);
  });

  it('keeps the furthest status even when webhooks arrive out of order', async () => {
    const { store, runner } = setup();
    const status = (s: 'sent' | 'delivered' | 'read'): InboundEvent => ({
      kind: 'status', wamid: 'wamid.X', status: s, timestamp: '1700000000', recipientId: '1',
    });
    await runner.submit('inbox', 'status:wamid.X:read', status('read'));
    await runner.submit('inbox', 'status:wamid.X:sent', status('sent'));
    await runner.submit('inbox', 'status:wamid.X:delivered', status('delivered'));
    await runner.submit('inbox', 'status:wamid.X:delivered', status('delivered'));
    await runner.drain();
    const rec = await store.getMessage('wamid.X');
    expect(rec?.status).toBe('read');
    expect(Object.keys(rec!.statuses).sort()).toEqual(['delivered', 'read', 'sent']);
  });
});
