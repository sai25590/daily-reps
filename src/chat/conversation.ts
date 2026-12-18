import { isPaidCommand, parseCommand, parsePayload, totals, weekday, type CheckInResult, type CheckInService } from '../checkin/service';
import { DAY_CLOSES, formatMoney, isRequired, localTime, payee, swappedInto, type CheckIn } from '../checkin/model';
import { RECORD_LINK_DAYS } from '../card/link';
import { formatScore, parseScore } from '../checkin/score';
import type { Logger } from '../logger';
import { maskPhone } from '../logger';
import type { Notifier } from '../notify/notifier';
import { DAYS, type Member, type Pact } from '../pact/model';
import { addDays, localDate, mondayOf, planId } from '../plan/model';
import type { ChatTurn, Store } from '../store/types';
import { GOALS_HELP, type GoalService } from '../goals/service';
import type { Coach } from './coach';

/** WhatsApp allows 4096 characters in a text message. */
const MAX_TEXT = 4000;
/** The coach sees this many earlier turns (3 questions and answers), if they're recent. */
const HISTORY_TURNS = 6;
const HISTORY_MS = 12 * 3600_000;

export const HELP = `Here's what I understand:
- Tap Done, Swap or Excuse on a card, or send "done", "swap" or "excuse" for today.
- Walked 10,000 steps instead of the workout? Send "steps": it counts as done.
- Missed a day? Send "paid" once you've donated what you owe.
- Did a challenge? Send your result, like "score 142", "score plank 1:35" or "score circuit 6:40".
- Send "cheer" to cheer your partners on, or "cheer Hari you've got this" for one of them.
- Send "stats" for your track record: your streak, every day since the start, and how the pact is doing.
${GOALS_HELP}
- Ask me anything about the pact, like "summarize my week", "how did my partners do?" or "what do I owe?"
- Send STOP to pause all messages, START to resume.`;

type ConversationStore = Pick<Store, 'listPacts' | 'getPlan' | 'listCheckIns' | 'listOwed' | 'getContact' | 'saveChat'>;

export interface IncomingMessage {
  messageId: string;
  from: string;
  type: string;
  text?: string;
  payload?: string;
}

/** Everything said to the number that isn't STOP / START: check-ins, paying, help and questions for the coach. */
export class Conversation {
  constructor(
    private readonly store: ConversationStore,
    private readonly checkIns: CheckInService,
    private readonly coach: Coach,
    private readonly notifier: Pick<Notifier, 'update'>,
    private readonly enqueue: (id: string, n: { requestId: string; to: string; text: string; reference?: string }) => Promise<unknown>,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
    /** The address of a member's track-record page (a fresh signed link). Unset: "stats" says it isn't available. */
    private readonly recordLink?: (pact: Pact, member: Member) => string,
    /** Weekly goals beyond the workout (src/goals). Unset: goal messages go to the coach like any other. */
    private readonly goals?: GoalService,
  ) {}

  async handle(m: IncomingMessage): Promise<void> {
    const log = this.logger.child({ from: maskPhone(m.from), messageId: m.messageId });
    const reply = (text: string) => this.reply(`reply:${m.messageId}`, m.from, text);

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
      await reply(this.withRecord(pact, member, result));
      if (result.news) await this.tellOthers(pact, member, result.news, m.messageId);
      return;
    }

    const text = m.text?.trim();
    if (!text) return reply('I can only read text for now. ' + HELP);
    if (/^(help|\?|menu|commands)$/i.test(text)) return reply(HELP);
    const score = parseScore(text);
    if (score) {
      const result = await this.checkIns.score(pact, member, score, m.messageId);
      log.info({ pact: pact.id, member: member.id, score }, 'score');
      await reply(this.withRecord(pact, member, result));
      if (result.news) await this.tellOthers(pact, member, result.news, m.messageId);
      return;
    }
    const cheer = parseCheer(text, pact.members.filter((x) => x.id !== member.id));
    if (cheer) {
      if (!cheer.to.length) return reply(`Who should I cheer on? Send "cheer" for everyone, or "cheer" and a name: ${pact.members.filter((x) => x.id !== member.id).map((x) => x.name).join(', ') || 'nobody else is in the pact yet'}.`);
      for (const to of cheer.to) {
        await this.notifier.update(`cheer:${m.messageId}:${to.id}`, to, `${member.name} cheered you on 👏${cheer.message ? `: "${cheer.message}"` : ''}`);
      }
      log.info({ pact: pact.id, member: member.id, to: cheer.to.length }, 'cheer');
      return reply(`👏 Sent your cheer to ${cheer.to.map((x) => x.name).join(' and ')}.`);
    }
    if (isStatsCommand(text)) {
      log.info({ pact: pact.id, member: member.id }, 'record link sent');
      if (!this.recordLink) return reply('Your track record isn\'t available yet.');
      return reply(`📈 *Your track record*\n${this.recordLink(pact, member)}\n\nYour streak, every day since the pact started, and how everyone is doing. The link is just for you and works for ${RECORD_LINK_DAYS} days.`);
    }
    if (isPaidCommand(text)) {
      const result = await this.checkIns.pay(pact, member);
      log.info({ pact: pact.id, member: member.id, changed: !!result.news }, 'paid');
      await reply(result.reply);
      if (result.news) await this.tellOthers(pact, member, result.news, m.messageId);
      return;
    }

