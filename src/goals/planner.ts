import type OpenAI from 'openai';
import { zodTextFormat } from 'openai/helpers/zod';
import { z } from 'zod';
import type { ChatTurn } from '../store/types';
import { metered, noMeter, type UsageMeter } from '../usage/meter';
import type { UsageOwner } from '../usage/model';
import { GOAL_KINDS, goalSlug, RESOLUTION_KINDS, tidyDays, tidyGoals, tidyResolutions, weekDates, type Goal, type PlanItem, type Resolution } from './model';

/** The AI side of goals: planning a week in a short conversation, and reading what a member texts in. */
export interface GoalPlanner {
  readonly configured: boolean;
  plan(input: PlanInput): Promise<PlanResult>;
  intake(input: IntakeInput): Promise<IntakeResult>;
  /** Setting a year's resolutions in a short conversation. */
  resolutions(input: ResolutionsInput): Promise<ResolutionsResult>;
}

export interface ResolutionsInput {
  name: string;
  now: string;
  /** The year being set. */
  year: number;
  /** The resolutions as they stand (a proposal being changed, or the year's when changing them). */
  current?: Resolution[];
  /** Last year's resolutions and how they went, one line each. Empty when there were none. */
  lastYear: string;
  /** This week's goals, one line each, for ideas. */
  goals: string;
  turns: ChatTurn[];
  owner?: UsageOwner;
}

export type ResolutionsResult = { status: 'ask'; questions: string } | { status: 'ready'; resolutions: Resolution[]; summary: string };

export interface PlanInput {
  name: string;
  /** "Sunday 2026-12-20, 18:05" */
  now: string;
  weekStart: string;
  /** Plan from this date (today mid-week, the Monday when planning ahead). Earlier days stay as they are. */
  from: string;
  /** The pact's workout days, one line each. */
  workouts: string;
  /** Last week's goals and how they went, for carrying over. Empty for the first week. */
  lastWeek: string;
  /** The year's resolutions with ids, targets and progress, one line each; empty without any. */
  resolutions?: string;
  /** The goals and days as they stand (a proposal being changed, or this week's when re-planning). */
  current?: { goals: Goal[]; days: Record<string, PlanItem[]> };
  turns: ChatTurn[];
  /** Who the call's tokens are charged to (src/usage). */
  owner?: UsageOwner;
}

export type PlanResult =
  | { status: 'ask'; questions: string }
  | { status: 'ready'; goals: Goal[]; days: Record<string, PlanItem[]>; summary: string };

export interface IntakeInput {
  name: string;
  now: string;
  today: string;
  weekStart: string;
  /** The goals with ids, kinds, targets and progress so far, one line each. */
  goals: string;
  /** What's planned from today on, by date. */
  plan: string;
  /** The goals as data, so a change can return a full new list. */
  current: { goals: Goal[]; days: Record<string, PlanItem[]> };
  /** The year's resolutions with ids and progress, one line each; empty without any. */
  resolutions?: string;
  message: string;
  history: ChatTurn[];
  /** Who the call's tokens are charged to (src/usage). */
  owner?: UsageOwner;
}

export interface IntakeResult {
  /** False: the message isn't about goals; the coach answers it instead. */
  handled: boolean;
  logs: { goalId: string; date: string; amount: number; note?: string }[];
  /**
   * A change: the full goal list after it, and the plan edits as steps (a move is a remove and an add). The app
   * applies them to the days from today on; everything else stays as planned.
   */
  change?: { goals: Goal[]; add: ({ date: string } & PlanItem)[]; remove: { date: string; goalId: string }[] };
  reply: string;
}

export const unconfiguredGoalPlanner: GoalPlanner = {
  configured: false,
  async plan() {
    throw new Error('no model set up');
  },
  async intake() {
    throw new Error('no model set up');
  },
  async resolutions() {
    throw new Error('no model set up');
  },
};

