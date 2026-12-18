import type OpenAI from 'openai';
import { zodTextFormat } from 'openai/helpers/zod';
import { z } from 'zod';
import { Catalog } from '../exercise/catalog';
import { DAYS, type Day, type Pact } from '../pact/model';
import { addDays, mondayOf, type PlannedDay, type WeekPlan } from './model';
import { metered, noMeter, type UsageMeter } from '../usage/meter';

/** Writes one week of workouts for a pact. */
export interface Planner {
  /** False when no model is set up: generating is refused and plans are written by hand. */
  readonly configured: boolean;
  readonly model: string | undefined;
  /** `scores` are the pact's past challenge results, newest first, one line each. */
  planWeek(input: { pact: Pact; weekStart: string; recent: WeekPlan[]; scores?: string[] }): Promise<Record<Day, PlannedDay>>;
}

/** Why a plan couldn't be generated, in words for the person on the setup page. */
export class PlannerError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 503,
  ) {
    super(message);
  }
}

export const unconfiguredPlanner: Planner = {
  configured: false,
  model: undefined,
  async planWeek() {
    throw new PlannerError('The AI planner is not set up yet (AZURE_OPENAI_ENDPOINT is empty). Write this week by hand for now.', 503);
  },
};

// What the model returns. Kept free of length limits: they are checked afterwards (plan/model.ts) so a
// slightly long answer is trimmed or reported instead of failing the structured-output schema.
const dayOutput = z.object({
  title: z.string(),
  minutes: z.number(),
  exercises: z.array(z.object({ name: z.string(), detail: z.string(), exerciseId: z.string() })),
  notes: z.string(),
  mind: z.string(),
});
const weekOutput = z.object(Object.fromEntries(DAYS.map((d) => [d, dayOutput])) as Record<Day, typeof dayOutput>);

const SYSTEM = `You are the coach for a small group workout pact. Everyone in the pact does the same workout each day and checks in when done, so plans must be clear enough to follow alone from a phone message.

Each week you write a fresh plan for Monday to Sunday. Each day has a kind:
- workout: the main session for the day, using the full time.
- light: easy movement that still counts, such as a brisk walk, mobility or gentle yoga, about half the time.
- challenge: a single harder, measurable effort (for example most push-ups in 3 minutes, or a timed circuit) that people can compare. Say how to score it.
- optional: suggest something easy and enjoyable; nobody is penalised for skipping it.

Plan the week as a whole, like a good coach:
- Give each day one clear focus that fits its kind, and make the days build an arc: for example slow strength, legs and balance, core and mobility, recovery, full body, then the challenge. Spread the work so the same muscles aren't hit hard two days running, and make light and optional days real recovery.
- Give each session a shape: a short warm-up, then the main part as rounds or a circuit (for example "3 rounds"), and a short finisher or cool-down where there's time.
- Use tempo, holds and each-side counts where they make an exercise better ("3 s down, 1 s up", "each leg").
- Progress from week to week. The input says which week of the pact this is and shows the recent weeks with their reps and times: build on them (a little more reps, time or difficulty), and from time to time repeat a past challenge so people can beat their own score. Still change the exercises, structure or focus so the week feels new.
- Members text in their challenge scores, and you are shown them. When you repeat a challenge, name each member's score to beat in its notes ("Beat: Sai 142, Hari 120"). Say in every challenge's notes what to text in, such as "Text: score 142" or "Text: score plank 1:35".
- Every 4th week of the pact (weeks 4, 8, 12 and so on), make the challenge a checkpoint that is always the same so progress shows: most push-ups in one set, then the longest plank. Say in its notes to text both scores, "score 32 push-ups" and "score plank 1:40".

Rules:
- Respect the group's notes on equipment, space, injuries and goals. Only use equipment the notes mention; with no notes, use bodyweight only. Use what the notes say about the people (who they are, what they want) to make the plan feel written for them.
- Fit each day in its time.
- For each exercise give sets and reps or time, and one short cue, in "detail" (under 80 characters). The morning card shows the exercises with these details, so keep them short.
- "notes" are shown on the day's how-to page, not in the message. Use them (under 500 characters, short lines separated by line breaks) for how to run the session: the warm-up, the rounds and rest, the finisher or cool-down, how to score a challenge, then an easier and a harder version.
- "mind" is a 2 to 3 minute calm-mind practice for after the session, also on the how-to page: a name, then how to do it in short lines (under 300 characters). Match it to the day (slow breathing to settle after a hard session or the challenge, a gratitude or body-scan pause on recovery days) and vary it across the week: box breathing, 4-6 breathing, counting breaths, a body scan, gratitude prompts. Plain and practical, nothing mystical.
- Keep titles short (under 40 characters). Write plainly; no emoji.
- Set "exerciseId" as the input says.`;

