import { param } from '../card/card';
import { iou, totals, weekday } from '../checkin/service';
import { checkInId, dayOf, DAY_CLOSES, formatMoney, isDone, isRequired, localTime, swappedInto, type CheckIn } from '../checkin/model';
import type { Logger } from '../logger';
import { DAYS, type Member, type Pact } from '../pact/model';
import { addDays, localDate, mondayOf, planId, type PlannedDay, type StoredWeekPlan } from '../plan/model';
import type { Notifier } from '../notify/notifier';
import type { Store } from '../store/types';
import type { GoalService } from '../goals/service';

/** Evening reminders go out from this local time, on a required day with nothing logged yet. */
export const REMINDER_TIME = '20:00';
/** The weekly summary goes out on Sunday from this local time. */
export const SUMMARY_TIME = '18:00';
/** Nothing is started this late in the evening: a reminder or summary not sent by then is skipped. */
export const QUIET_FROM = '23:00';
/** How far back a tick looks for days to close (in case the app was down). */
const CLOSE_BACK_DAYS = 7;

type RoutineStore = Pick<Store, 'listPacts' | 'getPlan' | 'listCheckIns' | 'putCheckIn' | 'listOwed' | 'getWork'>;

export interface RoutineResult {
  reminders: number;
  misses: number;
  summaries: number;
}

/**
 * The pact's daily rhythm, run by every tick after the morning cards:
 * - At 20:00 (member's time), a reminder on a required day with nothing logged.
 * - At 09:00 the next morning the day closes: a required day with nothing logged becomes a miss, with an
 *   IOU of the member's stake to their payee's charity. Everyone in the pact is told, with the member's unpaid total.
 * - On Sunday at 18:00, a summary of the week and next week's plan (with the member's own goals, when there are some).
 * Each message has an id per member and day (or week), so it goes out once however many ticks see it.
 */
export class RoutineService {
  constructor(
    private readonly store: RoutineStore,
    private readonly notifier: Pick<Notifier, 'send' | 'update' | 'templates'>,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
    /**
     * The track-record link for the Sunday summary: `token` makes a member's signed code, `base` is the app's
     * address. The text summary always carries it; the template only when `button` (weekly_summary_v2, README 1.2).
     */
    private readonly record?: { token: (pact: Pact, member: Member, today: string) => string; base: string; button: boolean },
    /** Weekly goals (src/goals): a line on the member's own goals in their summary, and a nudge to plan next week's. */
    private readonly goals?: Pick<GoalService, 'summaryLine'>,
  ) {}

  async run(): Promise<RoutineResult> {
    const result: RoutineResult = { reminders: 0, misses: 0, summaries: 0 };
    for (const pact of await this.store.listPacts()) {
      if (!pact.startsOn) continue;
      const weeks = new Map<string, Promise<CheckIn[]>>();
      const week = (monday: string) => {
        if (!weeks.has(monday)) weeks.set(monday, this.store.listCheckIns(pact.id, monday));
        return weeks.get(monday)!;
      };
      const plans = new Map<string, Promise<StoredWeekPlan | undefined>>();
      const plan = (monday: string) => {
        if (!plans.has(monday)) plans.set(monday, this.store.getPlan(planId(pact.id, monday)));
        return plans.get(monday)!;
      };

      // Everyone's days are closed first, so a summary counts every miss.
      for (const step of ['close', 'remind'] as const) {
        for (const member of pact.members) {
          try {
            if (step === 'close') result.misses += await this.closeDays(pact, member, week, plan);
            else {
              result.reminders += await this.remind(pact, member, week, plan);
              result.summaries += await this.summarize(pact, member, week, plan);
            }
          } catch (err) {
            this.logger.error({ err, pact: pact.id, member: member.id, step }, 'routine failed for a member; the next tick retries');
          }
        }
      }
    }
    return result;
  }

