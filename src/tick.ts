// Entry point for the scheduled job (Azure Container Apps Job, every 15 minutes).
// It only wakes the app; all the work happens there. Needs TICK_URL and API_KEY, nothing else,
// so it deliberately doesn't load the app's config.

export async function tick(url: string, apiKey: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'x-api-key': apiKey },
    signal: AbortSignal.timeout(5 * 60_000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`tick failed: HTTP ${res.status} ${body.slice(0, 200)}`);
  return body ? JSON.parse(body) : {};
}

if (require.main === module) {
  const url = process.env.TICK_URL;
  const apiKey = process.env.API_KEY;
  if (!url || !apiKey) {
    console.error('TICK_URL and API_KEY must be set');
    process.exit(1);
  }
  tick(url, apiKey).then(
    (result) => console.log(JSON.stringify({ msg: 'tick done', result })),
    (err) => {
      console.error(JSON.stringify({ msg: 'tick failed', error: (err as Error).message }));
      process.exit(1);
    },
  );
}
