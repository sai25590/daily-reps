import { DAYS, type Member, type Pact, type Slot } from '../pact/model';
import { addDays, localDate, mondayOf } from '../plan/model';
import type { Store } from '../store/types';
import { type CheckIn, dayOf, formatMoney, isDone, isRequired } from './model';
import { beats, sameKind, type Score } from './score';

/**
 * A member's track record since the pact started, for the record page (`/me/<token>`).
 *
 * What each day was, from the member's point of view:
 * - done / steps: a required day worked out (steps = walked 10,000 steps instead).
 * - bonus: an optional day worked out anyway.
 * - excused / swapped: a required day that doesn't count either way (sick or travelling; or moved to a later day).
 * - missed: a required day that closed with nothing logged.
 * - open: a required day that can still be logged (today, or yesterday before 09:00).
 * - rest: an optional day with nothing logged.
 * - before / after: outside the pact (before it started, or not here yet); shown blank.
 */
export type DayState = 'done' | 'steps' | 'bonus' | 'excused' | 'swapped' | 'missed' | 'open' | 'rest' | 'before' | 'after';

export interface RecordDay {
  date: string;
  state: DayState;
  /** The day's kind in the pact's week (an optional day a workout was swapped to counts as required). */
  slot: Slot;
}

export interface RecordWeek {
  monday: string;
  days: RecordDay[];
  /** Required days that have closed or been logged, minus excused and swapped ones: what the rate counts. */
  counted: number;
  done: number;
  missed: number;
  excused: number;
  bonus: number;
}

export interface MemberRecord {
  member: Member;
  today: string;
  weeks: RecordWeek[];
  /** Required days done in a row, up to the latest; excused, swapped, optional and still-open days don't break it. */
  streak: number;
  bestStreak: number;
  /** Done of counted required days, 0..1, or undefined before any required day has counted. */
  rate: number | undefined;
  counted: number;
  done: number;
  /** Every workout logged, bonus days included. */
  workouts: number;
  missed: number;
  excused: number;
  /** Unpaid and paid stakes, formatted ("$10", "$5 + ₹500"), or '' for none. */
  unpaid: string;
  paid: string;
  /** Every challenge score they texted in, oldest first. */
  scores: Array<{ date: string; score: Score }>;
  /** Their best of each kind ("plank" in seconds, unnamed reps, …), in the order first scored. */
  bests: Array<{ date: string; score: Score }>;
}

const COUNTS: Partial<Record<DayState, true>> = { done: true, steps: true, missed: true };

/** Every member's record, the given member's first. `checkIns` is everyone's, for every week since the start. */
export function pactRecords(pact: Pact & { startsOn: string }, checkIns: CheckIn[], now: Date): MemberRecord[] {
  return pact.members.map((m) => memberRecord(pact, m, checkIns.filter((c) => c.memberId === m.id), now));
}