// Structured output: every field is required, so "none" is an empty string or list.
const goalOut = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(GOAL_KINDS),
  target: z.number(),
  unit: z.string(),
  due: z.string(),
  resolution: z.string(),
});
const resolutionsOut = z.object({
  status: z.enum(['ask', 'ready']),
  questions: z.string(),
  resolutions: z.array(z.object({ id: z.string(), title: z.string(), kind: z.enum(RESOLUTION_KINDS), target: z.number(), unit: z.string(), due: z.string() })),
  summary: z.string(),
});
const dayOut = z.object({
  date: z.string(),
  items: z.array(z.object({ goalId: z.string(), amount: z.number(), note: z.string() })),
});
const planOut = z.object({
  status: z.enum(['ask', 'ready']),
  questions: z.string(),
  goals: z.array(goalOut),
  days: z.array(dayOut),
  summary: z.string(),
});
const intakeOut = z.object({
  handled: z.boolean(),
  logs: z.array(z.object({ goalId: z.string(), date: z.string(), amount: z.number(), note: z.string() })),
  changed: z.boolean(),
  goals: z.array(goalOut),
  add: z.array(z.object({ date: z.string(), goalId: z.string(), amount: z.number(), note: z.string() })),
  remove: z.array(z.object({ date: z.string(), goalId: z.string() })),
  reply: z.string(),
});

const KINDS = `Each goal has a kind:
- count: a number per week ("10 chess puzzles": target 10, unit "puzzles"; "1 chess lesson with my son": target 1, unit "lesson").
- time: minutes per week ("study 3 hours": target 180). Plan amounts in minutes.
- days: on some days of the week ("talk to parents every other day": target 4; "swimming Tue and Thu": target 2). Put it on those days.
- daily: every day, yes or no ("good sleep": target 7).
- task: done once ("finish the office project": target 1, due the date it should be done by).
- feel: rated 1–5 each evening ("keep calm, be cool": target 4, the average to reach).
- workout: the workout pact ("finish the workout every day"). The app counts it from the pact's check-ins; never plan amounts for it, and add at most one.
Ids are short kebab-case ("chess-puzzles") and stay the same when a goal is changed. unit is only for count; due only for task (YYYY-MM-DD); "" otherwise.
resolution: the id of the yearly resolution the goal counts toward, from the resolutions given ("read-24-books" for a weekly reading goal); "" when it serves none or none are given. Keep it when changing a goal.
A planned item's amount is in the goal's unit (0 when there's none, as for days, task and daily goals). Its note is only a time or a detail that isn't the amount ("5pm", "after 9pm", "draft the slides"); never repeat the amount in it; "" otherwise.`;

const PLAN = `You help one person plan their week of goals, habits and to-dos, in a phone chat. They text what they want to get done; you turn it into goals and spread them over the days.

${KINDS}

How to plan:
- Read the conversation. If you need facts to place things well, set status "ask" and put your questions in "questions": at most 4, numbered, short, only what you can't reasonably decide yourself (which days classes are on, when a task is due, mornings or evenings). Ask once; after they answer, plan with sensible defaults for anything still open.
- If last week's goals are given and they haven't said otherwise, carry them over (mention it), adjusting targets that were clearly too high or too low.
- If their resolutions for the year are given, make sure the week moves them forward: each resolution that weekly work can serve gets a goal linked to it (its "resolution"), sized to the pace the year needs, most of all those marked behind. Say in the summary which goals serve which resolution, briefly. Don't add goals for a resolution that's already done.
- When ready, set status "ready" and give every goal and the plan for each date from the start date to Sunday. Spread counts and time sensibly (not all on one day; lighter on busy days and on the workout's challenge day), put days goals on their days, put a task on the days before it's due, and leave daily and feel goals off the days (they're asked about every evening).
- If they ask to change a proposal, change only that and keep the rest.
- "summary" is the week for the phone: one line per day, like "Mon: 2 puzzles · study 1 h · call parents", then one short line of encouragement. Under 900 characters, plain text, no markdown headings.
- Plan only the dates from the start date on. Use the exact dates given.`;

