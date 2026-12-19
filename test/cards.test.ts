import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server';
import { buildCard, CARD_BODY, dayOf, fitWorkoutLine, SWAPPED_KIND, workoutLine } from '../src/card/card';
import { CardService, localTime } from '../src/card/service';
import { PermanentError } from '../src/errors';
import { DAYS, DEFAULT_WEEK, pactInput, type Day, type Pact } from '../src/pact/model';
import type { PlannedDay, WeekPlan } from '../src/plan/model';
import { unconfiguredPlanner } from '../src/plan/planner';
import { PlanService } from '../src/plan/service';
import { MemoryStore } from '../src/store/memory';
import { extractEvents } from '../src/whatsapp/types';
import type { TemplateMessage } from '../src/whatsapp/types';
import { createHandlers } from '../src/work/handlers';
import { WorkRunner } from '../src/work/runner';
import { noRoutine, silentLogger, testConfig } from './helpers';

const TEMPLATE = { name: 'morning_card', language: 'en' };

const day = (title: string, extra: Partial<PlannedDay> = {}): PlannedDay => ({
  title,
  minutes: 15,
  exercises: [
    { name: 'Squats', detail: '3 x 12, slow down' },
    { name: 'Push-ups', detail: '' },
  ],
  notes: '',
  ...extra,
});

function pact(overrides: Partial<Pact> = {}): Pact {
  const member = (id: string, phone: string, timeZone: string) => ({
    id, name: id === 'sai' ? 'Sai' : 'Ravi', phone, timeZone, morningCard: '06:30',
    charity: { name: 'Food bank' }, stake: { amount: 5, currency: 'USD' as const },
  });
  return {
    id: 'crew', name: 'Crew',
    members: [member('sai', '15550000001', 'America/New_York'), member('ravi', '915550000002', 'Asia/Kolkata')],
    week: DEFAULT_WEEK, training: { minutes: 15, notes: '' }, startsOn: '2026-12-01',
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', ...overrides,
  };
}

function plan(weekStart: string, days: Partial<Record<Day, PlannedDay>> = {}): WeekPlan {
  return {
    id: `crew.${weekStart}`, pactId: 'crew', weekStart,
    days: Object.fromEntries(DAYS.map((d) => [d, days[d] ?? day(`Title ${d}`)])) as Record<Day, PlannedDay>,
    source: 'ai', model: 'gpt-5.5', createdAt: 'x', updatedAt: 'x',
  };
}

class FakeWhatsApp {
  sent: Array<{ to: string; template: TemplateMessage }> = [];
  fail?: Error;
  async sendTemplate(to: string, template: TemplateMessage) {
    if (this.fail) throw this.fail;
    this.sent.push({ to, template });
    return `wamid.${this.sent.length}`;
  }
  async sendText(): Promise<string> {
    throw new Error('not used here');
  }
  async sendButtons(): Promise<string> {
    throw new Error('not used here');
  }
}

async function setup(at: string, p: Pact = pact()) {
  const store = new MemoryStore();
  await store.createPact(p);
  const whatsapp = new FakeWhatsApp();
  const runner = new WorkRunner(store, createHandlers({ store, whatsapp, logger: silentLogger }), silentLogger);
  const cards = new CardService(store, runner, TEMPLATE, silentLogger, () => new Date(at));
  return { store, whatsapp, runner, cards };
}

// 2026-12-07 11:30 UTC: 06:30 Monday in New York, 17:00 Monday in Kolkata.
const NY_CARD_TIME = '2026-12-07T11:30:00Z';

/** The message as the member reads it. */
const filled = (params: string[]) => CARD_BODY.replace(/\{\{(\d)\}\}/g, (_, n: string) => params[Number(n) - 1]!);

const bodyParams = (t: TemplateMessage) => ((t.components![0] as { parameters: Array<{ text: string }> }).parameters).map((p) => p.text);

