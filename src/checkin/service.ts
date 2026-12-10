import { dayOf } from '../card/card';
import { DAYS, type Member, type Pact } from '../pact/model';
import { addDays, localDate, mondayOf } from '../plan/model';
import type { Store } from '../store/types';
import { checkInId, type CheckIn } from './model';

export type CheckInAction = 'done' | 'swap' | 'excuse';

export const WEEKDAY: Record<(typeof DAYS)[number], string> = {
  mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday',
};
export const weekday = (date: string) => WEEKDAY[dayOf(date)];

/** How far back a card's buttons still count, in days: the rest of the week a late tap could still matter for. */
const LATE_DAYS = 6;

export interface CheckInResult {
  /** What to send back to the member. */
  reply: string;
  /** Set when something changed: what to tell the rest of the pact. */
  news?: string;
}

/** Parses a morning card button payload, e.g. `done:2026-12-07`. */
export function parsePayload(payload: string): { action: CheckInAction; date: string } | undefined {
  const m = /^(done|swap|excuse):(\d{4}-\d{2}-\d{2})$/.exec(payload);
  return m ? { action: m[1] as CheckInAction, date: m[2]! } : undefined;
}

/** "done", "Swap!", "excuse." typed as a message: a check-in for today. */
export function parseCommand(text: string): CheckInAction | undefined {
  const m = /^\s*(done|swap|excuse|excused)\s*[.!]*\s*$/i.exec(text);
  if (!m) return undefined;
  const word = m[1]!.toLowerCase();
  return word === 'excused' ? 'excuse' : (word as CheckInAction);
}

type CheckInStore = Pick<Store, 'listCheckIns' | 'putCheckIn'>;

/**
 * Records Done / Swap / Excuse for one member and day, with the rules:
 * - Done and Excuse are for required days (workout, light, challenge) and for an optional day a
 *   workout was swapped to. Done on any other optional day is welcome but counts for nothing.
 * - Swap moves a required day's workout to the next optional day of the same week that hasn't
 *   passed and isn't already taken by another swap. That day then becomes required.
 * - A later answer for the same day replaces the earlier one, except that a done day stays done.
 */
export class CheckInService {
  constructor(
    private readonly store: CheckInStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async checkIn(pact: Pact, member: Member, action: CheckInAction, date: string, via: CheckIn['via'], messageId: string): Promise<CheckInResult> {
    const today = localDate(this.now(), member.timeZone);
    const day = weekday(date);
    if (date > today) return { reply: `That card is for ${day} ${date}, which hasn't started yet for you.` };
    if (date < addDays(today, -LATE_DAYS)) return { reply: `That card is from ${date}, more than a week ago, so it can't be changed now.` };

    const weekStart = mondayOf(date);
    const mine = (await this.store.listCheckIns(pact.id, weekStart)).filter((c) => c.memberId === member.id);
    const existing = mine.find((c) => c.date === date);
    // The same message seen again (Meta redelivered it, or a retry): answer as the first time did.
    const repeat = existing?.messageId === messageId;
    const swappedHere = mine.find((c) => c.status === 'swapped' && c.swappedTo === date);
    const required = pact.week[dayOf(date)].slot !== 'optional' || !!swappedHere;
    const record = (status: CheckIn['status'], swappedTo?: string) =>
      this.store.putCheckIn({
        id: checkInId(pact.id, member.id, date), pactId: pact.id, memberId: member.id, date, weekStart, status,
        ...(swappedTo ? { swappedTo } : {}), at: this.now().toISOString(), via, messageId,
      });

    if (action === 'done') {
      if (existing?.status === 'done' && !repeat) return { reply: `${day} is already logged as done ✅` };
      if (!repeat) await record('done');
      const progress = await this.progress(pact, member, weekStart);
      const what = swappedHere ? `${day} (your swapped workout from ${weekday(swappedHere.date)})` : day;
      return {
        reply: required
          ? `Logged ✅ ${what} is done. Nice work, ${member.name}. ${progress}`
          : `Logged ✅ ${day} is optional, so this one is a bonus. Nice work, ${member.name}.`,
        news: `${member.name} finished ${what}${required ? '' : ' (an optional day)'} ✅`,
      };
    }

    if (!required) {
      return { reply: `${day} is an optional day, so there's nothing to ${action === 'swap' ? 'swap' : 'excuse'}. Nothing is owed if you skip it.` };
    }
    if (existing?.status === 'done' && !repeat) return { reply: `${day} is already logged as done ✅, so it stays that way.` };

    if (action === 'excuse') {
      if (existing?.status === 'excused' && !repeat) return { reply: `${day} is already excused.` };
      if (!repeat) await record('excused');
      return { reply: `Excused for ${day}. Rest up, and get well soon.`, news: `${member.name} is excused for ${day}.` };
    }

    // Swap.
    if (existing?.status === 'swapped' && !repeat) return { reply: `${day} is already moved to ${weekday(existing.swappedTo!)}.` };
    const taken = new Set(mine.filter((c) => c.status === 'swapped' && c.date !== date).map((c) => c.swappedTo));
    const target = repeat
      ? existing!.swappedTo
      : DAYS.map((_, i) => addDays(weekStart, i)).find(
          (d) => d > date && d >= today && pact.week[dayOf(d)].slot === 'optional' && !taken.has(d) && !mine.some((c) => c.date === d),
        );
    if (!target) {
      return { reply: `There's no optional day left this week to move ${day} to. Tap Done when you've done it, or Excuse if you're sick or travelling.` };
    }
    if (!repeat) await record('swapped', target);
    return {
      reply: `Swapped 🔁 ${day}'s workout moves to ${weekday(target)} ${target}. You'll get it as that morning's card, and ${weekday(target)} now counts as a required day.`,
      news: `${member.name} moved ${day}'s workout to ${weekday(target)}.`,
    };
  }

  /** "2 of 4 required days done this week." */
  private async progress(pact: Pact, member: Member, weekStart: string): Promise<string> {
    const mine = (await this.store.listCheckIns(pact.id, weekStart)).filter((c) => c.memberId === member.id);
    const total = DAYS.filter((d) => pact.week[d].slot !== 'optional').length;
    const targets = new Set(mine.filter((c) => c.status === 'swapped').map((c) => c.swappedTo));
    const done = mine.filter((c) => c.status === 'done' && (pact.week[dayOf(c.date)].slot !== 'optional' || targets.has(c.date))).length;
    return `That's ${Math.min(done, total)} of ${total} required days done this week.`;
  }
}
