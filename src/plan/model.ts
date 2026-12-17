import { z } from 'zod';
import { DAYS, type Day } from '../pact/model';

/**
 * One week of workouts for a pact, written by the AI planner (Azure OpenAI) and editable on the setup page.
 * Everyone in the pact follows the same plan. A new plan is made for every week, so the workouts change.
 */
export interface PlannedDay {
  title: string;
  minutes: number;
  /** `exerciseId` is the exercise library entry (src/exercise/catalog.ts) whose animation the workout page shows. */
  exercises: Array<{ name: string; detail: string; exerciseId?: string }>;
  /** Form cues, easier or harder versions, anything else worth saying. */
  notes: string;
  /** A 2–3 minute calm-mind practice after the workout (breathing, a body scan, gratitude), shown on the Show me how page. */
  mind?: string;
}

export interface WeekPlan {
  /** `${pactId}.${weekStart}` */
  id: string;
  pactId: string;
  /** The Monday that starts the week, YYYY-MM-DD, in the pact's home time zone (its first member's). */
  weekStart: string;
  days: Record<Day, PlannedDay>;
  /** ai: as generated. edited: someone changed it on the setup page after (or instead of) generating. */
  source: 'ai' | 'edited';
  /** The model that wrote it, when source is (or was) ai. */
  model?: string;
  createdAt: string;
  updatedAt: string;
}

export type StoredWeekPlan = WeekPlan & { version: string };

export const planId = (pactId: string, weekStart: string) => `${pactId}.${weekStart}`;

const exercise = z.object({
  name: z.string().trim().min(1, 'Name the exercise').max(80),
  detail: z.string().trim().max(160).default(''),
  exerciseId: z.string().trim().max(64).optional(),
});

export const plannedDay = z.object({
  title: z.string().trim().min(1, 'Give the day a title').max(80),
  minutes: z.coerce.number().int().min(0).max(180),
  exercises: z.array(exercise).max(15, 'At most 15 exercises'),
  notes: z.string().trim().max(600).default(''),
  mind: z.string().trim().max(500).default(''),
});

export const weekDays = z.object(Object.fromEntries(DAYS.map((d) => [d, plannedDay])) as Record<Day, typeof plannedDay>);

// ---- Week dates ---------------------------------------------------------------------------------

/** Today's date (YYYY-MM-DD) in a time zone. */
export function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The Monday on or before a date. */
export function mondayOf(date: string): string {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(date, -((dow + 6) % 7));
}

export function isMonday(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) && mondayOf(date) === date;
}

/** This week's and next week's Mondays for a pact, in its home time zone. */
export function pactWeeks(pact: { members: Array<{ timeZone: string }> }, now = new Date()) {
  const current = mondayOf(localDate(now, pact.members[0]?.timeZone ?? 'UTC'));
  return { current, next: addDays(current, 7) };
}
