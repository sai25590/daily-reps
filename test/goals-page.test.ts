import { PlannerDirectory } from '../src/planner/directory';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerGoalsPageRoutes } from '../src/api/goals-page';
import { renderRecord } from '../src/api/record-page';
import { GoalLinks, RecordLinks } from '../src/card/link';
import { pactRecords } from '../src/checkin/record';
import { goalWeekId, type Goal, type GoalWeek } from '../src/goals/model';
import { unconfiguredGoalPlanner } from '../src/goals/planner';
import { checkInText, GoalService, openToday, type GoalMessaging, type GoalsView } from '../src/goals/service';
import { Notifier } from '../src/notify/notifier';
import { DEFAULT_WEEK, type Pact } from '../src/pact/model';
import { RoutineService } from '../src/routine/service';
import { MemoryStore } from '../src/store/memory';
import type { OutboundNotification } from '../src/whatsapp/types';
import { silentLogger, testConfig } from './helpers';

// Week of Monday 2026-12-14, in Los Angeles. Wednesday 2026-12-16 is "today" unless a test says otherwise.
const TEMPLATES = { language: 'en', partnerUpdate: 'partner_update', eveningReminder: 'evening_reminder', weeklySummary: 'weekly_summary' };
const pst = (date: string, time: string) => new Date(`${date}T${time}:00-08:00`);
const SAI = '15550000001';
const RAVI = '15550000002';
const WEEK = '2026-12-14';

function pact(): Pact & { startsOn: string } {
  const member = (id: string, name: string, phone: string) => ({
    id, name, phone, timeZone: 'America/Los_Angeles', morningCard: '06:30', charity: { name: 'Food bank' }, stake: { amount: 5, currency: 'USD' as const },
  });
  return {
    id: 'crew', name: 'Crew', members: [member('sai', 'Sai', SAI), member('ravi', 'Ravi', RAVI)],
    week: DEFAULT_WEEK, training: { minutes: 15, notes: '' }, startsOn: '2026-11-30', createdAt: 'x', updatedAt: 'x',
  };
}

const GOALS: Goal[] = [
  { id: 'chess-puzzles', title: 'Chess puzzles', kind: 'count', target: 10, unit: 'puzzles' },
  { id: 'study', title: 'Interview study', kind: 'time', target: 180 },
  { id: 'sleep', title: 'Good sleep', kind: 'daily', target: 7 },
  { id: 'project', title: 'Finish the project', kind: 'task', target: 1, due: '2026-12-16' },
  { id: 'calm', title: 'Keep calm', kind: 'feel', target: 4 },
  { id: 'workout', title: 'Workout', kind: 'workout', target: 0 },
];

function goalWeek(extra: Partial<GoalWeek> = {}): GoalWeek {
  return {
    id: goalWeekId('crew', 'sai', WEEK), pactId: 'crew', memberId: 'sai', weekStart: WEEK, goals: GOALS,
    days: {
      '2026-12-14': [{ goalId: 'chess-puzzles', amount: 2 }],
      '2026-12-16': [{ goalId: 'study', amount: 60, note: 'evening' }, { goalId: 'chess-puzzles', amount: 2 }],
      '2026-12-17': [{ goalId: 'chess-puzzles', amount: 2 }],
    },
    log: [{ goalId: 'chess-puzzles', date: '2026-12-14', amount: 2, at: 'x', messageId: 'm1' }],
    createdAt: 'x', updatedAt: 'x', ...extra,
  };
}

async function setup(at: Date, opts: { inWindow?: boolean; messaging?: GoalMessaging } = {}) {
  const store = new MemoryStore(() => at);
  await store.createPact(pact());
  if (opts.inWindow ?? true) for (const phone of [SAI, RAVI]) await store.recordInbound(phone, new Date(at.getTime() - 3600_000).toISOString());
  const sent: OutboundNotification[] = [];
  const enqueue = async (id: string, n: OutboundNotification) => {
    if (!(await store.addWork('outbox', id, n))) return false;
    sent.push(n);
    return true;
  };
  const notifier = new Notifier(store, enqueue, TEMPLATES, () => at);
  const goals = new GoalService(store, unconfiguredGoalPlanner, notifier, silentLogger, () => at, opts.messaging);
  return { store, sent, goals, notifier };
}

