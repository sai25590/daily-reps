import { DAYS, type Day, type Member, type Pact, type Slot } from '../pact/model';
import type { PlannedDay } from '../plan/model';
import type { OutboundNotification } from '../whatsapp/types';

/**
 * The morning card: a Meta "Utility" template, approved in WhatsApp Manager before it can be sent
 * (README 1.1). Its body has five variables and three quick-reply buttons:
 *
 *   Hi {{1}}, this is your scheduled workout reminder from your pact. Today is {{2}}: {{3}}, about
 *   {{4}} minutes.
 *
 *   Planned exercises: {{5}}
 *
 *   Tap Done when you finish, Swap to move it to a later optional day, or Excuse if you are sick or travelling.
 *
 *   [Done] [Swap] [Excuse]
 *
 * Each button carries a payload like `done:2026-12-07`, so a tap says which day it is for.
 */
export interface CardTemplate {
  name: string;
  language: string;
}

export const CARD_BUTTONS = ['done', 'swap', 'excuse'] as const;

const KIND: Record<Slot, string> = {
  workout: 'a workout day',
  light: 'a light day',
  challenge: 'challenge day',
  optional: 'an optional day',
};

// Meta refuses a variable with a line break, a tab or more than 4 spaces in a row, or an empty one,
// and the whole body must stay under 1024 characters once the variables are filled in.
function param(text: string, max: number, fallback: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const out = flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
  return out || fallback;
}

export function dayOf(date: string): Day {
  return DAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
}

/** The exercises on one line, then the day's notes. */
export function workoutLine(day: PlannedDay): string {
  const list = day.exercises.map((e) => (e.detail ? `${e.name}: ${e.detail}` : e.name)).join(' · ');
  return [list, day.notes].filter(Boolean).join(' — ');
}

/** Whether a member gets a card today: required days always, optional days only if the plan has something on them. */
export function wantsCard(slot: Slot, day: PlannedDay): boolean {
  return slot !== 'optional' || day.exercises.length > 0;
}

export function cardId(pactId: string, memberId: string, date: string): string {
  return `card:${pactId}:${memberId}:${date}`;
}

export function buildCard(
  template: CardTemplate,
  pact: Pact,
  member: Member,
  date: string,
  day: PlannedDay,
  id: string,
): OutboundNotification {
  const slot = pact.week[dayOf(date)].slot;
  const text = (t: string) => ({ type: 'text', text: t });
  return {
    requestId: id,
    to: member.phone,
    reference: id,
    template: {
      name: template.name,
      language: template.language,
      components: [
        {
          type: 'body',
          parameters: [
            text(param(member.name, 40, 'there')),
            text(KIND[slot]),
            text(param(day.title, 80, 'Today')),
            text(String(day.minutes)),
            text(param(workoutLine(day), 560, 'Your choice today.')),
          ],
        },
        ...CARD_BUTTONS.map((b, i) => ({
          type: 'button',
          sub_type: 'quick_reply',
          index: String(i),
          parameters: [{ type: 'payload', payload: `${b}:${date}` }],
        })),
      ],
    },
  };
}