const INTAKE = `You keep track of one person's weekly goals in a phone chat. They text what they did, ask to add, drop or move something, or say something else.

${KINDS}

What to do with their message:
- Logs: for each thing they did, a log with the goal's id, the date (today unless they say "yesterday" or a day), and the amount in the goal's unit: a count; minutes for time ("1.5h" = 90); 1 for a days, daily or task goal done (0 if they say they didn't); 1–5 for feel ("calm 4"). Never log the workout goal: they check in for workouts with the card's buttons.
- Changes: if they add a goal or task ("add: dentist Thu 3pm", "add task: send slides by Fri"), drop or move something, set "changed" true and give the full goal list after the change (a dropped goal left out). Then the plan edits as steps: "add" puts a goal on a date (with its amount and note; adding a goal that's already on that date replaces its amount and note), "remove" takes a goal off a date. Moving is a remove and an add. Everything you don't touch stays as planned; never re-list it. Otherwise "changed" false with empty goals, add and remove.
- A new goal's title is short, in their words, under 60 characters ("Scan kids' passports, self-attest ours"); put details in the plan item's note.
- Follow-ups about their goals are yours too: "I don't see it", "it's not there", "you didn't add it", "wrong day", "undo that". Read the earlier messages, check the goals and plan given here (they are the truth, newer than anything said before), and make the change again or fix it. Never tell them you can't change goals: you can.
- Resolutions (yearly, if given): logging a goal linked to one already counts toward it. If they did something for a resolution that no weekly goal covers ("finished Atomic Habits" for read-24-books, "ran the half marathon"), log it with goalId "res:" plus the resolution's id ("res:read-24-books"), amount in the resolution's unit (1 for a book, a milestone or a day; minutes for time). Never log the same thing to both a goal and its resolution.
- If something they did fits no goal and isn't clearly a new one, ask in "reply" which goal it is rather than guess, and don't log it.
- "handled" is false only when the message is about none of this (a question about the workouts, the pact or anything else); then leave logs empty and "reply" empty.
- The workout is not yours, even with a workout goal: "couldn't do the workout", "skipping today", "too tired to work out", "missed my workout" are handled false. So is "I couldn't do today" or "can't do it" when nothing in it or the last messages names one of their other goals.
- "reply" (when handled): when you logged or changed something, ONE short line saying what, with the week's standing for just those goals, like "Logged 25 min of Zscaler prep: 25/90 min this week." The app adds the rest below it (done today, left today, the week's tally), so never list other goals. When they only asked something ("what's left?"), answer it in a few short lines. Warm, brief, plain text, under 400 characters. Don't add totals yourself beyond what the goals list says plus what you just logged.`;

type ParseClient = { responses: Pick<OpenAI['responses'], 'parse'> };

const listGoals = (goals: Goal[]) =>
  goals.length ? goals.map((g) => `- ${g.id}: ${g.title} (${g.kind}, target ${g.target}${g.unit ? ` ${g.unit}` : ''}${g.due ? `, due ${g.due}` : ''}${g.resolutionId ? `, resolution ${g.resolutionId}` : ''})`).join('\n') : 'None.';
const listDays = (days: Record<string, PlanItem[]>, from: string) =>
  Object.entries(days)
    .filter(([d]) => d >= from)
    .sort()
    .map(([d, items]) => `- ${d}: ${items.map((i) => `${i.goalId}${i.amount ? ` ${i.amount}` : ''}${i.note ? ` (${i.note})` : ''}`).join(', ')}`)
    .join('\n') || 'Nothing planned.';

function daysFrom(out: z.infer<typeof dayOut>[]): Record<string, PlanItem[]> {
  const days: Record<string, PlanItem[]> = {};
  for (const d of out) {
    days[d.date] = [...(days[d.date] ?? []), ...d.items.map((i) => ({ goalId: goalSlug(i.goalId), ...(i.amount > 0 ? { amount: i.amount } : {}), ...(i.note ? { note: i.note } : {}) }))];
  }
  return days;
}
/**
 * The model's goals, tidied. Its ids and every id that points at a goal go through goalSlug, so they still match
 * once tidied; a long id or title is shortened, never a reason to drop the goal (a dropped goal took its plan
 * items with it, while the model's reply still said "Added").
 */
