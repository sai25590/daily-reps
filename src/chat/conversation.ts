import { dayOf } from '../card/card';
import { localTime } from '../card/service';
import { parseCommand, parsePayload, weekday, type CheckInService } from '../checkin/service';
import type { CheckIn } from '../checkin/model';
import type { Logger } from '../logger';
import { maskPhone } from '../logger';
import { DAYS, type Member, type Pact } from '../pact/model';
import { addDays, localDate, mondayOf, planId } from '../plan/model';
import type { Store } from '../store/types';
import type { OutboundNotification } from '../whatsapp/types';
import type { Coach } from './coach';

/** WhatsApp allows 4096 characters in a text message. */
const MAX_TEXT = 4000;
/** Free-form text only reaches someone who messaged the number in the last 24 hours. */
const WINDOW_MS = 24 * 3600_000;

export const HELP = `Here's what I understand:
- Tap Done, Swap or Excuse on a morning card, or send "done", "swap" or "excuse" for today.
- Ask me anything about the pact, like "summarize my week" or "how did my partners do?"
- Send STOP to pause all messages, START to resume.`;

type ConversationStore = Pick<Store, 'listPacts' | 'getPlan' | 'listCheckIns' | 'getContact'>;
type Enqueue = (id: string, n: OutboundNotification) => Promise<unknown>;

export interface IncomingMessage {
  messageId: string;
  from: string;
  type: string;
  text?: string;
  payload?: string;
}

