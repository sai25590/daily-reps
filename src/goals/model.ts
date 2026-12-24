import { z } from 'zod';
import { isDone, type CheckIn } from '../checkin/model';
import { addDays } from '../plan/model';

/**
 * A member's goals for one week, beyond the workout: habits ("good sleep"), counts ("10 chess puzzles"),
 * time ("3 h interview study"), things on given days ("swimming Tue/Thu", "parents every other day"),
 * one-off tasks ("finish the project by Fri") and how they felt ("keep calm", rated 1–5).
 * Private to the member. Planned with the AI in the chat (src/goals/service.ts), logged by texting.
 */
export const GOAL_KINDS = ['count', 'time', 'days', 'daily', 'task', 'feel', 'workout'] as const;
export type GoalKind = (typeof GOAL_KINDS)[number];

export interface Goal {
  /** Short and stable within the week ("chess-puzzles"): logs and the day plan point at it. */
  id: string;
  title: string;
  kind: GoalKind;
  /**
   * What "hit" means for the week:
   * - count: how many (unit says of what); time: minutes; days: on how many days; daily: on how many days (7 = every day);
   * - task: 1; feel: the average rating (1–5) to reach; workout: ignored (the pact's required days are the target).
   */
  target: number;
  /** count only: "puzzles", "lessons". */
  unit?: string;
  /** task only: YYYY-MM-DD it should be done by. */
  due?: string;
  /** The id of the year's resolution this goal counts toward (GoalYear), if any. */
  resolutionId?: string;
}

/** One thing planned on one day: "2 puzzles", "1 h study" (amount in the goal's unit; minutes for time). */
export interface PlanItem {
  goalId: string;
  amount?: number;
  /** A time or a detail: "after dinner", "15:00". */
  note?: string;
}

/** One thing logged: amount is in the goal's unit (minutes for time, 1 for done, 1–5 for feel). */
export interface GoalLog {
  goalId: string;
  date: string;
  amount: number;
  note?: string;
  at: string;
  /** The message it came from: a redelivered message is never logged twice. */
  messageId: string;
}

export interface GoalWeek {
  /** goalWeekId(pactId, memberId, weekStart) */
  id: string;
  pactId: string;
  memberId: string;
  /** The Monday of the week. */
  weekStart: string;
  goals: Goal[];
  /** Date (YYYY-MM-DD) → what's planned that day. */
  days: Record<string, PlanItem[]>;
  log: GoalLog[];
  /**
   * The Monday of the week these goals were carried over from (carryOver), set once when a week starts from the
   * last one. Kept on every save, so a week whose carried goals were all removed isn't filled again.
   */
  carriedFrom?: string;
  createdAt: string;
  updatedAt: string;
}

export type StoredGoalWeek = GoalWeek & { version: string };

export const goalWeekId = (pactId: string, memberId: string, weekStart: string) => `${pactId}.${memberId}.${weekStart}`;

/** The 7 dates of a week. */
export const weekDates = (weekStart: string) => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));

/** Most goals a week keeps. */
export const MAX_GOALS = 20;

/** A goal id as it's stored: lowercase, dashes, at most 30 characters. The same text always gives the same id. */
export const goalSlug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'goal';
const slug = goalSlug;

/** Checked and tidied goals, as the planner or the edit page gives them. Ids are made unique. */
export const goalInput = z.object({
  id: z.string().trim().max(40).optional(),
  title: z.string().trim().min(1).max(80),
  kind: z.enum(GOAL_KINDS),
  target: z.number().finite().min(0).max(10_000),
  unit: z.string().trim().max(30).optional(),
  due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  resolutionId: z.string().trim().max(40).optional(),
});

export function tidyGoals(input: z.input<typeof goalInput>[]): Goal[] {
  const seen = new Set<string>();
  const goals: Goal[] = [];
  for (const raw of input.slice(0, MAX_GOALS)) {
    const g = goalInput.safeParse(raw);
    if (!g.success) continue;
    let id = slug(g.data.id || g.data.title);
    for (let n = 2; seen.has(id); n++) id = `${slug(g.data.id || g.data.title).slice(0, 27)}-${n}`;
    seen.add(id);
    const target = g.data.kind === 'task' ? 1 : g.data.kind === 'feel' ? Math.min(5, Math.max(1, g.data.target || 4)) : Math.round(g.data.target * 10) / 10;
    goals.push({
      id, title: g.data.title, kind: g.data.kind, target,
      ...(g.data.kind === 'count' && g.data.unit ? { unit: g.data.unit } : {}),
      ...(g.data.kind === 'task' && g.data.due ? { due: g.data.due } : {}),
      ...(g.data.resolutionId ? { resolutionId: goalSlug(g.data.resolutionId) } : {}),
    });
  }
  return goals;
}

