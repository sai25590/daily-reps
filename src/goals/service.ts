import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { param } from '../card/card';
import { weekday } from '../checkin/service';
import { isDone, isRequired, localTime, type CheckIn } from '../checkin/model';
import type { Logger } from '../logger';
import type { Notifier, TemplateNotice } from '../notify/notifier';
import type { Member, Pact } from '../pact/model';
import { isPlannerPact } from '../planner/model';
import { addDays, localDate, mondayOf } from '../plan/model';
import type { ChatTurn, PlanningState, Store } from '../store/types';
import {
  goalInput,
  goalWeekId,
  fmtNum,
  hours,
  itemText,
  MAX_GOALS,
  MAX_RESOLUTIONS,
  carryOver,
  goalYearId,
  resolutionDone,
  resolutionInput,
  resolutionProgress,
  tidyResolutions,
  type GoalYear,
  type Resolution,
  type ResolutionProgress,
  type ResolutionSources,
  type StoredGoalYear,
  progressOf,
  tidyDays,
  tidyGoals,
  weekDates,
  workoutTally,
  type Goal,
  type GoalLog,
  type GoalProgress,
  type GoalWeek,
  type PlanItem,
  type StoredGoalWeek,
} from './model';
import type { GoalPlanner, IntakeResult } from './planner';

type GoalStore = Pick<Store, 'getGoalWeek' | 'saveGoalWeek' | 'listGoalWeeks' | 'getGoalYear' | 'saveGoalYear' | 'getContact' | 'savePlanning' | 'saveChat' | 'listCheckIns' | 'listPacts' | 'getWork'>;

export interface GoalMessaging {
  /**
   * The approved templates for the morning focus and the evening check-in (README 1.2), so they reach members
   * outside the 24-hour window. Unset: both go out as text, and only inside the window.
   */
  /** The approved goal templates (GOALS_TEMPLATES); one left out goes as text, inside the 24-hour window only. */
  templates?: { focus?: string; checkIn?: string; summary?: string };
  /** For links to the member's goals page (`<base>/g/<token>`). Unset: messages carry no link. */
  link?: { token: (pact: Pact, member: Member, today: string) => string; base: string };
  /**
   * People on the weekly planner without a pact (src/planner), as one pseudo pact: they get the focus and check-in
   * like pact members, and a goals-only Sunday summary. Unset or undefined: nobody is.
   */
  plannerPact?: () => Promise<Pact | undefined>;
}

/** A planning conversation left this long is dropped: the next message is read as usual. */
const PLANNING_MS = 36 * 3600_000;
/** The morning focus goes out from the member's card time until this time. */
export const FOCUS_UNTIL = '12:00';
/** The evening check-in goes out from this local time (an hour after the workout reminder) until CHECKIN_UNTIL. */
export const CHECKIN_TIME = '21:00';
export const CHECKIN_UNTIL = '23:00';
/** Planner-only people get their Sunday summary from this local time until CHECKIN_UNTIL (pact members get theirs in the pact's). */
export const PLANNER_SUMMARY_TIME = '18:00';
const HISTORY_TURNS = 6;
const HISTORY_MS = 12 * 3600_000;