/** Everything said to the number that isn't STOP / START: check-ins, help and questions for the coach. */
export class Conversation {
  constructor(
    private readonly store: ConversationStore,
    private readonly checkIns: CheckInService,
    private readonly coach: Coach,
    private readonly enqueue: Enqueue,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(m: IncomingMessage): Promise<void> {
    const log = this.logger.child({ from: maskPhone(m.from), messageId: m.messageId });
    const reply = (text: string) => this.send(`reply:${m.messageId}`, m.from, text);

    const found = (await this.store.listPacts()).flatMap((p) => p.members.filter((x) => x.phone === m.from).map((x) => ({ pact: p, member: x })))[0];
    if (!found) {
      log.info('message from a number in no pact');
      return reply('This number isn\'t in a workout pact yet. Ask whoever runs your pact to add you on the setup page.');
    }
    const { pact, member } = found;

    const tapped = m.payload ? parsePayload(m.payload) : undefined;
    const typed = !tapped && m.text ? parseCommand(m.text) : undefined;
    if (tapped || typed) {
      const action = tapped?.action ?? typed!;
      const date = tapped?.date ?? localDate(this.now(), member.timeZone);
      const result = await this.checkIns.checkIn(pact, member, action, date, tapped ? 'button' : 'text', m.messageId);
      log.info({ pact: pact.id, member: member.id, action, date, changed: !!result.news }, 'check-in');
      await reply(result.reply);
      if (result.news) await this.tellPartners(pact, member, result.news, m.messageId);
      return;
    }

    const text = m.text?.trim();
    if (!text) return reply('I can only read text for now. ' + HELP);
    if (/^(help|\?|menu|commands)$/i.test(text)) return reply(HELP);

    if (!this.coach.configured) return reply('I can\'t answer questions yet (no AI model is set up). ' + HELP);
    let answer: string;
    try {
      answer = await this.coach.answer({ question: text.slice(0, 1000), facts: await this.facts(pact, member) });
      log.info({ pact: pact.id, member: member.id, chars: answer.length }, 'coach answered');
    } catch (err) {
      log.error({ err }, 'coach could not answer');
      answer = 'Sorry, I couldn\'t answer that just now. Try again in a minute.';
    }
    return reply(answer);
  }

  /**
   * Tell the other members. Only those who messaged the number in the last 24 hours can get free-form
   * text; the rest would need an approved template (partner updates, on the roadmap), so they're skipped.
   */
  private async tellPartners(pact: Pact, member: Member, news: string, messageId: string) {
    const cutoff = this.now().getTime() - WINDOW_MS;
    for (const other of pact.members) {
      if (other.id === member.id) continue;
      const last = (await this.store.getContact(other.phone))?.lastInboundAt;
      if (!last || Date.parse(last) < cutoff) continue;
      await this.send(`partner:${messageId}:${other.id}`, other.phone, `📣 ${news}`);
    }
  }

  private async send(id: string, to: string, text: string): Promise<void> {
    const body = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
    await this.enqueue(id, { requestId: id, to, text: body, reference: id });
  }

  /** The pact as plain text for the coach: members, the plans and every check-in, this week and last. */
  async facts(pact: Pact, member: Member): Promise<string> {
    const now = this.now();
    const todayOf = (m: Member) => localDate(now, m.timeZone);
    const thisWeek = mondayOf(todayOf(member));
    const lines: string[] = [
      `You are talking with ${member.name}. For them it is now ${weekday(todayOf(member))} ${todayOf(member)}, ${localTime(now, member.timeZone)}.`,
      `Pact "${pact.name}". ${pact.startsOn ? `Check-ins count from ${pact.startsOn}.` : 'It has no start date yet, so nothing counts yet.'}`,
      'Members:',
      ...pact.members.map(
        (m) =>
          `- ${m.name}${m.id === member.id ? ' (this is who you are talking with)' : ''}: time zone ${m.timeZone}, today is ${todayOf(m)} for them, morning card at ${m.morningCard}, stake ${m.stake.amount} ${m.stake.currency} per missed required day, their partner's charity ${m.charity.name}.`,
      ),
      `Weekly schedule: ${DAYS.map((d) => `${WEEKDAY_SHORT[d]} ${pact.week[d].slot}`).join(', ')}. ${pact.training.minutes} minutes a day.`,
    ];

    for (const [label, weekStart] of [['This week', thisWeek], ['Last week', addDays(thisWeek, -7)]] as const) {
      const plan = await this.store.getPlan(planId(pact.id, weekStart));
      const checkIns = await this.store.listCheckIns(pact.id, weekStart);
      lines.push('', `${label} (Monday ${weekStart} to Sunday ${addDays(weekStart, 6)}):`);
      for (const [i, d] of DAYS.entries()) {
        const date = addDays(weekStart, i);
        const p = plan?.days[d];
        const workout = p
          ? `"${p.title}", ${p.minutes} min${label === 'This week' && p.exercises.length ? `: ${p.exercises.map((e) => e.name).join(', ')}` : ''}`
          : 'no plan';
        const who = pact.members.map((m) => `${m.name} ${status(pact, m, date, checkIns, todayOf(m))}`).join('; ');
        lines.push(`- ${WEEKDAY_SHORT[d]} ${date}, ${pact.week[d].slot}, ${workout}. ${who}.`);
      }
    }
    return lines.join('\n');
  }
}

const WEEKDAY_SHORT = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' } as const;

/** One member's standing on one day, in words. */
function status(pact: Pact, m: Member, date: string, checkIns: CheckIn[], today: string): string {
  const mine = checkIns.filter((c) => c.memberId === m.id);
  const c = mine.find((x) => x.date === date);
  const swappedFrom = mine.find((x) => x.status === 'swapped' && x.swappedTo === date);
  const required = pact.week[dayOf(date)].slot !== 'optional' || !!swappedFrom;
  const extra = swappedFrom ? ` (required: ${weekday(swappedFrom.date)}'s workout was swapped here)` : '';

  if (c?.status === 'done') return `done${extra}`;
  if (c?.status === 'excused') return `excused${extra}`;
  if (c?.status === 'swapped') return `swapped to ${weekday(c.swappedTo!)} ${c.swappedTo}`;
  if (pact.startsOn === undefined || date < pact.startsOn) return 'before the pact started';
  if (date > today) return `upcoming${extra}`;
  if (date === today) return `no check-in yet today${extra}`;
  return required ? `missed (no check-in)${extra}` : 'skipped (optional, nothing owed)';
}
