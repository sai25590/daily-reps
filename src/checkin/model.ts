import { DAYS, type Day, type Member, type Pact } from '../pact/model';
import { addDays, localDate } from '../plan/model';
import type { Score } from './score';

/**
 * How one of a member's days went, one record per member and day:
 * - done / steps / swapped / excused: what the member said, from a card button or a typed word.
 *   steps means they walked 10,000 steps instead of the workout, and counts as done.
 * - missed: written by the app when a required day closes with nothing logged. It carries the IOU.
 */
export type CheckInStatus = 'done' | 'steps' | 'swapped' | 'excused' | 'missed';

export interface CheckIn {
  /** `${pactId}.${memberId}.${date}` */
  id: string;
  pactId: string;
  memberId: string;
  /** The member's local day it's about, YYYY-MM-DD. */
  date: string;
  /** The Monday of that day's week, for listing a week at once. */
  weekStart: string;
  status: CheckInStatus;
  /** For a swap: the later optional day this week that the workout moved to. That day becomes required. */
  swappedTo?: string;
  /**
   * Challenge results they texted in ("score 142", "score plank 1:35"), one per kind: a new score of the same
   * kind replaces the old one. Sending one also marks the day done.
   */
  scores?: Score[];
  /** For a miss: what the member owes, and to whom. `paidAt` is set when they say they've paid. */
  owed?: { amount: number; currency: string; charity: string; charityUrl?: string; paidAt?: string };
  /** When it was recorded (ISO). */
  at: string;
  via: 'button' | 'text' | 'app';
  /** The incoming message that set it ('app' for a miss): a redelivered message is answered the same way. */
  messageId: string;
}

export const checkInId = (pactId: string, memberId: string, date: string) => `${pactId}.${memberId}.${date}`;

/** Counts as having worked out that day. */
export const isDone = (c: CheckIn | undefined) => c?.status === 'done' || c?.status === 'steps';

/** A day stays open for check-ins until this time the next morning, in the member's time zone. Then it closes. */
export const DAY_CLOSES = '09:00';

export function dayOf(date: string): Day {
  return DAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
}

/** HH:MM (24-hour) in a time zone. */
export function localTime(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
}

/** Whether a member can still check in for `date`: it's today, or yesterday before 09:00. */
export function isOpen(date: string, member: Member, now: Date): boolean {
  const today = localDate(now, member.timeZone);
  return date === today || (date === addDays(today, -1) && localTime(now, member.timeZone) < DAY_CLOSES);
}

/** The optional day a workout was swapped to, if `date` is one: it then counts as required. */
export function swappedInto(mine: CheckIn[], date: string): CheckIn | undefined {
  return mine.find((c) => c.status === 'swapped' && c.swappedTo === date);
}

/** Workout, light and challenge days are required, and so is an optional day a workout was swapped to. */
export function isRequired(pact: Pact, date: string, mine: CheckIn[]): boolean {
  return pact.week[dayOf(date)].slot !== 'optional' || !!swappedInto(mine, date);
}

/**
 * Who a member's misses are paid to. Each member names the charity their partner donates to when the partner
 * misses a day, and a member's partner is the next member in the list (the last one's is the first). With
 * two members, each pays to the charity the other one picked.
 */
export function payee(pact: Pact, member: Member): Member {
  const i = pact.members.findIndex((m) => m.id === member.id);
  return pact.members[(i + pact.members.length - 1) % pact.members.length]!;
}

export function formatMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: amount % 1 ? 2 : 0 }).format(amount);
  } catch {
    return `${amount} ${currency}`;
  }
}
