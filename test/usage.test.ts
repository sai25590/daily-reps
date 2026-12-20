import { describe, expect, it, vi } from 'vitest';
import { buildServer } from '../src/api/server';
import { GptCoach } from '../src/chat/coach';
import { GptGoalPlanner } from '../src/goals/planner';
import { DEFAULT_WEEK, type Pact } from '../src/pact/model';
import { GptPlanner } from '../src/plan/planner';
import { PlanService } from '../src/plan/service';
import { unconfiguredPlanner } from '../src/plan/planner';
import { MemoryStore } from '../src/store/memory';
import { StoreUsageMeter, tallyOf } from '../src/usage/meter';
import { addUsage, costOf, emptyTally, emptyUsageMonth, priceFor, type Tally } from '../src/usage/model';
import { fmtTokens, usageReport, usageText } from '../src/usage/report';
import { isUsageCommand } from '../src/chat/conversation';
import { GptRouter } from '../src/chat/router';
import { noCards, noRoutine, silentLogger, testConfig } from './helpers';

const AT = new Date('2026-12-16T10:00:00Z');

function pact(overrides: Partial<Pact> = {}): Pact {
  const member = (id: string, name: string, phone: string) => ({
    id, name, phone, timeZone: 'Asia/Kolkata', morningCard: '06:00',
    charity: { name: 'Food bank' }, stake: { amount: 500, currency: 'INR' as const },
  });
  return {
    id: 'crew', name: 'Crew', members: [member('a', 'Sai', '15550000001'), member('b', 'Hari', '15550000002')],
    week: DEFAULT_WEEK, training: { minutes: 20, notes: '' },
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', ...overrides,
  };
}

/** A Responses API reply with usage, as Azure returns it. */
const response = (over: object = {}) => ({
  status: 'completed',
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }],
  output_text: 'Keep going!',
  output_parsed: { status: 'ask', questions: 'Which days?', goals: [], days: [], summary: '' },
  usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 300, output_tokens_details: { reasoning_tokens: 200 }, total_tokens: 1300 },
  ...over,
});
const tally = (t: Partial<Tally>): Tally => ({ ...emptyTally(), calls: 1, ...t });

describe('model usage', () => {
  it('reads the tokens from a response, and counts an incomplete or refused one as failed', () => {
    expect(tallyOf(response() as never)).toEqual({ calls: 1, failed: 0, input: 1000, cached: 400, output: 300, reasoning: 200 });
    expect(tallyOf(response({ status: 'incomplete' }) as never).failed).toBe(1);
    expect(tallyOf(response({ output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }) as never).failed).toBe(1);
    expect(tallyOf({ status: 'completed', output: [] } as never)).toEqual({ ...emptyTally(), calls: 1 });
  });

  it('prices tokens: cached input is cheaper and reasoning is already part of output', () => {
    const p = priceFor('gpt-5.5', '2026-12')!;
    expect(p).toMatchObject({ input: 5.5, cached: 0.55, output: 33 });
    // 600 × 5.50 + 400 × 0.55 + 300 × 33 per million
    expect(costOf(tally({ input: 1000, cached: 400, output: 300, reasoning: 200 }), p)).toBeCloseTo(0.01342, 8);
    expect(priceFor('gpt-5.5', '2025-12')).toBeUndefined();
    expect(priceFor('other', '2026-12')).toBeUndefined();
  });

  it('picks the price in effect on the first day of the month', () => {
    const prices = { m: [{ since: '2026-01-01', input: 1, cached: 0, output: 1 }, { since: '2026-06-01', input: 2, cached: 0, output: 2 }] };
    expect(priceFor('m', '2026-05', prices)!.input).toBe(1);
    expect(priceFor('m', '2026-06', prices)!.input).toBe(2);
  });

  it('adds calls by member, feature, model and UTC day, and keeps the pact plan apart', () => {
    let m = emptyUsageMonth('crew', '2026-12');
    m = addUsage(m, { owner: { pactId: 'crew', memberId: 'a' }, feature: 'coach', model: 'gpt-5.5', at: '2026-12-16T10:00:00Z', tally: tally({ input: 10, output: 5 }) });
    m = addUsage(m, { owner: { pactId: 'crew', memberId: 'a' }, feature: 'coach', model: 'gpt-5.5', at: '2026-12-16T23:00:00Z', tally: tally({ input: 1, failed: 1 }) });
    m = addUsage(m, { owner: { pactId: 'crew', memberId: 'a' }, feature: 'goal-intake', model: 'gpt-5.5', at: '2026-12-17T01:00:00Z', tally: tally({ input: 2 }) });
    m = addUsage(m, { owner: { pactId: 'crew' }, feature: 'week-plan', model: 'gpt-5.5', at: '2026-12-17T01:00:00Z', tally: tally({ output: 9 }) });
    expect(m.members.a!.features.coach!['gpt-5.5']).toEqual({ calls: 2, failed: 1, input: 11, cached: 0, output: 5, reasoning: 0 });
    expect(m.members.a!.days).toEqual({ '2026-12-16': expect.objectContaining({ calls: 2, input: 11 }), '2026-12-17': expect.objectContaining({ calls: 1, input: 2 }) });
    expect(m.pact.features['week-plan']!['gpt-5.5']!.output).toBe(9);
    expect(m.members.b).toBeUndefined();
  });

  it('records into the store by UTC month, and only logs a call with no owner', async () => {
    const store = new MemoryStore();
    const meter = new StoreUsageMeter(store, silentLogger, () => AT);
    await meter.record({ feature: 'coach', model: 'gpt-5.5', owner: { pactId: 'crew', memberId: 'a' }, tally: tally({ input: 5 }) });
    await meter.record({ feature: 'coach', model: 'gpt-5.5', tally: tally({ input: 7 }) });
    expect((await store.getUsage('crew', '2026-12'))!.members.a!.features.coach!['gpt-5.5']!.input).toBe(5);
    expect(store.usage.size).toBe(1);
  });

  it('never lets a store error lose the reply', async () => {
    const meter = new StoreUsageMeter({ addUsage: async () => { throw new Error('cosmos down'); } }, silentLogger, () => AT);
    await expect(meter.record({ feature: 'coach', model: 'm', owner: { pactId: 'crew' }, tally: tally({}) })).resolves.toBeUndefined();
  });
});