const goalsFrom = (out: z.infer<typeof goalOut>[]) =>
  tidyGoals(
    out.map((g) => ({
      id: goalSlug(g.id || g.title),
      title: g.title.trim().slice(0, 80),
      kind: g.kind,
      target: Math.min(10_000, Math.max(0, g.target)),
      ...(g.unit.trim() ? { unit: g.unit.trim().slice(0, 30) } : {}),
      ...(/^\d{4}-\d{2}-\d{2}$/.test(g.due) ? { due: g.due } : {}),
      ...(g.resolution?.trim() ? { resolutionId: goalSlug(g.resolution) } : {}),
    })),
  );

/** A log's goal id: a goal's (slugged), or "res:" and a resolution's for something logged straight to the year. */
const logTarget = (id: string) => (/^res:/i.test(id.trim()) ? `res:${goalSlug(id.trim().slice(4))}` : goalSlug(id));

const RESOLUTIONS = `You help one person set their New Year resolutions in a phone chat: what they want from the coming year, as a few targets the app can track week by week.

Each resolution has a kind:
- count: a number for the year ("read 24 books": target 24, unit "books").
- time: minutes for the year ("100 hours of guitar": target 6000).
- days: days in the year ("run on 150 days": target 150; "work out 200 days").
- milestone: done once ("run a half marathon", "get the AWS certification"): target 1, due the date if they give one.
- weeks: a habit kept week by week ("sleep well", "be more patient"): target the number of weeks to keep it (40 of 52 is a good year).
Ids are short kebab-case ("read-24-books") and stay the same when one is changed. unit only for count; due only for milestone (YYYY-MM-DD); "" otherwise.

How to help:
- Read the conversation. If you need facts to set good targets, set status "ask" with at most 3 short numbered questions (how much they read now, a date for the race). Ask once; then propose with sensible defaults.
- At most 7 resolutions. Make each measurable and realistic for a busy person; if they name something vague ("be healthier"), turn it into something trackable and say so.
- If last year's resolutions are given, suggest keeping what mattered, with targets adjusted to how it went.
- When ready, set status "ready" with every resolution. "summary" is for the phone: one line per resolution with its target and what it means per week ("Read 24 books: about 1 every 2 weeks"), then one short warm line. Under 900 characters, plain text.
- If they ask to change a proposal, change only that and keep the rest.`;

/** Azure OpenAI (Responses API, structured output); `model` is the deployment name, the planner's GPT-5.5. */
export class GptGoalPlanner implements GoalPlanner {
  readonly configured = true;

  constructor(
    private readonly client: ParseClient,
    readonly model: string,
    private readonly meter: UsageMeter = noMeter,
  ) {}

  async plan(input: PlanInput): Promise<PlanResult> {
    const dates = weekDates(input.weekStart).filter((d) => d >= input.from);
    const res = await metered(this.meter, { feature: 'goal-plan', model: this.model, owner: input.owner }, () => this.client.responses.parse({
      model: this.model,
      instructions: PLAN,
      input: [
        {
          role: 'user' as const,
          content: `Planning for ${input.name}. Now: ${input.now}.
Week: Monday ${input.weekStart} to Sunday ${dates[dates.length - 1]}. Plan these dates: ${dates.join(', ')}.

Their workout pact (already planned by the app; count it as part of each day's load):
${input.workouts || 'No workout days.'}

Last week's goals and how they went:
${input.lastWeek || 'None: this is their first week of goals.'}

Their resolutions for the year (link goals to these ids):
${input.resolutions || 'None.'}

${input.current ? `The goals as they stand now:\n${listGoals(input.current.goals)}\nPlanned:\n${listDays(input.current.days, input.from)}` : 'No goals set for this week yet.'}`,
        },
        ...input.turns.map((t) => ({ role: t.role, content: t.text })),
      ],
      reasoning: { effort: 'medium' },
      max_output_tokens: 12000,
      text: { format: zodTextFormat(planOut, 'goal_plan') },
    }));
    const out = res.output_parsed;
    if (res.status !== 'completed' || !out) throw new Error(`goal plan ${res.status ?? 'empty'}`);
    if (out.status === 'ask' && out.questions.trim()) return { status: 'ask', questions: out.questions.trim() };
    const goals = goalsFrom(out.goals);
    return { status: 'ready', goals, days: tidyDays(daysFrom(out.days), goals, input.weekStart), summary: out.summary.trim() };
  }

