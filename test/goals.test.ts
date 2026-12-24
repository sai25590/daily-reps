import { describe, expect, it, vi } from 'vitest';
import { renderRecord } from '../src/api/record-page';
import type { Coach } from '../src/chat/coach';
import type { Route, Router } from '../src/chat/router';
import { Conversation } from '../src/chat/conversation';
import { plannerHelp } from '../src/chat/help';
import { pactRecords } from '../src/checkin/record';
import { CheckInService } from '../src/checkin/service';
import { carryOver, goalWeekId, progressOf, tidyDays, tidyGoals, type Goal, type GoalLog, type GoalWeek } from '../src/goals/model';
import { GptGoalPlanner, type GoalPlanner, type IntakeResult, type PlanResult, type ResolutionsResult } from '../src/goals/planner';
import { focusText, GoalService, isGoalsCommand, isPlanCommand, type GoalMessaging } from '../src/goals/service';
import { Notifier } from '../src/notify/notifier';
import { DEFAULT_WEEK, type Pact } from '../src/pact/model';
import { MemoryStore } from '../src/store/memory';
import type { OutboundNotification } from '../src/whatsapp/types';
import { silentLogger } from './helpers';

// Week of Monday 2026-12-14. DEFAULT_WEEK: Mon/Tue/Thu workout, Wed light, Sat challenge, Fri/Sun optional.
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
  { id: 'parents', title: 'Call parents', kind: 'days', target: 4 },
  { id: 'sleep', title: 'Good sleep', kind: 'daily', target: 7 },
  { id: 'project', title: 'Finish the project', kind: 'task', target: 1, due: '2026-12-18' },
  { id: 'calm', title: 'Keep calm', kind: 'feel', target: 4 },
  { id: 'workout', title: 'Workout', kind: 'workout', target: 0 },
];

const log = (goalId: string, date: string, amount: number, messageId = `m-${goalId}-${date}`): GoalLog => ({ goalId, date, amount, at: 'x', messageId });

function goalWeek(extra: Partial<GoalWeek> = {}): GoalWeek {
  return {
    id: goalWeekId('crew', 'sai', WEEK), pactId: 'crew', memberId: 'sai', weekStart: WEEK, goals: GOALS,
    days: { '2026-12-14': [{ goalId: 'chess-puzzles', amount: 2 }, { goalId: 'parents' }], '2026-12-16': [{ goalId: 'study', amount: 60, note: 'evening' }, { goalId: 'chess-puzzles', amount: 2 }] },
    log: [], createdAt: 'x', updatedAt: 'x', ...extra,
  };
}

function fakePlanner(plans: PlanResult[] = [], intakes: IntakeResult[] = [], years: ResolutionsResult[] = []) {
  return {
    configured: true,
    plan: vi.fn<GoalPlanner['plan']>(async () => plans.shift()!),
    intake: vi.fn<GoalPlanner['intake']>(async () => intakes.shift()!),
    resolutions: vi.fn<GoalPlanner['resolutions']>(async () => years.shift()!),
  };
}

async function setup(at: Date, planner = fakePlanner(), opts: { inWindow?: boolean; messaging?: GoalMessaging; router?: Router } = {}) {
  const store = new MemoryStore(() => at);
  await store.createPact(pact());
  if (opts.inWindow ?? true) for (const phone of [SAI, RAVI]) await store.recordInbound(phone, new Date(at.getTime() - 3600_000).toISOString());
  const sent: OutboundNotification[] = [];
  const enqueue = async (id: string, n: OutboundNotification) => {
    if (!(await store.addWork('outbox', id, n))) return false;
    sent.push({ ...n, requestId: id } as OutboundNotification);
    return true;
  };
  const notifier = new Notifier(store, enqueue, TEMPLATES, () => at);
  const coach = { configured: true, answer: vi.fn<Coach['answer']>(async () => 'coach says hi') };
  const goals = new GoalService(store, planner, notifier, silentLogger, () => at, opts.messaging);
  const conversation = new Conversation(store, new CheckInService(store, () => at), coach, notifier, enqueue, silentLogger, () => at, undefined, goals, undefined, undefined, opts.router);
  const say = async (text: string, id: string, from = SAI) => {
    await conversation.handle({ messageId: id, from, type: 'text', text });
    return sent.find((s) => s.requestId === `reply:${id}`)?.text;
  };
  return { store, sent, coach, goals, planner, conversation, say, notifier };
}

