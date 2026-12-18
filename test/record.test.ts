import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerRecordPageRoutes } from '../src/api/record-page';
import { RecordLinks, WorkoutLinks } from '../src/card/link';
import type { Coach } from '../src/chat/coach';
import { Conversation, isStatsCommand } from '../src/chat/conversation';
import { pactHelp } from '../src/chat/help';
import type { CheckIn, CheckInStatus } from '../src/checkin/model';
import { memberRecord } from '../src/checkin/record';
import { CHEERS, CheckInService, cheerLine } from '../src/checkin/service';
import { loadConfig, publicUrl } from '../src/config';
import { Notifier } from '../src/notify/notifier';
import { DEFAULT_WEEK, type Pact } from '../src/pact/model';
import { mondayOf } from '../src/plan/model';
import { RoutineService } from '../src/routine/service';
import { MemoryStore } from '../src/store/memory';
import type { OutboundNotification } from '../src/whatsapp/types';
import { silentLogger, testConfig } from './helpers';

// DEFAULT_WEEK: Mon workout, Tue workout, Wed light, Thu workout, Fri optional, Sat challenge, Sun optional.
const TEMPLATES = { language: 'en', partnerUpdate: 'partner_update', eveningReminder: 'evening_reminder', weeklySummary: 'weekly_summary_v2' };
const pst = (date: string, time: string) => new Date(`${date}T${time}:00-08:00`);

function pact(): Pact & { startsOn: string } {
  const member = (id: string, name: string, phone: string) => ({
    id, name, phone, timeZone: 'America/Los_Angeles', morningCard: '06:30', charity: { name: 'Food bank' }, stake: { amount: 5, currency: 'USD' as const },
  });
  return {
    id: 'crew', name: 'Crew <3', members: [member('sai', 'Sai', '15550000001'), member('ravi', 'Ravi', '15550000002')],
    week: DEFAULT_WEEK, training: { minutes: 15, notes: '' }, startsOn: '2026-12-01', createdAt: 'x', updatedAt: 'x',
  };
}

const ci = (memberId: string, date: string, status: CheckInStatus, extra: Partial<CheckIn> = {}): CheckIn => ({
  id: `crew.${memberId}.${date}`, pactId: 'crew', memberId, date, weekStart: mondayOf(date), status, at: 'x', via: 'button', messageId: 'm', ...extra,
});
const owed = (paid: boolean) => ({ owed: { amount: 5, currency: 'USD', charity: 'Food bank', ...(paid ? { paidAt: 'x' } : {}) } });

// Sai, from Tue Dec 1 (week of Nov 30) to Wed Dec 9, 10:00. Dec 6 (Sun) is optional and done: a bonus.
const SAI_DAYS: CheckIn[] = [
  ci('sai', '2026-12-01', 'done'),
  ci('sai', '2026-12-02', 'steps'),
  ci('sai', '2026-12-03', 'missed', owed(true)),
  ci('sai', '2026-12-05', 'done'),
  ci('sai', '2026-12-06', 'done'),
  ci('sai', '2026-12-07', 'excused'),
  ci('sai', '2026-12-08', 'swapped', { swappedTo: '2026-12-11' }),
  ci('sai', '2026-12-09', 'missed', owed(false)), // as if closed early, to test unpaid
];

describe('a member\'s record', () => {
  it('counts done, missed, excused and bonus days, and the streaks between misses', () => {
    const r = memberRecord(pact(), pact().members[0]!, SAI_DAYS, pst('2026-12-09', '10:00'));
    expect(r.weeks.map((w) => w.monday)).toEqual(['2026-11-30', '2026-12-07']);
    expect(r.weeks[0]!.days.map((d) => d.state)).toEqual(['before', 'done', 'steps', 'missed', 'rest', 'done', 'bonus']);
    // Mon excused, Tue swapped to Fri (now required, not here yet), Wed missed.
    expect(r.weeks[1]!.days.map((d) => d.state)).toEqual(['excused', 'swapped', 'missed', 'after', 'after', 'after', 'after']);
    expect(r.weeks[1]!.days[4]!.slot).toBe('workout'); // the optional Friday the workout moved to
    expect(r).toMatchObject({ done: 3, counted: 5, missed: 2, excused: 1, workouts: 4, streak: 0, bestStreak: 2, unpaid: '$5', paid: '$5' });
    expect(r.rate).toBeCloseTo(0.6);
  });

  it('leaves an unlogged required day open, and it neither breaks nor adds to the streak', () => {
    const r = memberRecord(pact(), pact().members[0]!, SAI_DAYS.slice(0, 2), pst('2026-12-03', '20:00'));
    expect(r.weeks[0]!.days[3]!.state).toBe('open');
    expect(r).toMatchObject({ streak: 2, counted: 2, rate: 1 });
  });

  it('has no rate before any required day counts', () => {
    expect(memberRecord(pact(), pact().members[0]!, [], pst('2026-12-01', '07:00')).rate).toBeUndefined();
  });
});