/** What the input says about exerciseId: pick from the library when there is one (each id has a how-to animation). */
function libraryText(catalog: Catalog): string {
  if (!catalog.size) return 'There is no exercise library: leave every "exerciseId" empty ("").';
  const lines = catalog.entries.map((e) => `${e.id}: ${e.title} (${[e.category, e.muscles[0]].filter(Boolean).join(', ')})`);
  return `Exercise library, all bodyweight (id: name (kind, main muscle)). Pick exercises from it whenever one fits: set "exerciseId" to its id, and "name" to a short, plainly capitalised version of its name. Leave "exerciseId" empty ("") for anything the library doesn't have, such as a walk, a wall sit or equipment the group's notes mention.
${lines.join('\n')}`;
}

/** Which week of the pact `weekStart` is (1 = the week it starts), or undefined before the start or without one. */
export function weekNumber(startsOn: string | undefined, weekStart: string): number | undefined {
  if (!startsOn) return undefined;
  const days = (Date.parse(`${weekStart}T00:00:00Z`) - Date.parse(`${mondayOf(startsOn)}T00:00:00Z`)) / 86_400_000;
  return days >= 0 ? Math.floor(days / 7) + 1 : undefined;
}

type ParseClient = { responses: Pick<OpenAI['responses'], 'parse'> };

/** Azure OpenAI (Responses API, structured output). `model` is the deployment name. */
export class GptPlanner implements Planner {
  readonly configured = true;

  constructor(
    private readonly client: ParseClient,
    readonly model: string,
    private readonly catalog: Catalog = Catalog.empty,
    private readonly meter: UsageMeter = noMeter,
  ) {}

  async planWeek({ pact, weekStart, recent, scores = [] }: { pact: Pact; weekStart: string; recent: WeekPlan[]; scores?: string[] }) {
    const days = DAYS.map((d, i) => `- ${d} (${addDays(weekStart, i)}): ${pact.week[d].slot}`).join('\n');
    const history = recent.length
      ? recent
          .map(
            (w) =>
              `Week of ${w.weekStart}:\n` +
              DAYS.map((d) => `- ${d}: ${w.days[d].title}: ${w.days[d].exercises.map((e) => (e.detail ? `${e.name} (${e.detail})` : e.name)).join(', ')}`).join('\n'),
          )
          .join('\n\n')
      : 'None: this is the first week.';
    const n = weekNumber(pact.startsOn, weekStart);

    // The week is the pact's: its cost is shared by the members.
    const response = await metered(this.meter, { feature: 'week-plan', model: this.model, owner: { pactId: pact.id } }, () => this.client.responses.parse({
      model: this.model,
      instructions: SYSTEM,
      input: `Plan the week starting Monday ${weekStart} for a pact of ${pact.members.length} people.${n ? ` This is week ${n} of the pact.` : ''}

Time per day: ${pact.training.minutes} minutes.

The group's notes (equipment, space, injuries, goals):
${pact.training.notes || 'None given.'}

The kind of each day:
${days}

Recent weeks, to vary from:
${history}

Challenge scores the members texted in (newest first):
${scores.length ? scores.map((s) => `- ${s}`).join('\n') : 'None yet.'}

${libraryText(this.catalog)}`,
      reasoning: { effort: 'high' },
      max_output_tokens: 16000,
      text: { format: zodTextFormat(weekOutput, 'week_plan') },
    }));

    const refused = response.output.some((o) => o.type === 'message' && o.content.some((c) => c.type === 'refusal'));
    if (refused) throw new PlannerError('The AI planner declined to write this plan. Try again, or write it by hand.', 502);
    if (response.status !== 'completed' || !response.output_parsed) {
      throw new PlannerError('The AI planner returned an incomplete plan. Try again.', 502);
    }
    return response.output_parsed as Record<Day, PlannedDay>;
  }
}
