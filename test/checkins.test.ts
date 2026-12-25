import { describe, expect, it, vi } from 'vitest';
import type { Coach } from '../src/chat/coach';
import { Conversation } from '../src/chat/conversation';
import { payee } from '../src/checkin/model';
import { CheckInService, isPaidCommand, parseCommand, parsePayload } from '../src/checkin/service';
import { Notifier } from '../src/notify/notifier';
import { DAYS, DEFAULT_WEEK, type Day, type Pact } from '../src/pact/model';
import type { PlannedDay, WeekPlan } from '../src/plan/model';
import { RoutineService } from '../src/routine/service';
import { MemoryStore } from '../src/store/memory';
import type { OutboundNotification } from '../src/whatsapp/types';
import { createHandlers } from '../src/work/handlers';
import { WorkRunner } from '../src/work/runner';
import { silentLogger } from './helpers';

// DEFAULT_WEEK: Mon workout, Tue workout, Wed light, Thu workout, Fri optional, Sat challenge, Sun optional.
const SAI = '15550000001';
const RAVI = '15550000002';
const TEMPLATES = { language: 'en', partnerUpdate: 'partner_update', eveningReminder: 'evening_reminder', weeklySummary: 'weekly_summary' };

function pact(): Pact {
  const member = (id: string, name: string, phone: string, charity: string) => ({
    id, name, phone, timeZone: 'America/Los_Angeles', morningCard: '06:30', charity: { name: charity }, stake: { amount: 5, currency: 'USD' as const },
  });
  return {
    id: 'crew', name: 'Crew',
    members: [member('sai', 'Sai', SAI, 'Food bank'), member('ravi', 'Ravi', RAVI, 'Animal shelter')],
    week: DEFAULT_WEEK, training: { minutes: 15, notes: '' }, startsOn: '2026-12-07',
    createdAt: 'x', updatedAt: 'x',
  };
}

const day = (title: string): PlannedDay => ({ title, minutes: 15, exercises: [{ name: 'Squats', detail: '3 x 12' }], notes: '' });
const plan = (weekStart: string): WeekPlan => ({
  id: `crew.${weekStart}`, pactId: 'crew', weekStart,
  days: Object.fromEntries(DAYS.map((d) => [d, day(`Title ${d}`)])) as Record<Day, PlannedDay>,
  source: 'ai', createdAt: 'x', updatedAt: 'x',
});

/** Pacific time (UTC-8 in December) to an ISO instant. */
const pst = (date: string, time: string) => new Date(`${date}T${time}:00-08:00`).toISOString();

async function setup(at = pst('2026-12-09', '10:00')) {
  let clock = new Date(at);
  const now = () => clock;
  const store = new MemoryStore(now);
  await store.createPact(pact());
  await store.createPlan(plan('2026-12-07'));
  const sent: OutboundNotification[] = [];
  const enqueue = async (id: string, n: OutboundNotification) => {
    if (!(await store.addWork('outbox', id, n))) return false;
    sent.push({ ...n, requestId: id } as OutboundNotification);
    return true;
  };
  const notifier = new Notifier(store, enqueue, TEMPLATES, now);
  const coach = { configured: true, answer: vi.fn<Coach['answer']>(async () => 'You did 2 of 4 so far.') };
  const checkIns = new CheckInService(store, now);
  const conversation = new Conversation(store, checkIns, coach, notifier, enqueue, silentLogger, now);
  const routine = new RoutineService(store, notifier, silentLogger, now);
  const say = (text: string, id: string, payload?: string, from = SAI) =>
    conversation.handle({ messageId: id, from, type: payload ? 'button' : 'text', text, ...(payload ? { payload } : {}) });
  const p = pact();
  return {
    store, sent, coach, checkIns, conversation, routine, say, pact: p, sai: p.members[0]!, ravi: p.members[1]!,
    setClock: (date: string, time: string) => (clock = new Date(pst(date, time))),
    last: () => sent.at(-1)!,
  };
}

