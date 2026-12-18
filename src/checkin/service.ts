import { DAYS, type Member, type Pact } from '../pact/model';
import { addDays, localDate, mondayOf } from '../plan/model';
import type { Store } from '../store/types';
import { checkInId, dayOf, DAY_CLOSES, formatMoney, isDone, isOpen, isRequired, payee, swappedInto, type CheckIn } from './model';
import { allCheckIns, memberRecord, streakNews, type MemberRecord } from './record';
import { beats, bestOf, formatScore, sameKind, type Score } from './score';

export type CheckInAction = 'done' | 'steps' | 'swap' | 'excuse';

export const WEEKDAY: Record<(typeof DAYS)[number], string> = {
  mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday',
};
export const weekday = (date: string) => WEEKDAY[dayOf(date)];

export interface CheckInResult {
  /** What to send back to the member. */
  reply: string;
  /** Set when something changed: what to tell the rest of the pact. */
  news?: string;
  /** The day is done (now or already): the reply ends with the member's track-record link, so they see it updated. */
  record?: true;
}

/** Parses a button payload from a morning card or evening reminder, e.g. `done:2026-12-07`. */
export function parsePayload(payload: string): { action: CheckInAction; date: string } | undefined {
  const m = /^(done|steps|swap|excuse):(\d{4}-\d{2}-\d{2})$/.exec(payload);
  return m ? { action: m[1] as CheckInAction, date: m[2]! } : undefined;
}

/** "done", "Swap!", "excuse.", "steps", "walked 10k", "10,000 steps" typed as a message: a check-in for today. */
export function parseCommand(text: string): CheckInAction | undefined {
  const t = text.trim().toLowerCase().replace(/[.!]+$/, '').trim();
  if (/^(done|did it|finished)$/.test(t)) return 'done';
  if (/^(swap|swapped)$/.test(t)) return 'swap';
  if (/^(excuse|excused)$/.test(t)) return 'excuse';
  if (/^(i\s+)?(walked\s+)?(10\s?k|10,?000)?\s*steps(\s+(done|today))?$/.test(t) || /^(i\s+)?walked\s+(10\s?k|10,?000)(\s+steps)?(\s+today)?$/.test(t)) return 'steps';
  return undefined;
}

/** "paid", "I paid": the member says they've donated what they owe. */
export const isPaidCommand = (text: string) => /^\s*(i\s+)?(have\s+)?paid\s*[.!]*\s*$/i.test(text);

type CheckInStore = Pick<Store, 'listCheckIns' | 'putCheckIn' | 'listOwed'>;

/**
 * Records Done / Steps / Swap / Excuse for one member and day, with the rules:
 * - A day is open until 09:00 the next morning (the member's time). Then it closes, and a required day
 *   with nothing logged becomes a miss (src/routine).
 * - Done, Steps (10,000 steps instead of the workout, which counts as done) and Excuse are for required
 *   days (workout, light, challenge) and for an optional day a workout was swapped to. Done or Steps on any
 *   other optional day is a welcome bonus that counts for nothing.
 * - Swap moves a required day's workout to the next optional day of the same week that hasn't passed and
 *   isn't already taken by another swap. That day then becomes required.
 * - A later answer for the same day replaces the earlier one, except that a done day stays done.
 */