const LINK: GoalMessaging['link'] = { token: (p, m, today) => `tok-${m.id}-${today}`, base: 'https://reps.example' };

describe('goals page links', () => {
  it('open only the goals page, for 7 days', () => {
    const links = new GoalLinks(testConfig.API_KEY);
    const t = links.token('crew', 'sai', '2026-12-16');
    expect(links.read(t, '2026-12-23')).toEqual({ pactId: 'crew', memberId: 'sai' });
    expect(links.read(t, '2026-12-24')).toBeUndefined();
    expect(links.read(t.slice(0, -2) + 'AA', '2026-12-16')).toBeUndefined();
    // Not a track-record link, nor the other way round.
    expect(new RecordLinks(testConfig.API_KEY).read(t, '2026-12-16')).toBeUndefined();
    expect(links.read(new RecordLinks(testConfig.API_KEY).token('crew', 'sai', '2026-12-16'), '2026-12-16')).toBeUndefined();
  });
});

describe('the goals page API', () => {
  async function api(at = pst('2026-12-16', '09:00')) {
    const env = await setup(at);
    const links = new GoalLinks(testConfig.API_KEY);
    const app = Fastify();
    const planner = new PlannerDirectory(env.store);
    registerGoalsPageRoutes(app, { links, findPact: (id) => planner.resolve(id, (x) => env.store.getPact(x)), goals: env.goals, now: () => at });
    const token = links.token('crew', 'sai', '2026-12-16');
    const get = async (week?: string) => app.inject({ method: 'GET', url: `/api/goals/${token}${week ? `?week=${week}` : ''}` });
    const put = async (week: string, body: unknown) => app.inject({ method: 'PUT', url: `/api/goals/${token}/weeks/${week}`, payload: body as object });
    return { ...env, app, token, get, put };
  }

  it('serves the page for a good link, and an expired page otherwise', async () => {
    const { app, token } = await api();
    const ok = await app.inject({ method: 'GET', url: `/g/${token}` });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-security-policy']).toContain("connect-src 'self'");
    expect(ok.body).toContain('/api/goals/');
    const bad = await app.inject({ method: 'GET', url: '/g/nope.AAAAAAAAAAAAAAAAAAAAAA' });
    expect(bad.statusCode).toBe(404);
    expect(bad.body).toContain('expired');
    expect((await app.inject({ method: 'GET', url: '/api/goals/nope' })).statusCode).toBe(404);
  });

  it('shows this week, next week and earlier weeks', async () => {
    const { store, get } = await api();
    await store.saveGoalWeek(goalWeek());
    await store.saveGoalWeek({ ...goalWeek(), id: goalWeekId('crew', 'sai', '2026-12-07'), weekStart: '2026-12-07', goals: GOALS.slice(3, 4), days: {}, log: [{ goalId: 'project', date: '2026-12-08', amount: 1, at: 'x', messageId: 'p' }] });

    const now = (await get()).json() as GoalsView;
    expect(now).toMatchObject({ name: 'Sai', today: '2026-12-16', thisWeek: WEEK, nextWeek: '2026-12-21', weekStart: WEEK, editable: true, editableFrom: '2026-12-16' });
    expect(now.version).toBeTruthy();
    expect(now.dates).toHaveLength(7);
    expect(now.progress.find((p) => p.goalId === 'chess-puzzles')).toMatchObject({ label: '2/10 puzzles', hit: false });
    expect(now.weeks).toEqual([{ weekStart: '2026-12-07', hit: 1, total: 1 }]);

    const next = (await get('2026-12-23')).json() as GoalsView; // any day of the week finds its Monday
    expect(next).toMatchObject({ weekStart: '2026-12-21', editable: true, editableFrom: '2026-12-21', goals: [] });
    expect(next.version).toBeUndefined();

    expect((await get('2026-12-07')).json()).toMatchObject({ editable: false, goals: [{ id: 'project' }] });
    expect((await get('12/07')).statusCode).toBe(400);
  });

  it('saves goals, the days from today on and the log, and refuses a stale save', async () => {
    const { store, get, put } = await api();
    await store.saveGoalWeek(goalWeek());
    const { version } = (await get()).json() as GoalsView;
    const res = await put(WEEK, {
      version,
      goals: [...GOALS.filter((g) => g.id !== 'study'), { id: 'slides', title: 'Send slides', kind: 'task', target: 1 }],
      days: {
        '2026-12-14': [], // the past: kept as it was
        '2026-12-16': [{ goalId: 'slides', note: 'after lunch' }],
        '2026-12-18': [{ goalId: 'chess-puzzles', amount: 4 }, { goalId: 'gone' }],
      },
      log: [
        { goalId: 'chess-puzzles', date: '2026-12-14', amount: 2, at: 'x', messageId: 'm1' },
        { goalId: 'chess-puzzles', date: '2026-12-16', amount: 3 },
        { goalId: 'sleep', date: '2026-12-15', amount: 1 },
        { goalId: 'chess-puzzles', date: '2026-12-17', amount: 3 }, // the future: dropped
        { goalId: 'workout', date: '2026-12-16', amount: 1 }, // from check-ins only: dropped
        { goalId: 'study', date: '2026-12-15', amount: 30 }, // a deleted goal: dropped
      ],
    });
    expect(res.statusCode).toBe(200);
    const saved = (await store.getGoalWeek(goalWeekId('crew', 'sai', WEEK)))!;
    expect(saved.goals.map((g) => g.id)).toEqual(['chess-puzzles', 'sleep', 'project', 'calm', 'workout', 'slides']);
    expect(saved.days).toEqual({
      '2026-12-14': [{ goalId: 'chess-puzzles', amount: 2 }],
      '2026-12-16': [{ goalId: 'slides', note: 'after lunch' }],
      '2026-12-18': [{ goalId: 'chess-puzzles', amount: 4 }],
    });
    expect(saved.log.map((l) => [l.goalId, l.date, l.amount])).toEqual([['chess-puzzles', '2026-12-14', 2], ['chess-puzzles', '2026-12-16', 3], ['sleep', '2026-12-15', 1]]);
    expect(saved.log[0]!.messageId).toBe('m1');
    expect(saved.log[1]!.messageId).toMatch(/^page:/);
    expect((res.json() as GoalsView).progress.find((p) => p.goalId === 'chess-puzzles')!.label).toBe('5/10 puzzles');

    // Saved again with the old version (the chat logged something in between, say): refused.
    const stale = await put(WEEK, { version, goals: GOALS, days: {}, log: [] });
    expect(stale.statusCode).toBe(409);
  });

  it('creates next week, but never changes a past week', async () => {
    const { store, put } = await api();
    const res = await put('2026-12-21', { goals: [{ title: 'Chess puzzles', kind: 'count', target: 12, unit: 'puzzles' }], days: { '2026-12-22': [{ goalId: 'chess-puzzles', amount: 3 }] }, log: [{ goalId: 'chess-puzzles', date: '2026-12-22', amount: 3 }] });
    expect(res.statusCode).toBe(200);
    const next = (await store.getGoalWeek(goalWeekId('crew', 'sai', '2026-12-21')))!;
    expect(next.goals[0]!.id).toBe('chess-puzzles');
    expect(next.days).toEqual({ '2026-12-22': [{ goalId: 'chess-puzzles', amount: 3 }] });
    expect(next.log).toEqual([]); // nothing can be logged for days still ahead

    expect((await put('2026-12-07', { goals: [], days: {}, log: [] })).statusCode).toBe(400);
    expect((await put(WEEK, { goals: [{ title: '', kind: 'count', target: 1 }], days: {}, log: [] })).statusCode).toBe(400);
    expect((await put(WEEK, { goals: [{ id: 'a', title: 'A', kind: 'count', target: 1 }, { id: 'a', title: 'B', kind: 'count', target: 1 }], days: {}, log: [] })).statusCode).toBe(400);
    expect((await put(WEEK, { goals: [], days: {}, log: [{ goalId: 'x', date: WEEK, amount: -1 }] })).statusCode).toBe(400);
  });

  it('drops a chat plan being made for the week it saves', async () => {
    const { store, get, put } = await api();
    await store.savePlanning(SAI, { weekStart: WEEK, startedAt: pst('2026-12-16', '08:00').toISOString(), turns: [] });
    const { version } = (await get()).json() as GoalsView;
    expect((await put(WEEK, { version, goals: GOALS, days: {}, log: [] })).statusCode).toBe(200);
    expect((await store.getContact(SAI))!.planning).toBeUndefined();
  });
});