    if (this.goals) {
      const answer = await this.goals.handle(pact, member, text, m.messageId);
      if (answer !== undefined) return reply(answer);
    }

    if (!this.coach.configured) return reply('I can\'t answer questions yet (no AI model is set up). ' + HELP);
    const contact = await this.store.getContact(m.from);
    const since = this.now().getTime() - HISTORY_MS;
    const history = (contact?.chat ?? []).filter((t) => Date.parse(t.at) >= since).slice(-HISTORY_TURNS);
    const question = text.slice(0, 1000);
    let answer: string;
    try {
      answer = await this.coach.answer({ question, facts: await this.facts(pact, member), history, owner: { pactId: pact.id, memberId: member.id } });
      log.info({ pact: pact.id, member: member.id, chars: answer.length, history: history.length }, 'coach answered');
      const at = this.now().toISOString();
      const turns: ChatTurn[] = [...history, { role: 'user', text: question, at }, { role: 'assistant', text: answer.slice(0, 2000), at }];
      await this.store.saveChat(m.from, turns.slice(-HISTORY_TURNS));
    } catch (err) {
      log.error({ err }, 'coach could not answer');
      answer = 'Sorry, I couldn\'t answer that just now. Try again in a minute.';
    }
    return reply(answer);
  }

  /** The reply, and the member's track-record link after it when the day is done, so they can see it updated. */
  private withRecord(pact: Pact, member: Member, result: CheckInResult): string {
    return result.record && this.recordLink ? `${result.reply}\n\n📈 Your track record: ${this.recordLink(pact, member)}` : result.reply;
  }

  /** Tell the other members: as text if they wrote in the last 24 hours, else with the partner_update template. */
  private async tellOthers(pact: Pact, member: Member, news: string, messageId: string) {
    for (const other of pact.members) {
      if (other.id !== member.id) await this.notifier.update(`partner:${messageId}:${other.id}`, other, news);
    }
  }

  private async reply(id: string, to: string, text: string): Promise<void> {
    const body = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
    await this.enqueue(id, { requestId: id, to, text: body, reference: id });
  }

  /** The pact as plain text for the coach: members, the plans, every check-in this week and last, and what's owed. */
  async facts(pact: Pact, member: Member): Promise<string> {
    const now = this.now();
    const todayOf = (m: Member) => localDate(now, m.timeZone);
    const thisWeek = mondayOf(todayOf(member));
    const lines: string[] = [
      `You are talking with ${member.name}. For them it is now ${weekday(todayOf(member))} ${todayOf(member)}, ${localTime(now, member.timeZone)}.`,
      `Pact "${pact.name}". ${pact.startsOn ? `Check-ins count from ${pact.startsOn}.` : 'It has no start date yet, so nothing counts yet.'} A day stays open for check-ins until ${DAY_CLOSES} the next morning.`,
      'Members:',
      ...pact.members.map((m) => {
        const to = payee(pact, m);
        return `- ${m.name}${m.id === member.id ? ' (this is who you are talking with)' : ''}: time zone ${m.timeZone}, today is ${todayOf(m)} for them, morning card at ${m.morningCard}. A missed required day costs them ${formatMoney(m.stake.amount, m.stake.currency)}, paid to ${to.charity.name} (picked by ${to.name}).`;
      }),
      `Weekly schedule: ${DAYS.map((d) => `${WEEKDAY_SHORT[d]} ${pact.week[d].slot}`).join(', ')}. ${pact.training.minutes} minutes a day. Walking 10,000 steps instead of the workout counts as done.`,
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
        const who = pact.members.map((m) => `${m.name} ${status(pact, m, date, checkIns.filter((c) => c.memberId === m.id), todayOf(m))}`).join('; ');
        lines.push(`- ${WEEKDAY_SHORT[d]} ${date}, ${pact.week[d].slot}, ${workout}. ${who}.`);
      }
    }

    const owed = await this.store.listOwed(pact.id);
    lines.push('', 'Unpaid misses (all weeks):');
    if (!owed.length) lines.push('- none: nobody owes anything.');
    for (const m of pact.members) {
      const list = owed.filter((c) => c.memberId === m.id);
      if (list.length) lines.push(`- ${m.name} owes ${totals(list)} to ${list[0]!.owed!.charity}, for ${list.map((c) => `${weekday(c.date)} ${c.date}`).join(', ')}.`);
    }
    if (this.goals) lines.push(...(await this.goals.facts(pact, member)));
    return lines.join('\n');
  }
}

