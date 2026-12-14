import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config';
import { MemoryStore } from '../src/store/memory';
import { TODO_HELP, TodoConversation } from '../src/todo/conversation';
import { WhatsAppClient } from '../src/whatsapp/client';
import { contactId, lineOf } from '../src/whatsapp/lines';
import { extractEvents, type InboundEvent, type OutboundNotification, type WebhookPayload } from '../src/whatsapp/types';
import { createHandlers } from '../src/work/handlers';
import { WorkRunner } from '../src/work/runner';
import { silentLogger, testConfig, textMessagePayload } from './helpers';

const REPS = 'PNID';
const TODO = 'PNID_TODO';
const SAI = '15551234567';

function setup(numbers: { reps: string; todo?: string } = { reps: REPS, todo: TODO }) {
  const store = new MemoryStore();
  const whatsapp = { sendTemplate: vi.fn(async () => 'wamid.t'), sendText: vi.fn(async () => 'wamid.x'), sendButtons: vi.fn(async () => 'wamid.b') };
  const reps = { handle: vi.fn(async () => {}) };
  let todo: TodoConversation | undefined;
  const runner = new WorkRunner(
    store,
    createHandlers({ store, whatsapp, logger: silentLogger, numbers, conversation: () => reps, todoConversation: () => todo! }),
    silentLogger,
  );
  todo = new TodoConversation((id, n) => runner.submit('outbox', id, n), silentLogger);
  return { store, whatsapp, reps, runner };
}

const message = (phoneNumberId: string | undefined, text: string, id = 'm1'): InboundEvent => ({
  kind: 'message',
  messageId: id,
  from: SAI,
  timestamp: '1700000000',
  type: 'text',
  text,
  ...(phoneNumberId ? { phoneNumberId } : {}),
});

describe('lines', () => {
  it('keeps workout contacts under the bare phone number and to-do contacts apart', () => {
    expect(contactId('reps', SAI)).toBe(SAI);
    expect(contactId('todo', SAI)).toBe(`todo:${SAI}`);
  });

  it('treats anything but the to-do number as workouts', () => {
    expect(lineOf({ reps: REPS, todo: TODO }, TODO)).toBe('todo');
    expect(lineOf({ reps: REPS, todo: TODO }, REPS)).toBe('reps');
    expect(lineOf({ reps: REPS, todo: TODO }, undefined)).toBe('reps');
    expect(lineOf({ reps: REPS }, TODO)).toBe('reps');
  });

  it('reads the receiving number from the webhook', () => {
    expect(extractEvents(textMessagePayload(SAI, 'hi') as WebhookPayload)[0]!.event).toMatchObject({ kind: 'message', phoneNumberId: 'PNID' });
  });

  it('routes a message to the to-do conversation, which answers from the to-do number', async () => {
    const { whatsapp, reps, runner } = setup();
    await runner.submit('inbox', 'message:m1', message(TODO, 'hello'));
    await runner.drain();
    expect(reps.handle).not.toHaveBeenCalled();
    expect(whatsapp.sendText).toHaveBeenCalledWith(SAI, TODO_HELP, TODO);
  });

  it('routes a message to the workouts number to the workouts conversation', async () => {
    const { reps, whatsapp, runner } = setup();
    await runner.submit('inbox', 'message:m1', message(REPS, 'done'));
    await runner.drain();
    expect(reps.handle).toHaveBeenCalledOnce();
    expect(whatsapp.sendText).not.toHaveBeenCalled();
  });

  it('keeps STOP and the 24-hour window per number', async () => {
    const { store, whatsapp, runner } = setup();
    await runner.submit('inbox', 'message:m1', message(TODO, 'STOP'));
    await runner.drain();
    expect(await store.isOptedOut(contactId('todo', SAI))).toBe(true);
    expect(await store.isOptedOut(SAI)).toBe(false);
    expect((await store.getContact(contactId('todo', SAI)))?.lastInboundAt).toBeDefined();
    expect(await store.getContact(SAI)).toBeUndefined();

    const todoNote: OutboundNotification = { requestId: 'r1', to: SAI, text: 'your list', line: 'todo' };
    const repsNote: OutboundNotification = { requestId: 'r2', to: SAI, text: 'your workout' };
    await runner.submit('outbox', 'r1', todoNote);
    await runner.submit('outbox', 'r2', repsNote);
    await runner.drain();
    expect(whatsapp.sendText).toHaveBeenCalledOnce();
    expect(whatsapp.sendText).toHaveBeenCalledWith(SAI, 'your workout', REPS);
  });

  it('gives up on a to-do message when no to-do number is set', async () => {
    const { store, whatsapp, runner } = setup({ reps: REPS });
    await runner.submit('outbox', 'r1', { requestId: 'r1', to: SAI, text: 'your list', line: 'todo' });
    await runner.drain();
    expect(whatsapp.sendText).not.toHaveBeenCalled();
    expect(await store.getWork('outbox', 'r1')).toMatchObject({ state: 'failed' });
  });

  it('sends from the given number', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 }));
    const client = new WhatsAppClient({ graphApiVersion: 'v23.0', phoneNumberId: REPS, accessToken: 't', fetchImpl });
    await client.sendText(SAI, 'a');
    await client.sendText(SAI, 'b', TODO);
    const urls = fetchImpl.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(urls).toEqual([`https://graph.facebook.com/v23.0/${REPS}/messages`, `https://graph.facebook.com/v23.0/${TODO}/messages`]);
  });

  it('turns the to-do line off when its number is empty', () => {
    const base = { ...testConfig, WHATSAPP_PHONE_NUMBER_ID: REPS, WHATSAPP_ACCESS_TOKEN: 't' };
    expect(loadConfig({ ...base, WHATSAPP_TODO_PHONE_NUMBER_ID: ' ' }).WHATSAPP_TODO_PHONE_NUMBER_ID).toBeUndefined();
    expect(loadConfig({ ...base, WHATSAPP_TODO_PHONE_NUMBER_ID: TODO }).WHATSAPP_TODO_PHONE_NUMBER_ID).toBe(TODO);
  });
});
