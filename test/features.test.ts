import { describe, expect, it, vi } from 'vitest';
import { renderRecord } from '../src/api/record-page';
import { renderWorkout } from '../src/api/workout-page';
import type { Coach } from '../src/chat/coach';
import { Conversation, parseCheer } from '../src/chat/conversation';
import { pactHelp } from '../src/chat/help';
import type { CheckIn, CheckInStatus } from '../src/checkin/model';
import { memberRecord, pactRecords, streakNews } from '../src/checkin/record';
import { bestOf, formatScore, higherIsBetter, parseScore } from '../src/checkin/score';
import { CheckInService } from '../src/checkin/service';
import { Catalog } from '../src/exercise/catalog';
import { Notifier } from '../src/notify/notifier';
import { DAYS, DEFAULT_WEEK, type Pact } from '../src/pact/model';
import { addDays, mondayOf, plannedDay, type PlannedDay } from '../src/plan/model';
import { GptPlanner } from '../src/plan/planner';
import { MemoryStore } from '../src/store/memory';
import type { OutboundNotification } from '../src/whatsapp/types';
import { silentLogger } from './helpers';

// DEFAULT_WEEK: Mon workout, Tue workout, Wed light, Thu workout, Fri optional, Sat challenge, Sun optional.
const TEMPLATES = { language: 'en', partnerUpdate: 'partner_update', eveningReminder: 'evening_reminder', weeklySummary: 'weekly_summary' };
const pst = (date: string, time: string) => new Date(`${date}T${time}:00-08:00`);
const SAI = '15550000001';
const RAVI = '15550000002';

function pact(week = DEFAULT_WEEK): Pact & { startsOn: string } {
  const member = (id: string, name: string, phone: string) => ({
    id, name, phone, timeZone: 'America/Los_Angeles', morningCard: '06:30', charity: { name: 'Food bank' }, stake: { amount: 5, currency: 'USD' as const },
  });
  return {
    id: 'crew', name: 'Crew', members: [member('sai', 'Sai', SAI), member('ravi', 'Ravi Kumar', RAVI)],
    week, training: { minutes: 15, notes: '' }, startsOn: '2026-11-30', createdAt: 'x', updatedAt: 'x',
  };
}
const EVERY_DAY = Object.fromEntries(DAYS.map((d) => [d, { slot: 'workout' }])) as Pact['week'];

const ci = (memberId: string, date: string, status: CheckInStatus, extra: Partial<CheckIn> = {}): CheckIn => ({
  id: `crew.${memberId}.${date}`, pactId: 'crew', memberId, date, weekStart: mondayOf(date), status, at: 'x', via: 'button', messageId: `m-${date}`, ...extra,
});

async function setup(at: Date, p: Pact = pact()) {
  const store = new MemoryStore(() => at);
  await store.createPact(p);
  const sent: OutboundNotification[] = [];
  const enqueue = async (id: string, n: OutboundNotification) => {
    if (!(await store.addWork('outbox', id, n))) return false;
    sent.push({ ...n, requestId: id } as OutboundNotification);
    return true;
  };
  const notifier = new Notifier(store, enqueue, TEMPLATES, () => at);
  const coach = { configured: true, answer: vi.fn<Coach['answer']>(async () => 'x') };
  const checkIns = new CheckInService(store, () => at);
  const conversation = new Conversation(store, checkIns, coach, notifier, enqueue, silentLogger, () => at);
  const say = (text: string, id: string, from = SAI) => conversation.handle({ messageId: id, from, type: 'text', text });
  return { store, sent, coach, checkIns, say, reply: (id: string) => sent.find((s) => s.requestId === `reply:${id}`)!.text! };
}