describe('the AI router', () => {
  it('returns the route, keeps only known partner ids, and is metered as "router"', async () => {
    const parse = vi.fn(async (_p: unknown) => ({
      status: 'completed', output: [], usage: { input_tokens: 700, output_tokens: 40 },
      output_parsed: { route: 'cheer', sure: true, checkin: { action: '', day: 'today' }, score: '', cheer: { to: ['b', 'zz'], message: ' great job ' } },
    }));
    const record = vi.fn(async () => {});
    const router = new GptRouter({ responses: { parse } } as never, 'gpt-5.5', { record });
    const r = await router.route({
      name: 'Sai', now: 'Saturday 2026-12-19, 11:07', inPact: true, partners: [{ id: 'b', name: 'Hari' }], today: 'Saturday, a challenge day: done ✓',
      goals: ['Zscaler prep'], quoted: '', history: [], message: 'Cheers to hari', owner: { pactId: 'crew', memberId: 'a' },
    });
    expect(r).toEqual({ route: 'cheer', sure: true, cheer: { to: ['b'], message: 'great job' } });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ feature: 'router', model: 'gpt-5.5', owner: { pactId: 'crew', memberId: 'a' } }));
    const params = parse.mock.calls[0]![0] as { input: { content: string }[] };
    expect(params.input.at(-1)!.content).toContain('Partners (id: name): b: Hari.');
    expect(params.input.at(-1)!.content).toContain('The message:\nCheers to hari');
  });

  it('drops check-in details the route doesn\'t use', async () => {
    const parse = vi.fn(async () => ({
      status: 'completed', output: [],
      output_parsed: { route: 'checkin', sure: true, checkin: { action: 'excuse', day: 'yesterday' }, score: '142', cheer: { to: [], message: '' } },
    }));
    const r = await new GptRouter({ responses: { parse } } as never, 'm').route({ name: 'Sai', now: '', inPact: true, partners: [], today: '', goals: [], quoted: '', history: [], message: 'sick yesterday, excuse it' });
    expect(r).toEqual({ route: 'checkin', sure: true, checkin: { action: 'excuse', day: 'yesterday' } });
  });
});

