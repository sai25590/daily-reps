import { dayOf } from '../checkin/model';
import type { Member, Pact, Slot } from '../pact/model';
import type { PlannedDay } from '../plan/model';
import type { OutboundNotification, TemplateMessage } from '../whatsapp/types';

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

/** On the optional day a member swapped a required day to, the card carries the swapped workout. */
export const SWAPPED_KIND = 'your swapped workout day';

/** The approved template body, word for word (README 1.1): used to work out how much room {{5}} has. */
export const CARD_BODY =
  'Hi {{1}}, this is your scheduled workout reminder from your pact. Today is {{2}}: {{3}}, about {{4}} minutes.\n\n' +
  'Planned exercises: {{5}}\n\n' +
  'Tap Done when you finish, Swap to move it to a later optional day, or Excuse if you are sick or travelling.';

// Meta refuses the send if the body is over 1024 characters once the variables are filled in.
const BODY_LIMIT = 1024;
const FIXED_LENGTH = CARD_BODY.replace(/\{\{\d\}\}/g, '').length;
const SAFETY = 8;

// Meta refuses a variable with a line break, a tab or more than 4 spaces in a row, or an empty one.
export const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

/** One template variable: on one line, at most `max` characters (cut with …), never empty. */
export function param(text: string, max: number, fallback: string): string {
  const f = flat(text);
  const out = f.length > max ? `${f.slice(0, max - 1).trimEnd()}…` : f;
  return out || fallback;
}

export { dayOf } from '../checkin/model';

/** The exercises on one line, then the day's notes: the whole thing, uncut. */
export function workoutLine(day: PlannedDay): string {
  const list = day.exercises.map((e) => flat(e.detail ? `${e.name}: ${e.detail}` : e.name)).join(' · ');
  return [list, flat(day.notes)].filter(Boolean).join(' — ');
}

/**
 * The exercises and notes in at most `room` characters. Exercises come first and are kept whole while
 * they fit. The notes then fill what's left a whole sentence at a time, and are left out rather than
 * cut mid-word. The full text is always on the setup page.
 */
export function fitWorkoutLine(day: PlannedDay, room: number): string {
  const whole = workoutLine(day);
  if (whole.length <= room) return whole;

  const items = day.exercises.map((e) => flat(e.detail ? `${e.name}: ${e.detail}` : e.name)).filter(Boolean);
  let list = '';
  for (const [i, item] of items.entries()) {
    const next = list ? `${list} · ${item}` : item;
    const tail = i < items.length - 1 ? ' · …' : '';
    if (next.length + tail.length > room) {
      if (!list) return param(item, room, '');
      return `${list} · …`;
    }
    list = next;
  }

  let out = list;
  const sentences = flat(day.notes).match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g)?.map((s) => s.trim()) ?? [];
  for (const s of sentences) {
    const next = out ? `${out}${out === list ? ' — ' : ' '}${s}` : s;
    if (next.length > room) break;
    out = next;
  }
  return out;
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
  kind: string = KIND[pact.week[dayOf(date)].slot],
): OutboundNotification & { template: TemplateMessage } {
  const text = (t: string) => ({ type: 'text', text: t });
  const first = [param(member.name, 40, 'there'), kind, param(day.title, 80, 'Today'), String(day.minutes)];
  const room = BODY_LIMIT - SAFETY - FIXED_LENGTH - first.reduce((n, t) => n + t.length, 0);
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
          parameters: [...first, fitWorkoutLine(day, room) || 'Your choice today.'].map(text),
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
