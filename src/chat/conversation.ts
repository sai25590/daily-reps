import { isPaidCommand, parseCommand, parsePayload, totals, weekday, type CheckInAction, type CheckInResult, type CheckInService } from '../checkin/service';
import { DAY_CLOSES, formatMoney, isRequired, localTime, payee, swappedInto, type CheckIn } from '../checkin/model';
import { RECORD_LINK_DAYS } from '../card/link';
import { formatScore, parseScore, type Score } from '../checkin/score';
import type { Logger } from '../logger';
import { maskPhone } from '../logger';
import type { Notifier } from '../notify/notifier';
import { DAYS, type Member, type Pact } from '../pact/model';
import { addDays, localDate, mondayOf, planId } from '../plan/model';
import type { ChatTurn, Store } from '../store/types';
import type { GoalService } from '../goals/service';
import type { PlannerDirectory } from '../planner/directory';
import type { Coach } from './coach';
import { unconfiguredRouter, type Router } from './router';
import { usageText } from '../usage/report';
import { helpTopic, mainHelp, pactHelp, plannerHelp, type HelpTopic } from './help';

/** WhatsApp allows 4096 characters in a text message. */
const MAX_TEXT = 4000;
/** The coach sees this many earlier turns (3 questions and answers), if they're recent. */
const HISTORY_TURNS = 6;
const HISTORY_MS = 12 * 3600_000;
/** The router sees fewer earlier turns: enough for "same for yesterday". */
const ROUTER_TURNS = 4;

/** Said to a number that's in no pact and not on the weekly planner. */
export const NOT_SIGNED_UP = 'This number isn\'t signed up for Daily Reps yet. Ask whoever runs it to add you: to a workout pact, or to the weekly planner.';

type ConversationStore = Pick<Store, 'listPacts' | 'getPlan' | 'listCheckIns' | 'listOwed' | 'getContact' | 'saveChat' | 'getMessage' | 'getUsage'>;