describe('model calls are metered', () => {
  const setup = () => {
    const store = new MemoryStore();
    return { store, meter: new StoreUsageMeter(store, silentLogger, () => AT) };
  };

  it('charges a coach answer to the member', async () => {
    const { store, meter } = setup();
    const create = vi.fn(async () => response());
    await new GptCoach({ responses: { create } } as never, 'gpt-5.5', meter).answer({ question: 'hi', facts: '', owner: { pactId: 'crew', memberId: 'a' } });
    expect((await store.getUsage('crew', '2026-12'))!.members.a!.features.coach!['gpt-5.5']).toEqual({ calls: 1, failed: 0, input: 1000, cached: 400, output: 300, reasoning: 200 });
  });

  it('counts an incomplete answer before throwing, and an errored call with no tokens', async () => {
    const { store, meter } = setup();
    const owner = { pactId: 'crew', memberId: 'a' };
    const cut = vi.fn(async () => response({ status: 'incomplete', output_text: '' }));
    await expect(new GptCoach({ responses: { create: cut } } as never, 'gpt-5.5', meter).answer({ question: 'hi', facts: '', owner })).rejects.toThrow();
    const boom = vi.fn(async () => { throw new Error('429'); });
    await expect(new GptCoach({ responses: { create: boom } } as never, 'gpt-5.5', meter).answer({ question: 'hi', facts: '', owner })).rejects.toThrow('429');
    expect((await store.getUsage('crew', '2026-12'))!.members.a!.features.coach!['gpt-5.5']).toEqual({ calls: 2, failed: 2, input: 1000, cached: 400, output: 300, reasoning: 200 });
  });

  it('charges goal planning and goal logging to the member, and the week plan to the pact', async () => {
    const { store, meter } = setup();
    const owner = { pactId: 'crew', memberId: 'b' };
    const goals = new GptGoalPlanner({ responses: { parse: vi.fn(async () => response()) } } as never, 'gpt-5.5', meter);
    await goals.plan({ name: 'Hari', now: '', weekStart: '2026-12-14', from: '2026-12-16', workouts: '', lastWeek: '', turns: [], owner });
    await goals.intake({ name: 'Hari', now: '', today: '2026-12-16', weekStart: '2026-12-14', goals: '', plan: '', current: { goals: [], days: {} }, message: 'x', history: [], owner })
      .catch(() => undefined); // the fake's parsed output isn't an intake: only the metering matters here
    const week = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { title: 't', minutes: 10, exercises: [], notes: '', mind: '' }]));
    await new GptPlanner({ responses: { parse: vi.fn(async () => response({ output_parsed: week })) } } as never, 'gpt-5.5', undefined, meter)
      .planWeek({ pact: pact(), weekStart: '2026-12-14', recent: [] });
    const u = (await store.getUsage('crew', '2026-12'))!;
    expect(Object.keys(u.members.b!.features).sort()).toEqual(['goal-intake', 'goal-plan']);
    expect(u.pact.features['week-plan']!['gpt-5.5']!.calls).toBe(1);
  });
});

