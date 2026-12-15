import type OpenAI from 'openai';
import { zodTextFormat } from 'openai/helpers/zod';
import { z } from 'zod';
import { Catalog } from '../exercise/catalog';
import { DAYS, type Day, type Pact } from '../pact/model';
import { addDays, type PlannedDay, type WeekPlan } from './model';

/** Writes one week of workouts for a pact. */
export interface Planner {
  /** False when no model is set up: generating is refused and plans are written by hand. */
  readonly configured: boolean;
  readonly model: string | undefined;
  planWeek(input: { pact: Pact; weekStart: string; recent: WeekPlan[] }): Promise<Record<Day, PlannedDay>>;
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
});
const weekOutput = z.object(Object.fromEntries(DAYS.map((d) => [d, dayOutput])) as Record<Day, typeof dayOutput>);

const SYSTEM = `You are the coach for a small group workout pact. Everyone in the pact does the same workout each day and checks in when done, so plans must be clear enough to follow alone from a phone message.

Each week you write a fresh plan for Monday to Sunday. Each day has a kind:
- workout: the main session for the day, using the full time.
- light: easy movement that still counts, such as a brisk walk, mobility or gentle yoga, about half the time.
- challenge: a single harder, measurable effort (for example most push-ups in 3 minutes, or a timed circuit) that people can compare. Say how to score it.
- optional: suggest something easy and enjoyable; nobody is penalised for skipping it.

Rules:
- Respect the group's notes on equipment, space, injuries and goals. Only use equipment the notes mention; with no notes, use bodyweight only.
- Fit each day in its time. Include a short warm-up on workout and challenge days.
- Make this week clearly different from the recent weeks you are shown (different exercises, structure or focus) while still building on them.
- For each exercise give sets and reps or time, and one short cue, in "detail" (under 80 characters).
- Use "notes" for an easier and a harder version, in one or two short sentences (under 200 characters in all). The whole day is sent as one phone message with little room, so be brief.
- Keep titles short (under 40 characters). Write plainly; no emoji.
- Set "exerciseId" as the input says.`;

/** What the input says about exerciseId: pick from the library when there is one (each id has a how-to animation). */
function libraryText(catalog: Catalog): string {
  if (!catalog.size) return 'There is no exercise library: leave every "exerciseId" empty ("").';
  const lines = catalog.entries.map((e) => `${e.id}: ${e.title} (${[e.category, e.muscles[0]].filter(Boolean).join(', ')})`);
  return `Exercise library, all bodyweight (id: name (kind, main muscle)). Pick exercises from it whenever one fits: set "exerciseId" to its id, and "name" to a short, plainly capitalised version of its name. Leave "exerciseId" empty ("") for anything the library doesn't have, such as a walk, a wall sit or equipment the group's notes mention.
${lines.join('\n')}`;
}

type ParseClient = { responses: Pick<OpenAI['responses'], 'parse'> };

/** Azure OpenAI (Responses API, structured output). `model` is the deployment name. */
export class GptPlanner implements Planner {
  readonly configured = true;

  constructor(
    private readonly client: ParseClient,
    readonly model: string,
    private readonly catalog: Catalog = Catalog.empty,
  ) {}

  async planWeek({ pact, weekStart, recent }: { pact: Pact; weekStart: string; recent: WeekPlan[] }) {
    const days = DAYS.map((d, i) => `- ${d} (${addDays(weekStart, i)}): ${pact.week[d].slot}`).join('\n');
    const history = recent.length
      ? recent
          .map((w) => `Week of ${w.weekStart}:\n` + DAYS.map((d) => `- ${d}: ${w.days[d].title}: ${w.days[d].exercises.map((e) => e.name).join(', ')}`).join('\n'))
          .join('\n\n')
      : 'None: this is the first week.';

    const response = await this.client.responses.parse({
      model: this.model,
      instructions: SYSTEM,
      input: `Plan the week starting Monday ${weekStart} for a pact of ${pact.members.length} people.

Time per day: ${pact.training.minutes} minutes.

The group's notes (equipment, space, injuries, goals):
${pact.training.notes || 'None given.'}

The kind of each day:
${days}

Recent weeks, to vary from:
${history}

${libraryText(this.catalog)}`,
      reasoning: { effort: 'medium' },
      max_output_tokens: 16000,
      text: { format: zodTextFormat(weekOutput, 'week_plan') },
    });

    const refused = response.output.some((o) => o.type === 'message' && o.content.some((c) => c.type === 'refusal'));
    if (refused) throw new PlannerError('The AI planner declined to write this plan. Try again, or write it by hand.', 502);
    if (response.status !== 'completed' || !response.output_parsed) {
      throw new PlannerError('The AI planner returned an incomplete plan. Try again.', 502);
    }
    return response.output_parsed as Record<Day, PlannedDay>;
  }
}