describe('parsing', () => {
  it('reads button payloads and typed words', () => {
    expect(parsePayload('swap:2026-12-08')).toEqual({ action: 'swap', date: '2026-12-08' });
    expect(parsePayload('steps:2026-12-08')).toEqual({ action: 'steps', date: '2026-12-08' });
    expect(parsePayload('done:soon')).toBeUndefined();
    expect(parseCommand(' Done! ')).toBe('done');
    expect(parseCommand('excused')).toBe('excuse');
    for (const t of ['steps', '10k steps', 'walked 10k', 'I walked 10,000 steps', '10000 steps', 'Walked 10k steps today.']) expect(parseCommand(t), t).toBe('steps');
    expect(parseCommand('done with today?')).toBeUndefined();
    expect(parseCommand('how many steps did Ravi do')).toBeUndefined();
    expect(isPaidCommand('PAID')).toBe(true);
    expect(isPaidCommand('I have paid.')).toBe(true);
    expect(isPaidCommand('who paid?')).toBe(false);
  });

  it('pays misses to the charity the partner picked', () => {
    const p = pact();
    expect(payee(p, p.members[0]!).charity.name).toBe('Animal shelter');
    expect(payee(p, p.members[1]!).charity.name).toBe('Food bank');
  });
});

describe('check-in rules', () => {
  it('logs done on a required day, with the week\'s progress, and says so once', async () => {
    const { checkIns, pact, sai, store } = await setup();
    const first = await checkIns.checkIn(pact, sai, 'done', '2026-12-09', 'button', 'm1');
    expect(first.reply).toContain('Wednesday is done');
    expect(first.reply).toContain('1 of 5 required days');
    expect(first.news).toBe('Sai finished Wednesday ✅');
    expect(await store.listCheckIns('crew', '2026-12-07')).toMatchObject([{ id: 'crew.sai.2026-12-09', status: 'done', via: 'button' }]);

    const again = await checkIns.checkIn(pact, sai, 'steps', '2026-12-09', 'button', 'm2');
    expect(again.reply).toContain('already logged');
    expect(again.news).toBeUndefined();
    // The same message redelivered gets the first answer, not "already logged".
    expect((await checkIns.checkIn(pact, sai, 'done', '2026-12-09', 'button', 'm1')).reply).toBe(first.reply);
  });

  it('counts 10,000 steps as done', async () => {
    const { checkIns, pact, sai, store } = await setup();
    const r = await checkIns.checkIn(pact, sai, 'steps', '2026-12-09', 'text', 'm1');
    expect(r.reply).toContain('done with 10,000 steps');
    expect(r.reply).toContain('1 of 5 required days');
    expect(r.news).toBe('Sai finished Wednesday with 10,000 steps 🚶');
    expect((await store.listCheckIns('crew', '2026-12-07'))[0]).toMatchObject({ status: 'steps' });
  });

  it('keeps a day open until 9 the next morning, then closes it', async () => {
    const { checkIns, pact, sai, setClock } = await setup(pst('2026-12-10', '08:59'));
    expect((await checkIns.checkIn(pact, sai, 'done', '2026-12-09', 'button', 'm1')).reply).toContain('Logged');
    setClock('2026-12-10', '09:00');
    expect((await checkIns.checkIn(pact, sai, 'excuse', '2026-12-08', 'button', 'm2')).reply).toContain('closed at 09:00');
    expect((await checkIns.checkIn(pact, sai, 'done', '2026-12-11', 'button', 'm3')).reply).toContain("hasn't started");
  });

  it('swaps to the next free optional day of the week, which then counts', async () => {
    const { checkIns, pact, sai, store, setClock } = await setup(pst('2026-12-09', '08:00'));
    expect((await checkIns.checkIn(pact, sai, 'swap', '2026-12-09', 'button', 'm1')).reply).toContain('moves to Friday 2026-12-11');
    // Tuesday (still open until 9) can only go to Sunday now: Friday is taken.
    expect((await checkIns.checkIn(pact, sai, 'swap', '2026-12-08', 'button', 'm2')).reply).toContain('moves to Sunday');
    expect(await store.listCheckIns('crew', '2026-12-07')).toMatchObject([
      { date: '2026-12-08', status: 'swapped', swappedTo: '2026-12-13' },
      { date: '2026-12-09', status: 'swapped', swappedTo: '2026-12-11' },
    ]);
    setClock('2026-12-10', '10:00');
    expect((await checkIns.checkIn(pact, sai, 'swap', '2026-12-10', 'button', 'm3')).reply).toContain('no optional day left');
    // Friday is now required for Sai: excusing it is allowed.
    setClock('2026-12-11', '10:00');
    expect((await checkIns.checkIn(pact, sai, 'excuse', '2026-12-11', 'button', 'm4')).news).toBe('Sai is excused for Friday');
  });

  it('turns away swaps and excuses on optional days, and welcomes a bonus', async () => {
    const { checkIns, pact, sai } = await setup(pst('2026-12-11', '10:00')); // Friday
    expect((await checkIns.checkIn(pact, sai, 'excuse', '2026-12-11', 'button', 'm1')).reply).toContain('optional day');
    expect((await checkIns.checkIn(pact, sai, 'done', '2026-12-11', 'button', 'm2')).reply).toContain('bonus');
  });

  it('keeps a done day done', async () => {
    const { checkIns, pact, sai } = await setup();
    await checkIns.checkIn(pact, sai, 'done', '2026-12-09', 'button', 'm1');
    expect((await checkIns.checkIn(pact, sai, 'excuse', '2026-12-09', 'button', 'm2')).reply).toContain('stays that way');
  });
});