describe('goal progress', () => {
  it('measures each kind of goal its own way', () => {
    const l = [
      log('chess-puzzles', '2026-12-14', 4), log('chess-puzzles', '2026-12-15', 3),
      log('study', '2026-12-14', 90),
      log('parents', '2026-12-14', 1), log('parents', '2026-12-14', 1, 'again'), log('parents', '2026-12-16', 1),
      log('sleep', '2026-12-14', 1), log('sleep', '2026-12-15', 0),
      log('project', '2026-12-16', 1),
      log('calm', '2026-12-14', 3), log('calm', '2026-12-15', 5),
    ];
    const p = (id: string, w?: { done: number; required: number }) => progressOf(GOALS.find((g) => g.id === id)!, l, w);
    expect(p('chess-puzzles')).toMatchObject({ done: 7, target: 10, hit: false, label: '7/10 puzzles' });
    expect(p('study')).toMatchObject({ done: 90, hit: false, label: '1.5 h/3 h', ratio: 0.5 });
    expect(p('parents')).toMatchObject({ done: 2, label: '2/4 days' }); // two calls on one day count once
    expect(p('sleep')).toMatchObject({ done: 1, label: '1/7 days' }); // "didn't sleep well" isn't a day
    expect(p('project')).toMatchObject({ done: 1, hit: true, label: 'done' });
    expect(p('calm')).toMatchObject({ done: 4, hit: true, label: 'avg 4 (aim 4)' });
    expect(p('workout', { done: 3, required: 3 })).toMatchObject({ hit: true, label: '3/3 workouts' });
  });

  it('tidies what the planner or a page gives', () => {
    const goals = tidyGoals([
      { title: 'Chess puzzles', kind: 'count', target: 10, unit: 'puzzles' },
      { title: 'Chess puzzles', kind: 'count', target: 5 },
      { id: 'p', title: 'Project', kind: 'task', target: 3, due: '2026-12-18', unit: 'x' },
      { title: 'Calm', kind: 'feel', target: 9 },
      { title: '', kind: 'daily', target: 7 },
    ]);
    expect(goals.map((g) => g.id)).toEqual(['chess-puzzles', 'chess-puzzles-2', 'p', 'calm']);
    expect(goals[2]).toEqual({ id: 'p', title: 'Project', kind: 'task', target: 1, due: '2026-12-18' });
    expect(goals[3]!.target).toBe(5);
    const days = tidyDays({ '2026-12-14': [{ goalId: 'p' }, { goalId: 'nope' }], '2026-12-25': [{ goalId: 'p' }] }, goals, WEEK);
    expect(days).toEqual({ '2026-12-14': [{ goalId: 'p' }] });
  });

  it('knows the commands', () => {
    for (const t of ['plan my week', 'Plan', 'plan the week', 'set goals', "let's plan"]) expect(isPlanCommand(t)).toBe(true);
    for (const t of ['goals', 'My goals?', 'todo']) expect(isGoalsCommand(t)).toBe(true);
    for (const t of ['plan a trip to Goa', 'what are my goals for next year']) {
      expect(isPlanCommand(t)).toBe(false);
      expect(isGoalsCommand(t)).toBe(false);
    }
    expect(plannerHelp(pact().members[0]!, true)).toContain('"plan my week"');
  });
});