describe('the evening check-in', () => {
  it('lists what is still open today', () => {
    const w = goalWeek({
      log: [
        { goalId: 'chess-puzzles', date: '2026-12-16', amount: 2, at: 'x', messageId: 'a' },
        { goalId: 'calm', date: '2026-12-16', amount: 4, at: 'x', messageId: 'b' },
      ],
    });
    expect(openToday(w, '2026-12-16')).toEqual(['Interview study: 1 h (evening)', 'Good sleep (yes or no?)', 'Finish the project (due today)']);
    // A task done on any day this week is done; "no" counts as an answer for a daily goal.
    const done = goalWeek({
      log: [
        { goalId: 'project', date: '2026-12-15', amount: 1, at: 'x', messageId: 'a' },
        { goalId: 'sleep', date: '2026-12-16', amount: 0, at: 'x', messageId: 'b' },
      ],
    });
    expect(openToday(done, '2026-12-16')).toEqual(['Interview study: 1 h (evening)', 'Chess puzzles: 2', 'Keep calm (1–5?)']);
    expect(checkInText(['Good sleep (yes or no?)'])).toContain('🌙 *Evening check-in*\n\nStill open today:\n- Good sleep (yes or no?)');
  });

  it('goes out once from 21:00, with the page link, inside the window', async () => {
    const early = await setup(pst('2026-12-16', '20:30'));
    await early.store.saveGoalWeek(goalWeek());
    expect(await early.goals.sendCheckIn()).toEqual({ queued: 0, outsideWindow: 0 });
    const late = await setup(pst('2026-12-16', '23:10'));
    await late.store.saveGoalWeek(goalWeek());
    expect(await late.goals.sendCheckIn()).toEqual({ queued: 0, outsideWindow: 0 });

    const { store, goals, sent } = await setup(pst('2026-12-16', '21:15'), { messaging: { link: LINK } });
    await store.saveGoalWeek(goalWeek());
    expect(await goals.sendCheckIn()).toEqual({ queued: 1, outsideWindow: 0 });
    expect(await goals.sendCheckIn()).toEqual({ queued: 0, outsideWindow: 0 });
    expect(sent[0]!.requestId).toBe('goalcheckin:crew:sai:2026-12-16');
    expect(sent[0]!.text).toContain('- Good sleep (yes or no?)');
    expect(sent[0]!.text).toContain('https://reps.example/g/tok-sai-2026-12-16');
  });

  it('sends nothing when everything is answered', async () => {
    const { store, goals } = await setup(pst('2026-12-16', '21:15'));
    await store.saveGoalWeek(goalWeek({ goals: GOALS.filter((g) => g.kind === 'daily'), days: {}, log: [{ goalId: 'sleep', date: '2026-12-16', amount: 1, at: 'x', messageId: 'a' }] }));
    expect(await goals.sendCheckIn()).toEqual({ queued: 0, outsideWindow: 0 });
  });

  it('outside the window: skipped without templates, the template with them', async () => {
    const off = await setup(pst('2026-12-16', '21:15'), { inWindow: false, messaging: { link: LINK } });
    await off.store.saveGoalWeek(goalWeek());
    expect(await off.goals.sendCheckIn()).toEqual({ queued: 0, outsideWindow: 1 });
    expect(off.sent).toHaveLength(0);

    const on = await setup(pst('2026-12-16', '21:15'), { inWindow: false, messaging: { link: LINK, templates: { focus: 'goals_focus', checkIn: 'goals_checkin', summary: 'goals_summary' } } });
    await on.store.saveGoalWeek(goalWeek());
    expect(await on.goals.sendCheckIn()).toEqual({ queued: 1, outsideWindow: 0 });
    const t = on.sent[0]!.template!;
    expect(t.name).toBe('goals_checkin');
    const body = (t.components as { type: string; parameters: { text?: string }[] }[]);
    expect(body[0]!.parameters.map((p) => p.text)).toEqual(['Sai', 'Interview study: 1 h (evening)  ▸ Chess puzzles: 2  ▸ Good sleep (yes or no?)  ▸ Finish the project (due today)  ▸ Keep calm (1–5?)']);
    expect(body[1]).toEqual({ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'tok-sai-2026-12-16' }] });
  });
});