export class CheckInService {
  constructor(
    private readonly store: CheckInStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async checkIn(pact: Pact, member: Member, action: CheckInAction, date: string, via: CheckIn['via'], messageId: string): Promise<CheckInResult> {
    const now = this.now();
    const today = localDate(now, member.timeZone);
    const day = weekday(date);
    const weekStart = mondayOf(date);
    const mine = (await this.store.listCheckIns(pact.id, weekStart)).filter((c) => c.memberId === member.id);
    const existing = mine.find((c) => c.date === date);
    // The same message seen again (Meta redelivered it, or a retry): answer as the first time did.
    const repeat = existing?.messageId === messageId;

    if (date > today) return { reply: `That's for ${day} ${date}, which hasn't started yet for you.` };
    if (!repeat && !isOpen(date, member, now)) {
      const what = existing?.status === 'missed' ? ' It was recorded as missed.' : '';
      return { reply: `${day} ${date} closed at ${DAY_CLOSES} the next morning, so it can't be changed now.${what}` };
    }

    const swappedHere = swappedInto(mine, date);
    const required = isRequired(pact, date, mine);
    const record = (status: CheckIn['status'], swappedTo?: string) =>
      this.store.putCheckIn({
        id: checkInId(pact.id, member.id, date), pactId: pact.id, memberId: member.id, date, weekStart, status,
        ...(swappedTo ? { swappedTo } : {}), at: now.toISOString(), via, messageId,
      });

    if (action === 'done' || action === 'steps') {
      if (isDone(existing) && !repeat) return { reply: `${day} is already logged as done ✅`, record: true };
      if (!repeat) await record(action);
      const progress = await this.progress(pact, member, weekStart);
      const what = swappedHere ? `${day} (your swapped workout from ${weekday(swappedHere.date)})` : day;
      const how = action === 'steps' ? ' with 10,000 steps 🚶' : '';
      const { streak, cheer } = await this.celebrate(pact, member, date, required ? progress : undefined);
      const first = required
        ? `Logged ✅ ${what} is done${how}. Nice work, ${member.name}. ${progress.line}`
        : `Logged ✅ ${day} is optional, so this one is a bonus${how}. Nice work, ${member.name}.`;
      return {
        reply: [first, streak?.reply ?? cheer].filter(Boolean).join('\n\n'),
        news: `${member.name} finished ${what}${action === 'steps' ? ' with 10,000 steps 🚶' : ' ✅'}${required ? '' : ' (a bonus on an optional day)'}${streak ? `, ${streak.news}` : ''}`,
        record: true,
      };
    }

    if (!required) {
      return { reply: `${day} is an optional day, so there's nothing to ${action === 'swap' ? 'swap' : 'excuse'}. Nothing is owed if you skip it.` };
    }
    if (isDone(existing) && !repeat) return { reply: `${day} is already logged as done ✅, so it stays that way.` };

    if (action === 'excuse') {
      if (existing?.status === 'excused' && !repeat) return { reply: `${day} is already excused.` };
      if (!repeat) await record('excused');
      return { reply: `Excused for ${day}. Rest up, and get well soon.`, news: `${member.name} is excused for ${day}` };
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
      return { reply: `There's no optional day left this week to move ${day} to. Send "done" or "steps" when you've done it, or "excuse" if you're sick or travelling.` };
    }
    if (!repeat) await record('swapped', target);
    return {
      reply: `Swapped 🔁 ${day}'s workout moves to ${weekday(target)} ${target}. You'll get it as that morning's card, and ${weekday(target)} now counts as a required day.`,
      news: `${member.name} moved ${day}'s workout to ${weekday(target)}`,
    };
  }

  /**
   * A challenge result ("score 142"). It goes on today's check-in, or yesterday's when yesterday was the
   * challenge and is still open (scored the next morning). It also marks that day done if it wasn't.
   */
  async score(pact: Pact, member: Member, score: Score, messageId: string): Promise<CheckInResult> {
    const now = this.now();
    const today = localDate(now, member.timeZone);
    const yesterday = addDays(today, -1);
    const slot = (d: string) => pact.week[dayOf(d)].slot;
    const date = slot(today) !== 'challenge' && slot(yesterday) === 'challenge' && isOpen(yesterday, member, now) ? yesterday : today;
    const day = weekday(date);
    const weekStart = mondayOf(date);
    const mine = (await this.store.listCheckIns(pact.id, weekStart)).filter((c) => c.memberId === member.id);
    const existing = mine.find((c) => c.date === date);
    const repeat = existing?.messageId === messageId;
    const required = isRequired(pact, date, mine);
    const newlyDone = !isDone(existing) && !(repeat && existing);

    // Their best so far of the same kind, from every other day.
    const history = pact.startsOn ? await allCheckIns(this.store, pact.id, pact.startsOn, today) : mine;
    const earlier = history.filter((c) => c.memberId === member.id && c.date !== date).flatMap((c) => c.scores ?? []);
    const best = bestOf(earlier, score);
    const isBest = !best || beats(score, best);

    if (!repeat) {
      const { swappedTo: _moved, owed: _owed, ...rest } = existing ?? ({} as Partial<CheckIn>);
      await this.store.putCheckIn({
        ...rest,
        id: checkInId(pact.id, member.id, date), pactId: pact.id, memberId: member.id, date, weekStart,
        status: isDone(existing) ? existing!.status : 'done',
        scores: [...(existing?.scores ?? []).filter((x) => !sameKind(x, score)), score],
        at: now.toISOString(), via: 'text', messageId,
      });
    }
    const streak = newlyDone && required ? await this.streak(pact, member, date) : undefined;
    const shown = formatScore(score);
    const what = slot(date) === 'challenge' ? `${day}'s challenge` : day;
    const verdict = !best ? 'Your first score of this kind is on the board.' : isBest ? `🏆 A new personal best (was ${formatScore(best)})!` : `Your best is ${formatScore(best)}.`;
    return {
      reply: `Scored 📊 ${shown} for ${what}. ${verdict}${newlyDone ? ` ${day} is logged as done ✅` : ''}${streak ? `\n\n${streak.reply}` : ''}`,
      news: `${member.name} scored ${shown} on ${what}${best && isBest ? ' 🏆 a new personal best' : ''}${streak ? `, ${streak.news}` : ''}`,
      record: true,
    };
  }

  /** A streak milestone or new best that logging `date` just reached, as a line for them and one for the pact. */
  private async streak(pact: Pact, member: Member, date: string): Promise<{ reply: string; news: string } | undefined> {
    return (await this.records(pact, member, date))?.streak;
  }

  /** Their record before and after `date` was logged, and the streak news between them. */
  private async records(pact: Pact, member: Member, date: string) {
    if (!pact.startsOn) return undefined;
    const started = { ...pact, startsOn: pact.startsOn };
    const now = this.now();
    const mine = (await allCheckIns(this.store, pact.id, pact.startsOn, localDate(now, member.timeZone))).filter((c) => c.memberId === member.id);
    const after = memberRecord(started, member, mine, now);
    const news = streakNews(memberRecord(started, member, mine.filter((c) => c.date !== date), now), after);
    const streak = !news
      ? undefined
      : news.kind === 'milestone'
        ? { reply: `🔥 ${news.days} required days in a row. Keep it going!`, news: `and is on a ${news.days}-day streak 🔥` }
        : { reply: `🔥 ${news.days} in a row: your longest streak yet!`, news: `and set a new best streak: ${news.days} days in a row 🔥` };
    return { after, streak };
  }

  /** After Done or Steps: the streak news for a required day (`progress` is set only for one), and an encouraging line (cheerLine) for any day. */
  private async celebrate(pact: Pact, member: Member, date: string, progress: { done: number; total: number } | undefined) {
    const found = await this.records(pact, member, date);
    const week = await this.store.listCheckIns(pact.id, mondayOf(date));
    const others = pact.members.filter((m) => m.id !== member.id);
    const firstToday = others.length > 0 && !week.some((c) => c.date === date && c.memberId !== member.id && isDone(c));
    return {
      streak: progress ? found?.streak : undefined,
      cheer: cheerLine(found?.after, { firstToday, weekComplete: !!progress && progress.done >= progress.total, seed: `${member.id}:${date}` }),
    };
  }

  /** The member says they've paid what they owe: every unpaid miss of theirs is marked paid. */
  async pay(pact: Pact, member: Member): Promise<CheckInResult> {
    const owed = (await this.store.listOwed(pact.id)).filter((c) => c.memberId === member.id);
    if (!owed.length) return { reply: `You don't owe anything right now, ${member.name}. 🎉` };
    const at = this.now().toISOString();
    for (const c of owed) await this.store.putCheckIn({ ...c, owed: { ...c.owed!, paidAt: at } });
    const total = totals(owed);
    const days = owed.length === 1 ? `1 missed day (${weekday(owed[0]!.date)} ${owed[0]!.date})` : `${owed.length} missed days`;
    const to = owed[0]!.owed!.charity;
    return {
      reply: `Thanks, ${member.name}. Marked as paid: ${total} to ${to} for ${days}. You're all square.`,
      news: `${member.name} says they paid ${total} to ${to} for ${days}`,
    };
  }

  /** "2 of 4 required days done this week." */
  private async progress(pact: Pact, member: Member, weekStart: string): Promise<{ done: number; total: number; line: string }> {
    const mine = (await this.store.listCheckIns(pact.id, weekStart)).filter((c) => c.memberId === member.id);
    const total = DAYS.filter((d) => pact.week[d].slot !== 'optional').length;
    const done = Math.min(total, mine.filter((c) => isDone(c) && isRequired(pact, c.date, mine)).length);
    return { done, total, line: `That's ${done} of ${total} required days done this week.` };
  }
}

/** Workout counts worth a word: 10, 25, 50, 75, 100, then every 50. */
const isWorkoutMilestone = (n: number) => [10, 25, 50, 75, 100].includes(n) || (n > 100 && n % 50 === 0);

/** Lines for an ordinary day, when nothing in their record stands out. */
export const CHEERS = [
  '💪 Every rep counts. See you tomorrow.',
  '🌱 Small daily reps add up to big changes.',
  '🙂 Showing up is the hardest part, and you did it.',
  '🧠 A workout sharpens your focus for hours afterwards.',
  '😴 Moving today helps you sleep better tonight.',
  '⚡ That\'s energy banked for the rest of your day.',
];

/**
 * One encouraging line after Done or Steps, from their own record when something stands out (first workout,
 * a full week, a workout milestone, first in the pact today), else a fact or a line picked by `seed`, so the
 * same day always gets the same line (a redelivered message is answered the same way).
 */
export function cheerLine(r: MemberRecord | undefined, ctx: { firstToday: boolean; weekComplete: boolean; seed: string }): string {
  if (r?.workouts === 1) return '🎉 Your first workout is in the books. Great start!';
  if (ctx.weekComplete) return '🙌 Every required day this week is done. That\'s a full week!';
  if (r && isWorkoutMilestone(r.workouts)) return `🏅 That's workout number ${r.workouts} since you started.`;
  if (ctx.firstToday) return '🥇 You\'re the first in the pact done today.';
  const facts = [
    ...(r && r.workouts > 1 ? [`💪 That's ${r.workouts} workouts since you started.`] : []),
    ...(r?.rate !== undefined && r.counted >= 5 && r.rate >= 0.8 ? [`🎯 You've done ${Math.round(r.rate * 100)}% of your required days so far.`] : []),
  ];
  const lines = [...facts, ...CHEERS];
  let h = 0;
  for (const ch of ctx.seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return lines[h % lines.length]!;
}

/** "$10" or "$10 and ₹500", for a list of misses. */
export function totals(misses: CheckIn[]): string {
  const sum = new Map<string, number>();
  for (const c of misses) if (c.owed) sum.set(c.owed.currency, (sum.get(c.owed.currency) ?? 0) + c.owed.amount);
  return [...sum].map(([cur, n]) => formatMoney(n, cur)).join(' and ') || 'nothing';
}

/** The IOU for a member missing a day: their own stake, to the charity their payee picked. */
export function iou(pact: Pact, member: Member): NonNullable<CheckIn['owed']> {
  const to = payee(pact, member);
  return { amount: member.stake.amount, currency: member.stake.currency, charity: to.charity.name, ...(to.charity.url ? { charityUrl: to.charity.url } : {}) };
}
