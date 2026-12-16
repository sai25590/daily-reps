import { describe, expect, it, vi } from 'vitest';
import { buildServer } from '../src/api/server';
import { DAYS, DEFAULT_WEEK, type Day, type Pact } from '../src/pact/model';
import { addDays, mondayOf, pactWeeks, type PlannedDay } from '../src/plan/model';
import { GptPlanner, PlannerError, unconfiguredPlanner, weekNumber, type Planner } from '../src/plan/planner';
import { PlanService } from '../src/plan/service';
import { MemoryStore } from '../src/store/memory';
import type { SweepResult } from '../src/work/runner';
import { silentLogger, testConfig, noCards, noRoutine } from './helpers';

const day = (title: string): PlannedDay => ({ title, minutes: 15, exercises: [{ name: 'Squats', detail: '3 x 12' }], notes: '' });
const week = (prefix: string) => Object.fromEntries(DAYS.map((d) => [d, day(`${prefix} ${d}`)])) as Record<Day, PlannedDay>;

function pact(overrides: Partial<Pact> = {}): Pact {
  const member = (id: string, phone: string) => ({
    id, name: id, phone, timeZone: 'Asia/Kolkata', morningCard: '06:00',
    charity: { name: 'Food bank' }, stake: { amount: 500, currency: 'INR' as const },
  });
  return {
    id: 'crew', name: 'Crew', members: [member('a', '15550000001'), member('b', '15550000002')],
    week: DEFAULT_WEEK, training: { minutes: 20, notes: 'One pair of 5 kg dumbbells. Bad left knee.' },
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', ...overrides,
  };
}

class FakePlanner implements Planner {
  readonly configured = true;
  readonly model = 'gpt-5.5';
  calls: Array<{ weekStart: string; recent: string[] }> = [];
  fail = false;
  async planWeek({ weekStart, recent }: Parameters<Planner['planWeek']>[0]) {
    this.calls.push({ weekStart, recent: recent.map((r) => r.weekStart) });
    if (this.fail) throw new PlannerError('declined', 502);
    return week(`Week ${weekStart}`);
  }
}

// 2026-12-05 is a Saturday. 20:00 UTC is already Sunday 01:30 in Asia/Kolkata.
const SAT_NOON_UTC = new Date('2026-12-05T12:00:00Z');
const SUN_IST = new Date('2026-12-05T20:00:00Z');
const WED = new Date('2026-12-02T12:00:00Z');

describe('week dates', () => {
  it('finds the Monday of a week in the pact home time zone', () => {
    expect(mondayOf('2026-12-06')).toBe('2026-11-30'); // Sunday
    expect(mondayOf('2026-11-30')).toBe('2026-11-30');
    expect(pactWeeks(pact(), new Date('2026-11-29T20:00:00Z'))).toEqual({ current: '2026-11-30', next: '2026-12-07' }); // Monday 01:30 IST
    expect(pactWeeks(pact({ members: [{ ...pact().members[0]!, timeZone: 'America/Los_Angeles' }] }), new Date('2026-11-30T05:00:00Z')))
      .toEqual({ current: '2026-11-23', next: '2026-11-30' }); // still Sunday in LA
  });
});

describe('GptPlanner', () => {
  function fakeClient(response: object) {
    const parse = vi.fn(async (_params: unknown) => response);
    return { client: { responses: { parse } } as never, parse };
  }
  const ok = (parsed: unknown) => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text' }] }], output_parsed: parsed });

  it('asks for the week with the pact brief, the day kinds and recent weeks, and returns the parsed plan', async () => {
    const { client, parse } = fakeClient(ok(week('W')));
    const planner = new GptPlanner(client, 'gpt-5.5');
    const recent = [{ id: 'crew.2026-11-23', pactId: 'crew', weekStart: '2026-11-23', days: week('Old'), source: 'ai' as const, createdAt: '', updatedAt: '' }];
    const days = await planner.planWeek({ pact: pact(), weekStart: '2026-11-30', recent });

    expect(days.mon.title).toBe('W mon');
    const params = parse.mock.calls[0]![0] as { model: string; reasoning: { effort: string }; text: { format: { type: string; strict: boolean } }; instructions: string; input: string };
    expect(params.model).toBe('gpt-5.5');
    expect(params.reasoning.effort).toBe('high');
    expect(params.text.format.type).toBe('json_schema');
    expect(params.text.format.strict).toBe(true);
    expect(params.instructions).toContain('coach');
    expect(params.input).toContain('Bad left knee');
    expect(params.input).toContain('20 minutes');
    expect(params.input).toContain('- sat (2026-12-05): challenge');
    expect(params.input).toContain('Week of 2026-11-23');
    expect(params.input).toContain('- mon: Old mon: Squats (3 x 12)'); // the old reps, to progress from
    expect(params.input).not.toContain('of the pact.'); // no start date, no week number
  });

  it('tells the planner which week of the pact it is', async () => {
    const { client, parse } = fakeClient(ok(week('W')));
    // Starts on a Thursday: that week is week 1, and two Mondays later is week 3.
    await new GptPlanner(client, 'm').planWeek({ pact: pact({ startsOn: '2026-11-19' }), weekStart: '2026-11-30', recent: [] });
    expect((parse.mock.calls[0]![0] as { input: string }).input).toContain('This is week 3 of the pact.');
  });

  it('numbers weeks from the Monday of the start date', () => {
    expect(weekNumber('2026-11-19', '2026-11-16')).toBe(1);
    expect(weekNumber('2026-11-19', '2026-11-30')).toBe(3);
    expect(weekNumber('2026-11-19', '2026-11-09')).toBeUndefined(); // before the start
    expect(weekNumber(undefined, '2026-11-30')).toBeUndefined();
  });

  it('turns a refusal or an incomplete answer into a PlannerError', async () => {
    const refusal = { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }], output_parsed: null };
    await expect(new GptPlanner(fakeClient(refusal).client, 'm').planWeek({ pact: pact(), weekStart: '2026-11-30', recent: [] }))
      .rejects.toThrow('declined');
    const cut = { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], output_parsed: null };
    await expect(new GptPlanner(fakeClient(cut).client, 'm').planWeek({ pact: pact(), weekStart: '2026-11-30', recent: [] }))
      .rejects.toBeInstanceOf(PlannerError);
  });
});

