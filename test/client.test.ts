import { describe, expect, it, vi } from 'vitest';
import { PermanentError, RetryableError } from '../src/errors';
import { WhatsAppClient } from '../src/whatsapp/client';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function makeClient(responses: Array<Response | Error>) {
  const fetchImpl = vi.fn(async () => {
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next!;
  });
  const sleep = vi.fn(async () => {});
  const client = new WhatsAppClient({
    graphApiVersion: 'v23.0',
    phoneNumberId: 'PNID',
    accessToken: 'TOKEN',
    maxAttempts: 3,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleep,
  });
  return { client, fetchImpl, sleep };
}

const template = { name: 'hello_world', language: 'en_US' };

describe('WhatsAppClient', () => {
  it('sends text with reply buttons as an interactive message', async () => {
    const { client, fetchImpl } = makeClient([jsonResponse(200, { messages: [{ id: 'wamid.B' }] })]);
    expect(await client.sendButtons('15551234567', 'Pick one', [{ id: 'done:2026-12-10', title: 'Done ✅' }, { id: 'x', title: 'A title longer than twenty' }])).toBe('wamid.B');
    const body = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toEqual({
      messaging_product: 'whatsapp', to: '15551234567', type: 'interactive',
      interactive: {
        type: 'button', body: { text: 'Pick one' },
        action: { buttons: [{ type: 'reply', reply: { id: 'done:2026-12-10', title: 'Done ✅' } }, { type: 'reply', reply: { id: 'x', title: 'A title longer than ' } }] },
      },
    });
  });

  it('sends a template and returns the wamid', async () => {
    const { client, fetchImpl } = makeClient([jsonResponse(200, { messages: [{ id: 'wamid.ABC' }] })]);
    await expect(client.sendTemplate('15551234567', template)).resolves.toBe('wamid.ABC');

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://graph.facebook.com/v23.0/PNID/messages');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer TOKEN');
    expect(JSON.parse(init.body as string)).toEqual({
      messaging_product: 'whatsapp',
      to: '15551234567',
      type: 'template',
      template: { name: 'hello_world', language: { code: 'en_US' } },
    });
  });

  it('retries on 429 / 5xx / network errors, then succeeds', async () => {
    const { client, fetchImpl, sleep } = makeClient([
      jsonResponse(429, { error: { message: 'rate', code: 130429 } }, { 'retry-after': '2' }),
      new TypeError('fetch failed'),
      jsonResponse(200, { messages: [{ id: 'wamid.OK' }] }),
    ]);
    await expect(client.sendTemplate('1', template)).resolves.toBe('wamid.OK');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 2000); // honors Retry-After
  });

  it('throws RetryableError after exhausting attempts', async () => {
    const { client } = makeClient([
      jsonResponse(500, { error: { message: 'boom' } }),
      jsonResponse(503, { error: { message: 'boom' } }),
      jsonResponse(500, { error: { message: 'boom' } }),
    ]);
    await expect(client.sendTemplate('1', template)).rejects.toBeInstanceOf(RetryableError);
  });

  it('throws PermanentError without retrying on client errors', async () => {
    const { client, fetchImpl } = makeClient([
      jsonResponse(400, { error: { message: 'Template name does not exist', code: 132001 } }),
    ]);
    await expect(client.sendTemplate('1', template)).rejects.toBeInstanceOf(PermanentError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
