import { describe, expect, it, vi } from 'vitest';
import { buildServer } from '../src/api/server';
import { CheckInService } from '../src/checkin/service';
import type { Coach } from '../src/chat/coach';
import type { Router } from '../src/chat/router';
import { Conversation, NOT_SIGNED_UP } from '../src/chat/conversation';
import { helpTopic, mainHelp, pactHelp, plannerHelp } from '../src/chat/help';
import { goalWeekId, type Goal, type GoalWeek } from '../src/goals/model';
import { unconfiguredGoalPlanner } from '../src/goals/planner';
import { GoalService, type GoalMessaging } from '../src/goals/service';
import { Notifier } from '../src/notify/notifier';
import { DEFAULT_WEEK, type Pact } from '../src/pact/model';
import { PlannerDirectory } from '../src/planner/directory';
import { newPlannerPerson, PLANNER_PACT_ID, plannerPact, plannerPersonInput, type PlannerPerson } from '../src/planner/model';
import { unconfiguredPlanner } from '../src/plan/planner';
import { PlanService } from '../src/plan/service';
import { MemoryStore } from '../src/store/memory';
import type { OutboundNotification } from '../src/whatsapp/types';
import { noCards, noRoutine, silentLogger, testConfig } from './helpers';

// Week of Monday 2026-12-14, in Los Angeles. Sunday is 2026-12-20.
const TEMPLATES = { language: 'en', partnerUpdate: 'partner_update', eveningReminder: 'evening_reminder', weeklySummary: 'weekly_summary' };
const pst = (date: string, time: string) => new Date(`${date}T${time}:00-08:00`);
const SAI = '15550000001';
const MAYA = '15550000009';
const WEEK = '2026-12-14';
const key = { 'x-api-key': testConfig.API_KEY };

function crew(): Pact & { startsOn: string } {
  return {
    id: 'crew', name: 'Crew',
    members: [{ id: 'sai', name: 'Sai', phone: SAI, timeZone: 'America/Los_Angeles', morningCard: '06:30', charity: { name: 'Food bank' }, stake: { amount: 5, currency: 'USD' } }],
    week: DEFAULT_WEEK, training: { minutes: 15, notes: '' }, startsOn: '2026-11-30', createdAt: 'x', updatedAt: 'x',
  };
}

const maya = (): PlannerPerson =>
  newPlannerPerson(plannerPersonInput.parse({ name: 'Maya', phone: MAYA, timeZone: 'America/Los_Angeles', focusTime: '07:30' }), [], new Date('2026-12-01T00:00:00Z'));

const GOALS: Goal[] = [
  { id: 'chess', title: 'Chess puzzles', kind: 'count', target: 10, unit: 'puzzles' },
  { id: 'sleep', title: 'Good sleep', kind: 'daily', target: 7 },
];

const mayaWeek = (extra: Partial<GoalWeek> = {}): GoalWeek => ({
  id: goalWeekId(PLANNER_PACT_ID, 'maya', WEEK), pactId: PLANNER_PACT_ID, memberId: 'maya', weekStart: WEEK, goals: GOALS,
  days: { '2026-12-16': [{ goalId: 'chess', amount: 2 }] },
  log: [{ goalId: 'chess', date: '2026-12-14', amount: 3, at: 'x', messageId: 'm1' }],
  createdAt: 'x', updatedAt: 'x', ...extra,
});

async function setup(at: Date, opts: { inWindow?: boolean; messaging?: Omit<GoalMessaging, 'plannerPact'>; router?: Router } = {}) {
  const store = new MemoryStore(() => at);
  await store.createPact(crew());
  await store.savePlannerPeople({ people: [maya()] });
  if (opts.inWindow ?? true) for (const phone of [SAI, MAYA]) await store.recordInbound(phone, new Date(at.getTime() - 3600_000).toISOString());
  const sent: OutboundNotification[] = [];
  const enqueue = async (id: string, n: OutboundNotification) => {
    if (!(await store.addWork('outbox', id, n))) return false;
    sent.push(n);
    return true;
  };
  const notifier = new Notifier(store, enqueue, TEMPLATES, () => at);
  const planner = new PlannerDirectory(store);
  const goals = new GoalService(store, unconfiguredGoalPlanner, notifier, silentLogger, () => at, { ...opts.messaging, plannerPact: () => planner.pact() });
  const coach = { configured: true, answer: vi.fn<Coach['answer']>(async () => 'pact coach') };
  const plannerCoach = { configured: true, answer: vi.fn<Coach['answer']>(async () => 'planner coach') };
  const conversation = new Conversation(store, new CheckInService(store, () => at), coach, notifier, enqueue, silentLogger, () => at, undefined, goals, planner, plannerCoach, opts.router);
  const say = (from: string, text: string, id: string) => conversation.handle({ messageId: id, from, type: 'text', text });
  const reply = (id: string) => sent.find((s) => s.requestId === `reply:${id}`)?.text;
  return { store, sent, goals, planner, coach, plannerCoach, say, reply };
}