describe('the daily routine', () => {
  it('closes a required day with nothing logged at 9 the next morning, and tells everyone', async () => {
    const { routine, store, sent, setClock } = await setup(pst('2026-12-10', '08:45'));
    await store.recordInbound(RAVI, pst('2026-12-10', '07:00')); // Ravi wrote this morning: he gets text
    // Sai checked in on Monday and was excused on Tuesday; Ravi did nothing.
    await store.putCheckIn({ id: 'crew.sai.2026-12-07', pactId: 'crew', memberId: 'sai', date: '2026-12-07', weekStart: '2026-12-07', status: 'done', at: 'x', via: 'button', messageId: 'a' });
    await store.putCheckIn({ id: 'crew.sai.2026-12-08', pactId: 'crew', memberId: 'sai', date: '2026-12-08', weekStart: '2026-12-07', status: 'excused', at: 'x', via: 'button', messageId: 'b' });
    expect((await routine.run()).misses).toBe(2); // Ravi: Mon, Tue. Wednesday is open until 9.

    setClock('2026-12-10', '09:15');
    expect((await routine.run()).misses).toBe(2); // Wednesday, for both
    expect((await routine.run()).misses).toBe(0); // recorded once

    const saiWed = (await store.listCheckIns('crew', '2026-12-07')).find((c) => c.id === 'crew.sai.2026-12-09');
    expect(saiWed).toMatchObject({ status: 'missed', via: 'app', owed: { amount: 5, currency: 'USD', charity: 'Animal shelter' } });

    const toSai = sent.find((s) => s.requestId === 'miss:crew.sai.2026-12-09:sai')!;
    expect(toSai.template).toMatchObject({ name: 'partner_update' }); // Sai hasn't written: template
    const params = (toSai.template!.components![0] as { parameters: Array<{ text: string }> }).parameters.map((x) => x.text);
    expect(params).toEqual(['Sai', "You missed Wednesday 2026-12-09, so you owe $5 to Animal shelter. Your total owed is now $5. Send PAID once you've donated"]);
    const toRavi = sent.find((s) => s.requestId === 'miss:crew.sai.2026-12-09:ravi')!;
    expect(toRavi.text).toBe('📣 *Pact update*\n\nSai missed Wednesday 2026-12-09, so they owe $5 to Animal shelter. Their total owed is now $5');
  });

  it("adds up a member's unpaid misses in the miss message, and starts again after PAID", async () => {
    const { routine, sent, say, setClock } = await setup(pst('2026-12-09', '10:00'));
    const missed = (date: string, to: string) => JSON.stringify(sent.find((s) => s.requestId === `miss:crew.ravi.${date}:${to}`));
    await routine.run(); // Monday and Tuesday
    expect(missed('2026-12-07', 'sai')).toContain('Their total owed is now $5"');
    expect(missed('2026-12-08', 'sai')).toContain('Their total owed is now $10"');
    expect(missed('2026-12-08', 'ravi')).toContain('Your total owed is now $10. Send PAID');

    await say('paid', 'p1', undefined, RAVI);
    setClock('2026-12-10', '10:00');
    await routine.run(); // Wednesday
    expect(missed('2026-12-09', 'sai')).toContain('Their total owed is now $5"');
  });

  it('holds nothing against a day with no plan, an optional day, or a day before the start', async () => {
    const { routine, store } = await setup(pst('2026-12-08', '10:00'));
    await store.plans.clear();
    expect((await routine.run()).misses).toBe(0); // Monday closed, but there was no plan
    const second = await setup(pst('2026-12-12', '10:00'));
    const p = { ...pact(), startsOn: '2026-12-11' };
    await second.store.replacePact(p, (await second.store.getPact('crew'))!.version);
    expect((await second.routine.run()).misses).toBe(0); // only Friday (optional) has closed since the start
  });

  it('reminds at 8 pm on a required day with nothing logged, once, with Done / Steps / Excuse buttons', async () => {
    const { routine, sent, say, setClock } = await setup(pst('2026-12-10', '19:50'));
    expect((await routine.run()).reminders).toBe(0);
    await say('done', 'r1', undefined, RAVI); // Ravi checks in: no reminder for him
    setClock('2026-12-10', '20:05');
    expect((await routine.run()).reminders).toBe(1);
    expect((await routine.run()).reminders).toBe(0);
    const reminder = sent.find((s) => s.requestId === 'reminder:crew:sai:2026-12-10')!;
    expect(reminder.template?.name).toBe('evening_reminder');
    const [body, ...buttons] = reminder.template!.components! as Array<{ parameters: Array<{ text?: string; payload?: string }> }>;
    expect(body!.parameters.map((x) => x.text)).toEqual(['Sai', 'Thursday · Workout day: Title thu']);
    expect(buttons.map((b) => b.parameters[0]!.payload)).toEqual(['done:2026-12-10', 'steps:2026-12-10', 'excuse:2026-12-10']);
    expect(sent.some((s) => s.requestId === 'reminder:crew:ravi:2026-12-10')).toBe(false);
  });

  it('sends the reminder as a message with reply buttons to someone who wrote in the last 24 hours', async () => {
    const { routine, sent, store } = await setup(pst('2026-12-10', '20:05'));
    await store.recordInbound(SAI, pst('2026-12-10', '07:00'));
    await routine.run();
    const reminder = sent.find((s) => s.requestId === 'reminder:crew:sai:2026-12-10')!;
    expect(reminder.template).toBeUndefined();
    expect(reminder.text).toBe('⏰ *Evening reminder*\n\nYou haven\'t checked in yet for today:\n*Thursday · Workout day: Title thu*\n\nTap a button below, or send "swap". The day stays open until 09:00 tomorrow.');
    expect(reminder.buttons).toEqual([
      { id: 'done:2026-12-10', title: 'Done ✅' },
      { id: 'steps:2026-12-10', title: 'Walked 10k 🚶' },
      { id: 'excuse:2026-12-10', title: 'Excuse' },
    ]);
  });

  it('sends the weekly summary on Sunday evening', async () => {
    const { routine, store, sent, say, setClock } = await setup(pst('2026-12-12', '10:00'));
    await store.createPlan(plan('2026-12-14'));
    await say('steps', 's1'); // Sai, Saturday, with steps
    setClock('2026-12-13', '18:30');
    const r = await routine.run();
    expect(r.summaries).toBe(2);
    const toSai = sent.find((s) => s.requestId === 'summary:crew:sai:2026-12-07')!;
    const params = (toSai.template!.components![0] as { parameters: Array<{ text: string }> }).parameters.map((x) => x.text);
    expect(params[0]).toBe('Sai');
    expect(params[1]).toBe('▸ Sai: 1 of 5 done (1 with steps), 4 missed ($20)  ▸ Ravi: 0 of 5 done, 5 missed ($25)  ▸ Still unpaid: Sai $20, Ravi $25');
    expect(params[2]).toBe('▸ Mon: Title mon  ▸ Tue: Title tue  ▸ Wed: Title wed  ▸ Thu: Title thu  ▸ Fri: Title fri  ▸ Sat: Title sat  ▸ Sun: Title sun');
    // Sai last wrote 32 hours earlier, outside the 24-hour window, so it's the template, not text.
    expect(toSai.text).toBeUndefined();
  });
});