  async resolutions(input: ResolutionsInput): Promise<ResolutionsResult> {
    const res = await metered(this.meter, { feature: 'goal-plan', model: this.model, owner: input.owner }, () => this.client.responses.parse({
      model: this.model,
      instructions: RESOLUTIONS,
      input: [
        {
          role: 'user' as const,
          content: `Setting ${input.year}'s resolutions for ${input.name}. Now: ${input.now}.

Last year's resolutions and how they went:
${input.lastYear || 'None.'}

Their weekly goals now (for ideas only):
${input.goals || 'None.'}

${input.current?.length ? `The resolutions as they stand now:\n${input.current.map((r) => `- ${r.id}: ${r.title} (${r.kind}, target ${r.target}${r.unit ? ` ${r.unit}` : ''}${r.due ? `, due ${r.due}` : ''})`).join('\n')}` : `No resolutions for ${input.year} yet.`}`,
        },
        ...input.turns.map((t) => ({ role: t.role, content: t.text })),
      ],
      reasoning: { effort: 'medium' },
      max_output_tokens: 8000,
      text: { format: zodTextFormat(resolutionsOut, 'resolutions') },
    }));
    const out = res.output_parsed;
    if (res.status !== 'completed' || !out) throw new Error(`resolutions ${res.status ?? 'empty'}`);
    if (out.status === 'ask' && out.questions.trim()) return { status: 'ask', questions: out.questions.trim() };
    const resolutions = tidyResolutions(
      out.resolutions.map((r) => ({
        id: goalSlug(r.id || r.title),
        title: r.title.trim().slice(0, 80),
        kind: r.kind,
        target: Math.min(100_000, Math.max(0, r.target)),
        ...(r.unit.trim() ? { unit: r.unit.trim().slice(0, 30) } : {}),
        ...(/^\d{4}-\d{2}-\d{2}$/.test(r.due) ? { due: r.due } : {}),
      })),
    );
    return { status: 'ready', resolutions, summary: out.summary.trim() };
  }

  async intake(input: IntakeInput): Promise<IntakeResult> {
    const res = await metered(this.meter, { feature: 'goal-intake', model: this.model, owner: input.owner }, () => this.client.responses.parse({
      model: this.model,
      instructions: INTAKE,
      input: [
        ...input.history.map((t) => ({ role: t.role, content: t.text })),
        {
          role: 'user' as const,
          content: `Now: ${input.now} (today is ${input.today}; the week runs Monday ${input.weekStart} to Sunday ${weekDates(input.weekStart)[6]}).

${input.name}'s goals this week, with progress so far:
${input.goals}

Planned from today on:
${input.plan}

Goals as data (ids for logs and changes):
${listGoals(input.current.goals)}

Their resolutions for the year (log with "res:" and the id only when no goal covers it):
${input.resolutions || 'None.'}

Their message:
${input.message}`,
        },
      ],
      reasoning: { effort: 'low' },
      max_output_tokens: 8000,
      text: { format: zodTextFormat(intakeOut, 'goal_intake') },
    }));
    const out = res.output_parsed;
    if (res.status !== 'completed' || !out) throw new Error(`goal intake ${res.status ?? 'empty'}`);
    if (!out.handled) return { handled: false, logs: [], reply: '' };
    const goals = out.changed && out.goals.length ? goalsFrom(out.goals) : undefined;
    return {
      handled: true,
      logs: out.logs.map((l) => ({ goalId: logTarget(l.goalId), date: l.date, amount: l.amount, ...(l.note ? { note: l.note } : {}) })),
      ...(goals
        ? {
            change: {
              goals,
              add: out.add.map((a) => ({ date: a.date, goalId: goalSlug(a.goalId), ...(a.amount > 0 ? { amount: a.amount } : {}), ...(a.note ? { note: a.note } : {}) })),
              remove: out.remove.map((r) => ({ date: r.date, goalId: goalSlug(r.goalId) })),
            },
          }
        : {}),
      reply: out.reply.trim(),
    };
  }
}