describe('the morning card', () => {
  it('fills the template and puts the day on each button', () => {
    const p = pact();
    const card = buildCard(TEMPLATE, p, p.members[0]!, '2026-12-07', day('Push and Brace'), 'card:crew:sai:2026-12-07');
    expect(card).toMatchObject({ to: '15550000001', requestId: 'card:crew:sai:2026-12-07', template: { name: 'morning_card', language: 'en' } });
    expect(bodyParams(card.template)).toEqual(['Sai', 'Workout day', 'Push and Brace', '15', '① Squats: 3 x 12, slow down  ② Push-ups']);
    expect(filled(bodyParams(card.template))).toBe(
      "Hi Sai, here is today's workout from your pact.\n\n*Workout day: Push and Brace*\nAbout 15 minutes\n\n① Squats: 3 x 12, slow down  ② Push-ups\n\n" +
        'Tap Done when you finish, Walked 10k if you walked 10,000 steps instead, Swap to move it to a later optional day, or Excuse if you are sick or travelling.',
    );
    expect(card.template.components!.slice(1)).toEqual(
      ['done', 'steps', 'swap', 'excuse'].map((b, i) => ({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: `${b}:2026-12-07` }] })),
    );
  });

  it('keeps every variable on one line, non-empty and short enough for Meta', () => {
    const p = pact();
    const long = day('Line one\nline two', {
      exercises: Array.from({ length: 15 }, (_, i) => ({ name: `Exercise ${i}`, detail: 'x'.repeat(60) })),
      notes: 'Breathe.\tSlowly.     Really.',
    });
    const params = bodyParams(buildCard(TEMPLATE, p, p.members[0]!, '2026-12-07', long, 'id').template);
    for (const t of params) expect(t).not.toMatch(/[\n\t]| {5}/);
    expect(params[2]).toBe('Line one line two');
    expect(filled(params).length).toBeLessThanOrEqual(1024);
    expect(params[4]!.endsWith('  …')).toBe(true);

    const empty = bodyParams(buildCard(TEMPLATE, p, p.members[0]!, '2026-12-06', day('Rest', { exercises: [] }), 'id').template);
    expect(empty[1]).toBe('Optional day');
    expect(empty[4]).toBe('Your choice today.');
    expect(workoutLine(day('t', { notes: 'Go easy on the knee.' }))).toBe('① Squats: 3 x 12, slow down  ② Push-ups  💡 Go easy on the knee.');
    expect(workoutLine(day('t', { exercises: [], notes: 'Rest.' }))).toBe('💡 Rest.');
  });

  it('knows the weekday of a date and the time in a zone', () => {
    expect(dayOf('2026-12-07')).toBe('mon');
    expect(dayOf('2026-12-13')).toBe('sun');
    expect(localTime(new Date('2026-12-07T11:30:00Z'), 'America/New_York')).toBe('06:30');
    expect(localTime(new Date('2026-12-07T04:30:00Z'), 'America/New_York')).toBe('23:30');
  });
});