describe('the conversation', () => {
  it('answers a tap and tells partners: text inside their 24 hours, template outside', async () => {
    const { say, sent, store } = await setup();
    await say('Done', 'tap1', 'done:2026-12-09');
    expect(sent[0]).toMatchObject({ requestId: 'reply:tap1', to: SAI, text: expect.stringContaining('Logged ✅') });
    expect(sent[1]).toMatchObject({ requestId: 'partner:tap1:ravi', to: RAVI, template: { name: 'partner_update' } });

    await store.recordInbound(RAVI, pst('2026-12-09', '08:00'));
    await say('excuse', 'typed1'); // today, already done
    expect(sent.at(-1)!.text).toContain('stays that way');
  });

  it('marks misses paid when the member says PAID', async () => {
    const { say, sent, routine, setClock, store } = await setup(pst('2026-12-09', '10:00'));
    await routine.run(); // Mon and Tue missed for both
    await say('paid', 'p1');
    expect(sent.find((s) => s.requestId === 'reply:p1')!.text).toBe("Thanks, Sai. Marked as paid: $10 to Animal shelter for 2 missed days. You're all square.");
    expect((await store.listOwed('crew')).map((c) => c.memberId)).toEqual(['ravi', 'ravi']);
    setClock('2026-12-09', '11:00');
    await say('paid', 'p2');
    expect(sent.find((s) => s.requestId === 'reply:p2')!.text).toContain("don't owe anything");
  });

  it('sends questions to the coach with the facts and the recent conversation', async () => {
    const { say, sent, coach, checkIns, pact, sai, setClock, routine } = await setup(pst('2026-12-08', '08:00'));
    await checkIns.checkIn(pact, sai, 'done', '2026-12-07', 'button', 'x1');
    await checkIns.checkIn(pact, sai, 'swap', '2026-12-08', 'button', 'x2');
    setClock('2026-12-09', '10:00');
    await routine.run(); // Ravi missed Mon and Tue
    await say('summarize my week', 'q1');
    expect(sent.find((s) => s.requestId === 'reply:q1')).toMatchObject({ text: 'You did 2 of 4 so far.' });

    const { question, facts, history } = coach.answer.mock.calls[0]![0];
    expect(question).toBe('summarize my week');
    expect(history).toEqual([]);
    expect(facts).toContain('You are talking with Sai');
    expect(facts).toContain('A missed required day costs them $5, paid to Animal shelter (picked by Ravi)');
    expect(facts).toContain('- Mon 2026-12-07, workout, "Title mon", 15 min: Squats. Sai done; Ravi missed, owes $5 (unpaid).');
    expect(facts).toContain('Sai swapped to Friday 2026-12-11');
    expect(facts).toContain("Sai upcoming (required: Tuesday's workout was swapped here)");
    expect(facts).toContain('Wed 2026-12-09, light, "Title wed", 15 min: Squats. Sai no check-in yet today; Ravi no check-in yet today.');
    expect(facts).toContain('- Ravi owes $10 to Food bank, for Monday 2026-12-07, Tuesday 2026-12-08.');
    expect(facts).toContain('Last week (Monday 2026-11-30');

    await say('and Ravi?', 'q2');
    expect(coach.answer.mock.calls[1]![0].history).toMatchObject([
      { role: 'user', text: 'summarize my week' },
      { role: 'assistant', text: 'You did 2 of 4 so far.' },
    ]);
  });

  it('says sorry when the coach fails, and answers help and strangers without it', async () => {
    const { say, sent, coach, conversation } = await setup();
    coach.answer.mockRejectedValueOnce(new Error('timeout'));
    await say('how did Ravi do?', 'q1');
    expect(sent.at(-1)!.text).toContain("couldn't answer");

    await say('help', 'q2');
    expect(sent.at(-1)!.text).toContain('help pact');

    await conversation.handle({ messageId: 'q3', from: '15559999999', type: 'text', text: 'hi' });
    expect(sent.at(-1)).toMatchObject({ to: '15559999999', text: expect.stringContaining("isn't signed up for Daily Reps yet") });
    expect(coach.answer).toHaveBeenCalledTimes(1);
  });
});