describe('the morning focus with templates', () => {
  it('uses goals_focus outside the window, with no line breaks in its variables', async () => {
    const { store, goals, sent } = await setup(pst('2026-12-16', '07:00'), { inWindow: false, messaging: { link: LINK, templates: { focus: 'goals_focus', checkIn: 'goals_checkin', summary: 'goals_summary' } } });
    await store.saveGoalWeek(goalWeek());
    expect(await goals.sendFocus()).toEqual({ queued: 1, outsideWindow: 0 });
    const t = sent[0]!.template!;
    expect(t.name).toBe('goals_focus');
    const params = (t.components as { parameters: { text?: string }[] }[])[0]!.parameters.map((p) => p.text!);
    expect(params[0]).toBe('Sai');
    expect(params[1]).toBe('Interview study: 1 h (evening)  ▸ Chess puzzles: 2');
    expect(params[2]).toContain('Chess puzzles 2/10 puzzles');
    for (const p of params) expect(p).not.toMatch(/\n/);
  });

  it('carries the page link as text inside the window', async () => {
    const { store, goals, sent } = await setup(pst('2026-12-16', '07:00'), { messaging: { link: LINK } });
    await store.saveGoalWeek(goalWeek());
    await goals.sendFocus();
    expect(sent[0]!.text).toContain("🎯 *Today's focus*");
    expect(sent[0]!.text).toContain('✏️ See or change them: https://reps.example/g/tok-sai-2026-12-16');
  });
});