describe('PlanService', () => {
  function setup(now: Date) {
    const store = new MemoryStore();
    const planner = new FakePlanner();
    const service = new PlanService(store, planner, silentLogger, () => now);
    return { store, planner, service };
  }

  it('stores a generated week, passes the last weeks for variety, and needs the version to replace it', async () => {
    const { store, planner, service } = setup(WED);
    await store.createPlan({ id: 'crew.2026-11-23', pactId: 'crew', weekStart: '2026-11-23', days: week('Prev'), source: 'ai', createdAt: '', updatedAt: '' });

    const first = await service.generate(pact(), '2026-11-30');
    expect(first.ok && first.plan.source).toBe('ai');
    expect(first.ok && first.plan.model).toBe('gpt-5.5');
    expect(planner.calls[0]!.recent).toEqual(['2026-11-23']);

    expect(await service.generate(pact(), '2026-11-30')).toEqual({ ok: false, reason: 'conflict' });
    const again = await service.generate(pact(), '2026-11-30', first.ok ? first.plan.version : '');
    expect(again.ok).toBe(true);
  });

  it('marks hand edits and keeps which model wrote the original', async () => {
    const { service } = setup(WED);
    const first = await service.generate(pact(), '2026-11-30');
    const edited = await service.saveEdited(pact(), '2026-11-30', week('Mine'), first.ok ? first.plan.version : '');
    expect(edited.ok && edited.plan.source).toBe('edited');
    expect(edited.ok && edited.plan.model).toBe('gpt-5.5');
    expect(edited.ok && edited.plan.days.mon.title).toBe('Mine mon');
  });

  it('trims an over-long answer instead of failing', async () => {
    const { store, service } = setup(WED);
    const long = week('x');
    long.mon = { title: 'T'.repeat(200), minutes: 14.6, exercises: Array.from({ length: 20 }, (_, i) => ({ name: `E${i}`, detail: 'd'.repeat(300) })), notes: '' };
    (service.planner as FakePlanner).planWeek = async () => long;
    await service.generate(pact(), '2026-11-30');
    const mon = (await store.getPlan('crew.2026-11-30'))!.days.mon;
    expect(mon.title).toHaveLength(80);
    expect(mon.minutes).toBe(15);
    expect(mon.exercises).toHaveLength(15);
    expect(mon.exercises[0]!.detail).toHaveLength(160);
  });

  it('on a weekday fills in only this week; from 2 days before next week, next week too', async () => {
    const mid = setup(WED);
    await mid.store.createPact(pact());
    expect(await mid.service.ensureUpcoming()).toEqual({ generated: 1, failed: 0 });
    expect(mid.planner.calls.map((c) => c.weekStart)).toEqual(['2026-11-30']);
    expect(await mid.service.ensureUpcoming()).toEqual({ generated: 0, failed: 0 }); // nothing missing

    const sat = setup(SAT_NOON_UTC);
    await sat.store.createPact(pact());
    await sat.service.ensureUpcoming();
    expect(sat.planner.calls.map((c) => c.weekStart)).toEqual(['2026-11-30', '2026-12-07']);
    expect(sat.planner.calls[1]!.recent).toEqual(['2026-11-30']); // next week sees this one

    const sun = setup(SUN_IST);
    await sun.store.createPact(pact());
    await sun.service.ensureUpcoming();
    expect(sun.planner.calls.map((c) => c.weekStart)).toEqual(['2026-11-30', '2026-12-07']);
  });

  it('counts failures (retried next tick), does nothing without a planner, and never runs twice at once', async () => {
    const { store, planner, service } = setup(WED);
    await store.createPact(pact());
    planner.fail = true;
    expect(await service.ensureUpcoming()).toEqual({ generated: 0, failed: 1 });

    planner.fail = false;
    const [a, b] = await Promise.all([service.ensureUpcoming(), service.ensureUpcoming()]);
    expect(a).toBe(b);
    expect(planner.calls).toHaveLength(2); // one failed + one shared run

    const off = new PlanService(store, unconfiguredPlanner, silentLogger, () => WED);
    expect(await off.ensureUpcoming()).toEqual({ generated: 0, failed: 0 });
  });
});