describe('sending the morning cards', () => {

  it('queues each member once, at their own card time, from the start date on', async () => {
    const { store, whatsapp, runner, cards } = await setup('2026-12-07T11:15:00Z'); // 06:15 in New York
    await store.createPlan(plan('2026-12-07'));
    expect(await cards.sendDue()).toEqual({ queued: 1, waiting: 0 }); // Ravi (17:00 in India); Sai's card isn't due
    await runner.drain();
    expect(whatsapp.sent.map((s) => s.to)).toEqual(['915550000002']);

    const later = new CardService(store, runner, TEMPLATE, silentLogger, () => new Date(NY_CARD_TIME));
    expect(await later.sendDue()).toEqual({ queued: 1, waiting: 0 }); // Sai now; Ravi's already went
    expect(await later.sendDue()).toEqual({ queued: 0, waiting: 0 }); // a second tick sends nothing new
    await runner.drain();
    expect(whatsapp.sent.map((s) => s.to)).toEqual(['915550000002', '15550000001']);
    expect(await store.getWork('outbox', 'card:crew:sai:2026-12-07')).toMatchObject({ state: 'done' });
  });

  it('sends nothing for a pact with no start date, or before it starts', async () => {
    for (const p of [pact({ startsOn: undefined }), pact({ startsOn: '2026-12-08' })]) {
      const { store, cards } = await setup(NY_CARD_TIME, p);
      await store.createPlan(plan('2026-12-07'));
      expect(await cards.sendDue()).toEqual({ queued: 0, waiting: 0 });
    }
  });

  it('skips a card not sent by 20:00, and waits while the week has no plan', async () => {
    const late = await setup('2026-12-08T01:30:00Z'); // 20:30 Monday in New York, 07:00 Tuesday in Kolkata
    await late.store.createPlan(plan('2026-12-07'));
    expect(await late.cards.sendDue()).toEqual({ queued: 1, waiting: 0 }); // Ravi's Tuesday card only
    expect(await late.store.getWork('outbox', 'card:crew:ravi:2026-12-08')).toBeDefined();

    const noPlan = await setup(NY_CARD_TIME);
    expect(await noPlan.cards.sendDue()).toEqual({ queued: 0, waiting: 2 });
  });

  it('skips an optional day the plan leaves empty, but sends one with a workout', async () => {
    const sunday = '2026-12-13T11:30:00Z'; // 06:30 Sunday in New York; Sunday is optional
    const empty = await setup(sunday, pact({ members: [pact().members[0]!, { ...pact().members[1]!, timeZone: 'America/New_York' }] }));
    await empty.store.createPlan(plan('2026-12-07', { sun: day('Rest', { exercises: [] }) }));
    expect(await empty.cards.sendDue()).toEqual({ queued: 0, waiting: 0 });

    const some = await setup(sunday, pact({ members: [pact().members[0]!, { ...pact().members[1]!, timeZone: 'America/New_York' }] }));
    await some.store.createPlan(plan('2026-12-07'));
    expect((await some.cards.sendDue()).queued).toBe(2);
  });

  it('uses the plan of the member\'s own week across a Monday boundary', async () => {
    // 2026-12-07 01:30 UTC: still Sunday in New York, Monday 07:00 in Kolkata.
    const { store, cards, runner, whatsapp } = await setup('2026-12-07T01:30:00Z');
    await store.createPlan(plan('2026-11-30', { sun: day('Old week', { exercises: [] }) }));
    await store.createPlan(plan('2026-12-07', { mon: day('New week') }));
    expect(await cards.sendDue()).toEqual({ queued: 1, waiting: 0 });
    await runner.drain();
    expect(bodyParams(whatsapp.sent[0]!.template)[2]).toBe('New week');
  });

  const checkIn = (date: string, status: 'done' | 'swapped' | 'excused', swappedTo?: string) => ({
    id: `crew.sai.${date}`, pactId: 'crew', memberId: 'sai', date, weekStart: '2026-12-07', status,
    ...(swappedTo ? { swappedTo } : {}), at: 'x', via: 'button' as const, messageId: 'm',
  });

  it('skips a member who already checked in for the day', async () => {
    const { store, cards } = await setup(NY_CARD_TIME);
    await store.createPlan(plan('2026-12-07'));
    await store.putCheckIn(checkIn('2026-12-07', 'done'));
    expect(await cards.sendDue()).toEqual({ queued: 1, waiting: 0 }); // Ravi only
    expect(await store.getWork('outbox', 'card:crew:sai:2026-12-07')).toBeUndefined();
  });

  it('sends a swapped workout on the optional day it moved to', async () => {
    const friday = '2026-12-11T11:30:00Z'; // 06:30 Friday in New York; Friday is optional and empty in the plan
    const { store, cards, runner, whatsapp } = await setup(friday, pact({ members: [pact().members[0]!, pact().members[1]!] }));
    await store.createPlan(plan('2026-12-07', { tue: day('Tuesday legs'), fri: day('Rest', { exercises: [] }) }));
    await store.putCheckIn(checkIn('2026-12-08', 'swapped', '2026-12-11'));
    await cards.sendDue();
    await runner.drain();
    const sai = whatsapp.sent.find((s) => s.to === '15550000001')!;
    expect(bodyParams(sai.template).slice(1, 3)).toEqual([SWAPPED_KIND, 'Tuesday legs']);
    expect(whatsapp.sent.some((s) => s.to === '915550000002')).toBe(false); // Ravi didn't swap; his Friday is empty
  });
});

describe('fitting the workout into the card', () => {
  const long = day('Easy mobility', {
    exercises: [
      { name: 'Brisk easy walk or march', detail: '3 min; breathe through your nose if comfortable.' },
      { name: 'Neck and shoulder rolls', detail: '1 min; make slow circles without forcing range.' },
      { name: 'Standing hamstring sweep', detail: '1 min x alternating sides; hinge only a little and keep back long.' },
      { name: 'Hip circles', detail: '1 min each direction; move hips gently, not the spine.' },
      { name: 'Chest opener', detail: '1 min; clasp hands or reach back and lift the sternum softly.' },
    ],
    notes:
      'Light day. This should feel easy and leave you better than you started. Easier: shorten the walk or march in place. Harder: make the walk brisk but still conversational, and add a second round of everything if you have time and feel good doing it today.',
  });

  it('keeps the whole thing when it fits', () => {
    expect(fitWorkoutLine(long, 2000)).toBe(workoutLine(long));
  });

  it('keeps every exercise and ends the notes at a whole sentence', () => {
    const out = fitWorkoutLine(long, 450);
    expect(out.length).toBeLessThanOrEqual(450);
    expect(out).toContain('Chest opener: 1 min');
    expect(out).toContain('  💡 Light day.');
    expect(out.endsWith('.')).toBe(true);
    expect(out).not.toContain('conversati');
  });

  it('leaves the notes out when not even a sentence fits, and cuts the exercise list at an item', () => {
    const list = long.exercises.map((e, i) => `${'①②③④⑤'[i]} ${e.name}: ${e.detail}`).join('  ');
    expect(fitWorkoutLine(long, list.length + 5)).toBe(list);
    const short = fitWorkoutLine(long, 120);
    expect(short.length).toBeLessThanOrEqual(120);
    expect(short).toMatch(/^① Brisk easy walk.*  …$/);
  });

  it('uses all the room the real card has, and stays within Meta\'s limit', () => {
    const p = pact();
    const params = bodyParams(buildCard(TEMPLATE, p, p.members[0]!, '2026-12-09', long, 'id').template);
    expect(params[4]).toContain('Chest opener');
    expect(params[4]).toContain('leave you better than you started.');
    expect(filled(params).length).toBeLessThanOrEqual(1024);
  });
});

