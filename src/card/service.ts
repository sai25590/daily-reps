import { randomUUID } from 'node:crypto';
import type { Logger } from '../logger';
import type { Pact } from '../pact/model';
import { localDate, mondayOf, planId } from '../plan/model';
import type { Store } from '../store/types';
import type { WorkRunner } from '../work/runner';
import { buildCard, cardId, dayOf, SWAPPED_KIND, wantsCard, type CardTemplate } from './card';

/** A card not sent by this local time (the app was down, or the plan was missing) is skipped for the day. */
export const CARD_CUTOFF = '20:00';

type CardStore = Pick<Store, 'listPacts' | 'getPlan' | 'isOptedOut' | 'listCheckIns' | 'getWork'>;
type CardRunner = Pick<WorkRunner, 'submit' | 'submitAndWait'>;

export type TestResult =
  | { status: 'sent' }
  | { status: 'no_member' | 'no_plan' | 'opted_out' }
  | { status: 'failed' | 'retrying'; error: string };

/** HH:MM (24-hour) in a time zone. */
export function localTime(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
}

export class CardService {
  constructor(
    private readonly store: CardStore,
    private readonly runner: CardRunner,
    private readonly template: CardTemplate,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Run by every tick: put a morning card in the outbox for each member whose card time has come
   * today (their own time zone), from the pact's start date on. The outbox id is per member and day,
   * so a card goes out once however many ticks see it due.
   */
  async sendDue(): Promise<{ queued: number; waiting: number }> {
    const result = { queued: 0, waiting: 0 };
    const now = this.now();
    for (const pact of await this.store.listPacts()) {
      if (!pact.startsOn) continue;
      for (const member of pact.members) {
        const date = localDate(now, member.timeZone);
        const time = localTime(now, member.timeZone);
        if (date < pact.startsOn || time < member.morningCard || time >= CARD_CUTOFF) continue;

        const plan = await this.store.getPlan(planId(pact.id, mondayOf(date)));
        if (!plan) {
          result.waiting++;
          this.logger.warn({ pact: pact.id, member: member.id, date }, 'no plan for this week yet; the card waits for the next tick');
          continue;
        }
        const id = cardId(pact.id, member.id, date);
        if (await this.store.getWork('outbox', id)) continue; // sent already: skip the lookups below

        const week = await this.store.listCheckIns(pact.id, mondayOf(date));
        const mine = week.filter((c) => c.memberId === member.id);
        if (mine.some((c) => c.date === date)) continue; // they've already checked in for today
        // A workout swapped to today replaces whatever the plan had for this optional day.
        const swapped = mine.find((c) => c.status === 'swapped' && c.swappedTo === date);
        const day = plan.days[dayOf(swapped ? swapped.date : date)];
        if (!swapped && !wantsCard(pact.week[dayOf(date)].slot, day)) continue;

        const card = buildCard(this.template, pact, member, date, day, id, swapped ? SWAPPED_KIND : undefined);
        if (await this.runner.submit('outbox', id, card)) {
          result.queued++;
          this.logger.info({ pact: pact.id, member: member.id, date }, 'morning card queued');
        }
      }
    }
    return result;
  }

  /**
   * Send one member today's card now, whatever the time or start date, and wait for Meta's answer.
   * For checking the template from the setup page; it doesn't count as the day's card.
   */
  async sendTest(pact: Pact, memberId: string): Promise<TestResult> {
    const member = pact.members.find((m) => m.id === memberId);
    if (!member) return { status: 'no_member' };
    const date = localDate(this.now(), member.timeZone);
    const plan = await this.store.getPlan(planId(pact.id, mondayOf(date)));
    if (!plan) return { status: 'no_plan' };
    if (await this.store.isOptedOut(member.phone)) return { status: 'opted_out' };

    const id = `cardtest:${pact.id}:${member.id}:${date}:${randomUUID().slice(0, 8)}`;
    const { outcome, error } = await this.runner.submitAndWait('outbox', id, buildCard(this.template, pact, member, date, plan.days[dayOf(date)], id));
    if (outcome === 'done') return { status: 'sent' };
    return { status: outcome === 'pending' ? 'retrying' : 'failed', error: error ?? 'unknown error' };
  }
}
