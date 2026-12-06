import { describe, expect, it, vi } from 'vitest';
import { MemoryQueue } from '../src/queue/memory';
import { MemoryStore } from '../src/store/memory';
import { startWorker } from '../src/worker';
import type { InboundEvent, OutboundNotification } from '../src/whatsapp/types';
import { silentLogger } from './helpers';

function setup() {
  const queue = new MemoryQueue(silentLogger);
  const store = new MemoryStore();
  const whatsapp = { sendTemplate: vi.fn(async () => 'wamid.1') };
  startWorker({ queue, store, whatsapp, logger: silentLogger });
  return { queue, store, whatsapp };
}

const notification: OutboundNotification = {
  requestId: 'r1',
  to: '15551234567',
  template: { name: 'hello_world', language: 'en_US' },
};

describe('worker', () => {
  it('sends outbound notifications and records them', async () => {
    const { queue, store, whatsapp } = setup();
    await queue.send('outbound', notification, { messageId: 'r1' });
    await queue.drain();
    expect(whatsapp.sendTemplate).toHaveBeenCalledWith('15551234567', notification.template);
    expect(await store.getMessage('wamid.1')).toMatchObject({ to: '15551234567', requestId: 'r1' });
  });

  it('dedupes outbound by message id', async () => {
    const { queue, whatsapp } = setup();
    await queue.send('outbound', notification, { messageId: 'r1' });
    await queue.send('outbound', notification, { messageId: 'r1' });
    await queue.drain();
    expect(whatsapp.sendTemplate).toHaveBeenCalledTimes(1);
  });

  it('honors STOP / START opt-out', async () => {
    const { queue, store, whatsapp } = setup();
    const stop: InboundEvent = { kind: 'message', messageId: 'm1', from: '15551234567', timestamp: '1700000000', type: 'text', text: 'Stop' };
    await queue.send('inbound', stop);
    await queue.drain();
    expect(await store.isOptedOut('15551234567')).toBe(true);

    await queue.send('outbound', notification);
    await queue.drain();
    expect(whatsapp.sendTemplate).not.toHaveBeenCalled();

    await queue.send('inbound', { ...stop, messageId: 'm2', text: 'START' });
    await queue.drain();
    expect(await store.isOptedOut('15551234567')).toBe(false);
  });

  it('keeps the furthest status even when webhooks arrive out of order', async () => {
    const { queue, store } = setup();
    const status = (s: 'sent' | 'delivered' | 'read'): InboundEvent => ({
      kind: 'status', wamid: 'wamid.X', status: s, timestamp: '1700000000', recipientId: '1',
    });
    await queue.send('inbound', status('read'));
    await queue.send('inbound', status('sent'));
    await queue.send('inbound', status('delivered'));
    await queue.send('inbound', status('delivered'));
    await queue.drain();
    const rec = await store.getMessage('wamid.X');
    expect(rec?.status).toBe('read');
    expect(Object.keys(rec!.statuses).sort()).toEqual(['delivered', 'read', 'sent']);
  });
});