describe('test card route', () => {
  const key = { 'x-api-key': testConfig.API_KEY };

  async function app(at = '2026-12-07T15:00:00Z') {
    const s = await setup(at);
    const server = buildServer({
      config: testConfig, runner: s.runner, store: s.store,
      plans: new PlanService(s.store, unconfiguredPlanner, silentLogger), cards: s.cards, routine: noRoutine, logger: silentLogger,
    });
    return { ...s, server };
  }
  const post = (server: Awaited<ReturnType<typeof app>>['server'], member: string, headers = key) =>
    server.inject({ method: 'POST', url: `/api/pacts/crew/members/${member}/test-card`, headers });

  it('sends today\'s card at once, whatever the time, and reports Meta\'s answer', async () => {
    const { server, store, whatsapp } = await app();
    expect((await post(server, 'sai', {} as typeof key)).statusCode).toBe(401);
    expect((await post(server, 'sai')).json()).toMatchObject({ error: 'no_plan' });

    await store.createPlan(plan('2026-12-07'));
    const ok = await post(server, 'sai');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ status: 'sent' });
    expect(whatsapp.sent).toHaveLength(1);
    // A test doesn't count as the day's card.
    expect(await store.getWork('outbox', 'card:crew:sai:2026-12-07')).toBeUndefined();

    whatsapp.fail = new PermanentError('Graph API 404: Template name does not exist in the translation (code 132001)');
    const bad = await post(server, 'sai');
    expect(bad.statusCode).toBe(502);
    expect(bad.json().message).toContain('132001');

    expect((await post(server, 'nobody')).statusCode).toBe(404);
    await store.setOptOut('15550000001', true);
    expect((await post(server, 'sai')).json()).toMatchObject({ error: 'opted_out' });
  });

  it('the tick queues due cards and reports them', async () => {
    const { server, store } = await app(NY_CARD_TIME);
    await store.createPlan(plan('2026-12-07'));
    const res = await server.inject({ method: 'POST', url: '/internal/tick', headers: key });
    expect(res.json()).toMatchObject({ cards: { queued: 2, waiting: 0 } });
  });
});

describe('pact start date and button taps', () => {
  const input = {
    name: 'Crew',
    members: pact().members.map(({ id: _id, ...m }) => m),
    week: DEFAULT_WEEK,
  };

  it('accepts a date or nothing', () => {
    expect(pactInput.parse({ ...input, startsOn: '2026-12-07' }).startsOn).toBe('2026-12-07');
    expect(pactInput.parse({ ...input, startsOn: '' }).startsOn).toBeUndefined();
    expect(pactInput.parse(input).startsOn).toBeUndefined();
    expect(pactInput.safeParse({ ...input, startsOn: '07/12/2026' }).success).toBe(false);
  });

  it('keeps a tapped button\'s payload', () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [{ id: 'W', changes: [{ field: 'messages', value: { messages: [{ id: 'wamid.B', from: '15550000001', timestamp: '1', type: 'button', button: { text: 'Done', payload: 'done:2026-12-07' } }] } }] }],
    };
    expect(extractEvents(payload)[0]!.event).toMatchObject({ kind: 'message', type: 'button', text: 'Done', payload: 'done:2026-12-07' });

    const reply = {
      object: 'whatsapp_business_account',
      entry: [{ id: 'W', changes: [{ field: 'messages', value: { messages: [{ id: 'wamid.I', from: '15550000001', timestamp: '1', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'steps:2026-12-10', title: 'Walked 10k 🚶' } } }] } }] }],
    };
    expect(extractEvents(reply)[0]!.event).toMatchObject({ kind: 'message', type: 'interactive', text: 'Walked 10k 🚶', payload: 'steps:2026-12-10' });
  });

  it('keeps which message a swipe-reply quoted', () => {
    const quoted = {
      object: 'whatsapp_business_account',
      entry: [{ id: 'W', changes: [{ field: 'messages', value: { messages: [{ id: 'wamid.Q', from: '15550000001', timestamp: '1', type: 'text', text: { body: 'i couldn\'t do today' }, context: { from: '15550009999', id: 'wamid.CARD' } }] } }] }],
    };
    expect(extractEvents(quoted)[0]!.event).toMatchObject({ kind: 'message', text: 'i couldn\'t do today', replyTo: 'wamid.CARD' });
  });
});