describe('planner people', () => {
  it('validate like pact members, get unique ids, and never take the id "planner"', () => {
    expect(plannerPersonInput.parse({ name: ' Maya ', phone: '+1 (555) 000-0009', timeZone: 'Asia/Kolkata' })).toEqual({
      name: 'Maya', phone: MAYA, timeZone: 'Asia/Kolkata', focusTime: '07:00',
    });
    const bad = plannerPersonInput.safeParse({ name: '', phone: '12', timeZone: 'Mars/Base', focusTime: '25:00' });
    expect(bad.error!.issues.map((i) => i.path.join('.')).sort()).toEqual(['focusTime', 'name', 'phone', 'timeZone']);
    const first = maya();
    const second = newPlannerPerson(plannerPersonInput.parse({ name: 'Maya', phone: '15550000010', timeZone: 'UTC' }), [first]);
    expect(first.id).toBe('maya');
    expect(second.id).toMatch(/^maya-/);
  });

  it('become a pseudo pact with no workouts', () => {
    const p = plannerPact([maya()]);
    expect(p.id).toBe(PLANNER_PACT_ID);
    expect(p.startsOn).toBeUndefined();
    expect(Object.values(p.week).every((d) => d.slot === 'optional')).toBe(true);
    expect(p.members[0]).toMatchObject({ id: 'maya', phone: MAYA, morningCard: '07:30' });
  });

  it('are stored as one document with a version check', async () => {
    const store = new MemoryStore();
    expect(await store.getPlannerPeople()).toBeUndefined();
    expect(await store.savePlannerPeople({ people: [maya()] }, 'nope')).not.toBe('ok');
    expect(await store.savePlannerPeople({ people: [maya()] })).toBe('ok');
    const v1 = (await store.getPlannerPeople())!.version;
    expect(await store.savePlannerPeople({ people: [] })).not.toBe('ok');
    expect(await store.savePlannerPeople({ people: [] }, v1)).toBe('ok');
    expect(await store.savePlannerPeople({ people: [maya()] }, v1)).not.toBe('ok');
  });
});

