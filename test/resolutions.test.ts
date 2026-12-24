import { describe, expect, it, vi } from 'vitest';
import {
  carryOver,
  goalWeekId,
  goalYearId,
  progressOf,
  resolutionProgress,
  type Goal,
  type GoalWeek,
  type GoalYear,
  type Resolution,
  type ResolutionSources,
} from '../src/goals/model';
import type { GoalPlanner, IntakeResult, PlanResult, ResolutionsResult } from '../src/goals/planner';
import { GoalService, isResolutionsCommand, resolutionYear, yearReviewText } from '../src/goals/service';
import { Notifier } from '../src/notify/notifier';
import { DEFAULT_WEEK, type Pact } from '../src/pact/model';
import { MemoryStore } from '../src/store/memory';
import type { OutboundNotification } from '../src/whatsapp/types';
import { silentLogger } from './helpers';

const TEMPLATES = { language: 'en', partnerUpdate: 'partner_update', eveningReminder: 'evening_reminder', weeklySummary: 'weekly_summary' };
const pst = (date: string, time: string) => new Date(`${date}T${time}:00-08:00`);
const SAI = '15550000001';

function pact(): Pact & { startsOn: string } {
  const member = (id: string, name: string, phone: string) => ({
    id, name, phone, timeZone: 'America/Los_Angeles', morningCard: '06:30', charity: { name: 'Food bank' }, stake: { amount: 5, currency: 'USD' as const },
  });
  return {
    id: 'crew', name: 'Crew', members: [member('sai', 'Sai', SAI), member('ravi', 'Ravi', '15550000002')],
    week: DEFAULT_WEEK, training: { minutes: 15, notes: '' }, startsOn: '2026-11-30', createdAt: 'x', updatedAt: 'x',
  };
}

const RESOLUTIONS: Resolution[] = [
  { id: 'read-24-books', title: 'Read 24 books', kind: 'count', target: 24, unit: 'books' },
  { id: 'guitar', title: '100 hours of guitar', kind: 'time', target: 6000 },
  { id: 'run-150-days', title: 'Run on 150 days', kind: 'days', target: 150 },
  { id: 'half-marathon', title: 'Run a half marathon', kind: 'milestone', target: 1, due: '2027-10-15' },
  { id: 'sleep-well', title: 'Sleep well', kind: 'weeks', target: 40 },
];

const year = (y: number, extra: Partial<GoalYear> = {}): GoalYear => ({
  id: goalYearId('crew', 'sai', y), type: 'year', pactId: 'crew', memberId: 'sai', year: y, resolutions: RESOLUTIONS, log: [], createdAt: 'x', updatedAt: 'x', ...extra,
});

const GOALS: Goal[] = [
  { id: 'reading', title: 'Finish a book', kind: 'count', target: 1, unit: 'books', resolutionId: 'read-24-books' },
  { id: 'guitar-practice', title: 'Guitar practice', kind: 'time', target: 120, resolutionId: 'guitar' },
  { id: 'runs', title: 'Runs', kind: 'days', target: 3, resolutionId: 'run-150-days' },
  { id: 'register', title: 'Register for the race', kind: 'task', target: 1, resolutionId: 'half-marathon' },
  { id: 'sleep', title: 'Good sleep', kind: 'daily', target: 2, resolutionId: 'sleep-well' },
  { id: 'workout', title: 'Workout', kind: 'workout', target: 0, resolutionId: 'run-150-days' },
  { id: 'chess', title: 'Chess', kind: 'count', target: 5, unit: 'puzzles' },
];

const log = (goalId: string, date: string, amount: number, messageId = `m-${goalId}-${date}`) => ({ goalId, date, amount, at: 'x', messageId });

function week(weekStart: string, extra: Partial<GoalWeek> = {}): GoalWeek {
  return { id: goalWeekId('crew', 'sai', weekStart), pactId: 'crew', memberId: 'sai', weekStart, goals: GOALS, days: {}, log: [], createdAt: 'x', updatedAt: 'x', ...extra };
}

function fakePlanner(o: { plans?: PlanResult[]; intakes?: IntakeResult[]; years?: ResolutionsResult[] } = {}) {
  return {
    configured: true,
    plan: vi.fn<GoalPlanner['plan']>(async () => o.plans!.shift()!),
    intake: vi.fn<GoalPlanner['intake']>(async () => o.intakes!.shift()!),
    resolutions: vi.fn<GoalPlanner['resolutions']>(async () => o.years!.shift()!),
  };
}