export interface IncomingMessage {
  messageId: string;
  from: string;
  type: string;
  text?: string;
  payload?: string;
  /** The wamid of the app's message they quoted, if any. */
  replyTo?: string;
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
    /** People on the weekly planner without a pact (src/planner). Unset: only pact members are answered. */
    private readonly planner?: PlannerDirectory,
    /** The coach for planner-only people (PLANNER_INSTRUCTIONS). Unset: their questions get help instead. */
    private readonly plannerCoach?: Coach,
    /** Picks the feature for a message no exact command matched (src/chat/router.ts). Unset: goals, then the coach. */
    private readonly router: Router = unconfiguredRouter,
  ) {}

  async handle(m: IncomingMessage): Promise<void> {
    const log = this.logger.child({ from: maskPhone(m.from), messageId: m.messageId });
    // Every reply is also saved to the recent history (with what they said), so the coach and the router know what
    // just happened: a cheer, a check-in, a usage reply, not only their own answers.
    const said = m.text?.trim() || (m.payload ? `(tapped a button: ${m.payload})` : '(a message that isn\'t text)');
    const reply = async (text: string) => {
      await this.reply(`reply:${m.messageId}`, m.from, text);
      await this.remember(m.from, said, text, log);
    };

    const found = (await this.store.listPacts()).flatMap((p) => p.members.filter((x) => x.phone === m.from).map((x) => ({ pact: p, member: x })))[0];
    if (!found) {
      const person = await this.planner?.find(m.from);
      if (person) return this.handlePlanner(person.pact, person.member, m, log, reply);
      log.info('message from a number in no pact');
      return reply(NOT_SIGNED_UP);
    }
    const { pact, member } = found;

    const tapped = m.payload ? parsePayload(m.payload) : undefined;
    const typed = !tapped && m.text ? parseCommand(m.text) : undefined;
    if (tapped || typed) {
      const action = tapped?.action ?? typed!;
      const date = tapped?.date ?? localDate(this.now(), member.timeZone);
      return this.checkIn(pact, member, action, date, tapped ? 'button' : 'text', m.messageId, log, reply);
    }

    const text = m.text?.trim();
    if (!text) return reply(`I can only read text for now.\n\n${await this.help('main', pact, member)}`);
    const topic = helpTopic(text);
    if (topic) {
      log.info({ pact: pact.id, member: member.id, topic }, 'help');
      return reply(await this.help(topic, pact, member));
    }
    const partners = pact.members.filter((x) => x.id !== member.id);
    const score = parseScore(text);
    if (score) return this.score(pact, member, score, m.messageId, log, reply);
    const cheer = parseCheer(text, partners);
    if (cheer) return this.cheer(pact, member, cheer.to, cheer.message, m.messageId, log, reply);
    if (isStatsCommand(text)) return this.stats(pact, member, log, reply);
    if (isUsageCommand(text)) return this.sendUsage(pact, member, log, reply);
    if (isPaidCommand(text)) return this.paid(pact, member, m.messageId, log, reply);
    if (this.goals && (await this.goals.ownsDirectly(member, text))) {
      const answer = await this.goals.handle(pact, member, text, m.messageId);
      if (answer !== undefined) return reply(answer);
    }

    // No exact command: the router picks the feature. A swipe-reply to the workout card or reminder is about the
    // workout, never the goals ("i couldn't do today"), and a check-in from it is for the card's day.
    const quoted = await this.quoted(m.replyTo);
    const workoutDate = quoted?.workoutDate;
    const today = localDate(this.now(), member.timeZone);
    const r = await this.route(pact, member, text, quoted?.text ?? '', partners, log, today);
    const ask = () => this.askCoach(pact, member, m.from, text, workoutDate, log, reply);
    if (r) {
      switch (r.route) {
        case 'checkin': {
          if (!r.sure || !r.checkin) return ask();
          const date = workoutDate ?? (r.checkin.day === 'yesterday' ? addDays(today, -1) : today);
          return this.checkIn(pact, member, r.checkin.action, date, 'text', m.messageId, log, reply);
        }
        case 'score': {
          const parsed = r.score ? parseScore(`score ${r.score}`) : undefined;
          return parsed ? this.score(pact, member, parsed, m.messageId, log, reply) : ask();
        }
        case 'cheer':
          return this.cheer(pact, member, partners.filter((p) => r.cheer?.to.includes(p.id)), r.cheer?.message, m.messageId, log, reply);
        case 'paid':
          return r.sure ? this.paid(pact, member, m.messageId, log, reply) : ask();
        case 'stats':
          return this.stats(pact, member, log, reply);
        case 'usage':
          return this.sendUsage(pact, member, log, reply);
        case 'help':
          return reply(await this.help('main', pact, member));
        case 'goals': {
          if (!this.goals || workoutDate) return ask();
          const answer = await this.goals.handle(pact, member, text, m.messageId, true);
          return answer !== undefined ? reply(answer) : ask();
        }
        case 'coach':
          return ask();
      }
    }

    // No router (no model, or it failed): goals first, then the coach, as before.
    if (this.goals && !workoutDate) {
      const answer = await this.goals.handle(pact, member, text, m.messageId);
      if (answer !== undefined) return reply(answer);
    }
    return ask();
  }

  /**
   * The router's pick for a message, or undefined when there's no model or the call fails (the caller then falls
   * back to goals, then the coach). Logs the route, never the message.
   */
  private async route(pact: Pact, member: Member, text: string, quoted: string, partners: Member[], log: Logger, today: string, inPact = true) {
    if (!this.router.configured) return undefined;
    const started = Date.now();
    try {
      const contact = await this.store.getContact(member.phone);
      const since = this.now().getTime() - HISTORY_MS;
      const r = await this.router.route({
        name: member.name,
        now: `${weekday(today)} ${today}, ${localTime(this.now(), member.timeZone)}`,
        inPact,
        partners: partners.map((p) => ({ id: p.id, name: p.name })),
        today: inPact ? await this.todayLine(pact, member, today) : '',
        goals: this.goals ? await this.goals.titles(pact, member) : [],
        quoted,
        history: (contact?.chat ?? []).filter((t) => Date.parse(t.at) >= since).slice(-ROUTER_TURNS),
        message: text,
        owner: { pactId: pact.id, memberId: member.id },
      });
      log.info({ pact: pact.id, member: member.id, route: r.route, sure: r.sure, ...(r.checkin ? { action: r.checkin.action, day: r.checkin.day } : {}), ms: Date.now() - started }, 'message routed');
      return r;
    } catch (err) {
      log.error({ err, ms: Date.now() - started }, 'router failed; falling back to goals, then the coach');
      return undefined;
    }
  }

  /** A check-in (button, typed or routed): the reply with the record link, and the news for the partners. */
  private async checkIn(pact: Pact, member: Member, action: CheckInAction, date: string, via: CheckIn['via'], messageId: string, log: Logger, reply: (text: string) => Promise<void>) {
    const result = await this.checkIns.checkIn(pact, member, action, date, via, messageId);
    log.info({ pact: pact.id, member: member.id, action, date, changed: !!result.news }, 'check-in');
    await reply(this.withRecord(pact, member, result));
    if (result.news) await this.tellOthers(pact, member, result.news, messageId);
  }

  private async score(pact: Pact, member: Member, score: Score, messageId: string, log: Logger, reply: (text: string) => Promise<void>) {
    const result = await this.checkIns.score(pact, member, score, messageId);
    log.info({ pact: pact.id, member: member.id, score }, 'score');
    await reply(this.withRecord(pact, member, result));
    if (result.news) await this.tellOthers(pact, member, result.news, messageId);
  }

  /** Cheer these partners on; none (a name that matched nobody) asks who. */
  private async cheer(pact: Pact, member: Member, to: Member[], message: string | undefined, messageId: string, log: Logger, reply: (text: string) => Promise<void>) {
    if (!to.length) return reply(`Who should I cheer on? Send "cheer" for everyone, or "cheer" and a name: ${pact.members.filter((x) => x.id !== member.id).map((x) => x.name).join(', ') || 'nobody else is in the pact yet'}.`);
    const sent = `${member.name} cheered you on 👏${message ? `: "${message}"` : ''}`;
    for (const p of to) await this.notifier.update(`cheer:${messageId}:${p.id}`, p, sent);
    log.info({ pact: pact.id, member: member.id, to: to.length, message: !!message }, 'cheer');
    // Exactly what they got, so "what did you send?" has an answer in the chat itself.
    return reply(`👏 Sent your cheer to ${to.map((x) => x.name).join(' and ')}:\n> ${sent}`);
  }

  private async stats(pact: Pact, member: Member, log: Logger, reply: (text: string) => Promise<void>) {
    log.info({ pact: pact.id, member: member.id }, 'record link sent');
    if (!this.recordLink) return reply('Your track record isn\'t available yet.');
    return reply(`📈 *Your track record*\n${this.recordLink(pact, member)}\n\nYour streak, every day since the pact started, and how everyone is doing. The link is just for you and works for ${RECORD_LINK_DAYS} days.`);
  }

  private async sendUsage(pact: Pact, member: Member, log: Logger, reply: (text: string) => Promise<void>) {
    log.info({ pact: pact.id, member: member.id }, 'usage sent');
    return reply(await this.usage(pact, member));
  }

  private async paid(pact: Pact, member: Member, messageId: string, log: Logger, reply: (text: string) => Promise<void>) {
    const result = await this.checkIns.pay(pact, member);
    log.info({ pact: pact.id, member: member.id, changed: !!result.news }, 'paid');
    await reply(result.reply);
    if (result.news) await this.tellOthers(pact, member, result.news, messageId);
  }

  /** The pact coach's answer, from the pact's facts and the recent chat; told which card it is when they quoted one. */
  private async askCoach(pact: Pact, member: Member, from: string, text: string, workoutDate: string | undefined, log: Logger, reply: (text: string) => Promise<void>) {
    if (!this.coach.configured) return reply(`I can't answer questions yet (no AI model is set up).\n\n${await this.help('main', pact, member)}`);
    const contact = await this.store.getContact(from);
    const since = this.now().getTime() - HISTORY_MS;
    const history = (contact?.chat ?? []).filter((t) => Date.parse(t.at) >= since).slice(-HISTORY_TURNS);
    const question = `${workoutDate ? `(Replying to my workout card for ${weekday(workoutDate)} ${workoutDate}) ` : ''}${text.slice(0, 1000)}`;
    if (workoutDate) log.info({ pact: pact.id, member: member.id, date: workoutDate }, 'reply to the workout card');
    let answer: string;
    try {
      answer = await this.coach.answer({ question, facts: await this.facts(pact, member), history, owner: { pactId: pact.id, memberId: member.id } });
      log.info({ pact: pact.id, member: member.id, chars: answer.length, history: history.length }, 'coach answered');
    } catch (err) {
      log.error({ err }, 'coach could not answer');
      answer = 'Sorry, I couldn\'t answer that just now. Try again in a minute.';
    }
    return reply(answer);
  }

  /**
   * Someone on the weekly planner only: help, their goals (planning, logging, "goals", changes), and anything else
   * to the planner coach. The workout pact's words (done, swap, score, paid…) get a short note instead.
   */
  private async handlePlanner(pact: Pact, member: Member, m: IncomingMessage, log: Logger, reply: (text: string) => Promise<void>) {
    const text = m.text?.trim();
    if (!text) return reply(`I can only read text for now.\n\n${await this.help('main', undefined, member, pact)}`);
    const topic = helpTopic(text);
    if (topic) {
      log.info({ planner: member.id, topic }, 'help');
      if (topic === 'pact') return reply('You\'re on the weekly planner only, not in a workout pact. Send *help planner* for how the planner works.');
      return reply(await this.help(topic, undefined, member, pact));
    }
    const pactOnly = m.payload || parseCommand(text) || parseScore(text) || isPaidCommand(text) || isStatsCommand(text) || /^(cheers?|kudos)\b/i.test(text);
    if (isUsageCommand(text)) {
      log.info({ planner: member.id }, 'usage sent');
      return reply(await this.usage(pact, member));
    }
    const PACT_ONLY = 'That\'s for the workout pact, and you\'re on the weekly planner only. Tell me what you did in your own words instead, like "did 3 puzzles". Send *help* to see what I can do.';
    if (pactOnly) return reply(PACT_ONLY);
    if (this.goals && (await this.goals.ownsDirectly(member, text))) {
      const answer = await this.goals.handle(pact, member, text, m.messageId);
      if (answer !== undefined) return reply(answer);
    }

    // No exact command: the router picks the feature. The pact's features get a note instead.
    const today = localDate(this.now(), member.timeZone);
    const r = await this.route(pact, member, text, (await this.quoted(m.replyTo))?.text ?? '', [], log, today, false);
    if (r) {
      if (r.route === 'checkin' || r.route === 'score' || r.route === 'cheer' || r.route === 'paid' || r.route === 'stats') return reply(PACT_ONLY);
      if (r.route === 'usage') return reply(await this.usage(pact, member));
      if (r.route === 'help') return reply(await this.help('main', undefined, member, pact));
      if (r.route === 'goals' && this.goals) {
        const answer = await this.goals.handle(pact, member, text, m.messageId, true);
        if (answer !== undefined) return reply(answer);
      }
    } else if (this.goals) {
      const answer = await this.goals.handle(pact, member, text, m.messageId);
      if (answer !== undefined) return reply(answer);
    }
    if (!this.plannerCoach?.configured || !this.goals) return reply(await this.help('main', undefined, member, pact));
    const contact = await this.store.getContact(m.from);
    const since = this.now().getTime() - HISTORY_MS;
    const history = (contact?.chat ?? []).filter((t) => Date.parse(t.at) >= since).slice(-HISTORY_TURNS);
    const question = text.slice(0, 1000);
    const now = this.now();
    const goalFacts = await this.goals.facts(pact, member);
    const facts = [
      `You are talking with ${member.name}. For them it is now ${weekday(today)} ${today}, ${localTime(now, member.timeZone)}. Their morning focus comes at ${member.morningCard}.`,
      ...(goalFacts.length ? goalFacts : ['', `${member.name} has no goals for this week yet: suggest sending "plan my week".`]),
    ].join('\n');
    let answer: string;
    try {
      answer = await this.plannerCoach.answer({ question, facts, history, owner: { pactId: pact.id, memberId: member.id } });
      log.info({ planner: member.id, chars: answer.length, history: history.length }, 'coach answered');
    } catch (err) {
      log.error({ err }, 'coach could not answer');
      answer = 'Sorry, I couldn\'t answer that just now. Try again in a minute.';
    }
    return reply(answer);
  }

  /**
   * What they quoted (swiped to reply to), from the sent message's request id (`card:<pact>:<member>:<date>`,
   * `reminder:…`, `focus:…`): in words for the router, and the day when it's the workout card or reminder.
   */
  private async quoted(replyTo: string | undefined): Promise<{ text: string; workoutDate?: string } | undefined> {
    if (!replyTo) return undefined;
    const sent = await this.store.getMessage(replyTo).catch(() => undefined);
    const id = sent?.requestId ?? '';
    const workout = /^(card|reminder):.+:(\d{4}-\d{2}-\d{2})$/.exec(id);
    if (workout) {
      const date = workout[2]!;
      return { text: `${workout[1] === 'card' ? 'their workout card' : 'the evening workout reminder'} for ${weekday(date)} ${date}`, workoutDate: date };
    }
    const kind = id.split(':')[0]!;
    const KINDS: Record<string, string> = {
      focus: 'the morning focus for their goals',
      goalcheckin: 'the evening check-in on their goals',
      goalsummary: 'their weekly goals summary',
      summary: 'the weekly pact summary',
      partner: 'a partner\'s check-in news',
      cheer: 'a cheer from a partner',
      miss: 'a missed-day notice',
      reply: 'an earlier reply from the app',
    };
    return { text: KINDS[kind] ?? 'an earlier message from the app' };
  }

  /** "usage": this member's AI use this month, from the stored tokens (src/usage), never from a model. */
  private async usage(pact: Pact, member: Member): Promise<string> {
    const now = this.now().toISOString();
    return usageText(pact, await this.store.getUsage(pact.id, now.slice(0, 7)), member.id, now.slice(0, 7), now.slice(0, 10));
  }

  /**
   * Help for this person: `pact` is their workout pact (unset for someone on the planner only, who passes the
   * planner's pseudo pact as `plannerPact` for their goals).
   */
  private async help(topic: HelpTopic, pact: Pact | undefined, member: Member, plannerPact?: Pact): Promise<string> {
    const today = localDate(this.now(), member.timeZone);
    if (topic === 'pact' && pact) return pactHelp(pact, member, today);
    if (topic === 'planner') return plannerHelp(member, !!pact);
    const goalsPact = pact ?? plannerPact;
    const goals = this.goals && goalsPact ? await this.goals.weekLine(goalsPact, member) : 'No goals for this week yet';
    return mainHelp(member, { goals, ...(pact ? { today: await this.todayLine(pact, member, today) } : {}) }, pact);
  }

  /** "Thursday, a workout day: not done yet", for help. */
  private async todayLine(pact: Pact, member: Member, today: string): Promise<string> {
    if (!pact.startsOn) return 'the pact hasn\'t started yet';
    if (today < pact.startsOn) return `the pact starts on ${weekday(pact.startsOn)} ${pact.startsOn}`;
    const mine = (await this.store.listCheckIns(pact.id, mondayOf(today))).filter((c) => c.memberId === member.id);
    const slot = pact.week[DAYS[(new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7]!].slot;
    const required = isRequired(pact, today, mine);
    const kind = required ? (slot === 'optional' ? 'a swapped-in workout day' : `${slot === 'light' ? 'a light' : slot === 'challenge' ? 'a challenge' : 'a workout'} day`) : 'an optional day, nothing required';
    const c = mine.find((x) => x.date === today);
    const state = !c ? (required ? 'not done yet' : '') : ({ done: 'done ✓', steps: 'done with steps ✓', excused: 'excused', swapped: `swapped to ${weekday(c.swappedTo!)}`, missed: 'missed' } as const)[c.status];
    return `${weekday(today)}, ${kind}${state ? `: ${state}` : ''}`;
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

  /**
   * Add one exchange to the person's recent history (the last HISTORY_TURNS turns from the past 12 hours). A failure
   * is logged, never thrown: the reply has already gone out.
   */
  private async remember(phone: string, said: string, answer: string, log: Logger) {
    try {
      const since = this.now().getTime() - HISTORY_MS;
      const history = ((await this.store.getContact(phone))?.chat ?? []).filter((t) => Date.parse(t.at) >= since);
      const at = this.now().toISOString();
      const turns: ChatTurn[] = [...history, { role: 'user', text: said.slice(0, 1000), at }, { role: 'assistant', text: answer.slice(0, 2000), at }];
      await this.store.saveChat(phone, turns.slice(-HISTORY_TURNS));
    } catch (err) {
      log.warn({ err }, 'could not save the chat history');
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

/**
 * "usage", "my token usage", "how many tokens have I used?", "AI cost": asking what their AI use costs. Any
 * message with "token" in it; "usage" alone or after my, AI or token (not "my phone usage", a goal); "AI" with cost or spend.
 */
export function isUsageCommand(text: string): boolean {
  const t = text.trim().toLowerCase();
  return (
    /\btokens?\b/.test(t) ||
    /^usage[.!?]*$/.test(t) ||
    /\b(my|ai|token)\s+usage\b/.test(t) ||
    /\bai\b.*\b(cost|costs|spend|spent|bill)\b|\b(cost|costs|spend|spent|bill)\b.*\bai\b/.test(t)
  );
}

/** "stats", "history", "my record", "dashboard"…: asking for the track-record page. */
export function isStatsCommand(text: string): boolean {
  return /^(my\s+)?(stats|statistics|history|record|track record|dashboard|progress)$/.test(text.trim().toLowerCase().replace(/[.!?]+$/, '').trim());
}

/**
 * "cheer", "cheers to hari", "cheer hari: you've got this", "kudos to Hari", "cheer you got this": who to cheer
 * (a partner named first, else every partner) and an optional short message. Undefined if it isn't a cheer.
 * A name that matches nobody, with no message after it, gives an empty `to`, so the reply can list names.
 */
export function parseCheer(text: string, partners: Member[]): { to: Member[]; message?: string } | undefined {
  const m = /^\s*(?:(?:cheers?|kudos)\b|👏+)(?:\s+(?:to|for)\b)?\s*[:,!-]?\s*(.*)$/is.exec(text.trim());
  if (!m) return undefined;
  const rest = m[1]!.trim();
  // "cheers" is as often "thanks" ("cheers for the plan") as a cheer: it's one here only with a partner's name
  // ("cheers to hari"); anything else goes to the router, which sees the conversation.
  const thanks = /^\s*cheers\b/i.test(text);
  if (!rest) return thanks ? undefined : { to: partners };
  const [first, ...more] = rest.split(/\s+/);
  const name = first!.replace(/[:,!.]+$/, '').toLowerCase();
  const named = partners.find((p) => p.name.toLowerCase() === name || p.name.toLowerCase().split(/\s+/)[0] === name);
  const clip = (s: string) => s.replace(/^[:,!\s-]+/, '').trim().slice(0, 140);
  if (named) {
    const message = clip(more.join(' '));
    return { to: [named], ...(message ? { message } : {}) };
  }
  if (thanks) return undefined;
  // One word that isn't a partner's name: probably a mistyped name.
  if (!more.length) return { to: [] };
  return { to: partners, message: clip(rest) };
}