describe('scores', () => {
  it('reads what members text in', () => {
    expect(parseScore('score 142')).toEqual({ value: 142, unit: 'reps' });
    expect(parseScore('Score: 142 reps!')).toEqual({ value: 142, unit: 'reps' });
    expect(parseScore('my score plank 1:35')).toEqual({ value: 95, unit: 'seconds', what: 'plank' });
    expect(parseScore('score 40 push-ups')).toEqual({ value: 40, unit: 'reps', what: 'push-ups' });
    expect(parseScore('result 2 min wall sit')).toEqual({ value: 120, unit: 'seconds', what: 'wall sit' });
    expect(parseScore('pr 45s')).toEqual({ value: 45, unit: 'seconds' });
    expect(parseScore('score circuit 6:40')).toEqual({ value: 400, unit: 'seconds', what: 'circuit' });
    expect(parseScore('score 12 points')).toEqual({ value: 12, unit: 'points' });
    for (const no of ['142', 'what was my score', 'score', 'score 1:75', 'score high', 'scores are in']) expect(parseScore(no)).toBeUndefined();
  });

  it('formats them, and knows which way is better', () => {
    expect(formatScore({ value: 142, unit: 'reps' })).toBe('142 reps');
    expect(formatScore({ value: 95, unit: 'seconds', what: 'plank' })).toBe('plank 1:35');
    expect(formatScore({ value: 45, unit: 'seconds' })).toBe('45 s');
    expect(higherIsBetter({ unit: 'seconds', what: 'plank' })).toBe(true);
    expect(higherIsBetter({ unit: 'seconds', what: 'circuit' })).toBe(false);
    const times = [{ value: 400, unit: 'seconds' as const, what: 'circuit' }, { value: 380, unit: 'seconds' as const, what: 'circuit' }];
    expect(bestOf(times, times[0]!)!.value).toBe(380);
    expect(bestOf(times, { value: 1, unit: 'reps' })).toBeUndefined();
  });

  it('marks the day done, keeps one score per kind, and calls out a personal best', async () => {
    const { say, reply, sent, store } = await setup(pst('2026-12-05', '10:00')); // Saturday, the challenge
    await store.putCheckIn(ci('sai', '2026-12-01', 'done', { scores: [{ value: 130, unit: 'reps' }] }));
    await store.putCheckIn(ci('sai', '2026-12-02', 'done', { scores: [{ value: 120, unit: 'reps' }] }));

    await say('score 125', 's1');
    expect(reply('s1')).toBe('Scored 📊 125 reps for Saturday\'s challenge. Your best is 130 reps. Saturday is logged as done ✅');
    await say('score 142', 's2');
    expect(reply('s2')).toBe('Scored 📊 142 reps for Saturday\'s challenge. 🏆 A new personal best (was 130 reps)!');
    expect(sent.find((s) => s.requestId === 'partner:s2:ravi')!.template).toBeDefined(); // Ravi is told
    await say('score plank 1:35', 's3');
    expect(reply('s3')).toContain('Your first score of this kind is on the board.');

    const day = (await store.listCheckIns('crew', '2026-11-30')).find((c) => c.memberId === 'sai' && c.date === '2026-12-05')!;
    expect(day.status).toBe('done');
    expect(day.scores).toEqual([{ value: 142, unit: 'reps' }, { value: 95, unit: 'seconds', what: 'plank' }]);
  });

  it('goes on yesterday\'s challenge when it\'s sent the next morning', async () => {
    const { say, reply, store } = await setup(pst('2026-12-06', '08:00')); // Sunday before 09:00
    await say('score 99', 's1');
    expect(reply('s1')).toContain('for Saturday\'s challenge');
    expect((await store.listCheckIns('crew', '2026-11-30')).find((c) => c.date === '2026-12-05')!.scores).toEqual([{ value: 99, unit: 'reps' }]);
  });

  it('are shown to the coach and given to the planner', async () => {
    const { say, coach } = await setup(pst('2026-12-05', '10:00'));
    await say('score 142', 's1');
    await say('how did I do?', 'q1');
    expect(coach.answer.mock.calls[0]![0].facts).toContain('Sai done, scored 142 reps');

    const parse = vi.fn(async (_p: unknown) => ({
      status: 'completed', output: [],
      output_parsed: Object.fromEntries(DAYS.map((d) => [d, { title: 't', minutes: 1, exercises: [], notes: '', mind: '' }])),
    }));
    await new GptPlanner({ responses: { parse } } as never, 'm').planWeek({ pact: pact(), weekStart: '2026-12-07', recent: [], scores: ['2026-12-05 (Saturday, challenge): Sai 142 reps'] });
    const { input, instructions } = parse.mock.calls[0]![0] as { input: string; instructions: string };
    expect(input).toContain('- 2026-12-05 (Saturday, challenge): Sai 142 reps');
    expect(instructions).toContain('Every 4th week');
    expect(instructions).toContain('"mind"');
  });

  it('show on the track-record page, with a star on each personal best', () => {
    const p = pact();
    const checkIns = [
      ci('sai', '2026-12-05', 'done', { scores: [{ value: 142, unit: 'reps' }] }),
      ci('ravi', '2026-12-05', 'done', { scores: [{ value: 120, unit: 'reps' }] }),
      ci('sai', '2026-12-12', 'done', { scores: [{ value: 130, unit: 'reps' }] }),
    ];
    const records = pactRecords(p, checkIns, pst('2026-12-13', '10:00'));
    expect(records[0]!.bests).toEqual([{ date: '2026-12-05', score: { value: 142, unit: 'reps' } }]);
    const html = renderRecord(p, records, 'sai').html;
    expect(html).toContain('<h2>Challenge scores</h2>');
    expect(html).toContain('<tr><td>Dec 12</td><td>130 reps</td><td class="muted">–</td></tr>');
    expect(html).toContain('<tr><td>Dec 5</td><td>142 reps <span title="Personal best">★</span></td><td>120 reps <span title="Personal best">★</span></td></tr>');
    expect(renderRecord(p, pactRecords(p, [], pst('2026-12-13', '10:00')), 'sai').html).not.toContain('Challenge scores');
  });
});

