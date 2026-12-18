import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Day = (typeof DAYS)[number];

/** workout / light / challenge are required days (a miss costs the stake); optional days never do. */
export const SLOTS = ['workout', 'light', 'challenge', 'optional'] as const;
export type Slot = (typeof SLOTS)[number];

export const CURRENCIES = ['USD', 'INR', 'EUR', 'GBP', 'CAD', 'AUD'] as const;

export interface Member {
  /** Stable id, kept across edits; later records (days, IOUs) point at it. */
  id: string;
  name: string;
  /** E.164 digits, no '+'. Must be a verified test recipient while the Meta app uses the test number. */
  phone: string;
  /** IANA time zone, e.g. America/New_York. The member's day, morning card and cutoffs follow it. */
  timeZone: string;
  /** HH:MM in the member's time zone. */
  morningCard: string;
  /** Where this member's partner donates when the partner misses a day. */
  charity: { name: string; url?: string };
  /** What this member owes for one missed required day. */
  stake: { amount: number; currency: (typeof CURRENCIES)[number] };
}

export interface Pact {
  id: string;
  name: string;
  members: Member[];
  /** Which days are required. What to do on each day is decided every week by the planner (src/plan). */
  week: Record<Day, { slot: Slot }>;
  /** What the planner should know: shared by everyone in the pact. */
  training: { minutes: number; notes: string };
  /** YYYY-MM-DD. Morning cards go out from this day, in each member's time zone. Unset: the pact sends nothing. */
  startsOn?: string;
  createdAt: string;
  updatedAt: string;
}

/** A pact as read from the store: `version` changes on every save and guards against overwriting someone else's edit. */
export type StoredPact = Pact & { version: string };

export const DEFAULT_WEEK: Pact['week'] = {
  mon: { slot: 'workout' },
  tue: { slot: 'workout' },
  wed: { slot: 'light' },
  thu: { slot: 'workout' },
  fri: { slot: 'optional' },
  sat: { slot: 'challenge' },
  sun: { slot: 'optional' },
};

export const DEFAULT_TRAINING: Pact['training'] = { minutes: 15, notes: '' };

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz.includes('/') || tz === 'UTC';
  } catch {
    return false;
  }
}

/** A phone: E.164 digits, no '+' (spaces, dashes and brackets are dropped). Shared with planner people (src/planner). */
export const phoneInput = z
  .string()
  .transform((s) => s.replace(/[\s\-()]/g, '').replace(/^\+/, ''))
  .pipe(z.string().regex(/^\d{8,15}$/, 'Enter the number with its country code, digits only, for example 15551234567'));

export const timeZoneInput = z.string().trim().refine(isTimeZone, 'Pick a time zone from the list, for example America/New_York');
export const clockInput = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour HH:MM, for example 06:30');

const memberInput = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
  name: z.string().trim().min(1, 'Enter a name').max(40),
  phone: phoneInput,
  timeZone: timeZoneInput,
  morningCard: clockInput,
  charity: z.object({
    name: z.string().trim().min(1, 'Enter the charity this member\'s partner donates to').max(100),
    url: z
      .string()
      .trim()
      .max(300)
      .refine((u) => u === '' || /^https?:\/\/\S+$/.test(u), 'Use a full link starting with https://')
      .optional()
      .transform((u) => (u ? u : undefined)),
  }),
  stake: z.object({
    amount: z.coerce.number().positive('The stake must be more than 0').max(100_000),
    currency: z.enum(CURRENCIES),
  }),
});

const dayInput = z.object({ slot: z.enum(SLOTS) });

const trainingInput = z
  .object({
    minutes: z.coerce.number().int('Whole minutes').min(5, 'At least 5 minutes').max(90, 'At most 90 minutes'),
    notes: z.string().trim().max(1000, 'Keep it under 1000 characters').default(''),
  })
  .default(DEFAULT_TRAINING);

export const pactInput = z
  .object({
    name: z.string().trim().min(1, 'Give the pact a name').max(60),
    members: z.array(memberInput).min(2, 'A pact needs at least 2 members').max(8, 'At most 8 members'),
    week: z.object(Object.fromEntries(DAYS.map((d) => [d, dayInput])) as Record<Day, typeof dayInput>),
    training: trainingInput,
    startsOn: z
      .string()
      .trim()
      .refine((d) => d === '' || (/^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`))), 'Pick a date, or leave it empty')
      .optional()
      .transform((d) => d || undefined),
  })
  .superRefine((p, ctx) => {
    const seen = { phone: new Map<string, number>(), name: new Map<string, number>() };
    p.members.forEach((m, i) => {
      for (const key of ['phone', 'name'] as const) {
        const v = key === 'name' ? m.name.toLowerCase() : m.phone;
        if (seen[key].has(v)) {
          ctx.addIssue({ code: 'custom', path: ['members', i, key], message: `Same ${key} as member ${seen[key].get(v)! + 1}` });
        } else seen[key].set(v, i);
      }
    });
    if (DAYS.every((d) => p.week[d].slot === 'optional')) {
      ctx.addIssue({ code: 'custom', path: ['week'], message: 'Make at least one day required (workout, light or challenge)' });
    }
  });

export type PactInput = z.infer<typeof pactInput>;

/** Build the stored shape from validated input, keeping ids and createdAt from the previous version. */
export function toPact(id: string, input: PactInput, previous?: Pact, now = new Date()): Pact {
  const at = now.toISOString();
  const kept = (m: PactInput['members'][number]) => (m.id && previous?.members.some((p) => p.id === m.id) ? m.id : undefined);
  // Reserve kept ids first, so a new member can never take an existing member's id.
  const used = new Set(input.members.map(kept).filter((x): x is string => !!x));
  const members: Member[] = input.members.map((m) => {
    let memberId = kept(m);
    if (!memberId) {
      memberId = slug(m.name) || 'member';
      while (used.has(memberId)) memberId = `${slug(m.name) || 'member'}-${randomUUID().slice(0, 4)}`;
      used.add(memberId);
    }
    return {
      id: memberId,
      name: m.name,
      phone: m.phone,
      timeZone: m.timeZone,
      morningCard: m.morningCard,
      charity: { name: m.charity.name, ...(m.charity.url ? { url: m.charity.url } : {}) },
      stake: { amount: m.stake.amount, currency: m.stake.currency },
    };
  });
  const week = Object.fromEntries(DAYS.map((d) => [d, { slot: input.week[d].slot }])) as Pact['week'];
  const training = { minutes: input.training.minutes, notes: input.training.notes };
  return {
    id,
    name: input.name,
    members,
    week,
    training,
    ...(input.startsOn ? { startsOn: input.startsOn } : {}),
    createdAt: previous?.createdAt ?? at,
    updatedAt: at,
  };
}

export function slug(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}