describe('track-record links', () => {
  const links = new RecordLinks(testConfig.API_KEY);

  it('name a pact and member, and expire after 30 days', () => {
    const t = links.token('crew', 'sai', '2026-12-09');
    expect(links.read(t, '2026-12-09')).toEqual({ pactId: 'crew', memberId: 'sai' });
    expect(links.read(t, '2027-01-08')).toEqual({ pactId: 'crew', memberId: 'sai' });
    expect(links.read(t, '2027-01-09')).toBeUndefined();
  });

  it('refuse tampered tokens, other keys and workout-page tokens', () => {
    const t = links.token('crew', 'sai', '2026-12-09');
    const other = new RecordLinks('another-api-key-0123456789').token('crew', 'sai', '2026-12-09');
    const forged = `${Buffer.from(JSON.stringify(['crew', 'ravi', '2026-12-09'])).toString('base64url')}.${t.split('.')[1]}`;
    for (const bad of [other, forged, new WorkoutLinks(testConfig.API_KEY).token('crew', '2026-12-09'), 'nope', `${t}x`]) {
      expect(links.read(bad, '2026-12-09')).toBeUndefined();
    }
  });
});

describe('the track-record page', () => {
  const links = new RecordLinks(testConfig.API_KEY);
  async function app() {
    const store = new MemoryStore();
    await store.createPact(pact());
    for (const c of [...SAI_DAYS, ci('ravi', '2026-12-01', 'done')]) await store.putCheckIn(c);
    const server = Fastify();
    registerRecordPageRoutes(server, { links, store, now: () => pst('2026-12-09', '10:00') });
    return server;
  }

  it('shows the member\'s record and the pact\'s, without a key', async () => {
    const res = await (await app()).inject({ method: 'GET', url: `/me/${links.token('crew', 'sai', '2026-12-09')}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toContain('Sai&#39;s track record');
    expect(res.body).toContain('Crew &lt;3');
    expect(res.body).toContain('<div class="v">60%</div>');
    expect(res.body).toContain('title="Thursday, Dec 3: Missed"');
    expect(res.body).toContain('Sai (you)');
    expect(res.body).toContain('Ravi');
    expect(res.body).toContain('<table>');
    expect(res.body).not.toContain('<script');
  });

  it('answers a bad, expired or orphaned link with a 404 page', async () => {
    const server = await app();
    for (const url of ['/me/nope', `/me/${links.token('crew', 'sai', '2026-11-01')}`, `/me/${links.token('crew', 'gone', '2026-12-09')}`, `/me/${links.token('other', 'sai', '2026-12-09')}`]) {
      const res = await server.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(404);
      expect(res.body).toContain('This link has expired');
    }
  });
});

describe('sending the link', () => {
  async function setup(at: Date) {
    const store = new MemoryStore(() => at);
    await store.createPact(pact());
    const sent: OutboundNotification[] = [];
    const enqueue = async (id: string, n: OutboundNotification) => {
      if (!(await store.addWork('outbox', id, n))) return false;
      sent.push({ ...n, requestId: id } as OutboundNotification);
      return true;
    };
    const notifier = new Notifier(store, enqueue, TEMPLATES, () => at);
    const coach = { configured: true, answer: vi.fn<Coach['answer']>(async () => 'x') };
    return { store, sent, enqueue, notifier, coach };
  }

  it('answers "stats" and "history" with the member\'s own link, and lists it in help', async () => {
    const at = pst('2026-12-09', '10:00');
    const { sent, enqueue, notifier, coach, store } = await setup(at);
    const link = vi.fn((p: Pact, m: { id: string }) => `https://app.example/me/${p.id}-${m.id}`);
    const conversation = new Conversation(store, new CheckInService(store, () => at), coach, notifier, enqueue, silentLogger, () => at, link);
    await conversation.handle({ messageId: 'q1', from: '15550000001', type: 'text', text: 'Stats' });
    await conversation.handle({ messageId: 'q2', from: '15550000002', type: 'text', text: 'my history?' });
    expect(sent[0]!.text).toContain('https://app.example/me/crew-sai');
    expect(sent[1]!.text).toContain('https://app.example/me/crew-ravi');
    expect(coach.answer).not.toHaveBeenCalled();
    expect(pactHelp(pact(), pact().members[0]!, '2026-12-09')).toContain('"stats"');
    expect(['history', 'My record.', 'dashboard', 'progress'].every(isStatsCommand)).toBe(true);
    expect(isStatsCommand('how are my stats this week')).toBe(false);
  });

  it('puts the link in the Sunday summary: in the text, and as the template\'s button when it has one', async () => {
    const at = pst('2026-12-13', '18:30');
    for (const button of [false, true]) {
      const { sent, notifier, store } = await setup(at);
      await store.recordInbound('15550000001', pst('2026-12-13', '09:00').toISOString()); // Sai is in the 24-hour window, Ravi isn't
      const token = (p: Pact, m: { id: string }, today: string) => `${m.id}-${today}`;
      await new RoutineService(store, notifier, silentLogger, () => at, { token, base: 'https://app.example', button }).run();
      const toSai = sent.find((s) => s.requestId === 'summary:crew:sai:2026-12-07')!;
      const toRavi = sent.find((s) => s.requestId === 'summary:crew:ravi:2026-12-07')!;
      expect(toSai.text).toContain('📈 Your track record: https://app.example/me/sai-2026-12-13');
      const buttons = (toRavi.template!.components as Array<{ type: string; sub_type?: string; index?: string; parameters: Array<{ text?: string }> }>).filter((c) => c.type === 'button');
      expect(buttons).toEqual(button ? [{ type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'ravi-2026-12-13' }] }] : []);
    }
  });

  it('ends a Done, Steps or score reply with the link and a cheer, but not a swap or excuse', async () => {
    const at = pst('2026-12-09', '10:00'); // Wednesday
    const { sent, enqueue, notifier, coach, store } = await setup(at);
    const link = (p: Pact, m: { id: string }) => `https://app.example/me/${p.id}-${m.id}`;
    const conversation = new Conversation(store, new CheckInService(store, () => at), coach, notifier, enqueue, silentLogger, () => at, link);
    const say = (text: string, id: string, from = '15550000001') => conversation.handle({ messageId: id, from, type: 'text', text });
    const toMe = () => sent.filter((s) => s.requestId.startsWith('reply:')).at(-1)!.text!;

    await say('done', 'd1');
    expect(toMe()).toMatch(/^Logged ✅ Wednesday is done\. Nice work, Sai\. That's 1 of 5 required days done this week\.\n\n🎉 Your first workout is in the books\. Great start!\n\n📈 Your track record: https:\/\/app\.example\/me\/crew-sai$/);
    await say('done', 'd2'); // already done: still the link
    expect(toMe()).toContain('already logged as done ✅\n\n📈 Your track record: https://app.example/me/crew-sai');

    await say('excuse', 'r1', '15550000002');
    expect(toMe()).not.toContain('track record');
    await say('score 30', 'r2', '15550000002');
    expect(toMe()).toContain('📈 Your track record: https://app.example/me/crew-ravi');
  });

  it('picks the cheer from what stands out in the record', () => {
    const r = memberRecord(pact(), pact().members[0]!, SAI_DAYS, pst('2026-12-09', '10:00'));
    const ctx = { firstToday: false, weekComplete: false, seed: 'sai:2026-12-09' };
    expect(cheerLine({ ...r, workouts: 1 }, { ...ctx, weekComplete: true })).toContain('first workout');
    expect(cheerLine(r, { ...ctx, weekComplete: true, firstToday: true })).toContain('full week');
    expect(cheerLine({ ...r, workouts: 25 }, { ...ctx, firstToday: true })).toContain('workout number 25');
    expect(cheerLine({ ...r, workouts: 200 }, ctx)).toContain('workout number 200');
    expect(cheerLine(r, { ...ctx, firstToday: true })).toContain('first in the pact');
    const ordinary = [...Array(40)].map((_, i) => cheerLine(r, { ...ctx, seed: `sai:${i}` }));
    expect(new Set(ordinary).size).toBeGreaterThan(3); // it varies from day to day
    expect(ordinary.every((l) => CHEERS.includes(l) || l === "💪 That's 4 workouts since you started.")).toBe(true); // 60%: no rate line
    expect(cheerLine(r, ctx)).toBe(cheerLine(r, ctx)); // and is the same for the same day
    expect(cheerLine(undefined, ctx)).toBeTruthy(); // a pact that hasn't started
  });

  it('numbers quick replies after a link button', async () => {
    const at = pst('2026-12-09', '10:00');
    const { sent, notifier } = await setup(at);
    await notifier.send('n1', pact().members[0]!, 'x', { name: 't', params: ['a'], link: 'tok', buttons: [{ id: 'done', title: 'Done' }] });
    expect((sent[0]!.template!.components as Array<{ index?: string; sub_type?: string }>).slice(1)).toMatchObject([
      { sub_type: 'url', index: '0' },
      { sub_type: 'quick_reply', index: '1' },
    ]);
  });
});

describe('the app\'s public address', () => {
  const base = { WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_ACCESS_TOKEN: 'x', WHATSAPP_APP_SECRET: 'x', WHATSAPP_VERIFY_TOKEN: 'x', API_KEY: testConfig.API_KEY };
  it('comes from PUBLIC_URL, else the Container App, else localhost', () => {
    expect(publicUrl(loadConfig({ ...base, PUBLIC_URL: 'https://reps.example/' }))).toBe('https://reps.example');
    expect(publicUrl(loadConfig({ ...base, CONTAINER_APP_NAME: 'ca-api-x', CONTAINER_APP_ENV_DNS_SUFFIX: 'blue.eastus2.azurecontainerapps.io' })))
      .toBe('https://ca-api-x.blue.eastus2.azurecontainerapps.io');
    expect(publicUrl(loadConfig({ ...base, PUBLIC_URL: '' }))).toBe('http://localhost:8080');
    expect(loadConfig(base).SUMMARY_LINK_BUTTON).toBe(true);
    expect(loadConfig(base).WEEKLY_SUMMARY_TEMPLATE).toBe('weekly_summary_v2');
  });
});