async function setup(at: Date, planner = fakePlanner(), inWindow = true) {
  const store = new MemoryStore(() => at);
  await store.createPact(pact());
  if (inWindow) await store.recordInbound(SAI, new Date(at.getTime() - 3600_000).toISOString());
  const sent: OutboundNotification[] = [];
  const enqueue = async (id: string, n: OutboundNotification) => {
    if (!(await store.addWork('outbox', id, n))) return false;
    sent.push({ ...n, requestId: id } as OutboundNotification);
    return true;
  };
  const notifier = new Notifier(store, enqueue, TEMPLATES, () => at);
  const goals = new GoalService(store, planner, notifier, silentLogger, () => at);
  const member = pact().members[0]!;
  const say = (text: string, id: string) => goals.handle(pact(), member, text, id);
  return { store, goals, planner, sent, say, member };
}

describe('resolution progress', () => {
  // Two weeks: one across the new year (only its 2027 days count), one in January.
  const src: ResolutionSources = {
    log: [
      { resolutionId: 'read-24-books', date: '2027-01-10', amount: 1, at: 'x', messageId: 'd1' },
      { resolutionId: 'run-150-days', date: '2027-01-09', amount: 1, at: 'x', messageId: 'd2' },
    ],
    weeks: [
      week('2026-12-28', { log: [log('reading', '2026-12-31', 1), log('reading', '2027-01-02', 1), log('guitar-practice', '2027-01-01', 60)] }),
      week('2027-01-04', {
        log: [log('runs', '2027-01-05', 1), log('runs', '2027-01-07', 1), log('runs', '2027-01-09', 1), log('sleep', '2027-01-05', 1), log('sleep', '2027-01-06', 1), log('register', '2027-01-06', 1)],
      }),
    ],
    workoutDates: ['2027-01-04', '2027-01-05', '2026-12-29'],
  };
  const of = (id: string, today = '2027-01-10') => resolutionProgress(RESOLUTIONS.find((r) => r.id === id)!, src, 2027, today);

  it('counts linked goals and direct logs within the year, for each kind', () => {
    expect(of('read-24-books')).toMatchObject({ done: 2, label: '2/24 books', status: 'on track', hit: false });
    expect(of('guitar').label).toBe('1 h/100 h');
    // Run days, each date once: runs Jan 5, 7, 9; Jan 9 logged straight too; the linked workout's check-ins Jan 4 and 5 (Dec 29 is last year).
    expect(of('run-150-days')).toMatchObject({ done: 4, label: '4/150 days' });
    expect(of('half-marathon')).toMatchObject({ done: 1, label: 'done', status: 'done', hit: true });
    expect(of('sleep-well')).toMatchObject({ done: 1, label: '1/40 weeks' }); // the week of Jan 4 hit 2 of 2 days
  });

  it('is on track at an even pace through the year, behind well below it', () => {
    expect(of('guitar', '2027-03-01').status).toBe('behind'); // 1 h of the ~16 h needed by March
    expect(of('read-24-books', '2027-01-20').status).toBe('on track'); // 2 books, ~1.3 needed
    expect(of('read-24-books', '2027-06-01').status).toBe('behind');
    // A year not started yet is on track; a milestone is behind only past its due date.
    expect(resolutionProgress(RESOLUTIONS[1]!, src, 2028, '2027-12-23').status).toBe('on track');
    expect(resolutionProgress({ ...RESOLUTIONS[3]!, due: '2027-01-05' }, { ...src, weeks: [] , log: [] }, 2027, '2027-01-10').status).toBe('behind');
  });

  it('keeps a goal linked when the week carries over', () => {
    const w = week('2027-01-04');
    const { goals } = carryOver(w.goals.map((g) => progressOf(g, w.log)), w.days, '2027-01-11', '2027-01-11');
    expect(goals.find((g) => g.id === 'reading')!.resolutionId).toBe('read-24-books');
  });
});

describe('resolution commands', () => {
  it('know the words, and set next year from December 15', () => {
    for (const t of ['resolutions', 'My resolutions', 'new year resolutions', "new year's resolutions", 'set resolutions', 'change my resolutions', 'plan my new year resolutions']) {
      expect(isResolutionsCommand(t), t).toBe(true);
    }
    for (const t of ['my goals', 'resolution for the dispute', 'read a book']) expect(isResolutionsCommand(t), t).toBe(false);
    expect(resolutionYear('2026-12-14')).toBe(2026);
    expect(resolutionYear('2026-12-15')).toBe(2027);
    expect(resolutionYear('2027-03-01')).toBe(2027);
  });
});