  /** Record a miss for each required day that closed with nothing logged. */
  private async closeDays(pact: Pact, member: Member, week: WeekFn, plan: PlanFn): Promise<number> {
    const now = this.now();
    const today = localDate(now, member.timeZone);
    const lastClosed = addDays(today, localTime(now, member.timeZone) >= DAY_CLOSES ? -1 : -2);
    let misses = 0;
    for (let d = maxDate(pact.startsOn!, addDays(today, -CLOSE_BACK_DAYS)); d <= lastClosed; d = addDays(d, 1)) {
      const mine = (await week(mondayOf(d))).filter((c) => c.memberId === member.id);
      if (mine.some((c) => c.date === d) || !isRequired(pact, d, mine)) continue;
      if (!(await plan(mondayOf(d)))) continue; // no plan, so no card that day: not held against anyone

      const owed = iou(pact, member);
      const miss: CheckIn = {
        id: checkInId(pact.id, member.id, d), pactId: pact.id, memberId: member.id, date: d, weekStart: mondayOf(d),
        status: 'missed', owed, at: now.toISOString(), via: 'app', messageId: 'app',
      };
      // Read before the miss is saved: if this fails, the next tick still closes the day and tells everyone.
      const unpaid = (await this.store.listOwed(pact.id)).filter((c) => c.memberId === member.id && c.id !== miss.id);
      const total = totals([...unpaid, miss]);
      await this.store.putCheckIn(miss);
      (await week(mondayOf(d))).push(miss);
      misses++;
      const money = `${formatMoney(owed.amount, owed.currency)} to ${owed.charity}`;
      this.logger.info({ pact: pact.id, member: member.id, date: d }, 'day missed');
      for (const m of pact.members) {
        const news =
          m.id === member.id
            ? `You missed ${weekday(d)} ${d}, so you owe ${money}. Your total owed is now ${total}. Send PAID once you've donated`
            : `${member.name} missed ${weekday(d)} ${d}, so they owe ${money}. Their total owed is now ${total}`;
        await this.notifier.update(`miss:${miss.id}:${m.id}`, m, news);
      }
    }
    return misses;
  }

  private async remind(pact: Pact, member: Member, week: WeekFn, plan: PlanFn): Promise<number> {
    const now = this.now();
    const today = localDate(now, member.timeZone);
    const time = localTime(now, member.timeZone);
    if (today < pact.startsOn! || time < REMINDER_TIME || time >= QUIET_FROM) return 0;
    const id = `reminder:${pact.id}:${member.id}:${today}`;
    if (await this.store.getWork('outbox', id)) return 0;

    const mine = (await week(mondayOf(today))).filter((c) => c.memberId === member.id);
    if (mine.some((c) => c.date === today) || !isRequired(pact, today, mine)) return 0;
    const p = await plan(mondayOf(today));
    if (!p) return 0;
    const swapped = swappedInto(mine, today);
    const day = p.days[dayOf(swapped ? swapped.date : today)];
    const kind = swapped ? 'Swapped workout' : { workout: 'Workout day', light: 'Light day', challenge: 'Challenge day', optional: 'Optional day' }[pact.week[dayOf(today)].slot];
    const what = `${weekday(today)} · ${kind}: ${day.title}`;

    // Template `evening_reminder` (README 1.2); as text (inside the 24-hour window) with the same buttons.
    await this.notifier.send(
      id,
      member,
      `⏰ *Evening reminder*\n\nYou haven't checked in yet for today:\n*${what}*\n\nTap a button below, or send "swap". The day stays open until ${DAY_CLOSES} tomorrow.`,
      {
        name: this.notifier.templates.eveningReminder,
        params: [param(member.name, 40, 'there'), param(what, 120, 'today')],
        buttons: [
          { id: `done:${today}`, title: 'Done ✅' },
          { id: `steps:${today}`, title: 'Walked 10k 🚶' },
          { id: `excuse:${today}`, title: 'Excuse' },
        ],
      },
    );
    this.logger.info({ pact: pact.id, member: member.id, date: today }, 'evening reminder queued');
    return 1;
  }