// ---- New Year resolutions ----------------------------------------------------------------------------------

/**
 * Yearly targets ("read 24 books", "run a half marathon"). Weekly goals count toward one through their
 * resolutionId; things done for a resolution that no weekly goal covers are logged on the year itself.
 * - count: a number for the year (unit says of what); time: minutes for the year; days: days for the year;
 * - milestone: done once (target 1, due optional); weeks: weeks in which a linked goal was hit.
 */
export const RESOLUTION_KINDS = ['count', 'time', 'days', 'milestone', 'weeks'] as const;
export type ResolutionKind = (typeof RESOLUTION_KINDS)[number];

export interface Resolution {
  id: string;
  title: string;
  kind: ResolutionKind;
  target: number;
  unit?: string;
  due?: string;
}

/** Something done straight for a resolution (finished a book, ran the race): amount in its unit, minutes for time, 1 otherwise. */
export interface ResolutionLog {
  resolutionId: string;
  date: string;
  amount: number;
  note?: string;
  at: string;
  messageId: string;
}

/** A member's resolutions for one calendar year. Kept in the goals container next to the weeks, told apart by type. */
export interface GoalYear {
  /** goalYearId(pactId, memberId, year) */
  id: string;
  type: 'year';
  pactId: string;
  memberId: string;
  year: number;
  resolutions: Resolution[];
  log: ResolutionLog[];
  createdAt: string;
  updatedAt: string;
}

export type StoredGoalYear = GoalYear & { version: string };

export const goalYearId = (pactId: string, memberId: string, year: number) => `${pactId}.${memberId}.year.${year}`;

/** Most resolutions a year keeps. */
export const MAX_RESOLUTIONS = 10;

