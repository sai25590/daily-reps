import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { clockInput, DAYS, phoneInput, slug, timeZoneInput, type Member, type Pact } from '../pact/model';

/**
 * Someone who uses only the weekly planner (src/goals), without a workout pact. Added by the owner on the Weekly
 * planner setup page (/setup/planner). Their phone belongs to no pact.
 */
export interface PlannerPerson {
  /** Stable id, a slug of the name. Goal weeks, links and usage point at it, so it never changes; never the phone. */
  id: string;
  name: string;
  /** E.164 digits, no '+'. Must be a verified test recipient while the Meta app uses the test number. */
  phone: string;
  /** IANA time zone, e.g. America/New_York. Their day, morning focus and evening check-in follow it. */
  timeZone: string;
  /** HH:MM in their time zone: the morning focus goes out from then until noon. */
  focusTime: string;
  createdAt: string;
  updatedAt: string;
}

/** Everyone on the planner, kept as one document (`planner:people` in the `plans` container). */
export interface PlannerPeople {
  people: PlannerPerson[];
}

export type StoredPlannerPeople = PlannerPeople & { version: string };

export const PLANNER_PEOPLE_ID = 'planner:people';

/**
 * The goals code works on a pact and a member. Planner people are given to it as members of one pseudo pact with
 * this id: no start date (so no workouts), every day optional. Goal weeks are stored as `planner.<id>.<monday>`,
 * links name `planner`, and AI usage is charged to the `planner` group. No real pact can have this id.
 */
export const PLANNER_PACT_ID = 'planner';

export const plannerPersonInput = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(40),
  phone: phoneInput,
  timeZone: timeZoneInput,
  focusTime: clockInput.default('07:00'),
});

export type PlannerPersonInput = z.infer<typeof plannerPersonInput>;

/** A new person from validated input, with an id no one else on the planner has. */
export function newPlannerPerson(input: PlannerPersonInput, others: PlannerPerson[], now = new Date()): PlannerPerson {
  const base = slug(input.name) || 'person';
  let id = base;
  while (others.some((p) => p.id === id)) id = `${base}-${randomUUID().slice(0, 4)}`;
  const at = now.toISOString();
  return { id, name: input.name, phone: input.phone, timeZone: input.timeZone, focusTime: input.focusTime, createdAt: at, updatedAt: at };
}

/** As a member of the planner's pseudo pact. Charity and stake are never read by the goals code. */
export function asMember(p: PlannerPerson): Member {
  return { id: p.id, name: p.name, phone: p.phone, timeZone: p.timeZone, morningCard: p.focusTime, charity: { name: '' }, stake: { amount: 0, currency: 'USD' } };
}

/** The pseudo pact holding every planner person: no start date, so no workouts, cards, reminders or misses. */
export function plannerPact(people: PlannerPerson[]): Pact {
  return {
    id: PLANNER_PACT_ID,
    name: 'Weekly planner',
    members: people.map(asMember),
    week: Object.fromEntries(DAYS.map((d) => [d, { slot: 'optional' as const }])) as Pact['week'],
    training: { minutes: 0, notes: '' },
    createdAt: '',
    updatedAt: '',
  };
}

export const isPlannerPact = (pact: Pick<Pact, 'id'>) => pact.id === PLANNER_PACT_ID;