describe('planner setup routes', () => {
  const build = (store: MemoryStore) =>
    buildServer({ config: testConfig, runner: { async submit() { return true; }, async sweep() { return {} as never; } }, store, plans: new PlanService(store, unconfiguredPlanner, silentLogger), cards: noCards, routine: noRoutine, logger: silentLogger });
  const body = (extra: Record<string, unknown> = {}) => ({ name: 'Maya', phone: '+1 555 000 0009', timeZone: 'America/Los_Angeles', focusTime: '07:30', ...extra });

  it('serve the page, and add, edit and remove people behind the API key', async () => {
    const store = new MemoryStore();
    const app = build(store);
    const page = await app.inject({ method: 'GET', url: '/setup/planner' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.body).toContain('Weekly planner setup');
    expect(page.body).not.toMatch(/whatsapp/i);

    expect((await app.inject({ method: 'GET', url: '/api/planner/people' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/planner/people', headers: key })).json()).toEqual({ people: [] });
    expect((await app.inject({ method: 'POST', url: '/api/planner/people', headers: key, payload: body({ phone: 'x' }) })).statusCode).toBe(400);

    const added = await app.inject({ method: 'POST', url: '/api/planner/people', headers: key, payload: body() });
    expect(added.statusCode).toBe(201);
    const { person, version } = added.json();
    expect(person).toMatchObject({ id: 'maya', phone: MAYA });

    // A stale version (or none, once someone is on the planner) is refused.
    expect((await app.inject({ method: 'POST', url: '/api/planner/people', headers: key, payload: body({ name: 'Leo', phone: '15550000010' }) })).statusCode).toBe(409);

    const edited = await app.inject({ method: 'PUT', url: '/api/planner/people/maya', headers: key, payload: body({ focusTime: '08:00', version }) });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().person).toMatchObject({ id: 'maya', focusTime: '08:00', createdAt: person.createdAt });
    expect((await app.inject({ method: 'PUT', url: '/api/planner/people/maya', headers: key, payload: body({ version }) })).statusCode).toBe(409);
    expect((await app.inject({ method: 'PUT', url: '/api/planner/people/nobody', headers: key, payload: body({ version: edited.json().version }) })).statusCode).toBe(404);

    const gone = await app.inject({ method: 'DELETE', url: `/api/planner/people/maya?version=${encodeURIComponent(edited.json().version)}`, headers: key });
    expect(gone.statusCode).toBe(200);
    expect(gone.json().people).toEqual([]);
  });

  it('keep each phone in one place: a pact or the planner', async () => {
    const store = new MemoryStore();
    await store.createPact(crew());
    const app = build(store);
    const taken = await app.inject({ method: 'POST', url: '/api/planner/people', headers: key, payload: body({ phone: SAI }) });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ error: 'phone_taken', issues: [{ path: 'phone' }] });

    const { version } = (await app.inject({ method: 'POST', url: '/api/planner/people', headers: key, payload: body() })).json();
    expect(version).toBeTruthy();
    const member = { name: 'Maya', phone: MAYA, timeZone: 'America/New_York', morningCard: '06:30', charity: { name: 'Food bank' }, stake: { amount: 5, currency: 'USD' } };
    const pact = await app.inject({ method: 'POST', url: '/api/pacts', headers: key, payload: { name: 'Planner', members: [member, { ...member, name: 'Leo', phone: '15550000012' }], week: DEFAULT_WEEK } });
    expect(pact.json().issues[0].message).toContain('weekly planner');
    expect(pact.statusCode).toBe(409);

    // A pact named "Planner" never gets the planner's id.
    const other = await app.inject({ method: 'POST', url: '/api/pacts', headers: key, payload: { name: 'Planner', members: [{ ...member, phone: '15550000011' }, { ...member, name: 'Leo', phone: '15550000012' }], week: DEFAULT_WEEK } });
    expect(other.statusCode).toBe(201);
    expect(other.json().id).not.toBe(PLANNER_PACT_ID);
  });

  it('report the planner\'s AI usage as one more group', async () => {
    const store = new MemoryStore();
    await store.savePlannerPeople({ people: [maya()] });
    await store.addUsage({ owner: { pactId: PLANNER_PACT_ID, memberId: 'maya' }, feature: 'goal-intake', model: 'gpt-5.5', at: '2026-11-05T10:00:00Z', tally: { calls: 1, failed: 0, input: 1_000_000, cached: 0, output: 0, reasoning: 0 } });
    const res = await build(store).inject({ method: 'GET', url: '/api/usage?month=2026-11', headers: key });
    expect(res.statusCode).toBe(200);
    const planner = res.json().pacts.find((p: { id: string }) => p.id === PLANNER_PACT_ID);
    expect(planner.members[0]).toMatchObject({ name: 'Maya' });
    expect(planner.cost).toBeGreaterThan(0);
  });
});

describe('help', () => {
  it('knows which help a message asks for', () => {
    expect(['help', 'Hi!', 'hello', 'menu', '?'].map(helpTopic)).toEqual(['main', 'main', 'main', 'main', 'main']);
    expect(['help pact', 'Rules', 'help workouts'].map(helpTopic)).toEqual(['pact', 'pact', 'pact']);
    expect(['help planner', 'help goals'].map(helpTopic)).toEqual(['planner', 'planner']);
    expect(['start', 'stop', 'how are you', 'plan my week'].map(helpTopic)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('shows a pact member both products, and a planner person only the planner', () => {
    const p = crew();
    const both = mainHelp(p.members[0]!, { today: 'Wednesday, a light day: not done yet', goals: 'This week: 1 of 2 goals finished' }, p);
    expect(both).toContain('*Your workout pact* (Crew)');
    expect(both).toContain('*Your weekly planner*');
    expect(both).toContain('Today: Wednesday, a light day');
    expect(both).toContain('This week: 1 of 2 goals finished');
    const only = mainHelp(plannerPact([maya()]).members[0]!, { goals: 'No goals for this week yet' });
    expect(only).toContain('*Your weekly planner*');
    expect(only).not.toContain('workout pact');
    expect(only).not.toMatch(/whatsapp/i);
  });

  it('spells out the pact deal and the planner', () => {
    const p = crew();
    const deal = pactHelp(p, p.members[0]!, '2026-12-16');
    expect(deal).toContain('$5');
    expect(deal).toContain('Food bank');
    expect(deal).toContain('Optional:');
    expect(plannerHelp(p.members[0]!, true)).toContain('your workouts');
    expect(plannerHelp(maya() as never, false)).not.toContain('your workouts');
  });
});

describe('a planner person in the chat', () => {
  it('gets planner help, their goals, the planner coach, and a note for pact words', async () => {
    const { store, say, reply, coach, plannerCoach, sent } = await setup(pst('2026-12-16', '10:00'));
    await store.saveGoalWeek(mayaWeek());

    await say(MAYA, 'hi', 'h1');
    expect(reply('h1')).toContain('this is your *weekly planner*');
    expect(reply('h1')).toContain('This week: 0 of 2 goals finished');
    await say(MAYA, 'help pact', 'h2');
    expect(reply('h2')).toContain('weekly planner only');

    await say(MAYA, 'done', 'd1');
    expect(reply('d1')).toContain('for the workout pact');
    expect(await store.listCheckIns(PLANNER_PACT_ID, WEEK)).toEqual([]);

    await say(MAYA, 'goals', 'g1');
    expect(reply('g1')).toContain('Chess puzzles');

    await say(MAYA, 'what should I focus on?', 'q1');
    expect(reply('q1')).toBe('planner coach');
    expect(coach.answer).not.toHaveBeenCalled();
    expect(plannerCoach.answer.mock.calls[0]![0]).toMatchObject({ owner: { pactId: PLANNER_PACT_ID, memberId: 'maya' } });
    expect(plannerCoach.answer.mock.calls[0]![0].facts).toContain('Chess puzzles');

    await say('15559999999', 'hi', 's1');
    expect(reply('s1')).toBe(NOT_SIGNED_UP);
    expect(sent.every((s) => !/whatsapp/i.test(s.text ?? ''))).toBe(true);
  });

  it('sees their goals page without the workout kind', async () => {
    const { store, goals, planner } = await setup(pst('2026-12-16', '10:00'));
    await store.saveGoalWeek(mayaWeek());
    const { pact, member } = (await planner.find(MAYA))!;
    const view = await goals.view(pact, member, WEEK);
    expect(view.hasWorkouts).toBe(false);
    const sai = crew();
    expect((await goals.view(sai, sai.members[0]!, WEEK)).hasWorkouts).toBe(true);
    const workout: Goal = { id: 'workout', title: 'Workout', kind: 'workout', target: 0 };
    const res = await goals.saveFromPage(pact, member, WEEK, { goals: [...GOALS, workout], days: {}, log: [] }, view.version);
    expect(res.status).toBe('invalid');
  });
});

describe('routing for planner people', () => {
  it('gives the pact note for a routed check-in, and asks the router as someone outside a pact', async () => {
    const route = vi.fn<Router['route']>(async () => ({ route: 'checkin' as const, sure: true, checkin: { action: 'done' as const, day: 'today' as const } }));
    const { say, reply, plannerCoach } = await setup(new Date('2026-12-16T17:00:00Z'), { router: { configured: true, route } });
    await say(MAYA, 'finished my run', 'p1');
    expect(reply('p1')).toContain('That\'s for the workout pact');
    expect(route.mock.calls[0]![0]).toMatchObject({ inPact: false, partners: [], today: '' });
    expect(plannerCoach.answer).not.toHaveBeenCalled();
  });
});

describe('timed messages for planner people', () => {
  it('send the morning focus and evening check-in at their times', async () => {
    const morning = await setup(pst('2026-12-16', '07:45'));
    await morning.store.saveGoalWeek(mayaWeek());
    expect((await morning.goals.sendFocus()).queued).toBe(1);
    expect(morning.sent.find((s) => s.to === MAYA)?.text).toContain('Chess puzzles');

    const early = await setup(pst('2026-12-16', '07:15'));
    await early.store.saveGoalWeek(mayaWeek());
    expect(await early.goals.sendFocus()).toEqual({ queued: 0, outsideWindow: 0 });

    const evening = await setup(pst('2026-12-16', '21:10'));
    await evening.store.saveGoalWeek(mayaWeek());
    expect((await evening.goals.sendCheckIn()).queued).toBe(1);
    expect(evening.sent.find((s) => s.to === MAYA)?.text).toContain('Evening check-in');
  });

  it('send a goals-only summary on Sunday evening, once, to planner people only', async () => {
    const saturday = await setup(pst('2026-12-19', '18:30'));
    expect(await saturday.goals.sendSummary()).toEqual({ queued: 0, outsideWindow: 0 });
    const early = await setup(pst('2026-12-20', '17:30'));
    expect(await early.goals.sendSummary()).toEqual({ queued: 0, outsideWindow: 0 });

    const { store, goals, sent } = await setup(pst('2026-12-20', '18:30'));
    await store.saveGoalWeek(mayaWeek());
    // Sai (in the pact) has goals too: his come in the pact's own summary, not here.
    await store.saveGoalWeek({ ...mayaWeek(), id: goalWeekId('crew', 'sai', WEEK), pactId: 'crew', memberId: 'sai' });
    expect(await goals.sendSummary()).toEqual({ queued: 1, outsideWindow: 0 });
    expect(await goals.sendSummary()).toEqual({ queued: 0, outsideWindow: 0 });
    expect(sent.map((s) => s.to)).toEqual([MAYA]);
    expect(sent[0]!.text).toContain('📊 *Your week*');
    expect(sent[0]!.text).toContain('↪️ *Next week:* 2 habits and targets');
    expect(sent[0]!.text).toContain('plan my week');
  });

  it('preview what carries into next week: open to-dos, not the finished ones', async () => {
    const { store, goals } = await setup(pst('2026-12-20', '18:30'));
    const tasks: Goal[] = [
      { id: 'passports', title: 'Scan passports', kind: 'task', target: 1 },
      { id: 'dentist', title: 'Book dentist', kind: 'task', target: 1 },
    ];
    await store.saveGoalWeek(mayaWeek({ goals: [...GOALS, ...tasks], log: [{ goalId: 'dentist', date: '2026-12-15', amount: 1, at: 'x', messageId: 'm2' }] }));
    const pact = { id: PLANNER_PACT_ID } as never;
    const member = { id: 'maya' } as never;
    expect(await goals.nextWeekLine(pact, member, WEEK)).toBe('2 habits and targets, plus 1 open to-do: Scan passports');
    // Nothing was saved for next week: the real carry-over still happens on Monday.
    expect(await store.getGoalWeek(goalWeekId(PLANNER_PACT_ID, 'maya', '2026-12-21'))).toBeUndefined();
  });

  it('show next week\'s own goals when it is already planned, and nothing once it was cleared', async () => {
    const { store, goals } = await setup(pst('2026-12-20', '18:30'));
    await store.saveGoalWeek(mayaWeek());
    const next = { ...mayaWeek(), id: goalWeekId(PLANNER_PACT_ID, 'maya', '2026-12-21'), weekStart: '2026-12-21', log: [] };
    const pact = { id: PLANNER_PACT_ID } as never;
    const member = { id: 'maya' } as never;
    await store.saveGoalWeek({ ...next, goals: [{ id: 'read', title: 'Read', kind: 'time', target: 120 }] });
    expect(await goals.nextWeekLine(pact, member, WEEK)).toBe('1 habit and target');
    const stored = (await store.getGoalWeek(next.id))!;
    await store.saveGoalWeek({ ...stored, goals: [], carriedFrom: WEEK }, (stored as { version?: string }).version);
    expect(await goals.nextWeekLine(pact, member, WEEK)).toBeUndefined();
  });

  it('use the goals_summary template outside the window only when templates are on', async () => {
    const off = await setup(pst('2026-12-20', '18:30'), { inWindow: false });
    expect(await off.goals.sendSummary()).toEqual({ queued: 0, outsideWindow: 1 });

    const link: GoalMessaging['link'] = { token: (p, m, today) => `tok-${p.id}-${m.id}-${today}`, base: 'https://reps.example' };
    const on = await setup(pst('2026-12-20', '18:30'), { inWindow: false, messaging: { link, templates: { focus: 'goals_focus', checkIn: 'goals_checkin', summary: 'goals_summary' } } });
    await on.store.saveGoalWeek(mayaWeek());
    expect(await on.goals.sendSummary()).toEqual({ queued: 1, outsideWindow: 0 });
    const t = on.sent[0]!.template!;
    expect(t.name).toBe('goals_summary');
    const body = (t.components as { parameters: { text?: string }[] }[])[0]!.parameters.map((p) => p.text);
    expect(body).toEqual(['Maya', 'December 14', expect.stringContaining('of 2 hit'), '2 habits and targets']);
    expect(JSON.stringify(t)).toContain('tok-planner-maya-2026-12-20');
  });

  it('stay text-only when only the focus and check-in templates are approved', async () => {
    const link: GoalMessaging['link'] = { token: (p, m, today) => `tok-${p.id}-${m.id}-${today}`, base: 'https://reps.example' };
    const some = await setup(pst('2026-12-20', '18:30'), { inWindow: false, messaging: { link, templates: { focus: 'goals_focus', checkIn: 'goals_checkin' } } });
    await some.store.saveGoalWeek(mayaWeek());
    expect(await some.goals.sendSummary()).toEqual({ queued: 0, outsideWindow: 1 });
    expect(some.sent).toHaveLength(0);
  });
});