const PLAN_RE = /^(plan|plan (my )?(week|goals)|plan the week|set (my )?goals|new goals|goals plan|let'?s plan)$/;
const GOALS_RE = /^(my )?(goals|goal status|todo|todos|to-?do list)$/;
// Not "stop": STOP pauses every message from the number (src/whatsapp/handlers.ts) and never gets here.
const CANCEL_RE = /^(cancel|stop planning|never ?mind|forget it|quit)$/;
const OK_RE = /^(ok|okay|k|yes|yep|yeah|y|sure|looks good|good|great|perfect|sounds good|confirm|confirmed|go|lgtm|do it|👍|✅)$/;
const ADD_RE = /^(add|new task|task|todo|to-?do)\b/;

// "resolutions", "my resolutions", "new year resolutions", "new year's resolutions"; and to set or change them.
const RES_RE = /^(my )?(new ?year'?s? )?resolutions?$/;
const RES_PLAN_RE = /^(plan|set|change|edit|update|redo|new) (my )?(new ?year'?s? )?resolutions?$/;
/** From this day of December, resolutions are set for the coming year. */
const NEXT_YEAR_FROM = '12-15';

const clean = (text: string) => text.trim().toLowerCase().replace(/[.!?]+$/, '').trim();
export const isPlanCommand = (text: string) => PLAN_RE.test(clean(text));
export const isGoalsCommand = (text: string) => GOALS_RE.test(clean(text));
export const isResolutionsCommand = (text: string) => RES_RE.test(clean(text)) || RES_PLAN_RE.test(clean(text));
/** The year whose resolutions are set now: next year from December 15, this year before. */
export const resolutionYear = (today: string) => Number(today.slice(0, 4)) + (today.slice(5) >= NEXT_YEAR_FROM ? 1 : 0);
/** The year a week's goals count toward: the year its Sunday falls in. */
const weekYear = (weekStart: string) => Number(addDays(weekStart, 6).slice(0, 4));

/**
 * Weekly goals for one member: planned with the AI in a short chat ("plan my week"), logged by texting what they did,
 * changed any day ("add task: …"), with a focus message each morning. Goals are private to the member.
 */
export class GoalService {
  constructor(
    private readonly store: GoalStore,
    readonly planner: GoalPlanner,
    private readonly notifier: Pick<Notifier, 'send' | 'inWindow'>,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
    private readonly messaging: GoalMessaging = {},
  ) {}

  /**
   * A message that isn't a pact command. Returns the reply, or undefined when it isn't about goals (the coach
   * answers it then).
   */
  async handle(pact: Pact, member: Member, text: string, messageId: string, routed = false): Promise<string | undefined> {
    const contact = await this.store.getContact(member.phone);
    const planning = contact?.planning && this.now().getTime() - Date.parse(contact.planning.startedAt) < PLANNING_MS ? contact.planning : undefined;

    if (isPlanCommand(text)) return this.startPlanning(pact, member);
    if (isResolutionsCommand(text)) return this.resolutionsCommand(pact, member, text);
    if (planning) return this.continuePlanning(pact, member, planning, text);
    if (isGoalsCommand(text)) return this.status(pact, member);
    if (!this.planner.configured) return undefined;

    const today = this.today(member);
    const { week, carried } = await this.thisWeek(pact, member, today);
    // Without goals, only an add starts a week; unless the router already decided it's about goals.
    if (!week?.goals.length && !routed && !ADD_RE.test(clean(text))) return undefined;
    const reply = await this.intake(pact, member, week, text, messageId, contact?.chat ?? []);
    if (!reply || !carried) return reply;
    // The reply ends with the goals link after a change; otherwise the note brings it.
    return reply.includes('/g/') ? `${carried}\n\n${reply}` : `${carried}\n\n${reply}${this.linkLine(pact, member, 'See or change them')}`;
  }

  /**
   * True when the message belongs to the goals before any routing: "plan my week", "goals", or anything during a
   * planning conversation. The chat sends these straight to handle(), without asking the router.
   */
  async ownsDirectly(member: Member, text: string): Promise<boolean> {
    if (isPlanCommand(text) || isGoalsCommand(text) || isResolutionsCommand(text)) return true;
    const planning = (await this.store.getContact(member.phone))?.planning;
    return !!planning && this.now().getTime() - Date.parse(planning.startedAt) < PLANNING_MS;
  }

  /** This week's goal titles, for the router to tell a goal from a cheer or a workout. */
  async titles(pact: Pact, member: Member): Promise<string[]> {
    // Read only: handle() carries last week over and says so. Until then, last week's goals are what's coming.
    const weekStart = mondayOf(this.today(member));
    let week = await this.store.getGoalWeek(goalWeekId(pact.id, member.id, weekStart));
    if (!week?.goals.length && !week?.carriedFrom) week = await this.store.getGoalWeek(goalWeekId(pact.id, member.id, addDays(weekStart, -7)));
    const year = await this.store.getGoalYear(goalYearId(pact.id, member.id, Number(this.today(member).slice(0, 4))));
    return [...(week?.goals ?? []).filter((g) => g.kind !== 'workout').map((g) => g.title), ...(year?.resolutions ?? []).map((r) => `${r.title} (resolution)`)];
  }

  /**
   * This week's goals. When this week has none yet and never had (no carriedFrom), last week's are carried over
   * first (carryOver: habits and targets, plus the to-dos not done). `carried` is the note telling them so, set
   * only on the call that carried them. Without goals last week, a new week stays empty.
   */
  private async thisWeek(pact: Pact, member: Member, today = this.today(member)): Promise<{ week: StoredGoalWeek | undefined; carried?: string }> {
    const weekStart = mondayOf(today);
    const id = goalWeekId(pact.id, member.id, weekStart);
    const week = await this.store.getGoalWeek(id);
    if (week?.goals.length || week?.carriedFrom) return { week };
    const lastStart = addDays(weekStart, -7);
    const last = await this.store.getGoalWeek(goalWeekId(pact.id, member.id, lastStart));
    if (!last?.goals.length) return { week };
    const { goals, days } = carryOver(await this.progress(pact, member, last), last.days, weekStart, today);
    if (!goals.length) return { week };
    let carried = false;
    await this.update(pact, member, weekStart, (w) => {
      carried = !w.goals.length && !w.carriedFrom;
      return carried ? { ...w, goals, days, carriedFrom: lastStart } : w;
    });
    const saved = await this.store.getGoalWeek(id);
    if (!carried) return { week: saved };
    const tasks = goals.filter((g) => g.kind === 'task').length;
    this.logger.info({ pact: pact.id, member: member.id, weekStart, from: lastStart, goals: goals.length, tasks, left: last.goals.length - goals.length }, 'goals carried over');
    return { week: saved, carried: carriedText(goals.length - tasks, tasks) };
  }

  // ---- planning --------------------------------------------------------------------------------------------

  /** Mon–Sat plans the rest of this week; Sunday plans next week. */
  private planningWeek(member: Member) {
    const today = this.today(member);
    const sunday = addDays(mondayOf(today), 6) === today;
    const weekStart = sunday ? addDays(today, 1) : mondayOf(today);
    return { weekStart, from: sunday ? weekStart : today };
  }

  private async startPlanning(pact: Pact, member: Member): Promise<string> {
    if (!this.planner.configured) return 'I can\'t plan goals yet (no AI model is set up).';
    const { weekStart } = this.planningWeek(member);
    await this.store.savePlanning(member.phone, { weekStart, startedAt: this.now().toISOString(), turns: [] });
    const last = (await this.store.listGoalWeeks(pact.id, member.id, 2)).find((w) => w.weekStart < weekStart && w.goals.length);
    const existing = await this.store.getGoalWeek(goalWeekId(pact.id, member.id, weekStart));
    const lines = [
      `🗓️ Let's plan your week of ${shortDate(weekStart)}${existing?.goals.length ? ' (I\'ll change the days still ahead)' : ''}.`,
      '',
      'Tell me what you want to get done, in your own words. For example: "10 chess puzzles, study for interviews 3 hours, swimming and tennis for my son, call my parents every other day, finish the office project, sleep well, stay calm".',
    ];
    if (existing?.goals.length) lines.push('', `Now: ${existing.goals.map((g) => g.title).join(', ')}. Tell me what to change.`);
    else if (last) lines.push('', `Last week: ${last.goals.map((g) => g.title).join(', ')}. Send "same" to keep them.`);
    lines.push('', 'I may ask a couple of questions to put things on the right days. Send "cancel" to stop.');
    this.logger.info({ pact: pact.id, member: member.id, weekStart }, 'goal planning started');
    return lines.join('\n');
  }

  private async continuePlanning(pact: Pact, member: Member, planning: PlanningState, text: string): Promise<string> {
    if (CANCEL_RE.test(clean(text))) {
      await this.store.savePlanning(member.phone, undefined);
      return planning.year ? 'Okay, I stopped. Your resolutions stay as they were.' : 'Okay, I stopped planning. Your goals stay as they were.';
    }
    if (planning.year) {
      if (planning.draft?.resolutions && OK_RE.test(clean(text))) return this.commitResolutions(pact, member, planning);
      return this.continueResolutions(pact, member, planning, text);
    }
    if (planning.draft && OK_RE.test(clean(text))) return this.commit(pact, member, planning);

    const at = this.now().toISOString();
    const turns: ChatTurn[] = [...planning.turns, { role: 'user' as const, text: text.slice(0, 1500), at }].slice(-12);
    const { from } = this.planningWeek(member);
    const id = goalWeekId(pact.id, member.id, planning.weekStart);
    const existing = await this.store.getGoalWeek(id);
    const current = planning.draft ?? (existing?.goals.length ? { goals: existing.goals, days: existing.days } : undefined);
    let result;
    try {
      result = await this.planner.plan({
        name: member.name,
        now: this.nowText(member),
        weekStart: planning.weekStart,
        from: from > planning.weekStart ? from : planning.weekStart,
        workouts: await this.workoutDays(pact, member, planning.weekStart),
        lastWeek: await this.lastWeek(pact, member, planning.weekStart),
        resolutions: await this.resolutionLines(pact, member, weekYear(planning.weekStart)),
        ...(current ? { current: { goals: current.goals, days: current.days } } : {}),
        turns,
        owner: { pactId: pact.id, memberId: member.id },
      });
    } catch (err) {
      this.logger.error({ err, pact: pact.id, member: member.id }, 'goal planner failed');
      return 'Sorry, I couldn\'t plan that just now. Send it again in a minute.';
    }
    if (result.status === 'ask') {
      await this.store.savePlanning(member.phone, { ...planning, turns: [...turns, { role: 'assistant', text: result.questions, at }] });
      this.logger.info({ pact: pact.id, member: member.id }, 'goal planner asked');
      return result.questions;
    }
    const draft = { goals: result.goals, days: result.days, summary: result.summary };
    await this.store.savePlanning(member.phone, { ...planning, draft, turns: [...turns, { role: 'assistant', text: result.summary, at }] });
    this.logger.info({ pact: pact.id, member: member.id, goals: draft.goals.length }, 'goal plan proposed');
    return `${result.summary}\n\nReply *ok* to start, or tell me what to change.`;
  }

  private async commit(pact: Pact, member: Member, planning: PlanningState): Promise<string> {
    const draft = planning.draft!;
    const { from } = this.planningWeek(member);
    const start = from > planning.weekStart ? from : planning.weekStart;
    const goals = await this.linkable(pact, member, weekYear(planning.weekStart), draft.goals);
    const saved = await this.update(pact, member, planning.weekStart, (w) => ({
      ...w,
      goals,
      days: { ...keepBefore(w.days, start), ...pickFrom(draft.days, start) },
    }));
    await this.store.savePlanning(member.phone, undefined);
    this.logger.info({ pact: pact.id, member: member.id, weekStart: planning.weekStart, goals: saved.goals.length }, 'goal week set');
    return `✅ Your week is set: ${saved.goals.length} ${saved.goals.length === 1 ? 'goal' : 'goals'}. Each morning I'll send your focus for the day.\n\nTell me what you get done, like "did 3 puzzles" or "studied 1h". Send "goals" to see where you stand, or "add task: …" any day.${this.linkLine(pact, member)}`;
  }

  // ---- New Year resolutions -------------------------------------------------------------------------------

  /** "resolutions": where they stand, or (none yet, or "change resolutions") a conversation to set them. */
  private async resolutionsCommand(pact: Pact, member: Member, text: string): Promise<string> {
    const today = this.today(member);
    const year = resolutionYear(today);
    const current = await this.store.getGoalYear(goalYearId(pact.id, member.id, year));
    if (current?.resolutions.length && !RES_PLAN_RE.test(clean(text))) return this.yearStatus(pact, member, year);
    if (!this.planner.configured) return 'I can\'t set resolutions yet (no AI model is set up).';
    await this.store.savePlanning(member.phone, { weekStart: mondayOf(today), year, startedAt: this.now().toISOString(), turns: [] });
    const last = await this.store.getGoalYear(goalYearId(pact.id, member.id, year - 1));
    const lines = [
      `🎆 Let's set your resolutions for ${year}.`,
      '',
      'Tell me what you want from the year, in your own words. For example: "read more, run a half marathon in October, learn Carnatic basics, sleep better, more time with the kids".',
      '',
      'I\'ll turn them into a few targets I can track week by week: when you plan a week, I\'ll suggest goals that move them forward.',
    ];
    if (current?.resolutions.length) lines.push('', `Now: ${current.resolutions.map((r) => r.title).join(', ')}. Tell me what to change.`);
    else if (last?.resolutions.length) lines.push('', `Last year: ${last.resolutions.map((r) => r.title).join(', ')}.`);
    lines.push('', 'Send "cancel" to stop.');
    this.logger.info({ pact: pact.id, member: member.id, year }, 'resolution planning started');
    return lines.join('\n');
  }

  private async continueResolutions(pact: Pact, member: Member, planning: PlanningState, text: string): Promise<string> {
    const year = planning.year!;
    const at = this.now().toISOString();
    const turns: ChatTurn[] = [...planning.turns, { role: 'user' as const, text: text.slice(0, 1500), at }].slice(-12);
    const current = planning.draft?.resolutions ?? (await this.store.getGoalYear(goalYearId(pact.id, member.id, year)))?.resolutions;
    const { week } = await this.thisWeek(pact, member);
    let result;
    try {
      result = await this.planner.resolutions({
        name: member.name,
        now: this.nowText(member),
        year,
        ...(current?.length ? { current } : {}),
        lastYear: await this.resolutionLines(pact, member, year - 1),
        goals: (week?.goals ?? []).filter((g) => g.kind !== 'workout').map((g) => `- ${g.title}`).join('\n'),
        turns,
        owner: { pactId: pact.id, memberId: member.id },
      });
    } catch (err) {
      this.logger.error({ err, pact: pact.id, member: member.id }, 'resolution planner failed');
      return 'Sorry, I couldn\'t do that just now. Send it again in a minute.';
    }
    if (result.status === 'ask') {
      await this.store.savePlanning(member.phone, { ...planning, turns: [...turns, { role: 'assistant', text: result.questions, at }] });
      this.logger.info({ pact: pact.id, member: member.id }, 'resolution planner asked');
      return result.questions;
    }
    const draft = { goals: [], days: {}, summary: result.summary, resolutions: result.resolutions };
    await this.store.savePlanning(member.phone, { ...planning, draft, turns: [...turns, { role: 'assistant', text: result.summary, at }] });
    this.logger.info({ pact: pact.id, member: member.id, resolutions: result.resolutions.length }, 'resolutions proposed');
    return `${result.summary}\n\nReply *ok* to save them, or tell me what to change.`;
  }

  private async commitResolutions(pact: Pact, member: Member, planning: PlanningState): Promise<string> {
    const year = planning.year!;
    const resolutions = planning.draft!.resolutions!;
    const ids = new Set(resolutions.map((r) => r.id));
    await this.updateYear(pact, member, year, (y) => ({ ...y, resolutions, log: y.log.filter((l) => ids.has(l.resolutionId)) }));
    await this.store.savePlanning(member.phone, undefined);
    this.logger.info({ pact: pact.id, member: member.id, year, resolutions: resolutions.length }, 'resolutions set');
    const starts = year > Number(this.today(member).slice(0, 4)) ? ` They start on January 1.` : '';
    return [
      `✅ Your ${year} resolutions are set: ${resolutions.length}.${starts}`,
      '',
      'When you plan a week, I\'ll suggest goals that move them forward, and logging those goals counts toward the year. Send *plan my week* to link this week\'s goals now.',
      '',
      'On the 1st of each month I\'ll tell you how they\'re going. Send *resolutions* anytime to see where you stand.',
    ].join('\n') + this.linkLine(pact, member);
  }

  /** "resolutions" once they're set: each with the year's progress and whether it's on pace. */
  private async yearStatus(pact: Pact, member: Member, year: number): Promise<string> {
    const today = this.today(member);
    const { progress } = await this.yearProgress(pact, member, year, today);
    const lines = [`🎆 *Your ${year} resolutions*`, ...progress.map((p) => `${statusIcon(p)} ${p.resolution.title}: ${p.label}${p.hit ? '' : ` (${p.status})`}`)];
    if (year > Number(today.slice(0, 4))) lines.push('', 'They start on January 1.');
    lines.push('', 'Send *change resolutions* to change them.');
    return lines.join('\n') + this.linkLine(pact, member);
  }

  /** Read-modify-write a member's resolution year, creating it if needed. Retries when someone else saved in between. */
  private async updateYear(pact: Pact, member: Member, year: number, fn: (y: GoalYear) => GoalYear): Promise<GoalYear> {
    const id = goalYearId(pact.id, member.id, year);
    for (let i = 0; i < 5; i++) {
      const cur = await this.store.getGoalYear(id);
      const at = this.now().toISOString();
      const base: GoalYear = cur
        ? { id, type: 'year', pactId: cur.pactId, memberId: cur.memberId, year: cur.year, resolutions: cur.resolutions, log: cur.log, createdAt: cur.createdAt, updatedAt: cur.updatedAt }
        : { id, type: 'year', pactId: pact.id, memberId: member.id, year, resolutions: [], log: [], createdAt: at, updatedAt: at };
      const next = { ...fn(base), updatedAt: at };
      if ((await this.store.saveGoalYear(next, cur?.version)) === 'ok') return next;
    }
    throw new Error(`goal year ${id}: too many concurrent changes`);
  }

  /** The year's resolutions and their progress (empty without any), from the year's log, its weeks and done workouts. */
  async yearProgress(pact: Pact, member: Member, year: number, today: string): Promise<{ doc?: StoredGoalYear; progress: ResolutionProgress[]; sources?: ResolutionSources }> {
    const doc = await this.store.getGoalYear(goalYearId(pact.id, member.id, year));
    if (!doc?.resolutions.length) return { ...(doc ? { doc } : {}), progress: [] };
    const sources = await this.yearSources(pact, member, year, doc);
    return { doc, sources, progress: doc.resolutions.map((r) => resolutionProgress(r, sources, year, today)) };
  }

  private async yearSources(pact: Pact, member: Member, year: number, doc: GoalYear): Promise<ResolutionSources> {
    const first = `${year}-01-01`;
    const last = `${year}-12-31`;
    const weeks = (await this.store.listGoalWeeks(pact.id, member.id, 60)).filter((w) => w.weekStart <= last && addDays(w.weekStart, 6) >= first);
    const workoutDates: string[] = [];
    for (const w of weeks.filter((x) => x.goals.some((g) => g.kind === 'workout' && g.resolutionId))) {
      const mine = (await this.store.listCheckIns(pact.id, w.weekStart)).filter((c) => c.memberId === member.id && isDone(c));
      workoutDates.push(...mine.map((c) => c.date));
    }
    return { log: doc.log, weeks, workoutDates };
  }

  /** The year's resolutions for the AI, one line each with the id, progress and pace; empty without any. */
  private async resolutionLines(pact: Pact, member: Member, year: number): Promise<string> {
    const { progress } = await this.yearProgress(pact, member, year, this.today(member));
    return progress.map((p) => `- ${p.resolution.id}: ${p.resolution.title} (${p.resolution.kind}): ${p.label} so far in ${year}, ${p.status}`).join('\n');
  }

  /** Goals with links only to resolutions the year has. */
  private async linkable(pact: Pact, member: Member, year: number, goals: Goal[]): Promise<Goal[]> {
    const doc = await this.store.getGoalYear(goalYearId(pact.id, member.id, year));
    return keepLinks(goals, new Set((doc?.resolutions ?? []).map((r) => r.id)));
  }

  // ---- logging and changes ---------------------------------------------------------------------------------

  private async intake(pact: Pact, member: Member, week: StoredGoalWeek | undefined, text: string, messageId: string, chat: ChatTurn[]) {
    const today = this.today(member);
    const weekStart = mondayOf(today);
    if (week?.log.some((l) => l.messageId === messageId)) return 'Got it, that\'s logged already.';
    const progress = await this.progress(pact, member, week);
    const since = this.now().getTime() - HISTORY_MS;
    const history = chat.filter((t) => Date.parse(t.at) >= since).slice(-HISTORY_TURNS);
    let result: IntakeResult;
    try {
      result = await this.planner.intake({
        name: member.name,
        now: this.nowText(member),
        today,
        weekStart,
        goals: progress.length ? progress.map((p) => `- ${p.goal.id}: ${p.goal.title} (${p.goal.kind}): ${p.label}`).join('\n') : 'None yet.',
        plan: planText(week, today),
        current: { goals: week?.goals ?? [], days: week?.days ?? {} },
        resolutions: await this.resolutionLines(pact, member, Number(today.slice(0, 4))),
        message: text.slice(0, 1500),
        history,
        owner: { pactId: pact.id, memberId: member.id },
      });
    } catch (err) {
      this.logger.error({ err, pact: pact.id, member: member.id }, 'goal intake failed');
      return 'Sorry, I couldn\'t log that just now. Send it again in a minute.';
    }
    if (!result.handled) return undefined;

    // Resolutions: a changed goal keeps only a link to one of this year's; "res:<id>" logs go on the year itself.
    const year = Number(today.slice(0, 4));
    const resIds = new Set(((await this.store.getGoalYear(goalYearId(pact.id, member.id, year)))?.resolutions ?? []).map((r) => r.id));
    if (result.change) result = { ...result, change: { ...result.change, goals: keepLinks(result.change.goals, resIds) } };

    const dates = new Set(weekDates(weekStart).filter((d) => d <= today));
    const at = this.now().toISOString();
    const saved = await this.update(pact, member, weekStart, (w) => {
      const ids = new Set((result.change?.goals ?? w.goals).map((g) => g.id));
      const logs = result.logs
        .filter((l) => ids.has(l.goalId) && dates.has(l.date) && Number.isFinite(l.amount) && l.amount >= 0 && l.amount <= 10_000)
        .map((l) => ({ ...l, at, messageId }));
      return {
        ...w,
        log: w.log.some((l) => l.messageId === messageId) ? w.log : [...w.log, ...logs],
        // (resolution logs, "res:…", go on the year below)
        ...(result.change ? { goals: result.change.goals, days: applyEdits(w.days, result.change, today, weekStart) } : {}),
      };
    });
    const direct = result.logs.filter(
      (l) => l.goalId.startsWith('res:') && resIds.has(l.goalId.slice(4)) && dates.has(l.date) && l.date.startsWith(`${year}-`) && Number.isFinite(l.amount) && l.amount >= 0 && l.amount <= 100_000,
    );
    if (direct.length) {
      await this.updateYear(pact, member, year, (y) =>
        y.log.some((l) => l.messageId === messageId)
          ? y
          : { ...y, log: [...y.log, ...direct.map((l) => ({ resolutionId: l.goalId.slice(4), date: l.date, amount: l.amount, ...(l.note ? { note: l.note } : {}), at, messageId }))] },
      );
    }
    // The resolutions this message moved: logged straight, or through a goal linked to one.
    const touched = new Set([
      ...direct.map((l) => l.goalId.slice(4)),
      ...result.logs.flatMap((l) => saved.goals.find((g) => g.id === l.goalId)?.resolutionId ?? []).filter((id) => resIds.has(id)),
    ]);
    // The model writes its reply ("Added …") apart from the change itself: check the adds really landed before saying so.
    const week7 = new Set(weekDates(weekStart));
    const missed = (result.change?.add ?? []).filter((a) => a.date >= today && week7.has(a.date) && !saved.days[a.date]?.some((i) => i.goalId === a.goalId));
    // Counts only (goal titles are the member's own): enough to tell later whether a change did what the reply said.
    const before = week?.goals.length ?? 0;
    this.logger[missed.length ? 'warn' : 'info'](
      {
        pact: pact.id, member: member.id, logs: result.logs.length, changed: !!result.change,
        ...(result.change ? { goalsBefore: before, goalsAfter: saved.goals.length, adds: result.change.add.length, removes: result.change.remove.length } : {}),
        ...(missed.length ? { missed: missed.length } : {}),
      },
      missed.length ? 'goals updated, but some adds did not land' : 'goals updated',
    );
    // After a log or a change: the model's one-line confirmation, then today's status as saved (done, left, the
    // week's tally), written by the app so the numbers are real. After a change, the link to see it.
    const yearLines = touched.size
      ? (await this.yearProgress(pact, member, year, today)).progress.filter((p) => touched.has(p.resolution.id)).map((p) => `📆 ${p.resolution.title}: ${p.label} this year (${p.status})`)
      : [];
    const status = result.logs.length || result.change ? `\n\n${[statusText(saved, today, await this.progress(pact, member, saved)), ...yearLines].join('\n')}` : '';
    const reply = missed.length
      ? missedText(missed, saved) + this.linkLine(pact, member, 'Add it on your goals page')
      : (result.reply || 'Logged.') + status + (result.change ? this.linkLine(pact, member, 'See your plan') : '');
    // The chat saves this exchange to the history (src/chat/conversation.ts), like every other reply.
    return reply;
  }

  /** Read-modify-write a member's goal week, creating it if needed. Retries when someone else saved in between. */
  private async update(pact: Pact, member: Member, weekStart: string, fn: (w: GoalWeek) => GoalWeek): Promise<GoalWeek> {
    const id = goalWeekId(pact.id, member.id, weekStart);
    for (let i = 0; i < 5; i++) {
      const cur = await this.store.getGoalWeek(id);
      const at = this.now().toISOString();
      const base: GoalWeek = cur
        ? { id, pactId: cur.pactId, memberId: cur.memberId, weekStart: cur.weekStart, goals: cur.goals, days: cur.days, log: cur.log, ...(cur.carriedFrom ? { carriedFrom: cur.carriedFrom } : {}), createdAt: cur.createdAt, updatedAt: cur.updatedAt }
        : { id, pactId: pact.id, memberId: member.id, weekStart, goals: [], days: {}, log: [], createdAt: at, updatedAt: at };
      const next = { ...fn(base), updatedAt: at };
      if ((await this.store.saveGoalWeek(next, cur?.version)) === 'ok') return next;
    }
    throw new Error(`goal week ${id}: too many concurrent changes`);
  }

  // ---- reading -------------------------------------------------------------------------------------------

  /** Progress on each goal this week (or the given week), the workout goal from the pact's check-ins. */
  async progress(pact: Pact, member: Member, week: GoalWeek | undefined): Promise<GoalProgress[]> {
    if (!week?.goals.length) return [];
    const today = this.today(member);
    let workout: { done: number; required: number } | undefined;
    if (week.goals.some((g) => g.kind === 'workout')) {
      const mine = (await this.store.listCheckIns(pact.id, week.weekStart)).filter((c) => c.memberId === member.id);
      workout = workoutTally(mine, requiredDates(pact, week.weekStart, mine), today);
    }
    return week.goals.map((g) => progressOf(g, week.log, workout));
  }

  /** "goals": where they stand this week, and today's plan. */
  async status(pact: Pact, member: Member): Promise<string> {
    const today = this.today(member);
    const { week, carried } = await this.thisWeek(pact, member, today);
    if (!week?.goals.length) return `You have no goals for this week yet. Send "plan my week" to set them with me.${this.linkLine(pact, member, 'Or set them yourself')}`;
    const progress = await this.progress(pact, member, week);
    const lines = ['🎯 *Your goals this week*', ...progress.map((p) => `${p.hit ? '✅' : '▫️'} ${p.goal.title}: ${p.label}`)];
    const todays = todayItems(week, today);
    if (todays.length) lines.push('', '*Today*', ...todays.map((t) => `- ${t}`));
    return (carried ? `${carried}\n\n` : '') + lines.join('\n') + this.linkLine(pact, member);
  }

  /** For the track-record page: this week's progress and how earlier weeks went. Undefined when they've never set goals. */
  async record(pact: Pact, member: Member): Promise<GoalRecord | undefined> {
    const weeks = await this.store.listGoalWeeks(pact.id, member.id, 13);
    if (!weeks.some((w) => w.goals.length)) return undefined;
    const thisWeek = mondayOf(this.today(member));
    const current = weeks.find((w) => w.weekStart === thisWeek);
    const past = await this.tally(pact, member, weeks.filter((x) => x.weekStart < thisWeek && x.goals.length).slice(0, 12));
    return { weekStart: thisWeek, progress: await this.progress(pact, member, current), past };
  }

  /** How many goals were hit of how many, for each week given. */
  private async tally(pact: Pact, member: Member, weeks: GoalWeek[]) {
    const out: { weekStart: string; hit: number; total: number }[] = [];
    for (const w of weeks) {
      const p = await this.progress(pact, member, w);
      out.push({ weekStart: w.weekStart, hit: p.filter((x) => x.hit).length, total: p.length });
    }
    return out;
  }

  /** The member's goals as lines for the coach's facts; empty when there are none. */
  async facts(pact: Pact, member: Member): Promise<string[]> {
    const today = this.today(member);
    const { week } = await this.thisWeek(pact, member, today);
    if (!week?.goals.length) {
      const resolutions = await this.resolutionFacts(pact, member, today);
      return resolutions.length ? ['', ...resolutions] : [];
    }
    const progress = await this.progress(pact, member, week);
    return [
      '',
      `${member.name}'s own goals this week (private to them; never share with other members):`,
      ...progress.map((p) => `- ${p.goal.title} (${p.goal.kind}): ${p.label}${p.hit ? ', hit' : ''}`),
      `Planned today: ${todayItems(week, today).join(', ') || 'nothing'}.`,
      ...(await this.resolutionFacts(pact, member, today)),
    ];
  }

  private async resolutionFacts(pact: Pact, member: Member, today: string): Promise<string[]> {
    const year = Number(today.slice(0, 4));
    const { progress } = await this.yearProgress(pact, member, year, today);
    if (!progress.length) return [];
    return [`${member.name}'s resolutions for ${year} (private too): ${progress.map((p) => `${p.resolution.title} ${p.label} (${p.status})`).join('; ')}.`];
  }

  /** For the member's own Sunday summary: "4 of 6 hit; still open: Chess puzzles 8/10 puzzles". Undefined without goals. */
  async summaryLine(pact: Pact, member: Member, weekStart: string): Promise<string | undefined> {
    const week = await this.store.getGoalWeek(goalWeekId(pact.id, member.id, weekStart));
    if (!week?.goals.length) return undefined;
    const p = await this.progress(pact, member, week);
    const hit = p.filter((x) => x.hit).length;
    const open = p.filter((x) => !x.hit && x.goal.kind !== 'workout');
    const rest = open.length > 4 ? `, and ${open.length - 4} more` : '';
    return `${hit} of ${p.length} hit${open.length ? `; still open: ${open.slice(0, 4).map((x) => `${x.goal.title} ${x.label}`).join(', ')}${rest}` : ' 🎉'}`;
  }

  /**
   * For the Sunday summaries: what next week starts with. Next week's own goals when already planned; otherwise
   * a preview of what this week will carry over on Monday (carryOver, the same rule thisWeek applies), saving
   * nothing. "6 habits and targets, plus 2 open to-dos: Scan passports, Book dentist". Undefined when nothing.
   */
  async nextWeekLine(pact: Pact, member: Member, weekStart: string): Promise<string | undefined> {
    const nextStart = addDays(weekStart, 7);
    const next = await this.store.getGoalWeek(goalWeekId(pact.id, member.id, nextStart));
    if (next?.goals.length) return goalsPreview(next.goals);
    if (next?.carriedFrom) return undefined; // carried over once and then cleared on purpose
    const week = await this.store.getGoalWeek(goalWeekId(pact.id, member.id, weekStart));
    if (!week?.goals.length) return undefined;
    const { goals } = carryOver(await this.progress(pact, member, week), week.days, nextStart, nextStart);
    return goals.length ? goalsPreview(goals) : undefined;
  }

  // ---- the goals page ------------------------------------------------------------------------------------

  /** Everything the goals page shows for one week (this week when not given): goals, plan, log, progress. */
  async view(pact: Pact, member: Member, weekStart?: string): Promise<GoalsView> {
    const today = this.today(member);
    const thisWeek = mondayOf(today);
    const nextWeek = addDays(thisWeek, 7);
    const ws = weekStart ? mondayOf(weekStart) : thisWeek;
    const week = ws > nextWeek ? undefined : ws === thisWeek ? (await this.thisWeek(pact, member, today)).week : await this.store.getGoalWeek(goalWeekId(pact.id, member.id, ws));
    const progress = await this.progress(pact, member, week);
    const stored = await this.store.listGoalWeeks(pact.id, member.id, 13);
    const weeks = await this.tally(pact, member, stored.filter((w) => w.goals.length && w.weekStart < thisWeek));
    const editable = ws === thisWeek || ws === nextWeek;
    return {
      name: member.name,
      today,
      thisWeek,
      nextWeek,
      weekStart: ws,
      dates: weekDates(ws),
      editable,
      hasWorkouts: !isPlannerPact(pact),
      ...(editable ? { editableFrom: ws === thisWeek ? today : ws } : {}),
      goals: week?.goals ?? [],
      days: week?.days ?? {},
      log: week?.log ?? [],
      ...(week ? { version: week.version } : {}),
      progress: progress.map((p) => ({ goalId: p.goal.id, label: p.label, ratio: p.ratio, hit: p.hit })),
      weeks,
      years: await this.yearViews(pact, member, today),
      linkYear: weekYear(ws),
    };
  }

  private async yearViews(pact: Pact, member: Member, today: string): Promise<YearView[]> {
    const thisYear = Number(today.slice(0, 4));
    const years = resolutionYear(today) > thisYear ? [thisYear, thisYear + 1] : [thisYear];
    return Promise.all(
      years.map(async (year) => {
        const { doc, progress } = await this.yearProgress(pact, member, year, today);
        return {
          year,
          resolutions: doc?.resolutions ?? [],
          progress: progress.map((p) => ({ resolutionId: p.resolution.id, label: p.label, ratio: p.ratio, hit: p.hit, status: p.status })),
          ...(doc ? { version: doc.version } : {}),
        };
      }),
    );
  }

  /**
   * Save a year's resolutions from the goals page, with the version it was loaded at. Only this year, and next
   * year from December 15. Things logged straight to a resolution that was removed go with it.
   */
  async saveYearFromPage(pact: Pact, member: Member, year: number, body: unknown, version: string | undefined): Promise<PageSave> {
    const today = this.today(member);
    const thisYear = Number(today.slice(0, 4));
    if (year !== thisYear && year !== resolutionYear(today)) return { status: 'readonly' };
    const parsed = yearInput.safeParse(body);
    if (!parsed.success) return { status: 'invalid', error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
    const resolutions = tidyResolutions(parsed.data.resolutions);
    const sent = parsed.data.resolutions.map((r) => r.id).filter(Boolean);
    if (resolutions.length !== parsed.data.resolutions.length || new Set(sent).size !== sent.length || sent.some((id) => !resolutions.some((r) => r.id === id))) {
      return { status: 'invalid', error: 'Each resolution needs a title and a short id of its own (letters, digits and dashes).' };
    }
    const id = goalYearId(pact.id, member.id, year);
    const cur = await this.store.getGoalYear(id);
    if (cur?.version !== version) return { status: 'conflict' };
    const at = this.now().toISOString();
    const ids = new Set(resolutions.map((r) => r.id));
    const next: GoalYear = {
      id, type: 'year', pactId: pact.id, memberId: member.id, year, resolutions,
      log: (cur?.log ?? []).filter((l) => ids.has(l.resolutionId)),
      createdAt: cur?.createdAt ?? at, updatedAt: at,
    };
    if ((await this.store.saveGoalYear(next, cur?.version)) !== 'ok') return { status: 'conflict' };
    // A resolutions conversation for this year would overwrite what was just saved on "ok".
    if ((await this.store.getContact(member.phone))?.planning?.year === year) await this.store.savePlanning(member.phone, undefined);
    this.logger.info({ pact: pact.id, member: member.id, year, resolutions: resolutions.length }, 'resolutions saved from the page');
    return { status: 'ok', view: await this.view(pact, member) };
  }

  /**
   * Save a week from the goals page: the whole week as the page has it, with the version it was loaded at.
   * Only this week and next week change; days before today keep their plan, and things are logged only on
   * days so far (workout goals come from check-ins, never from here).
   */
  async saveFromPage(pact: Pact, member: Member, weekStart: string, body: unknown, version: string | undefined): Promise<PageSave> {
    const today = this.today(member);
    const thisWeek = mondayOf(today);
    if (weekStart !== thisWeek && weekStart !== addDays(thisWeek, 7)) return { status: 'readonly' };
    const parsed = pageInput.safeParse(body);
    if (!parsed.success) return { status: 'invalid', error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
    const input = parsed.data;
    const goals = await this.linkable(pact, member, weekYear(weekStart), tidyGoals(input.goals));
    const sent = input.goals.map((g) => g.id).filter(Boolean);
    if (goals.length !== input.goals.length || new Set(sent).size !== sent.length || sent.some((id) => !goals.some((g) => g.id === id))) {
      return { status: 'invalid', error: 'Each goal needs a title and a short id of its own (letters, digits and dashes).' };
    }
    if (isPlannerPact(pact) && goals.some((g) => g.kind === 'workout')) {
      return { status: 'invalid', error: 'A workout goal counts check-ins from a workout pact, and you aren\'t in one. Use a "days" goal instead.' };
    }

    const id = goalWeekId(pact.id, member.id, weekStart);
    const cur = await this.store.getGoalWeek(id);
    if (cur?.version !== version) return { status: 'conflict' };
    const from = weekStart === thisWeek ? today : weekStart;
    const days = tidyDays({ ...keepBefore(cur?.days ?? {}, from), ...pickFrom(input.days, from) }, goals, weekStart);
    const kinds = new Map(goals.map((g) => [g.id, g.kind] as const));
    const dates = new Set(weekDates(weekStart).filter((d) => d <= today));
    const at = this.now().toISOString();
    const log: GoalLog[] = input.log
      .filter((l) => kinds.has(l.goalId) && kinds.get(l.goalId) !== 'workout' && dates.has(l.date))
      .map((l) => ({
        goalId: l.goalId,
        date: l.date,
        amount: Math.round(l.amount * 10) / 10,
        ...(l.note?.trim() ? { note: l.note.trim().slice(0, 300) } : {}),
        at: l.at ?? at,
        messageId: l.messageId ?? `page:${randomUUID()}`,
      }));
    const next: GoalWeek = {
      id, pactId: pact.id, memberId: member.id, weekStart, goals, days, log,
      ...(cur?.carriedFrom ? { carriedFrom: cur.carriedFrom } : {}),
      createdAt: cur?.createdAt ?? at, updatedAt: at,
    };
    if ((await this.store.saveGoalWeek(next, cur?.version)) !== 'ok') return { status: 'conflict' };
    // A plan being talked through in the chat for this week would overwrite what was just saved on "ok".
    const planning = (await this.store.getContact(member.phone))?.planning;
    if (planning?.weekStart === weekStart && !planning.year) await this.store.savePlanning(member.phone, undefined);
    this.logger.info({ pact: pact.id, member: member.id, weekStart, goals: goals.length, logs: log.length }, 'goal week saved from the page');
    return { status: 'ok', view: await this.view(pact, member, weekStart) };
  }

  // ---- the morning focus ---------------------------------------------------------------------------------

  /**
   * Run by every tick: from each member's card time until noon, a short focus for the day to anyone with goals
   * this week. Plain text only, so it goes out only inside the 24-hour window; its outbox id is per member and day.
   */
  async sendFocus(): Promise<{ queued: number; outsideWindow: number }> {
    const result = { queued: 0, outsideWindow: 0 };
    for (const pact of await this.everyone()) {
      for (const member of pact.members) {
        try {
          const now = this.now();
          const today = localDate(now, member.timeZone);
          const time = localTime(now, member.timeZone);
          if (time < member.morningCard || time >= FOCUS_UNTIL) continue;
          const id = `focus:${pact.id}:${member.id}:${today}`;
          if (await this.store.getWork('outbox', id)) continue;
          const { week, carried } = await this.thisWeek(pact, member, today);
          if (!week?.goals.length) continue;
          const progress = await this.progress(pact, member, week);
          const tracked = progress.filter((p) => !p.hit && p.goal.kind !== 'feel' && p.goal.kind !== 'workout');
          // Template `goals_focus` (README 1.2): {{1}} the name, {{2}} today's items, {{3}} what's open this week; button: the goals page.
          const how = await this.deliver(id, pact, member, today, carried ? `${carried}\n\n${focusText(week, today, progress)}${this.linkLine(pact, member, 'See or change them')}` : focusText(week, today, progress), this.messaging.templates?.focus, [
            param(member.name, 40, 'there'),
            param(todayItems(week, today).join('  ▸ '), 300, 'nothing planned, a good day to catch up'),
            param(tracked.map((p) => `${p.goal.title} ${p.label}`).join('  ▸ '), 300, 'every goal is on track'),
          ]);
          if (how === 'outside') {
            result.outsideWindow++;
            continue;
          }
          result.queued++;
          this.logger.info({ pact: pact.id, member: member.id, date: today, how }, 'goal focus queued');
        } catch (err) {
          this.logger.error({ err, pact: pact.id, member: member.id }, 'goal focus failed; the next tick retries');
        }
      }
    }
    return result;
  }

  /**
   * Run by every tick: from CHECKIN_TIME until CHECKIN_UNTIL (member's time), what's still open today: planned
   * items not logged, daily and feel goals not answered, tasks due today. Nothing open: nothing sent. The reply
   * is logged like any other message. Its outbox id is per member and day.
   */
  async sendCheckIn(): Promise<{ queued: number; outsideWindow: number }> {
    const result = { queued: 0, outsideWindow: 0 };
    for (const pact of await this.everyone()) {
      for (const member of pact.members) {
        try {
          const now = this.now();
          const today = localDate(now, member.timeZone);
          const time = localTime(now, member.timeZone);
          if (time < CHECKIN_TIME || time >= CHECKIN_UNTIL) continue;
          const id = `goalcheckin:${pact.id}:${member.id}:${today}`;
          if (await this.store.getWork('outbox', id)) continue;
          const { week } = await this.thisWeek(pact, member, today);
          if (!week?.goals.length) continue;
          const open = openToday(week, today);
          if (!open.length) continue;
          // Template `goals_checkin` (README 1.2): {{1}} the name, {{2}} what's still open today; button: the goals page.
          const how = await this.deliver(id, pact, member, today, checkInText(open), this.messaging.templates?.checkIn, [
            param(member.name, 40, 'there'),
            param(open.join('  ▸ '), 400, 'a few things'),
          ]);
          if (how === 'outside') {
            result.outsideWindow++;
            continue;
          }
          result.queued++;
          this.logger.info({ pact: pact.id, member: member.id, date: today, open: open.length, how }, 'goal check-in queued');
        } catch (err) {
          this.logger.error({ err, pact: pact.id, member: member.id }, 'goal check-in failed; the next tick retries');
        }
      }
    }
    return result;
  }

  /**
   * Run by every tick: on Sunday from PLANNER_SUMMARY_TIME (their time), how the week went, for people on the
   * planner only. Pact members get the same line in the pact's weekly summary (src/routine). Once per person and week.
   */
  async sendSummary(): Promise<{ queued: number; outsideWindow: number }> {
    const result = { queued: 0, outsideWindow: 0 };
    const pact = await this.messaging.plannerPact?.();
    for (const member of pact?.members ?? []) {
      try {
        const now = this.now();
        const today = localDate(now, member.timeZone);
        const time = localTime(now, member.timeZone);
        if (addDays(mondayOf(today), 6) !== today || time < PLANNER_SUMMARY_TIME || time >= CHECKIN_UNTIL) continue;
        const weekStart = mondayOf(today);
        const id = `goalsummary:${pact!.id}:${member.id}:${weekStart}`;
        if (await this.store.getWork('outbox', id)) continue;
        const line = await this.summaryLine(pact!, member, weekStart);
        const next = await this.nextWeekLine(pact!, member, weekStart);
        const text = line
          ? `📊 *Your week*\n\n🎯 Goals: ${line}${next ? `\n\n↪️ *Next week:* ${next}` : ''}\n\nYour goals carry over to next week, with the to-dos still open. Send *plan my week* to change them.`
          : `📊 *Your week*\n\nNo goals this week.${next ? `\n\n↪️ *Next week:* ${next}` : ''} Send *plan my week* to set next week's: habits, to-dos, time to put in.`;
        // Template `goals_summary` (README 1.2): {{1}} the name, {{2}} the week ("December 14"), {{3}} how it went,
        // {{4}} what next week starts with; button: the goals page.
        const how = await this.deliver(id, pact!, member, today, text, this.messaging.templates?.summary, [
          param(member.name, 40, 'there'),
          param(longDate(weekStart), 30, 'this week'),
          param(line ?? 'no goals set this week', 450, 'no goals set this week'),
          param(next ?? 'nothing yet', 350, 'nothing yet'),
        ]);
        if (how === 'outside') {
          result.outsideWindow++;
          continue;
        }
        result.queued++;
        this.logger.info({ pact: pact!.id, member: member.id, week: weekStart, how }, 'goal summary queued');
      } catch (err) {
        this.logger.error({ err, member: member.id }, 'goal summary failed; the next tick retries');
      }
    }
    return result;
  }

  /**
   * Run by every tick: on the 1st of each month, from the member's card time until noon, how their resolutions
   * went last month and where they stand for the year (on January 1, the whole year). Plain text, so only inside
   * the 24-hour window. Once per member and month.
   */
  async sendYearReview(): Promise<{ queued: number; outsideWindow: number }> {
    const result = { queued: 0, outsideWindow: 0 };
    for (const pact of await this.everyone()) {
      for (const member of pact.members) {
        try {
          const now = this.now();
          const today = localDate(now, member.timeZone);
          const time = localTime(now, member.timeZone);
          if (today.slice(8) !== '01' || time < member.morningCard || time >= FOCUS_UNTIL) continue;
          const lastDay = addDays(today, -1);
          const month = lastDay.slice(0, 7);
          const year = Number(lastDay.slice(0, 4));
          const id = `yearreview:${pact.id}:${member.id}:${month}`;
          if (await this.store.getWork('outbox', id)) continue;
          const { progress, sources } = await this.yearProgress(pact, member, year, lastDay);
          if (!progress.length) continue;
          const rows = progress.map((p) => ({ p, month: resolutionDone(p.resolution, sources!, `${month}-01`, lastDay) }));
          const how = await this.deliver(id, pact, member, today, yearReviewText(month, rows), undefined, []);
          if (how === 'outside') {
            result.outsideWindow++;
            continue;
          }
          result.queued++;
          this.logger.info({ pact: pact.id, member: member.id, month, how }, 'year review queued');
        } catch (err) {
          this.logger.error({ err, pact: pact.id, member: member.id }, 'year review failed; the next tick retries');
        }
      }
    }
    return result;
  }

  /** For help: "This week: 2 of 5 goals finished", or that there are none yet. */
  async weekLine(pact: Pact, member: Member): Promise<string> {
    const { week } = await this.thisWeek(pact, member);
    if (!week?.goals.length) return 'No goals for this week yet';
    const p = await this.progress(pact, member, week);
    return `This week: ${p.filter((x) => x.hit).length} of ${p.length} goals finished`;
  }

  /** Every pact, and the planner's pseudo pact when anyone is on it: for the morning focus and evening check-in. */
  private async everyone(): Promise<Pact[]> {
    const planner = await this.messaging.plannerPact?.();
    return [...(await this.store.listPacts()), ...(planner ? [planner] : [])];
  }

  /**
   * Text inside the 24-hour window. Outside it, the template when there is one (with the goals page as its
   * button), else nothing ('outside').
   */
  private async deliver(id: string, pact: Pact, member: Member, today: string, text: string, template: string | undefined, params: string[]) {
    if (!template && !(await this.notifier.inWindow(member))) return 'outside' as const;
    const token = this.messaging.link?.token(pact, member, today);
    const notice: TemplateNotice = { name: template ?? '', params, ...(token ? { link: token } : {}) };
    return this.notifier.send(id, member, text + this.linkLine(pact, member), notice);
  }

  /** "\n\n✏️ Your goals: <link>", or nothing when links aren't set up. */
  private linkLine(pact: Pact, member: Member, label = 'See or change them') {
    const link = this.messaging.link;
    if (!link) return '';
    return `\n\n✏️ ${label}: ${link.base}/g/${link.token(pact, member, this.today(member))}`;
  }

  // ---- helpers -------------------------------------------------------------------------------------------

  private today(member: Member) {
    return localDate(this.now(), member.timeZone);
  }

  private nowText(member: Member) {
    const today = this.today(member);
    return `${weekday(today)} ${today}, ${localTime(this.now(), member.timeZone)}`;
  }

  private async workoutDays(pact: Pact, member: Member, weekStart: string) {
    if (!pact.startsOn) return '';
    const mine = (await this.store.listCheckIns(pact.id, weekStart)).filter((c) => c.memberId === member.id);
    return weekDates(weekStart)
      .map((d) => `- ${weekday(d)} ${d}: ${d < pact.startsOn! ? 'no workout' : isRequired(pact, d, mine) ? `${pact.week[dayKey(d)].slot} day (${pact.training.minutes} min)` : 'optional workout'}`)
      .join('\n');
  }

  private async lastWeek(pact: Pact, member: Member, weekStart: string) {
    const last = await this.store.getGoalWeek(goalWeekId(pact.id, member.id, addDays(weekStart, -7)));
    if (!last?.goals.length) return '';
    const p = await this.progress(pact, member, last);
    return p.map((x) => `- ${x.goal.title} (${x.goal.kind}, target ${x.goal.target}${x.goal.unit ? ` ${x.goal.unit}` : ''}): ${x.label}, ${x.hit ? 'hit' : 'not hit'}`).join('\n');
  }
}

export interface GoalsView {
  name: string;
  today: string;
  thisWeek: string;
  nextWeek: string;
  weekStart: string;
  /** The 7 dates of the week. */
  dates: string[];
  /** This week and next week can change; earlier weeks are only shown. */
  editable: boolean;
  /** When editable: the first date whose plan can change (today this week, Monday next week). */
  editableFrom?: string;
  goals: Goal[];
  days: Record<string, PlanItem[]>;
  log: GoalLog[];
  /** Unset when the week isn't stored yet. Sent back with a save. */
  version?: string;
  progress: { goalId: string; label: string; ratio: number; hit: boolean }[];
  /** False for someone on the planner only: no pact, so no workout goal. */
  hasWorkouts: boolean;
  /** Earlier weeks with goals, newest first. */
  weeks: { weekStart: string; hit: number; total: number }[];
  /** Resolution years the page shows and can change: this year, and next year from December 15. */
  years: YearView[];
  /** The year this week's goals count toward (its Sunday's): the "Counts toward" picker lists its resolutions. */
  linkYear: number;
}

export interface YearView {
  year: number;
  resolutions: Resolution[];
  progress: { resolutionId: string; label: string; ratio: number; hit: boolean; status: ResolutionProgress['status'] }[];
  /** Unset when the year isn't stored yet. Sent back with a save. */
  version?: string;
}

export type PageSave = { status: 'ok'; view: GoalsView } | { status: 'conflict' } | { status: 'readonly' } | { status: 'invalid'; error: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const pageInput = z.object({
  goals: z.array(goalInput).max(20),
  days: z.record(
    z.string().regex(DATE),
    z.array(z.object({ goalId: z.string().max(40), amount: z.number().finite().min(0).max(10_000).optional(), note: z.string().max(60).optional() })).max(12),
  ),
  log: z
    .array(
      z.object({
        goalId: z.string().max(40),
        date: z.string().regex(DATE),
        amount: z.number().finite().min(0).max(10_000),
        // Notes logged from the chat have no set length: never refuse a save over one.
        note: z.string().max(2000).optional(),
        at: z.string().max(40).optional(),
        messageId: z.string().max(200).optional(),
      }),
    )
    .max(500),
});

export interface GoalRecord {
  weekStart: string;
  progress: GoalProgress[];
  /** Earlier weeks, newest first: how many goals were hit of how many. */
  past: { weekStart: string; hit: number; total: number }[];
}

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const dayKey = (date: string) => DAY_KEYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
const longDate = (date: string) => new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

/** "6 habits and targets, plus 2 open to-dos: Scan passports, Book dentist" (at most 3 to-do titles). */
export function goalsPreview(goals: readonly Goal[]): string {
  const tasks = goals.filter((g) => g.kind === 'task');
  const habits = goals.length - tasks.length;
  const titles = tasks.slice(0, 3).map((g) => g.title).join(', ') + (tasks.length > 3 ? `, and ${tasks.length - 3} more` : '');
  const todo = tasks.length ? `${tasks.length} open to-do${tasks.length === 1 ? '' : 's'}: ${titles}` : '';
  const hab = habits ? `${habits} habit${habits === 1 ? '' : 's'} and target${habits === 1 ? '' : 's'}` : '';
  return hab && todo ? `${hab}, plus ${todo}` : hab || todo;
}

const shortDate = (date: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T00:00:00Z`));

/** The pact's required workout days in a week for this member, from the start date on. */
export function requiredDates(pact: Pact, weekStart: string, mine: CheckIn[]): string[] {
  if (!pact.startsOn) return [];
  return weekDates(weekStart).filter((d) => d >= pact.startsOn! && isRequired(pact, d, mine));
}

/**
 * A change from the chat, from `today` on: removes, then adds (an add for a goal already on that date replaces it).
 * Days before today never change. Items of goals no longer in the list are dropped.
 */
export function applyEdits(days: Record<string, PlanItem[]>, change: NonNullable<IntakeResult['change']>, today: string, weekStart: string) {
  const next: Record<string, PlanItem[]> = Object.fromEntries(Object.entries(days).map(([d, items]) => [d, [...items]]));
  for (const r of change.remove) {
    if (r.date >= today && next[r.date]) next[r.date] = next[r.date]!.filter((i) => i.goalId !== r.goalId);
  }
  for (const { date, ...item } of change.add) {
    if (date < today) continue;
    next[date] = [...(next[date] ?? []).filter((i) => i.goalId !== item.goalId), item];
  }
  return tidyDays(next, change.goals, weekStart);
}

const keepBefore = (days: Record<string, PlanItem[]>, date: string) => Object.fromEntries(Object.entries(days).filter(([d]) => d < date));
const pickFrom = (days: Record<string, PlanItem[]>, date: string) => Object.fromEntries(Object.entries(days).filter(([d]) => d >= date));

function todayItems(week: GoalWeek, today: string): string[] {
  const byId = new Map(week.goals.map((g) => [g.id, g] as [string, Goal]));
  return (week.days[today] ?? []).flatMap((i) => (byId.has(i.goalId) ? [itemText(byId.get(i.goalId)!, i)] : []));
}

function planText(week: GoalWeek | undefined, today: string): string {
  if (!week) return 'Nothing planned.';
  const byId = new Map(week.goals.map((g) => [g.id, g] as [string, Goal]));
  const lines = Object.entries(week.days)
    .filter(([d]) => d >= today)
    .sort()
    .map(([d, items]) => `- ${weekday(d)} ${d}: ${items.flatMap((i) => (byId.has(i.goalId) ? [itemText(byId.get(i.goalId)!, i)] : [])).join(', ')}`);
  return lines.join('\n') || 'Nothing planned.';
}

/** The morning focus: today's items, then where the week stands on what isn't hit yet. */
export function focusText(week: GoalWeek, today: string, progress: GoalProgress[]): string {
  const lines = ['🎯 *Today\'s focus*'];
  const todays = todayItems(week, today);
  lines.push(...(todays.length ? todays.map((t) => `- ${t}`) : ['- Nothing planned today: a good day to catch up.']));
  const tracked = progress.filter((p) => !p.hit && p.goal.kind !== 'feel' && p.goal.kind !== 'workout');
  if (tracked.length) lines.push('', `This week: ${tracked.map((p) => `${p.goal.title} ${p.label}`).join(' · ')}`);
  const feel = week.goals.filter((g) => g.kind === 'feel' || g.kind === 'daily');
  if (feel.length) lines.push(`Tonight, tell me: ${feel.map((g) => g.title.toLowerCase()).join(', ')}.`);
  lines.push('', 'Text me what you get done, like "did 2 puzzles".');
  return lines.join('\n');
}

/**
 * What's still open today, for the evening check-in: planned items with nothing logged today (a task: never done),
 * daily and feel goals not answered today, and tasks due today. Workouts have their own reminder.
 */
export function openToday(week: GoalWeek, today: string): string[] {
  const byId = new Map(week.goals.map((g) => [g.id, g] as [string, Goal]));
  const loggedToday = new Set(week.log.filter((l) => l.date === today).map((l) => l.goalId));
  const done = new Set(week.log.filter((l) => l.amount > 0).map((l) => l.goalId));
  const isOpen = (g: Goal) => (g.kind === 'task' ? !done.has(g.id) : !loggedToday.has(g.id));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of week.days[today] ?? []) {
    const g = byId.get(item.goalId);
    if (!g || g.kind === 'workout' || seen.has(g.id) || !isOpen(g)) continue;
    seen.add(g.id);
    out.push(itemText(g, item));
  }
  for (const g of week.goals) {
    if (seen.has(g.id) || !isOpen(g)) continue;
    if (g.kind === 'daily') out.push(`${g.title} (yes or no?)`);
    else if (g.kind === 'feel') out.push(`${g.title} (1–5?)`);
    else if (g.kind === 'task' && g.due === today) out.push(`${g.title} (due today)`);
  }
  return out;
}

/**
 * The status under a log or change reply: what's done today (with amounts), what's still open today (as the
 * evening check-in lists it), today's counts of both, and how many goals have reached their whole week's target. Workouts are left to the card.
 */
export function statusText(week: GoalWeek, today: string, progress: GoalProgress[]): string {
  const byId = new Map(week.goals.map((g) => [g.id, g] as [string, Goal]));
  const sums = new Map<string, number[]>();
  for (const l of week.log) if (l.date === today && byId.has(l.goalId)) sums.set(l.goalId, [...(sums.get(l.goalId) ?? []), l.amount]);
  const done = [...sums].flatMap(([id, amounts]) => {
    const g = byId.get(id)!;
    const total = amounts.reduce((a, b) => a + b, 0);
    if (g.kind === 'workout' || (g.kind !== 'feel' && total <= 0)) return [];
    if (g.kind === 'time') return [`${g.title} ${hours(total)}`];
    if (g.kind === 'count') return [`${g.title} ${fmtNum(total)}${g.unit ? ` ${g.unit}` : ''}`];
    if (g.kind === 'feel') return [`${g.title} ${fmtNum(amounts.at(-1)!)}/5`];
    return [g.title];
  });
  const left = openToday(week, today);
  const hit = progress.filter((p) => p.hit).length;
  return [
    `✅ Done today: ${done.join(' · ') || 'nothing yet'}`,
    `⏳ Left today: ${left.join(' · ') || 'nothing, you\'re clear 🎉'}`,
    // Counts for today next to the week's, so a log always moves a number: a weekly goal only counts as
    // finished once its whole week's target is reached (7 of 7 nights), which one log rarely does.
    `📅 Today: ${done.length} done, ${left.length} left`,
    `🎯 This week: ${hit} of ${progress.length} goals finished`,
  ].join('\n');
}

/** The reply when adds didn't make it onto the plan, in place of the model's own (which said they did). */
/** Goals with resolutionId kept only when it's one of `ids`. */
export function keepLinks(goals: Goal[], ids: Set<string>): Goal[] {
  return goals.map(({ resolutionId, ...g }) => (resolutionId && ids.has(resolutionId) ? { ...g, resolutionId } : g));
}

const statusIcon = (p: ResolutionProgress) => (p.hit ? '✅' : p.status === 'behind' ? '⚠️' : '▫️');

const monthName = (month: string) => new Date(`${month}-01T12:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });

/** A month's amount for a resolution, in its own terms. */
function monthAmount(r: Resolution, n: number): string {
  switch (r.kind) {
    case 'count':
      return `${fmtNum(n)}${r.unit ? ` ${r.unit}` : ''}`;
    case 'time':
      return hours(n);
    case 'days':
      return `${n} ${n === 1 ? 'day' : 'days'}`;
    case 'milestone':
      return n ? 'done' : 'not yet';
    case 'weeks':
      return `${n} ${n === 1 ? 'week' : 'weeks'}`;
  }
}

/**
 * The monthly review: per resolution, last month's amount and the year so far against pace, then the one most
 * behind. For December, the year in review instead, and an invitation to set next year's.
 */
export function yearReviewText(month: string, rows: { p: ResolutionProgress; month: number }[]): string {
  const year = Number(month.slice(0, 4));
  if (month.endsWith('-12')) {
    const hit = rows.filter((r) => r.p.hit).length;
    return [
      `🎆 *Your ${year} in review*`,
      ...rows.map(({ p }) => `${p.hit ? '✅' : '▫️'} ${p.resolution.title}: ${p.label}`),
      '',
      `${hit} of ${rows.length} resolutions done. Send *my resolutions* to set ${year + 1}'s.`,
    ].join('\n');
  }
  const name = monthName(month);
  const lines = [`📆 *${name} in review*`, ...rows.map(({ p, month: n }) => `${statusIcon(p)} ${p.resolution.title}: ${monthAmount(p.resolution, n)} in ${name.slice(0, 3)} · ${p.label} this year${p.hit ? '' : ` (${p.status})`}`)];
  const behind = rows.filter((r) => r.p.status === 'behind').sort((a, b) => a.p.ratio - b.p.ratio)[0];
  lines.push('', behind ? `Furthest behind: ${behind.p.resolution.title}. Send *plan my week* to put time toward it.` : 'Everything is on pace. Keep going!');
  return lines.join('\n');
}

const yearInput = z.object({ resolutions: z.array(resolutionInput).max(MAX_RESOLUTIONS) });

/** The note when last week's goals were carried into a new week. */
export function carriedText(habits: number, tasks: number): string {
  const what = [
    habits ? `your ${habits} habit${habits === 1 ? '' : 's'} and target${habits === 1 ? '' : 's'}` : '',
    tasks ? `the ${tasks} to-do${tasks === 1 ? '' : 's'} you didn't finish` : '',
  ].filter(Boolean).join(', plus ');
  return `↪️ New week: I carried over ${what} from last week. Change anything, or send *plan my week* to plan it fresh with me.`;
}

export function missedText(missed: { goalId: string; date: string }[], saved: GoalWeek): string {
  const titles = [...new Set(missed.map((a) => saved.goals.find((g) => g.id === a.goalId)?.title ?? a.goalId.replace(/-/g, ' ')))];
  const why = saved.goals.length >= MAX_GOALS
    ? `You have ${MAX_GOALS} goals this week, the most I keep: drop one ("drop …"), then add it again.`
    : 'Send it again in a few words, like "add task: scan passports today".';
  return `⚠️ Sorry, I couldn't save that to your plan: ${titles.join(', ')}. ${why}`;
}

export function checkInText(open: string[]): string {
  return [
    '🌙 *Evening check-in*',
    '',
    'Still open today:',
    ...open.map((o) => `- ${o}`),
    '',
    'Reply with how it went, like "did 2 puzzles, slept well, calm 4". Skip anything you didn\'t get to.',
  ].join('\n');
}