describe('setting resolutions in the chat', () => {
  it('asks, proposes, saves on ok, then shows where they stand', async () => {
    const proposal: Resolution[] = RESOLUTIONS.slice(0, 2);
    const planner = fakePlanner({
      years: [
        { status: 'ask', questions: '1. How many books did you read this year?' },
        { status: 'ready', resolutions: proposal, summary: 'Read 24 books: about 1 every 2 weeks\n100 h of guitar: 2 h a week' },
      ],
    });
    const { say, store } = await setup(pst('2026-12-23', '10:00'), planner);
    expect(await say('my resolutions', 'm1')).toContain("Let's set your resolutions for 2027.");
    expect(await say('read more, learn guitar', 'm2')).toBe('1. How many books did you read this year?');
    expect(await say('about 12', 'm3')).toBe('Read 24 books: about 1 every 2 weeks\n100 h of guitar: 2 h a week\n\nReply *ok* to save them, or tell me what to change.');
    expect(planner.resolutions.mock.calls[1]![0]).toMatchObject({ year: 2027, turns: [{ text: 'read more, learn guitar' }, { text: '1. How many books did you read this year?' }, { text: 'about 12' }] });

    const saved = await say('ok', 'm4');
    expect(saved).toContain('✅ Your 2027 resolutions are set: 2. They start on January 1.');
    expect((await store.getGoalYear(goalYearId('crew', 'sai', 2027)))!.resolutions).toEqual(proposal);
    expect((await store.getContact(SAI))?.planning).toBeUndefined();

    expect(await say('resolutions', 'm5')).toBe(
      ['🎆 *Your 2027 resolutions*', '▫️ Read 24 books: 0/24 books (on track)', '▫️ 100 hours of guitar: 0 min/100 h (on track)', '', 'They start on January 1.', '', 'Send *change resolutions* to change them.'].join('\n'),
    );
    // Changing them starts from what's set; cancel keeps it.
    expect(await say('change resolutions', 'm6')).toContain('Now: Read 24 books, 100 hours of guitar. Tell me what to change.');
    expect(await say('cancel', 'm7')).toBe('Okay, I stopped. Your resolutions stay as they were.');
    expect((await store.getGoalYear(goalYearId('crew', 'sai', 2027)))!.resolutions).toHaveLength(2);
  });
});

describe('resolutions driving the weeks', () => {
  it('gives week planning the resolutions, and keeps only real links', async () => {
    const planner = fakePlanner({
      plans: [
        {
          status: 'ready',
          goals: [
            { id: 'reading', title: 'Read', kind: 'count', target: 1, unit: 'books', resolutionId: 'read-24-books' },
            { id: 'chess', title: 'Chess', kind: 'count', target: 5, resolutionId: 'not-a-resolution' },
          ],
          days: {},
          summary: 'Mon: read',
        },
      ],
    });
    const { say, store } = await setup(pst('2027-01-04', '10:00'), planner);
    await store.saveGoalYear(year(2027));
    await say('plan my week', 'm1');
    await say('read and chess', 'm2');
    expect(planner.plan.mock.calls[0]![0].resolutions).toContain('- read-24-books: Read 24 books (count): 0/24 books so far in 2027, on track');
    await say('ok', 'm3');
    const goals = (await store.getGoalWeek(goalWeekId('crew', 'sai', '2027-01-04')))!.goals;
    expect(goals.map((g) => g.resolutionId)).toEqual(['read-24-books', undefined]);
  });

  it('moves the resolution when a linked goal is logged, and logs straight to the year once', async () => {
    const planner = fakePlanner({
      intakes: [
        { handled: true, logs: [{ goalId: 'reading', date: '2027-01-06', amount: 1 }], reply: 'Logged a book: 1/1 this week.' },
        { handled: true, logs: [{ goalId: 'res:half-marathon', date: '2027-01-06', amount: 1 }, { goalId: 'res:nope', date: '2027-01-06', amount: 1 }], reply: 'Huge! Marked the half marathon done.' },
        { handled: true, logs: [{ goalId: 'res:half-marathon', date: '2027-01-06', amount: 1 }], reply: 'Marked it done.' },
      ],
    });
    const { say, store } = await setup(pst('2027-01-06', '20:00'), planner);
    await store.saveGoalYear(year(2027));
    await store.saveGoalWeek(week('2027-01-04'));

    const reply = (await say('finished my book', 'm1'))!;
    expect(reply.split('\n')[0]).toBe('Logged a book: 1/1 this week.');
    expect(reply).toContain('📆 Read 24 books: 1/24 books this year (on track)');
    expect(planner.intake.mock.calls[0]![0].resolutions).toContain('read-24-books: Read 24 books');

    expect(await say('ran the half marathon!', 'm2')).toContain('📆 Run a half marathon: done this year (done)');
    // The same message again (a webhook retry) logs nothing twice.
    await say('ran the half marathon!', 'm2');
    expect((await store.getGoalYear(goalYearId('crew', 'sai', 2027)))!.log.map((l) => [l.resolutionId, l.messageId])).toEqual([['half-marathon', 'm2']]);
  });
});