describe('streaks', () => {
  it('tells the member and the pact at a milestone, and at a new best from 5 days', async () => {
    const p = pact(EVERY_DAY);
    const { store, say, reply, sent } = await setup(pst('2026-12-06', '10:00'), p);
    for (let d = '2026-11-30'; d < '2026-12-06'; d = addDays(d, 1)) await store.putCheckIn(ci('sai', d, 'done'));
    await say('done', 'd7'); // the 7th day in a row
    expect(reply('d7')).toContain('🔥 7 required days in a row. Keep it going!');
    expect(sent.find((s) => s.requestId === 'partner:d7:ravi')!.template!.components![0]).toMatchObject({
      parameters: [{ text: 'Ravi Kumar' }, { text: 'Sai finished Sunday ✅, and is on a 7-day streak 🔥' }],
    });

    const r = (days: CheckInStatus[], now: string) =>
      memberRecord(p, p.members[0]!, days.map((s, i) => ci('sai', addDays('2026-11-30', i), s)), pst(now, '23:00'));
    // A 3-day run, a miss, then 5: the 5th is a new best; the 4th isn't news.
    const run = ['done', 'done', 'done', 'missed', 'done', 'done', 'done', 'done', 'done'] as CheckInStatus[];
    expect(streakNews(r(run.slice(0, 8), '2026-12-07'), r(run, '2026-12-08'))).toEqual({ kind: 'best', days: 5 });
    expect(streakNews(r(run.slice(0, 7), '2026-12-06'), r(run.slice(0, 8), '2026-12-07'))).toBeUndefined();
  });
});

describe('cheers', () => {
  const partners = pact().members.slice(1);
  it('reads who to cheer and the message', () => {
    expect(parseCheer('cheer', partners)).toEqual({ to: partners });
    expect(parseCheer('Cheer Ravi', partners)).toEqual({ to: partners });
    expect(parseCheer('cheer ravi: you\'ve got this', partners)).toEqual({ to: partners, message: 'you\'ve got this' });
    expect(parseCheer('kudos to Ravi Kumar', partners)!.to).toEqual(partners);
    expect(parseCheer('👏 great week everyone', partners)).toEqual({ to: partners, message: 'great week everyone' });
    expect(parseCheer('cheer Hari', partners)).toEqual({ to: [] });
    expect(parseCheer('cheers for the plan', partners)).toBeUndefined();
    expect(parseCheer('Cheers to ravi', partners)).toEqual({ to: partners });
    expect(parseCheer('cheers ravi, great job', partners)).toEqual({ to: partners, message: 'great job' });
    expect(parseCheer('cheers', partners)).toBeUndefined(); // "thanks": the router decides
    expect(parseCheer('cheers mate', partners)).toBeUndefined();
    expect(parseCheer('how do I cheer', partners)).toBeUndefined();
  });

  it('sends the partner a pact update, and confirms', async () => {
    const { say, reply, sent, store } = await setup(pst('2026-12-05', '10:00'));
    await store.recordInbound(RAVI, pst('2026-12-05', '09:00').toISOString()); // Ravi wrote recently: plain text
    await say('cheer ravi you got this', 'c1');
    expect(reply('c1')).toBe('👏 Sent your cheer to Ravi Kumar:\n> Sai cheered you on 👏: "you got this"');
    expect(sent.find((s) => s.requestId === 'cheer:c1:ravi')).toMatchObject({ to: RAVI, text: '📣 *Pact update*\n\nSai cheered you on 👏: "you got this"' });
    await say('cheer Hari', 'c2');
    expect(reply('c2')).toContain('Ravi Kumar');
    const p = pact();
    expect(pactHelp(p, p.members[0]!, '2026-12-05')).toContain('"cheer"');
    expect(pactHelp(p, p.members[0]!, '2026-12-05')).toContain('"score 142"');
  });
});

describe('the calm-mind block', () => {
  it('is part of a day, optional in older plans, and shown on the Show me how page', () => {
    const day: PlannedDay = { title: 'Legs', minutes: 20, exercises: [], notes: '', mind: 'Box breathing, 2 min\nIn 4 s, hold 4 s, out 4 s, hold 4 s.' };
    expect(plannedDay.parse({ title: 'Old', minutes: 10, exercises: [], notes: '' }).mind).toBe('');
    const html = renderWorkout('Crew', '2026-12-07', day, Catalog.empty).html;
    expect(html).toContain('<section class="mind"><h2>🧘 Calm your mind</h2><p>Box breathing, 2 min\nIn 4 s, hold 4 s, out 4 s, hold 4 s.</p></section>');
    expect(renderWorkout('Crew', '2026-12-07', { ...day, mind: '' }, Catalog.empty).html).not.toContain('Calm your mind');
  });
});
