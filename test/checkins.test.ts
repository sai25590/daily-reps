import { describe, expect, it, vi } from 'vitest';
import type { Coach } from '../src/chat/coach';
import { Conversation } from '../src/chat/conversation';
import { CheckInService, parseCommand, parsePayload } from '../src/checkin/service';
import { DAYS, DEFAULT_WEEK, type Day, type Pact } from '../src/pact/model';
import type { PlannedDay, WeekPlan } from '../src/plan/model';
import { MemoryStore } from '../src/store/memory';
import type { OutboundNotification } from '../src/whatsapp/types';
import { createHandlers } from '../src/work/handlers';
import { WorkRunner } from '../src/work/runner';
import { silentLogger } from './helpers';

// DEFAULT_WEEK: Mon workout, Tue workout, Wed light, Thu workout, Fri optional, Sat challenge, Sun optional.
const SAI = '15550000001';
const RAVI = '915550000002';

function pact(): Pact {
  const member = (id: string, name: string, phone: string, timeZone: string) => ({
    id, name, phone, timeZone, morningCard: '06:30', charity: { name: 'Food bank' }, stake: { amount: 5, currency: 'USD' as const },
  });
  return {
    id: 'crew', name: 'Crew',
    members: [member('sai', 'Sai', SAI, 'America/Los_Angeles'), member('ravi', 'Ravi', RAVI, 'Asia/Kolkata')],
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

// Wednesday 2026-12-09 10:00 in Los Angeles (18:00 UTC); 23:30 Wednesday in Kolkata.
const WED = '2026-12-09T18:00:00Z';

async function setup(at = WED) {
  let clock = new Date(at);
  const now = () => clock;
  const store = new MemoryStore(now);
  await store.createPact(pact());
  await store.createPlan(plan('2026-12-07'));
  const sent: OutboundNotification[] = [];
  const coach = { configured: true, answer: vi.fn<Coach['answer']>(async () => 'You did 2 of 4 so far.') };
  const checkIns = new CheckInService(store, now);
  const conversation = new Conversation(store, checkIns, coach, async (id, n) => void sent.push({ ...n, requestId: id }), silentLogger, now);
  const say = (text: string, id = `m${sent.length}`, payload?: string) =>
    conversation.handle({ messageId: id, from: SAI, type: payload ? 'button' : 'text', text, ...(payload ? { payload } : {}) });
  const p = pact();
  const sai = p.members[0]!;
  return { store, sent, coach, checkIns, conversation, say, pact: p, sai, setClock: (t: string) => (clock = new Date(t)) };
}

describe('parsing check-ins', () => {
  it('reads button payloads and typed words', () => {
    expect(parsePayload('swap:2026-12-08')).toEqual({ action: 'swap', date: '2026-12-08' });
    expect(parsePayload('done:soon')).toBeUndefined();
    expect(parseCommand(' Done! ')).toBe('done');
    expect(parseCommand('excused')).toBe('excuse');
    expect(parseCommand('done with today?')).toBeUndefined();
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

    const again = await checkIns.checkIn(pact, sai, 'done', '2026-12-09', 'button', 'm2');
    expect(again.reply).toContain('already logged');
    expect(again.news).toBeUndefined();

    // The same message redelivered gets the first answer, not "already logged".
    expect((await checkIns.checkIn(pact, sai, 'done', '2026-12-09', 'button', 'm1')).reply).toBe(first.reply);
  });

  it('swaps to the next free optional day of the week, which then counts', async () => {
    const { checkIns, pact, sai, store } = await setup();
    const swap = await checkIns.checkIn(pact, sai, 'swap', '2026-12-09', 'button', 'm1');
    expect(swap.reply).toContain('moves to Friday 2026-12-11');
    expect(await store.listCheckIns('crew', '2026-12-07')).toMatchObject([{ status: 'swapped', swappedTo: '2026-12-11' }]);

    // Monday's workout can only go to Sunday now: Friday is taken.
    expect((await checkIns.checkIn(pact, sai, 'swap', '2026-12-07', 'button', 'm2')).reply).toContain('moves to Sunday');
    // Nothing left for Tuesday.
    expect((await checkIns.checkIn(pact, sai, 'swap', '2026-12-08', 'button', 'm3')).reply).toContain('no optional day left');
  });

  it('turns away swaps and excuses on optional days, and future or old cards', async () => {
    const { checkIns, pact, sai, setClock } = await setup('2026-12-11T18:00:00Z'); // Friday
    expect((await checkIns.checkIn(pact, sai, 'excuse', '2026-12-11', 'button', 'm1')).reply).toContain('optional day');
    expect((await checkIns.checkIn(pact, sai, 'done', '2026-12-11', 'button', 'm2')).reply).toContain('bonus');
    expect((await checkIns.checkIn(pact, sai, 'done', '2026-12-12', 'button', 'm3')).reply).toContain("hasn't started");
    setClock('2026-12-20T18:00:00Z');
    expect((await checkIns.checkIn(pact, sai, 'done', '2026-12-11', 'button', 'm4')).reply).toContain('more than a week ago');
  });

  it('keeps a done day done, and excuses a required one', async () => {
    const { checkIns, pact, sai } = await setup();
    await checkIns.checkIn(pact, sai, 'done', '2026-12-09', 'button', 'm1');
    expect((await checkIns.checkIn(pact, sai, 'excuse', '2026-12-09', 'button', 'm2')).reply).toContain('stays that way');
    const excuse = await checkIns.checkIn(pact, sai, 'excuse', '2026-12-08', 'button', 'm3');
    expect(excuse).toEqual({ reply: 'Excused for Tuesday. Rest up, and get well soon.', news: 'Sai is excused for Tuesday.' });
  });
});

describe('the conversation', () => {
  it('answers a button tap and tells partners who wrote in the last 24 hours', async () => {
    const { say, sent, store } = await setup();
    await say('Done', 'tap1', 'done:2026-12-09');
    expect(sent).toEqual([expect.objectContaining({ requestId: 'reply:tap1', to: SAI, text: expect.stringContaining('Logged ✅') })]);

    await store.recordInbound(RAVI, '2026-12-09T08:00:00Z');
    await say('excuse', 'typed1'); // typed: today, Wednesday... already done, so nothing changes
    expect(sent.at(-1)!.text).toContain('stays that way');
    await say('Swap', 'tap2', 'swap:2026-12-08');
    expect(sent.slice(-2)).toEqual([
      expect.objectContaining({ requestId: 'reply:tap2', to: SAI }),
      expect.objectContaining({ requestId: 'partner:tap2:ravi', to: RAVI, text: '📣 Sai moved Tuesday\'s workout to Friday.' }),
    ]);
  });

  it('sends questions to the coach with the pact\'s facts', async () => {
    const { say, sent, coach, checkIns, pact, sai } = await setup();
    await checkIns.checkIn(pact, sai, 'done', '2026-12-07', 'button', 'x1');
    await checkIns.checkIn(pact, sai, 'swap', '2026-12-08', 'button', 'x2');
    await say('summarize my week', 'q1');
    expect(sent.at(-1)).toMatchObject({ requestId: 'reply:q1', text: 'You did 2 of 4 so far.' });

    const { question, facts } = coach.answer.mock.calls[0]![0];
    expect(question).toBe('summarize my week');
    expect(facts).toContain('You are talking with Sai');
    expect(facts).toContain('- Mon 2026-12-07, workout, "Title mon", 15 min: Squats. Sai done; Ravi missed (no check-in).');
    expect(facts).toContain('Sai swapped to Friday 2026-12-11');
    expect(facts).toContain('- Fri 2026-12-11, optional');
    expect(facts).toContain("Sai upcoming (required: Tuesday's workout was swapped here)");
    expect(facts).toContain('Wed 2026-12-09, light, "Title wed", 15 min: Squats. Sai no check-in yet today; Ravi no check-in yet today.');
    expect(facts).toContain('Last week (Monday 2026-11-30');
    expect(facts).toContain('before the pact started');
  });

  it('says sorry when the coach fails, and answers help and strangers without it', async () => {
    const { say, sent, coach, conversation } = await setup();
    coach.answer.mockRejectedValueOnce(new Error('timeout'));
    await say('how did Ravi do?', 'q1');
    expect(sent.at(-1)!.text).toContain("couldn't answer");

    await say('help', 'q2');
    expect(sent.at(-1)!.text).toContain('Tap Done, Swap or Excuse');

    await conversation.handle({ messageId: 'q3', from: '15559999999', type: 'text', text: 'hi' });
    expect(sent.at(-1)).toMatchObject({ to: '15559999999', text: expect.stringContaining("isn't in a workout pact") });
    expect(coach.answer).toHaveBeenCalledTimes(1);
  });
});

describe('replies through the outbox', () => {
  it('sends text replies as text, once per incoming message', async () => {
    const store = new MemoryStore();
    await store.createPact(pact());
    const whatsapp = { sendTemplate: vi.fn(async () => 'wamid.T'), sendText: vi.fn(async () => 'wamid.X') };
    let conversation: Conversation | undefined;
    const runner = new WorkRunner(store, createHandlers({ store, whatsapp, logger: silentLogger, conversation: () => conversation! }), silentLogger);
    const coach = { configured: false, answer: vi.fn() };
    conversation = new Conversation(store, new CheckInService(store), coach, (id, n) => runner.submit('outbox', id, n), silentLogger);

    const event = { kind: 'message' as const, messageId: 'wamid.IN', from: SAI, timestamp: '1700000000', type: 'text', text: 'help' };
    await runner.submit('inbox', 'message:wamid.IN', event);
    await runner.drain();
    expect(whatsapp.sendText).toHaveBeenCalledWith(SAI, expect.stringContaining("Here's what I understand"));
    expect(await store.getMessage('wamid.X')).toMatchObject({ template: 'text', requestId: 'reply:wamid.IN' });
    expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
  });
});
