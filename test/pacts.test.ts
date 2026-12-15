import { beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server';
import { DEFAULT_WEEK, pactInput, toPact } from '../src/pact/model';
import { unconfiguredPlanner } from '../src/plan/planner';
import { PlanService } from '../src/plan/service';
import { MemoryStore } from '../src/store/memory';
import type { SweepResult } from '../src/work/runner';
import { silentLogger, testConfig, noCards, noRoutine } from './helpers';

const runner = {
  async submit() {
    return true;
  },
  async sweep(): Promise<SweepResult> {
    const zero = { done: 0, pending: 0, failed: 0 };
    return { inbox: zero, outbox: zero };
  },
};

function member(name: string, phone: string) {
  return {
    name,
    phone,
    timeZone: 'America/New_York',
    morningCard: '06:30',
    charity: { name: 'Food bank', url: 'https://example.org' },
    stake: { amount: 5, currency: 'USD' },
  };
}

function input(overrides: Record<string, unknown> = {}) {
  return { name: 'Morning Crew', members: [member('Sam', '+1 (555) 123-4567'), member('Alex', '15557654321')], week: DEFAULT_WEEK, ...overrides };
}

describe('pact model', () => {
  it('normalizes phones, keeps only day kinds and defaults the training brief', () => {
    const parsed = pactInput.parse(input({ week: { ...DEFAULT_WEEK, mon: { slot: 'workout', label: 'old field' } } }));
    expect(parsed.members[0]?.phone).toBe('15551234567');
    const pact = toPact('morning-crew', parsed);
    expect(pact.week.mon).toEqual({ slot: 'workout' });
    expect(pact.training).toEqual({ minutes: 15, notes: '' });
    expect(pact.members.map((m) => m.id)).toEqual(['sam', 'alex']);
  });

  it('checks the training brief', () => {
    const res = pactInput.safeParse(input({ training: { minutes: 2, notes: 'x'.repeat(1001) } }));
    expect(res.error!.issues.map((i) => i.path.join('.'))).toEqual(expect.arrayContaining(['training.minutes', 'training.notes']));
  });

  it('rejects duplicate phones, a bad time zone and an all-optional week', () => {
    const week = Object.fromEntries(Object.keys(DEFAULT_WEEK).map((d) => [d, { slot: 'optional', label: '' }]));
    const res = pactInput.safeParse(
      input({ members: [member('Sam', '15551234567'), { ...member('Alex', '15551234567'), timeZone: 'Mars/Base' }], week }),
    );
    expect(res.success).toBe(false);
    const paths = res.error!.issues.map((i) => i.path.join('.'));
    expect(paths).toEqual(expect.arrayContaining(['members.1.phone', 'members.1.timeZone', 'week']));
  });

  it('keeps existing member ids and never hands one to a new member', () => {
    const first = toPact('p', pactInput.parse(input()));
    const edit = pactInput.parse(
      input({ members: [member('Sam', '15550000000'), { ...member('Sam B', '15551234567'), id: 'sam' }] }),
    );
    // The new "Sam" comes first but must not take the kept id "sam".
    const ids = toPact('p', edit, first).members.map((m) => m.id);
    expect(ids[1]).toBe('sam');
    expect(ids[0]).not.toBe('sam');
    expect(toPact('p', edit, first).createdAt).toBe(first.createdAt);
  });
});

describe('pact routes', () => {
  let store: MemoryStore;
  let app: ReturnType<typeof buildServer>;
  const key = { 'x-api-key': testConfig.API_KEY };

  beforeEach(() => {
    store = new MemoryStore();
    app = buildServer({ config: testConfig, runner, store, plans: new PlanService(store, unconfiguredPlanner, silentLogger), cards: noCards, routine: noRoutine, logger: silentLogger });
  });

  it('serves the setup page with a strict CSP and no product brand in the title', async () => {
    const res = await app.inject({ method: 'GET', url: '/setup' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.body).toMatch(/<title>[^<]*<\/title>/);
    expect(res.body.match(/<title>([^<]*)<\/title>/)![1]).not.toMatch(/whatsapp/i);
  });

  it('serves the privacy policy without an API key', async () => {
    const res = await app.inject({ method: 'GET', url: '/privacy' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('Privacy policy');
    expect(res.body.match(/<title>([^<]*)<\/title>/)![1]).not.toMatch(/whatsapp/i);
  });

  it('serves the app icons without an API key, and nothing else from the icons folder', async () => {
    const svg = await app.inject({ method: 'GET', url: '/icons/icon.svg' });
    expect(svg.statusCode).toBe(200);
    expect(svg.headers['content-type']).toContain('image/svg+xml');
    const fav = await app.inject({ method: 'GET', url: '/favicon.ico' });
    expect(fav.statusCode).toBe(200);
    expect(fav.headers['content-type']).toContain('image/x-icon');
    expect((await app.inject({ method: 'GET', url: '/icons/apple-touch-icon.png' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/icons/nope.png' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/icons/..%2F..%2Fpackage.json' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/setup' })).body).toContain('/icons/icon.svg');
  });

  it('requires the API key', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/pacts' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/pacts', payload: input(), headers: { 'x-api-key': 'wrong' } })).statusCode).toBe(401);
  });

  it('creates, lists, updates and deletes', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/pacts', payload: input(), headers: key });
    expect(created.statusCode).toBe(201);
    const pact = created.json();
    expect(pact.id).toBe('morning-crew');

    const second = await app.inject({ method: 'POST', url: '/api/pacts', payload: input({ members: [member('A', '15550000001'), member('B', '15550000002')] }), headers: key });
    expect(second.json().id).toBe('morning-crew-2');

    const list = await app.inject({ method: 'GET', url: '/api/pacts', headers: key });
    expect(list.json().pacts).toHaveLength(2);

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/pacts/${pact.id}`,
      payload: { ...input({ name: 'Renamed', members: pact.members }), version: pact.version },
      headers: key,
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().name).toBe('Renamed');
    expect(updated.json().id).toBe('morning-crew');

    // Saving again with the old version is a conflict, not a silent overwrite.
    const stale = await app.inject({
      method: 'PUT',
      url: `/api/pacts/${pact.id}`,
      payload: { ...input({ members: pact.members }), version: pact.version },
      headers: key,
    });
    expect(stale.statusCode).toBe(409);

    expect((await app.inject({ method: 'DELETE', url: `/api/pacts/${pact.id}`, headers: key })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/api/pacts/${pact.id}`, headers: key })).statusCode).toBe(404);
  });

  it('answers 400 with field paths for invalid input', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/pacts', payload: input({ members: [member('Sam', '12')] }), headers: key });
    expect(res.statusCode).toBe(400);
    const paths = res.json().issues.map((i: { path: string }) => i.path);
    expect(paths).toEqual(expect.arrayContaining(['members', 'members.0.phone']));
  });

  it('refuses a phone that is already in another pact', async () => {
    await app.inject({ method: 'POST', url: '/api/pacts', payload: input(), headers: key });
    const res = await app.inject({
      method: 'POST',
      url: '/api/pacts',
      payload: input({ name: 'Other', members: [member('Kim', '15551234567'), member('Lee', '15559999999')] }),
      headers: key,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().issues[0].path).toBe('members.0.phone');
  });

  it('PUT needs a version and a known id', async () => {
    expect((await app.inject({ method: 'PUT', url: '/api/pacts/nope', payload: input(), headers: key })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/pacts/nope', payload: { ...input(), version: '1' }, headers: key })).statusCode).toBe(404);
  });
});