describe('plan routes', () => {
  const runner = {
    async submit() {
      return true;
    },
    async sweep(): Promise<SweepResult> {
      const zero = { done: 0, pending: 0, failed: 0 };
      return { inbox: zero, outbox: zero };
    },
  };
  const key = { 'x-api-key': testConfig.API_KEY };

  async function setup(planner: Planner = new FakePlanner()) {
    const store = new MemoryStore();
    await store.createPact(pact());
    const plans = new PlanService(store, planner, silentLogger, () => WED);
    const app = buildServer({ config: testConfig, runner, store, plans, cards: noCards, routine: noRoutine, logger: silentLogger });
    return { app, store, planner };
  }

  it('lists this and next week with the planner status', async () => {
    const { app } = await setup();
    expect((await app.inject({ method: 'GET', url: '/api/pacts/crew/plans' })).statusCode).toBe(401);
    const res = await app.inject({ method: 'GET', url: '/api/pacts/crew/plans', headers: key });
    expect(res.json()).toEqual({
      planner: { configured: true, model: 'gpt-5.5' },
      current: '2026-11-30',
      next: '2026-12-07',
      plans: { '2026-11-30': null, '2026-12-07': null },
    });
    expect((await app.inject({ method: 'GET', url: '/api/pacts/nope/plans', headers: key })).statusCode).toBe(404);
  });

  it('generates, then refuses a regenerate without the current version', async () => {
    const { app } = await setup();
    const gen = await app.inject({ method: 'POST', url: '/api/pacts/crew/plans/2026-11-30/generate', headers: key });
    expect(gen.statusCode).toBe(200);
    expect(gen.json().days.mon.title).toBe('Week 2026-11-30 mon');
    expect((await app.inject({ method: 'POST', url: '/api/pacts/crew/plans/2026-11-30/generate', headers: key, payload: {} })).statusCode).toBe(409);
    const regen = await app.inject({ method: 'POST', url: '/api/pacts/crew/plans/2026-11-30/generate', headers: key, payload: { version: gen.json().version } });
    expect(regen.statusCode).toBe(200);
  });

  it('answers 503 with an explanation when no planner is set up, and 502 when it fails', async () => {
    const off = await setup(unconfiguredPlanner);
    const res = await off.app.inject({ method: 'POST', url: '/api/pacts/crew/plans/2026-11-30/generate', headers: key });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toContain('AZURE_OPENAI_ENDPOINT');

    const failing = new FakePlanner();
    failing.fail = true;
    const bad = await setup(failing);
    expect((await bad.app.inject({ method: 'POST', url: '/api/pacts/crew/plans/2026-11-30/generate', headers: key })).statusCode).toBe(502);
  });

  it('saves a hand-written week, with field errors and a week check', async () => {
    const { app } = await setup(unconfiguredPlanner);
    const saved = await app.inject({ method: 'PUT', url: '/api/pacts/crew/plans/2026-12-07', headers: key, payload: { days: week('Hand') } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().source).toBe('edited');

    const bad = await app.inject({ method: 'PUT', url: '/api/pacts/crew/plans/2026-12-07', headers: key, payload: { days: { ...week('x'), mon: { ...day(''), title: '' } }, version: saved.json().version } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().issues[0].path).toBe('days.mon.title');

    expect((await app.inject({ method: 'PUT', url: '/api/pacts/crew/plans/2026-12-14', headers: key, payload: { days: week('x') } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/pacts/crew/plans/2026-12-07', headers: key, payload: { days: week('x'), version: 'old' } })).statusCode).toBe(409);
  });

  it('the tick starts planning without waiting for it', async () => {
    let release!: () => void;
    const slow = new FakePlanner();
    const gate = new Promise<void>((r) => (release = r));
    const original = slow.planWeek.bind(slow);
    slow.planWeek = async (input) => (await gate, original(input));
    const { app, store } = await setup(slow);

    const res = await app.inject({ method: 'POST', url: '/internal/tick', headers: key });
    expect(res.statusCode).toBe(200); // answered while the plan is still being written
    expect(await store.getPlan('crew.2026-11-30')).toBeUndefined();
    release();
    await vi.waitFor(async () => expect(await store.getPlan('crew.2026-11-30')).toBeDefined());
  });
});