  private async summarize(pact: Pact, member: Member, week: WeekFn, plan: PlanFn): Promise<number> {
    const now = this.now();
    const today = localDate(now, member.timeZone);
    const time = localTime(now, member.timeZone);
    if (dayOf(today) !== 'sun' || time < SUMMARY_TIME || time >= QUIET_FROM) return 0;
    const monday = mondayOf(today);
    if (addDays(monday, 6) < pact.startsOn!) return 0; // the pact hadn't started this week
    const id = `summary:${pact.id}:${member.id}:${monday}`;
    if (await this.store.getWork('outbox', id)) return 0;

    const all = await week(monday);
    const lines = pact.members.map((m) => memberWeek(pact, m, monday, all.filter((c) => c.memberId === m.id), pact.startsOn!));
    const owed = await this.store.listOwed(pact.id);
    const unpaid = pact.members
      .map((m) => ({ m, list: owed.filter((c) => c.memberId === m.id) }))
      .filter((x) => x.list.length)
      .map((x) => ({ name: x.m.name, total: totals(x.list) }));
    const next = await plan(addDays(monday, 7));
    const days = next ? DAYS.map((d) => `${d[0]!.toUpperCase()}${d.slice(1)}: ${short(next.days[d])}`) : [];

    const goalLine = await this.goals?.summaryLine(pact, member, monday);
    const token = this.record?.token(pact, member, today);
    // Template `weekly_summary` (README 1.2): a variable can't hold line breaks, so items are run together with ▸.
    const bullets = (xs: string[]) => xs.map((x) => `▸ ${x}`).join('  ');
    // The goals line goes last: if the variable is too long, it's what gets cut. Only in the member's own summary.
    const thisWeek = bullets([
      ...lines,
      ...(unpaid.length ? [`Still unpaid: ${unpaid.map((u) => `${u.name} ${u.total}`).join(', ')}`] : []),
      ...(goalLine ? [`Your goals: ${goalLine}`] : []),
    ]);
    const nextWeek = days.length ? bullets(days) : "The plan isn't written yet; it will be soon.";
    const list = (xs: string[]) => xs.map((x) => `▸ ${x}`).join('\n');
    const text = [
      '📊 *Weekly summary*',
      `*This week*\n${list(lines)}`,
      ...(unpaid.length ? [`*Still unpaid*\n${list(unpaid.map((u) => `${u.name}: ${u.total}`))}`] : []),
      ...(goalLine ? [`*Your goals*\n▸ ${goalLine}`] : []),
      `*Next week*\n${days.length ? list(days) : nextWeek}`,
      ...(token ? [`📈 Your track record: ${this.record!.base}/me/${token}`] : []),
      this.goals ? 'Ask me anything about it, or send *plan my week* to change next week\'s goals (they carry over otherwise).' : 'Ask me anything about it.',
    ].join('\n\n');

    await this.notifier.send(
      id,
      member,
      text,
      {
        name: this.notifier.templates.weeklySummary,
        params: [param(member.name, 40, 'there'), param(thisWeek, 450, 'nothing logged'), param(nextWeek, 350, 'not written yet')],
        ...(token && this.record!.button ? { link: token } : {}),
      },
    );
    this.logger.info({ pact: pact.id, member: member.id, week: monday }, 'weekly summary queued');
    return 1;
  }
}

type WeekFn = (monday: string) => Promise<CheckIn[]>;
type PlanFn = (monday: string) => Promise<StoredWeekPlan | undefined>;

const maxDate = (a: string, b: string) => (a > b ? a : b);
const short = (d: PlannedDay) => (d.exercises.length ? d.title : 'rest');

/** "Sai: 4 of 5 done (1 with steps), 1 excused" for one member's week so far. */
export function memberWeek(pact: Pact, m: Member, monday: string, mine: CheckIn[], startsOn: string): string {
  const dates = DAYS.map((_, i) => addDays(monday, i)).filter((d) => d >= startsOn);
  const required = dates.filter((d) => isRequired(pact, d, mine));
  const on = (d: string) => mine.find((c) => c.date === d);
  const done = required.filter((d) => isDone(on(d)));
  const steps = done.filter((d) => on(d)?.status === 'steps').length;
  const excused = required.filter((d) => on(d)?.status === 'excused').length;
  const missed = required.filter((d) => on(d)?.status === 'missed');
  const bonus = dates.filter((d) => !required.includes(d) && isDone(on(d))).length;
  const parts = [`${done.length} of ${required.length} done${steps ? ` (${steps} with steps)` : ''}`];
  if (excused) parts.push(`${excused} excused`);
  if (missed.length) parts.push(`${missed.length} missed (${totals(missed.map((d) => on(d)!))})`);
  if (bonus) parts.push(`${bonus} bonus`);
  return `${m.name}: ${parts.join(', ')}`;
}
