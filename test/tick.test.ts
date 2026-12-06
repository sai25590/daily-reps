import { describe, expect, it, vi } from 'vitest';
import { tick } from '../src/tick';

describe('tick', () => {
  it('posts to the app with the API key and returns the counts', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ outbox: { done: 2 } }), { status: 200 }));
    await expect(tick('https://app.example/internal/tick', 'key-123', fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      outbox: { done: 2 },
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://app.example/internal/tick');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('key-123');
  });

  it('fails on a non-2xx answer, so the job run shows as failed', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401 }));
    await expect(tick('https://app.example/internal/tick', 'wrong', fetchImpl as unknown as typeof fetch)).rejects.toThrow(/401/);
  });
});
