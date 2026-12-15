import { dayOf } from '../checkin/model';
import type { Member, Pact, Slot } from '../pact/model';
import type { PlannedDay } from '../plan/model';
import type { OutboundNotification, TemplateMessage } from '../whatsapp/types';
import type { WorkoutLinks } from './link';

/**
 * The morning card: a Meta "Utility" template named `workout_card_v2`, approved in WhatsApp Manager before it
 * can be sent (README 1.1). Meta allows no line breaks inside a variable, so the layout comes from the fixed
 * text around them:
 *
 *   Hi {{1}}, here is today's workout from your pact.
 *
 *   *{{2}}: {{3}}*
 *   About {{4}} minutes
 *
 *   {{5}}
 *
 *   Tap Done when you finish, Walked 10k if you walked 10,000 steps instead, Swap to move it to a later
 *   optional day, or Excuse if you are sick or travelling.
 *
 *   [Show me how ↗] [Done] [Walked 10k] [Swap] [Excuse]
 *
 * {{5}} is the exercises as "① Squats: 3 x 12  ② Push-ups: 3 x 8". Show me how is a URL button whose link
 * ends in a signed token (src/card/link.ts); it opens the day on the workout page, with an animation for each
 * exercise and the day's notes. Each quick reply carries a payload like `done:2026-12-07`, so a tap says
 * which day it is for.
 *
 * Without `links` the card is the older `workout_card`: no URL button, and the notes follow the exercises
 * in {{5}} after "💡".
 */
export interface CardTemplate {
  name: string;
  language: string;
  /** Set when the template has the Show me how URL button first (`workout_card_v2`). */
  links?: WorkoutLinks;
}

export const CARD_BUTTONS = ['done', 'steps', 'swap', 'excuse'] as const;

const KIND: Record<Slot, string> = {
  workout: 'Workout day',
  light: 'Light day',
  challenge: 'Challenge day',
  optional: 'Optional day',
};

/** On the optional day a member swapped a required day to, the card carries the swapped workout. */
export const SWAPPED_KIND = 'Swapped workout';

/** The approved template body, word for word (README 1.1): used to work out how much room {{5}} has. */
export const CARD_BODY =
  "Hi {{1}}, here is today's workout from your pact.\n\n" +
  '*{{2}}: {{3}}*\nAbout {{4}} minutes\n\n' +
  '{{5}}\n\n' +
  'Tap Done when you finish, Walked 10k if you walked 10,000 steps instead, Swap to move it to a later optional day, or Excuse if you are sick or travelling.';

/** In {{5}}: each exercise starts with a circled number, two spaces apart (Meta allows up to 4 in a row); the notes with 💡. */
const NUMBERS = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
const number = (i: number) => (i < NUMBERS.length ? NUMBERS[i]! : `(${i + 1})`);
const GAP = '  ';
const NOTES = `${GAP}💡 `;

// Meta refuses the send if the body is over 1024 characters once the variables are filled in.
const BODY_LIMIT = 1024;
const FIXED_LENGTH = CARD_BODY.replace(/\{\{\d\}\}/g, '').length;
const SAFETY = 8;

// Meta refuses a variable with a line break, a tab or more than 4 spaces in a row, or an empty one.
export const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

/** One template variable: on one line, at most `max` characters (cut with …), never empty. */
export function param(text: string, max: number, fallback: string): string {
  // Only what Meta forbids: line breaks, tabs, 5+ spaces in a row. Two spaces between items are kept.
  const f = text.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();
  const out = f.length > max ? `${f.slice(0, max - 1).trimEnd()}…` : f;
  return out || fallback;
}

export { dayOf } from '../checkin/model';

const items = (day: PlannedDay) =>
  day.exercises.map((e) => flat(e.detail ? `${e.name}: ${e.detail}` : e.name)).filter(Boolean).map((x, i) => `${number(i)} ${x}`);

/** The exercises on one line, then the day's notes: the whole thing, uncut. */
export function workoutLine(day: PlannedDay): string {
  const list = items(day).join(GAP);
  const notes = flat(day.notes);
  return list && notes ? `${list}${NOTES}${notes}` : list || (notes ? `💡 ${notes}` : '');
}

/**
 * The exercises and notes in at most `room` characters. Exercises come first and are kept whole while
 * they fit. The notes then fill what's left a whole sentence at a time, and are left out rather than
 * cut mid-word. The full text is always on the setup page.
 */
export function fitWorkoutLine(day: PlannedDay, room: number): string {
  const whole = workoutLine(day);
  if (whole.length <= room) return whole;

  const all = items(day);
  const more = `${GAP}…`;
  let list = '';
  for (const [i, item] of all.entries()) {
    const next = list ? `${list}${GAP}${item}` : item;
    const tail = i < all.length - 1 ? more.length : 0;
    if (next.length + tail > room) {
      if (!list) return param(item, room, '');
      return `${list}${more}`;
    }
    list = next;
  }

  let out = list;
  const sentences = flat(day.notes).match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g)?.map((s) => s.trim()) ?? [];
  for (const s of sentences) {
    const next = out ? `${out}${out === list ? NOTES : ' '}${s}` : `💡 ${s}`;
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
  /** The date whose plan `day` is: a swapped workout's own date. The page link shows that day. */
  planDate: string = date,
): OutboundNotification & { template: TemplateMessage } {
  const text = (t: string) => ({ type: 'text', text: t });
  const first = [param(member.name, 40, 'there'), kind, param(day.title, 80, 'Today'), String(day.minutes)];
  const room = BODY_LIMIT - SAFETY - FIXED_LENGTH - first.reduce((n, t) => n + t.length, 0);
  const links = template.links;
  // With the page link, the notes are on the page and the card is just the list.
  const shown = links ? { ...day, notes: '' } : day;
  const quick = links ? 1 : 0;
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
          parameters: [...first, fitWorkoutLine(shown, room) || 'Your choice today.'].map(text),
        },
        ...(links ? [{ type: 'button', sub_type: 'url', index: '0', parameters: [text(links.token(pact.id, planDate))] }] : []),
        ...CARD_BUTTONS.map((b, i) => ({
          type: 'button',
          sub_type: 'quick_reply',
          index: String(i + quick),
          parameters: [{ type: 'payload', payload: `${b}:${date}` }],
        })),
      ],
    },
  };
}