const WEEKDAY_SHORT = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' } as const;

/** One member's standing on one day, in words. `mine` is that member's check-ins for the week. */
function status(pact: Pact, m: Member, date: string, mine: CheckIn[], today: string): string {
  const c = mine.find((x) => x.date === date);
  const swappedFrom = swappedInto(mine, date);
  const required = isRequired(pact, date, mine);
  const extra = swappedFrom ? ` (required: ${weekday(swappedFrom.date)}'s workout was swapped here)` : '';

  const scored = c?.scores?.length ? `, scored ${c.scores.map(formatScore).join(' and ')}` : '';
  if (c?.status === 'done') return `done${required ? '' : ' (bonus)'}${scored}${extra}`;
  if (c?.status === 'steps') return `done by walking 10,000 steps${required ? '' : ' (bonus)'}${scored}${extra}`;
  if (c?.status === 'excused') return `excused${extra}`;
  if (c?.status === 'swapped') return `swapped to ${weekday(c.swappedTo!)} ${c.swappedTo}`;
  if (c?.status === 'missed') return `missed, owes ${formatMoney(c.owed!.amount, c.owed!.currency)}${c.owed!.paidAt ? ' (paid)' : ' (unpaid)'}${extra}`;
  if (pact.startsOn === undefined || date < pact.startsOn) return 'before the pact started';
  if (date > today) return `upcoming${extra}`;
  if (date === today) return `no check-in yet today${extra}`;
  if (!required) return 'skipped (optional, nothing owed)';
  return date === addDays(today, -1) ? `no check-in yet, open until ${DAY_CLOSES} today${extra}` : `no check-in${extra}`;
}

/** "stats", "history", "my record", "dashboard"…: asking for the track-record page. */
export function isStatsCommand(text: string): boolean {
  return /^(my\s+)?(stats|statistics|history|record|track record|dashboard|progress)$/.test(text.trim().toLowerCase().replace(/[.!?]+$/, '').trim());
}

/**
 * "cheer", "cheer Hari", "cheer hari: you've got this", "kudos to Hari", "cheer you got this": who to cheer
 * (a partner named first, else every partner) and an optional short message. Undefined if it isn't a cheer.
 * A name that matches nobody, with no message after it, gives an empty `to`, so the reply can list names.
 */
export function parseCheer(text: string, partners: Member[]): { to: Member[]; message?: string } | undefined {
  const m = /^\s*(?:(?:cheer|kudos)\b|👏+)(?:\s+(?:to|for)\b)?\s*[:,!-]?\s*(.*)$/is.exec(text.trim());
  if (!m) return undefined;
  const rest = m[1]!.trim();
  if (!rest) return { to: partners };
  const [first, ...more] = rest.split(/\s+/);
  const name = first!.replace(/[:,!.]+$/, '').toLowerCase();
  const named = partners.find((p) => p.name.toLowerCase() === name || p.name.toLowerCase().split(/\s+/)[0] === name);
  const clip = (s: string) => s.replace(/^[:,!\s-]+/, '').trim().slice(0, 140);
  if (named) {
    const message = clip(more.join(' '));
    return { to: [named], ...(message ? { message } : {}) };
  }
  // One word that isn't a partner's name: probably a mistyped name.
  if (!more.length) return { to: [] };
  return { to: partners, message: clip(rest) };
}