describe('goals in the Sunday summary', () => {
  it('adds the member\'s own goals and a nudge to plan next week', async () => {
    const at = pst('2026-12-20', '18:30');
    const { store, goals, notifier, sent } = await setup(at);
    await store.saveGoalWeek(goalWeek({ log: [{ goalId: 'project', date: '2026-12-15', amount: 1, at: 'x', messageId: 'a' }] }));
    const routine = new RoutineService(store, notifier, silentLogger, () => at, undefined, goals);
    expect((await routine.run()).summaries).toBe(2);
    const sai = sent.find((s) => s.requestId === 'summary:crew:sai:2026-12-14')!.text!;
    expect(sai).toContain('*Your goals*\n▸ 1 of 6 hit; still open: Chess puzzles 0/10 puzzles, Interview study 0 min/3 h, Good sleep 0/7 days, Keep calm not rated yet');
    expect(sai).toMatch(/\n▸ Coming into next week: \d+ habits and targets\n/);
    expect(sai).not.toContain('open to-do'); // the only to-do was finished
    expect(sai).toContain('send *plan my week*');
    const ravi = sent.find((s) => s.requestId === 'summary:crew:ravi:2026-12-14')!.text!;
    expect(ravi).not.toContain('Your goals');
    expect(ravi).not.toContain('Chess puzzles');
  });

  it('puts the goals line last in the template variable, within its limit', async () => {
    const at = pst('2026-12-20', '18:30');
    const { store, goals, notifier, sent } = await setup(at, { inWindow: false });
    await store.saveGoalWeek(goalWeek());
    await new RoutineService(store, notifier, silentLogger, () => at, undefined, goals).run();
    const t = sent.find((s) => s.requestId === 'summary:crew:sai:2026-12-14')!.template!;
    const thisWeek = (t.components as { parameters: { text?: string }[] }[])[0]!.parameters[1]!.text!;
    expect(thisWeek.length).toBeLessThanOrEqual(450);
    expect(thisWeek).toMatch(/^▸ Sai: .*▸ Your goals: 0 of 6 hit/);
  });
});

describe('the track record links to the goals page', () => {
  it('only when there is a link', async () => {
    const at = pst('2026-12-16', '09:00');
    const { store, goals } = await setup(at);
    await store.saveGoalWeek(goalWeek());
    const p = pact();
    const record = await goals.record(p, p.members[0]!);
    expect(renderRecord(p, pactRecords(p, [], at), 'sai', record, '/g/abc').html).toContain('<a href="/g/abc">See or change them</a>');
    expect(renderRecord(p, pactRecords(p, [], at), 'sai', record).html).toContain('Text "goals" for where you stand.');
  });
});