describe('resolutions on the goals page', () => {
  it('shows this year and, from December 15, next year; saves with the version', async () => {
    const { goals, store, member } = await setup(pst('2026-12-23', '10:00'));
    await store.saveGoalYear(year(2026, { resolutions: RESOLUTIONS.slice(0, 1) }));
    const view = await goals.view(pact(), member);
    expect(view.years.map((y) => [y.year, y.resolutions.length])).toEqual([[2026, 1], [2027, 0]]);
    expect(view.linkYear).toBe(2026);
    expect(view.years[0]!.progress[0]).toMatchObject({ resolutionId: 'read-24-books', label: '0/24 books', status: 'behind' });

    const body = { resolutions: [{ title: 'Read 30 books', kind: 'count', target: 30, unit: 'books' }] };
    const res = await goals.saveYearFromPage(pact(), member, 2027, body, undefined);
    expect(res.status).toBe('ok');
    const saved = (await store.getGoalYear(goalYearId('crew', 'sai', 2027)))!;
    expect(saved.resolutions).toEqual([{ id: 'read-30-books', title: 'Read 30 books', kind: 'count', target: 30, unit: 'books' }]);
    expect((await goals.saveYearFromPage(pact(), member, 2027, body, 'old')).status).toBe('conflict');
    expect((await goals.saveYearFromPage(pact(), member, 2025, body, undefined)).status).toBe('readonly');
    const dup = { resolutions: [{ id: 'a', title: 'A', kind: 'count', target: 1 }, { id: 'a', title: 'B', kind: 'count', target: 1 }] };
    expect((await goals.saveYearFromPage(pact(), member, 2027, dup, saved.version)).status).toBe('invalid');
  });
});

describe('the monthly review', () => {
  it('goes out on the 1st, once, with last month and the year against pace', async () => {
    const { goals, store, sent } = await setup(pst('2027-02-01', '07:00'));
    await store.saveGoalYear(year(2027));
    await store.saveGoalWeek(week('2027-01-04', { log: [log('reading', '2027-01-06', 2), log('guitar-practice', '2027-01-07', 90)] }));
    expect(await goals.sendYearReview()).toEqual({ queued: 1, outsideWindow: 0 });
    expect(await goals.sendYearReview()).toEqual({ queued: 0, outsideWindow: 0 });
    expect(sent[0]!.requestId).toBe('yearreview:crew:sai:2027-01');
    const text = sent[0]!.text!;
    expect(text.split('\n')[0]).toBe('📆 *January in review*');
    expect(text).toContain('▫️ Read 24 books: 2 books in Jan · 2/24 books this year (on track)');
    expect(text).toContain('⚠️ 100 hours of guitar: 1.5 h in Jan · 1.5 h/100 h this year (behind)');
    expect(text).toContain('Furthest behind:');

    const later = await setup(pst('2027-02-02', '07:00'));
    await later.store.saveGoalYear(year(2027));
    expect(await later.goals.sendYearReview()).toEqual({ queued: 0, outsideWindow: 0 });
    const outside = await setup(pst('2027-02-01', '07:00'), fakePlanner(), false);
    await outside.store.saveGoalYear(year(2027));
    expect(await outside.goals.sendYearReview()).toEqual({ queued: 0, outsideWindow: 1 });
  });

  it('on January 1 recaps the year and invites next year', async () => {
    const { goals, store, sent } = await setup(pst('2027-01-01', '08:00'));
    await store.saveGoalYear(year(2026, { resolutions: RESOLUTIONS.slice(3, 4), log: [{ resolutionId: 'half-marathon', date: '2026-10-10', amount: 1, at: 'x', messageId: 'x' }] }));
    expect(await goals.sendYearReview()).toEqual({ queued: 1, outsideWindow: 0 });
    expect(sent[0]!.text).toContain('🎆 *Your 2026 in review*\n✅ Run a half marathon: done\n\n1 of 1 resolutions done. Send *my resolutions* to set 2027\'s.');
  });

  it('says so when everything is on pace', () => {
    const p = resolutionProgress(RESOLUTIONS[0]!, { log: [], weeks: [], workoutDates: [] }, 2027, '2027-01-05');
    expect(yearReviewText('2027-01', [{ p, month: 0 }])).toContain('Everything is on pace. Keep going!');
  });
});