export function memberRecord(pact: Pact & { startsOn: string }, member: Member, mine: CheckIn[], now: Date): MemberRecord {
  const today = localDate(now, member.timeZone);
  const on = new Map(mine.map((c) => [c.date, c]));
  const weeks: RecordWeek[] = [];
  const last = today < pact.startsOn ? pact.startsOn : today;
  for (let monday = mondayOf(pact.startsOn); monday <= last; monday = addDays(monday, 7)) {
    const days = DAYS.map((_, i): RecordDay => {
      const date = addDays(monday, i);
      const required = isRequired(pact, date, mine);
      const slot: Slot = required && pact.week[dayOf(date)].slot === 'optional' ? 'workout' : pact.week[dayOf(date)].slot;
      return { date, slot, state: stateOf(date, required, on.get(date), pact.startsOn, today) };
    });
    const count = (s: DayState) => days.filter((d) => d.state === s).length;
    const done = count('done') + count('steps');
    weeks.push({ monday, days, done, missed: count('missed'), excused: count('excused'), bonus: count('bonus'), counted: done + count('missed') });
  }

  // Streaks walk the required days in order; only done and missed days move them.
  let streak = 0;
  let bestStreak = 0;
  for (const d of weeks.flatMap((w) => w.days)) {
    if (!COUNTS[d.state]) continue;
    streak = d.state === 'missed' ? 0 : streak + 1;
    bestStreak = Math.max(bestStreak, streak);
  }

  const sum = (k: 'counted' | 'done' | 'missed' | 'excused' | 'bonus') => weeks.reduce((n, w) => n + w[k], 0);
  const counted = sum('counted');
  const done = sum('done');
  const owed = mine.filter((c) => c.owed);
  const scores = mine
    .filter((c) => c.date >= pact.startsOn)
    .sort((a, b) => a.date.localeCompare(b.date))
    .flatMap((c) => (c.scores ?? []).map((score) => ({ date: c.date, score })));
  const bests: Array<{ date: string; score: Score }> = [];
  for (const s of scores) {
    const i = bests.findIndex((b) => sameKind(b.score, s.score));
    if (i < 0) bests.push(s);
    else if (beats(s.score, bests[i]!.score)) bests[i] = s;
  }
  return {
    member,
    today,
    weeks,
    streak,
    bestStreak,
    rate: counted ? done / counted : undefined,
    counted,
    done,
    workouts: done + sum('bonus'),
    missed: sum('missed'),
    excused: sum('excused'),
    unpaid: money(owed.filter((c) => !c.owed!.paidAt)),
    paid: money(owed.filter((c) => c.owed!.paidAt)),
    scores,
    bests,
  };
}

function stateOf(date: string, required: boolean, c: CheckIn | undefined, startsOn: string, today: string): DayState {
  if (date < startsOn) return 'before';
  if (date > today) return 'after';
  if (!required) return isDone(c) ? 'bonus' : 'rest';
  switch (c?.status) {
    case 'done':
    case 'steps':
    case 'excused':
    case 'swapped':
    case 'missed':
      return c.status;
    default:
      // Nothing logged: still open, or closed and waiting for the next tick to write the miss. Neither counts yet.
      return 'open';
  }
}

/** "$10" or "$5 + ₹500": stakes added up per currency. */
function money(list: CheckIn[]): string {
  const by = new Map<string, number>();
  for (const c of list) by.set(c.owed!.currency, (by.get(c.owed!.currency) ?? 0) + c.owed!.amount);
  return [...by].map(([cur, n]) => formatMoney(n, cur)).join(' + ');
}

/** Every check-in in a pact since it started, a week at a time, up to the week of `until`. */
export async function allCheckIns(store: Pick<Store, 'listCheckIns'>, pactId: string, startsOn: string, until: string): Promise<CheckIn[]> {
  const weeks: string[] = [];
  for (let m = mondayOf(startsOn); m <= mondayOf(until); m = addDays(m, 7)) weeks.push(m);
  return (await Promise.all(weeks.map((w) => store.listCheckIns(pactId, w)))).flat();
}

/** Streak lengths worth telling the pact about. */
export const STREAK_MILESTONES = [7, 14, 21, 30, 50, 75, 100, 150, 200, 250, 300, 365];
/** A new best streak is news from this length on (shorter ones are too common to announce). */
export const BEST_STREAK_FROM = 5;

/**
 * What a check-in just did to a member's streak, given their record without it and with it: a milestone
 * ("7"), a new best, or nothing. Only a longer streak counts, so logging a bonus day or re-logging is quiet.
 */
export function streakNews(before: MemberRecord, after: MemberRecord): { kind: 'milestone' | 'best'; days: number } | undefined {
  if (after.streak <= before.streak) return undefined;
  if (STREAK_MILESTONES.includes(after.streak)) return { kind: 'milestone', days: after.streak };
  if (after.streak > before.bestStreak && after.streak >= BEST_STREAK_FROM) return { kind: 'best', days: after.streak };
  return undefined;
}