describe('replies through the outbox', () => {
  it('sends text replies as text, once per incoming message', async () => {
    const store = new MemoryStore();
    await store.createPact(pact());
    const whatsapp = { sendTemplate: vi.fn(async () => 'wamid.T'), sendText: vi.fn(async () => 'wamid.X'), sendButtons: vi.fn(async () => 'wamid.B') };
    let conversation: Conversation | undefined;
    const runner = new WorkRunner(store, createHandlers({ store, whatsapp, logger: silentLogger, conversation: () => conversation! }), silentLogger);
    const enqueue = (id: string, n: OutboundNotification) => runner.submit('outbox', id, n);
    const coach = { configured: false, answer: vi.fn() };
    conversation = new Conversation(store, new CheckInService(store), coach, new Notifier(store, enqueue, TEMPLATES), enqueue, silentLogger);

    const event = { kind: 'message' as const, messageId: 'wamid.IN', from: SAI, timestamp: '1700000000', type: 'text', text: 'help' };
    await runner.submit('inbox', 'message:wamid.IN', event);
    await runner.drain();
    expect(whatsapp.sendText).toHaveBeenCalledWith(SAI, expect.stringContaining("Daily Reps helps you with two things"), undefined);
    expect(await store.getMessage('wamid.X')).toMatchObject({ template: 'text', requestId: 'reply:wamid.IN' });
    expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
  });
});