export const resolutionInput = z.object({
  id: z.string().trim().max(40).optional(),
  title: z.string().trim().min(1).max(80),
  kind: z.enum(RESOLUTION_KINDS),
  target: z.number().finite().min(0).max(100_000),
  unit: z.string().trim().max(30).optional(),
  due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/** Checked and tidied resolutions, as the planner or the page gives them. Ids are made unique. */
export function tidyResolutions(input: z.input<typeof resolutionInput>[]): Resolution[] {
  const seen = new Set<string>();
  const out: Resolution[] = [];
  for (const raw of input.slice(0, MAX_RESOLUTIONS)) {
    const r = resolutionInput.safeParse(raw);
    if (!r.success) continue;
    let id = goalSlug(r.data.id || r.data.title);
    for (let n = 2; seen.has(id); n++) id = `${goalSlug(r.data.id || r.data.title).slice(0, 27)}-${n}`;
    seen.add(id);
    const target = r.data.kind === 'milestone' ? 1 : Math.max(1, Math.round(r.data.target * 10) / 10);
    out.push({
      id, title: r.data.title, kind: r.data.kind, target,
      ...(r.data.kind === 'count' && r.data.unit ? { unit: r.data.unit } : {}),
      ...(r.data.kind === 'milestone' && r.data.due ? { due: r.data.due } : {}),
    });
  }
  return out;
}

/** What a resolution's progress is worked out from: the year's own log, the year's weeks, and done workout dates. */
export interface ResolutionSources {
  log: ResolutionLog[];
  weeks: GoalWeek[];
  /** Dates of the member's done (or steps) check-ins, for weekly workout goals linked to a resolution. */
  workoutDates: string[];
}

export interface ResolutionProgress {
  resolution: Resolution;
  done: number;
  target: number;
  /** 0..1 */
  ratio: number;
  hit: boolean;
  /** Where it stands against an even pace through the year, as of today. */
  status: 'done' | 'on track' | 'behind';
  /** "3/24 books", "12/100 h", "40/150 days", "done", "12/40 weeks". */
  label: string;
}

/** How much was done for a resolution on dates from..to (inclusive). */
export function resolutionDone(r: Resolution, src: ResolutionSources, from: string, to: string): number {
  const inRange = (d: string) => d >= from && d <= to;
  const direct = src.log.filter((l) => l.resolutionId === r.id && inRange(l.date));
  const linked = src.weeks.flatMap((w) => w.goals.filter((g) => g.resolutionId === r.id).map((goal) => ({ week: w, goal })));
  const logs = linked.flatMap(({ week, goal }) => week.log.filter((l) => l.goalId === goal.id && inRange(l.date)));
  const workoutDays = linked
    .filter(({ goal }) => goal.kind === 'workout')
    .flatMap(({ week }) => src.workoutDates.filter((d) => inRange(d) && d >= week.weekStart && d <= addDays(week.weekStart, 6)));
  switch (r.kind) {
    case 'count':
    case 'time': {
      const total = [...direct, ...logs].reduce((n, l) => n + l.amount, 0) + (r.kind === 'count' ? new Set(workoutDays).size : 0);
      return Math.round(total * 10) / 10;
    }
    case 'days':
      return new Set([...direct, ...logs].filter((l) => l.amount > 0).map((l) => l.date).concat(workoutDays)).size;
    case 'milestone':
      return direct.some((l) => l.amount > 0) || linked.some(({ week, goal }) => goal.kind === 'task' && week.log.some((l) => l.goalId === goal.id && l.amount > 0 && inRange(l.date))) ? 1 : 0;
    case 'weeks':
      return linked.filter(({ week }) => inRange(week.weekStart)).reduce((weeks, { week, goal }) => (weeks.has(week.weekStart) || !progressOf(goal, week.log).hit ? weeks : weeks.add(week.weekStart)), new Set<string>()).size;
  }
}

/** A resolution's progress for its year, and whether that's on pace as of today (an even share of the year). */
export function resolutionProgress(r: Resolution, src: ResolutionSources, year: number, today: string): ResolutionProgress {
  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  const done = resolutionDone(r, src, start, end);
  const target = r.kind === 'milestone' ? 1 : r.target;
  const hit = target > 0 && done >= target;
  const daysInYear = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 86_400_000;
  const elapsed = today < start ? 0 : today > end ? daysInYear : (Date.parse(`${today}T00:00:00Z`) - Date.UTC(year, 0, 1)) / 86_400_000 + 1;
  const expected = (target * elapsed) / daysInYear;
  const status = hit ? 'done' : r.kind === 'milestone' ? (r.due && today > r.due ? 'behind' : 'on track') : done >= Math.floor(expected * 0.9) ? 'on track' : 'behind';
  return { resolution: r, done, target, ratio: target > 0 ? Math.min(1, done / target) : 0, hit, status, label: resolutionLabel(r, done) };
}

/** "3/24 books", "12/100 h", "40/150 days", "done" or "not yet (by 2027-10-01)", "12/40 weeks". */
export function resolutionLabel(r: Resolution, done: number): string {
  switch (r.kind) {
    case 'count':
      return `${fmtNum(done)}/${fmtNum(r.target)}${r.unit ? ` ${r.unit}` : ''}`;
    case 'time':
      return `${hours(done)}/${hours(r.target)}`;
    case 'days':
      return `${done}/${fmtNum(r.target)} days`;
    case 'milestone':
      return done ? 'done' : r.due ? `not yet (by ${r.due})` : 'not yet';
    case 'weeks':
      return `${done}/${fmtNum(r.target)} weeks`;
  }
}

/** Keep only items for known goals and dates of the week, at most 12 a day. */
export function tidyDays(days: Record<string, PlanItem[]>, goals: Goal[], weekStart: string): Record<string, PlanItem[]> {
  const ids = new Set(goals.map((g) => g.id));
  const out: Record<string, PlanItem[]> = {};
  for (const date of weekDates(weekStart)) {
    const items = (days[date] ?? [])
      .filter((i) => ids.has(i.goalId))
      .slice(0, 12)
      .map((i) => ({
        goalId: i.goalId,
        ...(i.amount !== undefined && i.amount > 0 ? { amount: Math.round(i.amount * 10) / 10 } : {}),
        ...(i.note?.trim() ? { note: i.note.trim().slice(0, 60) } : {}),
      }));
    if (items.length) out[date] = items;
  }
  return out;
}

/**
 * A new week from last week's goals: every habit and target (count, time, days, daily, feel, workout) with the
 * same target, and the to-dos not done; done to-dos stay behind. Last week's day plan moves 7 days on, from today:
 * a habit's planned items on the same weekdays, an open to-do on its weekday (today if that's passed). A to-do's
 * due date is kept only when it's in the new week or later.
 */
export function carryOver(progress: GoalProgress[], lastDays: Record<string, PlanItem[]>, weekStart: string, today: string) {
  const goals = progress.filter((p) => p.goal.kind !== 'task' || !p.hit).map(({ goal: { due, ...g } }) => ({ ...g, ...(due && due >= weekStart ? { due } : {}) }));
  const kinds = new Map(goals.map((g) => [g.id, g.kind] as const));
  const days: Record<string, PlanItem[]> = {};
  const placed = new Set<string>();
  for (const [date, items] of Object.entries(lastDays).sort(([a], [b]) => a.localeCompare(b))) {
    for (const item of items) {
      const kind = kinds.get(item.goalId);
      if (!kind) continue;
      let to = addDays(date, 7);
      if (kind === 'task') {
        if (placed.has(item.goalId)) continue;
        placed.add(item.goalId);
        if (to < today) to = today;
      } else if (to < today) continue;
      (days[to] ??= []).push(item);
    }
  }
  return { goals, days: tidyDays(days, goals, weekStart) };
}

export interface GoalProgress {
  goal: Goal;
  /** In the goal's unit: a count, minutes, days, 0/1 for a task, the average rating for feel. */
  done: number;
  target: number;
  hit: boolean;
  /** 0..1 */
  ratio: number;
  /** "6/10 puzzles", "1.5/3 h", "3/4 days", "done", "avg 3.5 (aim 4)". */
  label: string;
}

/** `workoutDays`: for a workout goal, how many required days the member did and how many there were so far. */
export function progressOf(goal: Goal, log: GoalLog[], workout?: { done: number; required: number }): GoalProgress {
  const mine = log.filter((l) => l.goalId === goal.id);
  const days = new Set(mine.filter((l) => l.amount > 0).map((l) => l.date)).size;
  let done: number;
  let target = goal.target;
  let label: string;
  switch (goal.kind) {
    case 'count':
      done = sum(mine);
      label = `${fmtNum(done)}/${fmtNum(target)}${goal.unit ? ` ${goal.unit}` : ''}`;
      break;
    case 'time':
      done = sum(mine);
      label = `${hours(done)}/${hours(target)}`;
      break;
    case 'days':
    case 'daily':
      done = days;
      label = `${done}/${fmtNum(target)} days`;
      break;
    case 'task':
      done = mine.some((l) => l.amount > 0) ? 1 : 0;
      target = 1;
      label = done ? 'done' : goal.due ? `due ${goal.due}` : 'to do';
      break;
    case 'feel': {
      const rated = mine.filter((l) => l.amount >= 1);
      done = rated.length ? Math.round((sum(rated) / rated.length) * 10) / 10 : 0;
      label = rated.length ? `avg ${fmtNum(done)} (aim ${fmtNum(target)})` : 'not rated yet';
      break;
    }
    case 'workout':
      done = workout?.done ?? 0;
      target = workout?.required ?? 0;
      label = `${done}/${target} workouts`;
      break;
  }
  const hit = goal.kind === 'feel' ? done > 0 && done >= target : target > 0 && done >= target;
  const ratio = goal.kind === 'feel' ? done / 5 : target > 0 ? Math.min(1, done / target) : 0;
  return { goal, done, target, hit, ratio, label };
}

/** The pact's workout days for the workout goal: done (or steps) of required days up to today. */
export function workoutTally(mine: CheckIn[], requiredDates: string[], today: string) {
  const counted = requiredDates.filter((d) => d <= today);
  return { done: mine.filter((c) => isDone(c)).length, required: counted.length };
}

const sum = (l: { amount: number }[]) => Math.round(l.reduce((n, x) => n + x.amount, 0) * 10) / 10;
export const fmtNum = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
/** Minutes as "45 min", "1.5 h", "3 h". */
export const hours = (min: number) => (min < 60 ? `${fmtNum(min)} min` : `${fmtNum(Math.round((min / 60) * 10) / 10)} h`);

/** A planned item in words: "Chess puzzles: 2", "Study: 1 h", "Call parents". */
export function itemText(goal: Goal, item: PlanItem): string {
  const amount =
    item.amount === undefined || goal.kind === 'days' || goal.kind === 'daily' || goal.kind === 'task' || goal.kind === 'feel' || goal.kind === 'workout'
      ? ''
      : goal.kind === 'time'
        ? `: ${hours(item.amount)}`
        : `: ${fmtNum(item.amount)}`;
  return `${goal.title}${amount}${item.note ? ` (${item.note})` : ''}`;
}