describe('planning a week in the chat', () => {
  it('asks, proposes, and saves on "ok", from today on', async () => {
    const planner = fakePlanner([
      { status: 'ask', questions: '1. Which days are swimming and tennis?' },
      { status: 'ready', goals: GOALS.slice(0, 3), days: { '2026-12-15': [{ goalId: 'chess-puzzles', amount: 3 }], '2026-12-16': [{ goalId: 'parents' }] }, summary: 'Tue: 3 puzzles\nWed: call parents' },
    ]);
    // Tuesday morning: plans the rest of this week.
    const { say, store } = await setup(pst('2026-12-15', '07:00'), planner);
    expect(await say('plan my week', 'a')).toContain('plan your week of Dec 14');
    expect(await say('10 chess puzzles, study 3h, call parents every other day', 'b')).toBe('1. Which days are swimming and tennis?');
    expect(await say('Sat and Sun', 'c')).toContain('Reply *ok* to start');

    const call = planner.plan.mock.calls[1]![0];
    expect(call.weekStart).toBe(WEEK);
    expect(call.from).toBe('2026-12-15');
    expect(call.turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user']);
    expect(call.workouts).toContain('Tuesday 2026-12-15: workout day');

    expect(await say('ok', 'd')).toContain('Your week is set: 3 goals');
    const week = await store.getGoalWeek(goalWeekId('crew', 'sai', WEEK));
    expect(week!.goals.map((g) => g.id)).toEqual(['chess-puzzles', 'study', 'parents']);
    expect(week!.days).toEqual({ '2026-12-15': [{ goalId: 'chess-puzzles', amount: 3 }], '2026-12-16': [{ goalId: 'parents' }] });
    expect((await store.getContact(SAI))!.planning).toBeUndefined();
  });

  it('plans next week on a Sunday, and "cancel" stops', async () => {
    const { say, store } = await setup(pst('2026-12-20', '18:30'));
    expect(await say('plan', 'a')).toContain('week of Dec 21');
    expect((await store.getContact(SAI))!.planning!.weekStart).toBe('2026-12-21');
    expect(await say('cancel', 'b')).toContain('stopped planning');
    expect((await store.getContact(SAI))!.planning).toBeUndefined();
  });

  it('keeps check-ins working while planning', async () => {
    const { say, planner } = await setup(pst('2026-12-15', '07:00'));
    await say('plan my week', 'a');
    expect(await say('done', 'b')).toContain('Tuesday');
    expect(planner.plan).not.toHaveBeenCalled();
  });
});

describe('logging goals by text', () => {
  it('logs what they did, once per message, only for known goals and days so far', async () => {
    const planner = fakePlanner([], [
      {
        handled: true,
        logs: [
          { goalId: 'chess-puzzles', date: '2026-12-16', amount: 4 },
          { goalId: 'parents', date: '2026-12-16', amount: 1 },
          { goalId: 'nope', date: '2026-12-16', amount: 1 },
          { goalId: 'study', date: '2026-12-18', amount: 60 }, // the future
        ],
        reply: 'Logged 4 puzzles and the call. Puzzles 4/10',
      },
    ]);
    const { say, store, coach, notifier } = await setup(pst('2026-12-16', '20:00'), planner);
    await store.saveGoalWeek(goalWeek());
    // The model's line, then the app's own status for today as saved.
    expect(await say('did 4 puzzles and called mom', 'm1')).toBe([
      'Logged 4 puzzles and the call. Puzzles 4/10',
      '',
      '✅ Done today: Chess puzzles 4 puzzles · Call parents',
      '⏳ Left today: Interview study: 1 h (evening) · Good sleep (yes or no?) · Keep calm (1–5?)',
      '📅 Today: 2 done, 3 left',
      '🎯 This week: 0 of 7 goals finished',
    ].join('\n'));
    const week = (await store.getGoalWeek(goalWeekId('crew', 'sai', WEEK)))!;
    expect(week.log.map((l) => [l.goalId, l.amount, l.messageId])).toEqual([['chess-puzzles', 4, 'm1'], ['parents', 1, 'm1']]);
    expect(coach.answer).not.toHaveBeenCalled();

    // The same message again (a webhook retry): nothing is logged twice, and the planner isn't asked.
    const again = new GoalService(store, planner, notifier, silentLogger, () => pst('2026-12-16', '20:01'));
    expect(await again.handle(pact(), pact().members[0]!, 'did 4 puzzles and called mom', 'm1')).toContain('logged already');
    expect(planner.intake).toHaveBeenCalledTimes(1);
  });

  it('applies a change to the days still ahead and keeps the past', async () => {
    const planner = fakePlanner([], [
      {
        handled: true,
        logs: [],
        change: {
          goals: [...GOALS.filter((g) => g.id !== 'parents'), { id: 'slides', title: 'Send slides', kind: 'task', target: 1, due: '2026-12-18' }],
          add: [{ date: '2026-12-14', goalId: 'slides' }, { date: '2026-12-17', goalId: 'slides', note: 'morning' }, { date: '2026-12-16', goalId: 'chess-puzzles', amount: 5 }],
          remove: [{ date: '2026-12-16', goalId: 'study' }],
        },
        reply: 'Added: send slides by Fri, on Thursday.',
      },
    ]);
    const { say, store } = await setup(pst('2026-12-16', '09:00'), planner);
    await store.saveGoalWeek(goalWeek());
    expect(await say('add task: send slides by Fri', 'm2')).toContain('Added');
    const week = (await store.getGoalWeek(goalWeekId('crew', 'sai', WEEK)))!;
    expect(week.goals.at(-1)!.id).toBe('slides');
    // Monday is past: the add there is ignored, but the dropped goal (parents) goes from every day.
    expect(week.days['2026-12-14']).toEqual([{ goalId: 'chess-puzzles', amount: 2 }]);
    // Today: study removed, puzzles replaced with the new amount.
    expect(week.days['2026-12-16']).toEqual([{ goalId: 'chess-puzzles', amount: 5 }]);
    expect(week.days['2026-12-17']).toEqual([{ goalId: 'slides', note: 'morning' }]);
  });

  it('says so when an add didn\'t make it onto the plan, instead of the model\'s "Added"', async () => {
    // The model put the new task on today's plan but left it out of the goal list: the add can't land.
    const planner = fakePlanner([], [{ handled: true, logs: [], change: { goals: GOALS, add: [{ date: '2026-12-16', goalId: 'scan-passports' }], remove: [] }, reply: 'Added for today: scan passports.' }]);
    const { say, store } = await setup(pst('2026-12-16', '09:00'), planner);
    await store.saveGoalWeek(goalWeek());
    const reply = (await say('add task for today: scan the passports', 'm4'))!;
    expect(reply).toContain('couldn\'t save that to your plan: scan passports');
    expect(reply).not.toContain('Added');
  });

  it('can start a week with "add …" when there are no goals yet', async () => {
    const planner = fakePlanner([], [{ handled: true, logs: [], change: { goals: [{ id: 'dentist', title: 'Dentist', kind: 'task', target: 1 }], add: [{ date: '2026-12-17', goalId: 'dentist', note: '15:00' }], remove: [] }, reply: 'Added the dentist on Thu at 15:00.' }]);
    const { say, store } = await setup(pst('2026-12-16', '09:00'), planner);
    expect(await say('add: dentist Thu 3pm', 'm3')).toContain('dentist');
    expect((await store.getGoalWeek(goalWeekId('crew', 'sai', WEEK)))!.goals).toHaveLength(1);
  });

  it('leaves everything else to the coach', async () => {
    const planner = fakePlanner([], [{ handled: false, logs: [], reply: '' }]);
    const { say, store, coach } = await setup(pst('2026-12-16', '09:00'), planner);
    expect(await say('how did Ravi do this week?', 'q1')).toBe('coach says hi'); // no goals: not even asked
    expect(planner.intake).not.toHaveBeenCalled();
    await store.saveGoalWeek(goalWeek());
    expect(await say('how did Ravi do this week?', 'q2')).toBe('coach says hi');
    expect(planner.intake).toHaveBeenCalledTimes(1);
  });

  it('sends a reply to the workout card to the coach, never the goals', async () => {
    const planner = fakePlanner([], [{ handled: true, logs: [], reply: 'No worries, I didn\'t log anything.' }]);
    const { store, coach, conversation, sent } = await setup(pst('2026-12-16', '23:49'), planner);
    await store.saveGoalWeek(goalWeek());
    await store.recordSent({ wamid: 'wamid.card', to: SAI, requestId: 'card:crew:sai:2026-12-16', template: 'workout_card_v2' });
    await store.recordSent({ wamid: 'wamid.focus', to: SAI, requestId: 'focus:crew:sai:2026-12-16', template: 'text' });

    await conversation.handle({ messageId: 'w1', from: SAI, type: 'text', text: 'i couldn\'t do today', replyTo: 'wamid.card' });
    expect(planner.intake).not.toHaveBeenCalled();
    expect(coach.answer.mock.calls[0]![0].question).toBe('(Replying to my workout card for Wednesday 2026-12-16) i couldn\'t do today');
    expect(sent.find((s) => s.requestId === 'reply:w1')?.text).toBe('coach says hi');

    // Quoting a goals message (the morning focus) still goes to the goals.
    await conversation.handle({ messageId: 'w2', from: SAI, type: 'text', text: 'i couldn\'t do today', replyTo: 'wamid.focus' });
    expect(planner.intake).toHaveBeenCalledTimes(1);
  });

  it('answers "what is my token usage?" from the stored tokens, without the goals or the coach', async () => {
    const planner = fakePlanner();
    const { say, store, coach } = await setup(pst('2026-12-16', '09:00'), planner);
    await store.saveGoalWeek(goalWeek());
    await store.addUsage({ owner: { pactId: 'crew', memberId: 'sai' }, feature: 'coach', model: 'gpt-5.5', at: '2026-12-16T17:00:00Z', tally: { calls: 1, failed: 0, input: 2000, cached: 0, output: 100, reasoning: 0 } });
    const text = (await say('what is my token usage?', 'u1'))!;
    expect(text).toContain('Your AI use in December 2026');
    expect(text).toContain('- 1 reply from the AI · 2.1k tokens (2k in, 100 out)');
    expect(planner.intake).not.toHaveBeenCalled();
    expect(coach.answer).not.toHaveBeenCalled();
  });

  it('keeps goals private: the coach sees only the asker\'s own', async () => {
    const { say, store, coach } = await setup(pst('2026-12-16', '09:00'), fakePlanner([], [{ handled: false, logs: [], reply: '' }, { handled: false, logs: [], reply: '' }]));
    await store.saveGoalWeek(goalWeek({ log: [log('chess-puzzles', '2026-12-14', 4)] }));
    await say('how is my week?', 'q1');
    expect(coach.answer.mock.calls[0]![0].facts).toContain('Chess puzzles (count): 4/10 puzzles');
    await say('how is my week?', 'q2', RAVI);
    expect(coach.answer.mock.calls[1]![0].facts).not.toContain('Chess puzzles');
  });

  it('answers "goals" with where they stand and today\'s plan', async () => {
    const { say, store } = await setup(pst('2026-12-16', '09:00'));
    expect(await say('goals', 'g0')).toContain('no goals for this week');
    await store.saveGoalWeek(goalWeek({ log: [log('project', '2026-12-15', 1)] }));
    const text = (await say('goals', 'g1'))!;
    expect(text).toContain('✅ Finish the project: done');
    expect(text).toContain('▫️ Chess puzzles: 0/10 puzzles');
    expect(text).toContain('- Interview study: 1 h (evening)');
  });
});

describe('routing a message the exact commands miss', () => {
  const routed = (...routes: (Route | Error)[]) => {
    const route = vi.fn<Router['route']>(async () => {
      const r = routes.shift()!;
      if (r instanceof Error) throw r;
      return r;
    });
    return { configured: true, route };
  };

  it('cheers a partner the AI names, without the goals or the coach', async () => {
    const router = routed({ route: 'cheer', sure: true, cheer: { to: ['ravi', 'nobody'], message: 'great job' } });
    const planner = fakePlanner();
    const { say, store, coach, sent } = await setup(pst('2026-12-16', '11:07'), planner, { router });
    await store.saveGoalWeek(goalWeek());
    expect(await say('Way to go Ravi, great job', 'r1')).toBe('👏 Sent your cheer to Ravi:\n> Sai cheered you on 👏: "great job"');
    expect(sent.find((s) => s.requestId === 'cheer:r1:ravi')?.text).toContain('Sai cheered you on 👏: "great job"');
    expect(planner.intake).not.toHaveBeenCalled();
    expect(coach.answer).not.toHaveBeenCalled();
    const input = router.route.mock.calls[0]![0];
    expect(input.partners).toEqual([{ id: 'ravi', name: 'Ravi' }]);
    expect(input.goals).toContain('Chess puzzles');
    expect(input.goals).not.toContain('Workout');
    expect(input.today).toContain('Wednesday');
  });

  it('remembers what was sent, so "what did you send?" has an answer', async () => {
    const router = routed({ route: 'cheer', sure: true, cheer: { to: ['ravi'], message: 'Cheers to you and Shonu!' } }, { route: 'coach', sure: true });
    const { say, store, coach } = await setup(pst('2026-12-16', '12:54'), fakePlanner(), { router });
    await say('send cheers to ravi and shonu', 'h1');
    expect((await store.getContact(SAI))!.chat!.map((t) => [t.role, t.text])).toEqual([
      ['user', 'send cheers to ravi and shonu'],
      ['assistant', '👏 Sent your cheer to Ravi:\n> Sai cheered you on 👏: "Cheers to you and Shonu!"'],
    ]);
    await say('what is the exact message you sent?', 'h2');
    expect(coach.answer.mock.calls[0]![0].history!.map((t) => t.text)).toContain('👏 Sent your cheer to Ravi:\n> Sai cheered you on 👏: "Cheers to you and Shonu!"');
    // The router saw the cheer too, and the coach's answer joined the history once.
    expect(router.route.mock.calls[1]![0].history).toHaveLength(2);
    expect((await store.getContact(SAI))!.chat!.map((t) => t.text).slice(-2)).toEqual(['what is the exact message you sent?', 'coach says hi']);
  });

  it('checks in when it\'s sure, and tells the partners', async () => {
    const { say, store, sent } = await setup(pst('2026-12-16', '19:00'), fakePlanner(), { router: routed({ route: 'checkin', sure: true, checkin: { action: 'done', day: 'today' } }) });
    expect(await say('finished my workout 💪', 'r2')).toContain('Wednesday');
    expect((await store.listCheckIns('crew', WEEK)).find((c) => c.memberId === 'sai' && c.date === '2026-12-16')?.status).toBe('done');
    expect(sent.some((s) => s.requestId === 'partner:r2:ravi')).toBe(true);
  });

  it('asks the coach when a check-in isn\'t sure, and never sends a quoted card to the goals', async () => {
    const router = routed({ route: 'checkin', sure: false, checkin: { action: 'excuse', day: 'today' } }, { route: 'goals', sure: true });
    const planner = fakePlanner();
    const { say, store, coach, conversation } = await setup(pst('2026-12-16', '23:49'), planner, { router });
    await store.saveGoalWeek(goalWeek());
    expect(await say('i couldn\'t do today', 'r3')).toBe('coach says hi');
    expect(await store.listCheckIns('crew', WEEK)).toEqual([]);

    await store.recordSent({ wamid: 'wamid.card', to: SAI, requestId: 'card:crew:sai:2026-12-16', template: 'workout_card_v2' });
    await conversation.handle({ messageId: 'r4', from: SAI, type: 'text', text: 'not today', replyTo: 'wamid.card' });
    expect(router.route.mock.calls[1]![0].quoted).toBe('their workout card for Wednesday 2026-12-16');
    expect(coach.answer.mock.calls[1]![0].question).toBe('(Replying to my workout card for Wednesday 2026-12-16) not today');
    expect(planner.intake).not.toHaveBeenCalled();
  });

  it('sends goals talk to the goals, even before a week has goals', async () => {
    const planner = fakePlanner([], [{ handled: true, logs: [], change: { goals: [{ id: 'dentist', title: 'Dentist', kind: 'task', target: 1 }], add: [{ date: '2026-12-17', goalId: 'dentist' }], remove: [] }, reply: 'Added the dentist.' }]);
    const { say } = await setup(pst('2026-12-16', '09:00'), planner, { router: routed({ route: 'goals', sure: true }) });
    expect(await say('dentist on thursday', 'r5')).toContain('Added the dentist.');
    expect(planner.intake).toHaveBeenCalledTimes(1);
  });

  it('falls back to the goals, then the coach, when the router fails', async () => {
    const planner = fakePlanner([], [{ handled: false, logs: [], reply: '' }]);
    const { say, store, coach } = await setup(pst('2026-12-16', '09:00'), planner, { router: routed(new Error('timeout')) });
    await store.saveGoalWeek(goalWeek());
    expect(await say('how is Ravi doing?', 'r6')).toBe('coach says hi');
    expect(planner.intake).toHaveBeenCalledTimes(1);
    expect(coach.answer).toHaveBeenCalledTimes(1);
  });

  it('keeps "plan my week" and "goals" away from the router', async () => {
    const router = routed();
    const { say } = await setup(pst('2026-12-16', '09:00'), fakePlanner(), { router });
    await say('goals', 'r7');
    await say('plan my week', 'r8');
    expect(router.route).not.toHaveBeenCalled();
  });
});

describe('the morning focus', () => {
  it('goes out once from the card time, inside the 24-hour window', async () => {
    const early = await setup(pst('2026-12-16', '06:00'));
    await early.store.saveGoalWeek(goalWeek());
    expect(await early.goals.sendFocus()).toEqual({ queued: 0, outsideWindow: 0 });

    const { store, goals, sent } = await setup(pst('2026-12-16', '07:00'));
    await store.saveGoalWeek(goalWeek());
    expect(await goals.sendFocus()).toEqual({ queued: 1, outsideWindow: 0 });
    expect(await goals.sendFocus()).toEqual({ queued: 0, outsideWindow: 0 });
    expect(sent[0]!.requestId).toBe('focus:crew:sai:2026-12-16');
    expect(sent[0]!.text).toContain('- Interview study: 1 h (evening)');

    const outside = await setup(pst('2026-12-16', '07:00'), fakePlanner(), { inWindow: false });
    await outside.store.saveGoalWeek(goalWeek());
    expect(await outside.goals.sendFocus()).toEqual({ queued: 0, outsideWindow: 1 });
  });

  it('lists today, what is behind, and what to report tonight', () => {
    const w = goalWeek();
    const text = focusText(w, '2026-12-14', GOALS.map((g) => progressOf(g, [])));
    expect(text).toContain('- Chess puzzles: 2');
    expect(text).toContain('- Call parents');
    expect(text).toContain('This week: Chess puzzles 0/10 puzzles');
    expect(text).toContain('Tonight, tell me: good sleep, keep calm.');
    expect(focusText(w, '2026-12-19', [])).toContain('Nothing planned today');
  });
});

describe('a new week', () => {
  const NEXT = '2026-12-21';
  // Last week: the project (a to-do) done, the passports (a to-do, planned Tuesday, due Wednesday) not.
  const lastWeek = () =>
    goalWeek({
      goals: [...GOALS, { id: 'passports', title: 'Scan passports', kind: 'task', target: 1, due: '2026-12-16' }],
      days: { ...goalWeek().days, '2026-12-15': [{ goalId: 'passports' }], '2026-12-17': [{ goalId: 'project' }] },
      log: [log('project', '2026-12-17', 1), log('chess-puzzles', '2026-12-14', 4)],
    });

  it('carries last week over: habits and targets, the to-dos not done, the plan a week on', () => {
    const last = lastWeek();
    const progress = last.goals.map((g) => progressOf(g, last.log));
    const { goals, days } = carryOver(progress, last.days, NEXT, NEXT);
    expect(goals.map((g) => g.id)).toEqual(['chess-puzzles', 'study', 'parents', 'sleep', 'calm', 'workout', 'passports']);
    expect(goals.find((g) => g.id === 'chess-puzzles')).toEqual(GOALS[0]); // same target
    expect(goals.find((g) => g.id === 'passports')!.due).toBeUndefined(); // last week's due date has passed
    expect(days).toEqual({
      '2026-12-21': [{ goalId: 'chess-puzzles', amount: 2 }, { goalId: 'parents' }],
      '2026-12-22': [{ goalId: 'passports' }],
      '2026-12-23': [{ goalId: 'study', amount: 60, note: 'evening' }, { goalId: 'chess-puzzles', amount: 2 }],
    });
    // Starting mid-week: days gone by aren't planned, and an open to-do from them comes to today.
    expect(carryOver(progress, last.days, NEXT, '2026-12-23').days).toEqual({
      '2026-12-23': [{ goalId: 'passports' }, { goalId: 'study', amount: 60, note: 'evening' }, { goalId: 'chess-puzzles', amount: 2 }],
    });
  });

  it('fills the new week on first use, says so once, and never refills a week cleared on purpose', async () => {
    const { say, store } = await setup(pst(NEXT, '14:14'));
    await store.saveGoalWeek(lastWeek());
    const first = (await say('goals', 'm1'))!;
    expect(first.split('\n')[0]).toBe(
      "↪️ New week: I carried over your 6 habits and targets, plus the 1 to-do you didn't finish from last week. Change anything, or send *plan my week* to plan it fresh with me.",
    );
    expect(first).toContain('▫️ Scan passports: to do');
    expect(first).not.toContain('Finish the project');
    const week = (await store.getGoalWeek(goalWeekId('crew', 'sai', NEXT)))!;
    expect(week.carriedFrom).toBe(WEEK);
    expect(week.log).toEqual([]);
    expect(await say('goals', 'm2')).not.toContain('↪️');

    // Everything removed (the page keeps carriedFrom): the week stays empty.
    await store.saveGoalWeek({ ...week, goals: [], days: {} }, week.version);
    expect(await say('goals', 'm3')).toContain('You have no goals for this week yet.');
  });

  it('starts empty without goals last week, and tells them in the first morning focus', async () => {
    const empty = await setup(pst(NEXT, '14:00'));
    expect(await empty.say('goals', 'm1')).toContain('You have no goals for this week yet.');
    expect(await empty.store.getGoalWeek(goalWeekId('crew', 'sai', NEXT))).toBeUndefined();

    const { store, goals, sent } = await setup(pst(NEXT, '07:00'));
    await store.saveGoalWeek(lastWeek());
    expect(await goals.sendFocus()).toEqual({ queued: 1, outsideWindow: 0 });
    expect(sent[0]!.text!.startsWith('↪️ New week: I carried over')).toBe(true);
    expect(sent[0]!.text).toContain('- Chess puzzles: 2');
  });
});

describe('goals on the track record', () => {
  it('shows this week and earlier weeks, only on the member\'s own page', async () => {
    const at = pst('2026-12-16', '09:00');
    const { store, goals } = await setup(at);
    await store.saveGoalWeek(goalWeek({ log: [log('project', '2026-12-15', 1)] }));
    await store.saveGoalWeek({ ...goalWeek(), id: goalWeekId('crew', 'sai', '2026-12-07'), weekStart: '2026-12-07', goals: GOALS.slice(4, 5), days: {}, log: [log('project', '2026-12-08', 1)] });
    const p = pact();
    const record = await goals.record(p, p.members[0]!);
    expect(record!.past).toEqual([{ weekStart: '2026-12-07', hit: 1, total: 1 }]);
    const html = renderRecord(p, pactRecords(p, [], at), 'sai', record).html;
    expect(html).toContain('Your goals');
    expect(html).toContain('✓ Finish the project');
    expect(html).toContain('<td>1 of 1</td>');
    expect(await goals.record(p, p.members[1]!)).toBeUndefined();
    expect(renderRecord(p, pactRecords(p, [], at), 'ravi').html).not.toContain('Your goals');
  });
});

describe('the AI goal planner', () => {
  const ok = (parsed: unknown) => ({ status: 'completed', output: [], output_parsed: parsed });
  const fake = (parsed: unknown) => {
    const parse = vi.fn(async (_params: unknown) => ok(parsed));
    return { client: { responses: { parse } } as never, parse };
  };
  const g = (id: string, kind: string, target: number, unit = '', due = '') => ({ id, title: id, kind, target, unit, due });

  it('turns a proposal into goals and days for the dates asked', async () => {
    const { client, parse } = fake({
      status: 'ready', questions: '',
      goals: [g('chess-puzzles', 'count', 10, 'puzzles'), g('project', 'task', 1, 'x', '2026-12-18')],
      days: [{ date: '2026-12-15', items: [{ goalId: 'chess-puzzles', amount: 3, note: '' }, { goalId: 'ghost', amount: 1, note: '' }] }],
      summary: ' Tue: 3 puzzles ',
    });
    const r = await new GptGoalPlanner(client, 'gpt-5.5').plan({ name: 'Sai', now: 'Tuesday', weekStart: WEEK, from: '2026-12-15', workouts: '', lastWeek: '', turns: [{ role: 'user', text: '10 puzzles', at: 'x' }] });
    expect(r).toEqual({
      status: 'ready',
      goals: [{ id: 'chess-puzzles', title: 'chess-puzzles', kind: 'count', target: 10, unit: 'puzzles' }, { id: 'project', title: 'project', kind: 'task', target: 1, due: '2026-12-18' }],
      days: { '2026-12-15': [{ goalId: 'chess-puzzles', amount: 3 }] },
      summary: 'Tue: 3 puzzles',
    });
    const params = parse.mock.calls[0]![0] as unknown as { model: string; input: { role: string; content: string }[] };
    expect(params.model).toBe('gpt-5.5');
    expect(params.input[0]!.content).toContain('Plan these dates: 2026-12-15, 2026-12-16');
    expect(params.input.at(-1)).toEqual({ role: 'user', content: '10 puzzles' });
  });

  it('passes questions through, and reads progress messages', async () => {
    const asked = await new GptGoalPlanner(fake({ status: 'ask', questions: ' 1. Which days? ', goals: [], days: [], summary: '' }).client, 'm')
      .plan({ name: 'Sai', now: '', weekStart: WEEK, from: WEEK, workouts: '', lastWeek: '', turns: [] });
    expect(asked).toEqual({ status: 'ask', questions: '1. Which days?' });

    const { client } = fake({ handled: true, logs: [{ goalId: 'study', date: '2026-12-16', amount: 90, note: '' }], changed: false, goals: [], add: [], remove: [], reply: 'Logged 1.5 h.' });
    const r = await new GptGoalPlanner(client, 'm').intake({ name: 'Sai', now: '', today: '2026-12-16', weekStart: WEEK, goals: '', plan: '', current: { goals: GOALS, days: {} }, message: 'studied 1.5h', history: [] });
    expect(r).toEqual({ handled: true, logs: [{ goalId: 'study', date: '2026-12-16', amount: 90 }], reply: 'Logged 1.5 h.' });
  });

  it('keeps a new goal with a long id and title, and its plan items still point at it', async () => {
    const id = 'Scan_Atula-Advaith-Vedanth-passports-and-self-attest-ours'; // 57 characters, odd case
    const title = 'Take scan of Atula, Advaith and Vedanth passport. Self-attest me and wife\'s passport'; // 85
    const { client } = fake({
      handled: true, logs: [], changed: true,
      goals: [...GOALS.map((x) => ({ ...x, unit: x.unit ?? '', due: x.due ?? '' })), { id, title, kind: 'task', target: 1, unit: '', due: '2026-12-16' }],
      add: [{ date: '2026-12-16', goalId: id, amount: 0, note: '' }], remove: [], reply: 'Added for today.',
    });
    const r = await new GptGoalPlanner(client, 'm').intake({ name: 'Sai', now: '', today: '2026-12-16', weekStart: WEEK, goals: '', plan: '', current: { goals: GOALS, days: {} }, message: title, history: [] });
    const added = r.change!.goals.at(-1)!;
    expect(added).toMatchObject({ id: 'scan-atula-advaith-vedanth-pas', kind: 'task', due: '2026-12-16' });
    expect(added.title).toHaveLength(80);
    expect(r.change!.add).toEqual([{ date: '2026-12-16', goalId: added.id }]);
  });
});