describe('usage report', () => {
  it('prices each member, splits the pact plan evenly, and keeps removed members', () => {
    let u = emptyUsageMonth('crew', '2026-12');
    const add = (memberId: string | undefined, feature: 'coach' | 'week-plan', t: Partial<Tally>, model = 'gpt-5.5') =>
      (u = addUsage(u, { owner: { pactId: 'crew', ...(memberId ? { memberId } : {}) }, feature, model, at: '2026-12-16T10:00:00Z', tally: tally(t) }));
    add('a', 'coach', { input: 1_000_000 }); // $5.50
    add(undefined, 'week-plan', { output: 1_000_000 }); // $33, $16.50 each
    add('gone', 'coach', { cached: 1_000_000, input: 1_000_000 }); // $0.55
    add('a', 'coach', { input: 1_000_000 }, 'mystery'); // counted, not priced

    const r = usageReport('2026-12', [{ pact: pact(), usage: u }]);
    const [crew] = r.pacts;
    expect(crew!.shared.cost).toBe(33);
    expect(crew!.members.map((m) => [m.name, m.own.cost, m.share, m.cost])).toEqual([
      ['Sai', 5.5, 16.5, 22],
      ['Hari', 0, 16.5, 16.5],
      ['(removed)', 0.55, 0, 0.55],
    ]);
    expect(crew!.members[0]!.own.features.coach).toMatchObject({ calls: 2, input: 2_000_000, cost: 5.5 });
    expect(crew!.cost).toBe(39.05);
    expect(r.total).toMatchObject({ calls: 4, input: 3_000_000, cached: 1_000_000, output: 1_000_000, cost: 39.05 });
    expect(r.unpriced).toEqual(['mystery']);
    expect(Object.keys(r.prices)).toEqual(['gpt-5.5']);
  });

  it('answers "usage" in the chat with the member\'s own month, from the stored tokens', () => {
    let u = emptyUsageMonth('crew', '2026-12');
    const add = (memberId: string | undefined, feature: 'coach' | 'goal-intake' | 'week-plan', t: Partial<Tally>, at = '2026-12-16T10:00:00Z') =>
      (u = addUsage(u, { owner: { pactId: 'crew', ...(memberId ? { memberId } : {}) }, feature, model: 'gpt-5.5', at, tally: tally(t) }));
    add('a', 'coach', { input: 200_000, output: 10_000 }, '2026-12-02T10:00:00Z'); // $1.10 + $0.33
    add('a', 'goal-intake', { input: 20_000, output: 4_000 }); // $0.11 + $0.132
    add(undefined, 'week-plan', { output: 20_000 }); // $0.66, $0.33 each

    expect(usageText(pact(), u, 'a', '2026-12', '2026-12-16')).toBe([
      '🤖 *Your AI use in December 2026*',
      '- 2 replies from the AI · 234k tokens (220k in, 14k out)',
      '- questions 1 · goal logs and changes 1',
      '- Cost: $2.00 ($1.67 your messages + $0.33 your share of the weekly workout plan)',
      '- Today (UTC): 1 reply · 24k tokens',
      '',
      'At list prices. Months and days are UTC, like the Azure bill.',
    ].join('\n'));
    expect(usageText(pact(), undefined, 'a', '2026-12', '2026-12-16')).toBe('🤖 *Your AI use in December 2026*\nNothing yet this month.');
    expect([fmtTokens(312), fmtTokens(28_400), fmtTokens(312_000), fmtTokens(1_250_000)]).toEqual(['312', '28.4k', '312k', '1.25M']);
  });

  it('names the router\'s calls in the usage reply', () => {
    const u = addUsage(emptyUsageMonth('crew', '2026-12'), { owner: { pactId: 'crew', memberId: 'a' }, feature: 'router', model: 'gpt-5.5', at: '2026-12-16T10:00:00Z', tally: tally({ input: 800, output: 50 }) });
    const both = addUsage(u, { owner: { pactId: 'crew', memberId: 'a' }, feature: 'coach', model: 'gpt-5.5', at: '2026-12-16T10:00:00Z', tally: tally({ input: 2000 }) });
    expect(usageText(pact(), both, 'a', '2026-12', '2026-12-16')).toContain('- understanding your messages 1 · questions 1');
  });

  it('knows a question about usage, and leaves a goal about phone usage alone', () => {
    for (const t of ['what is my token usage?', 'usage', 'Usage?', 'how many tokens have I used', 'my usage this month', 'what does my AI cost?']) expect(isUsageCommand(t)).toBe(true);
    for (const t of ['cut my phone usage to 1h', 'did 3 puzzles', 'what does the charity cost', 'said hi to my friend']) expect(isUsageCommand(t)).toBe(false);
  });

  it('shows a pact with no usage as zero', () => {
    const r = usageReport('2026-12', [{ pact: pact(), usage: undefined }]);
    expect(r.pacts[0]!.members.map((m) => m.cost)).toEqual([0, 0]);
    expect(r.total.cost).toBe(0);
  });
});

describe('GET /api/usage', () => {
  const runner = { async submit() { return true; }, async sweep() { return { inbox: 0, outbox: 0 } as never; } };
  const build = (store: MemoryStore) =>
    buildServer({ config: testConfig, runner, store, plans: new PlanService(store, unconfiguredPlanner, silentLogger), cards: noCards, routine: noRoutine, logger: silentLogger });

  it('needs the API key, checks the month and reports the pacts', async () => {
    const store = new MemoryStore();
    await store.createPact(pact());
    await store.addUsage({ owner: { pactId: 'crew', memberId: 'a' }, feature: 'coach', model: 'gpt-5.5', at: '2026-11-05T10:00:00Z', tally: tally({ input: 1_000_000 }) });
    const app = build(store);
    const key = { 'x-api-key': testConfig.API_KEY };
    expect((await app.inject({ method: 'GET', url: '/api/usage' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/usage?month=2026-13', headers: key })).statusCode).toBe(400);
    const res = await app.inject({ method: 'GET', url: '/api/usage?month=2026-11', headers: key });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ month: '2026-11', total: { cost: 5.5 }, pacts: [{ id: 'crew', members: [{ name: 'Sai', cost: 5.5 }, { name: 'Hari', cost: 0 }] }] });
  });
});
