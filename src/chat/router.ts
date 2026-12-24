import type OpenAI from 'openai';
import { zodTextFormat } from 'openai/helpers/zod';
import { z } from 'zod';
import type { ChatTurn } from '../store/types';
import { metered, noMeter, type UsageMeter } from '../usage/meter';
import type { UsageOwner } from '../usage/model';

/**
 * Picks the feature a free-text message is for, when no exact command matched (README "How messages are routed").
 * It only decides where the message goes, and the check-in it means; the features themselves do the work.
 */
export interface Router {
  readonly configured: boolean;
  route(input: RouteInput): Promise<Route>;
}

export const ROUTES = ['checkin', 'score', 'cheer', 'paid', 'stats', 'usage', 'help', 'goals', 'coach'] as const;
export type RouteName = (typeof ROUTES)[number];

export interface RouteInput {
  name: string;
  /** "Saturday 2026-12-19, 11:07". */
  now: string;
  /** In a workout pact: false for someone on the weekly planner only. */
  inPact: boolean;
  /** Pact partners, for cheers. */
  partners: { id: string; name: string }[];
  /** "Saturday, a challenge day: not done yet", or '' outside a pact. */
  today: string;
  /** This week's goal titles. */
  goals: string[];
  /** What the message quotes (swiped to reply to), in words, or ''. */
  quoted: string;
  history: ChatTurn[];
  message: string;
  owner?: UsageOwner;
}

export interface Route {
  route: RouteName;
  /** The router is sure. A check-in or "paid" it isn't sure of goes to the coach instead. */
  sure: boolean;
  checkin?: { action: 'done' | 'steps' | 'swap' | 'excuse'; day: 'today' | 'yesterday' };
  /** For "score": the result as typed after "score", like "142" or "plank 1:35". */
  score?: string;
  /** For "cheer": partner ids (from the list given), and an optional short message for them. */
  cheer?: { to: string[]; message?: string };
}

export const unconfiguredRouter: Router = {
  configured: false,
  async route() {
    throw new Error('no model set up');
  },
};

const out = z.object({
  route: z.enum(ROUTES),
  sure: z.boolean(),
  checkin: z.object({ action: z.enum(['done', 'steps', 'swap', 'excuse', '']), day: z.enum(['today', 'yesterday']) }),
  score: z.string(),
  cheer: z.object({ to: z.array(z.string()), message: z.string() }),
});

const INSTRUCTIONS = `You route one chat message to the right part of a habits app. Pick exactly one route; another part of the app then does the work.

The app has a workout pact (members get a daily workout card and check in; a missed required day costs money to charity) and private weekly goals (habits, to-dos, time to put in).

Routes:
- checkin: they say they did, or will not do, today's or yesterday's workout in a way that means one of these check-ins: "done" (finished the workout: "finished my workout", "workout done", "did today's session"), "steps" (walked 10,000 steps instead), "swap" (move today's required workout to a later optional day: "move today's workout to Sunday", "swap it"), "excuse" (sick or travelling: "I'm sick today, excuse me", "travelling, excuse today"). Set checkin.action and checkin.day.
  Not a check-in: "I couldn't do today", "skipping today", "too tired", "missed it" without saying sick or travelling. Those go to coach, which explains their choices. A workout goal on the goals list does not make a workout message a goals message.
- score: a challenge result: "142 pushups", "plank 1:35", "did 95 seconds". Put the result in "score" as they'd type it after the word score ("142", "plank 1:35", "95s").
- cheer: encouraging a partner: "cheers to Hari", "great job Hari", "kudos everyone", "go Hari!". Put the partner ids in cheer.to (all partners for "everyone" or no name). cheer.message is a short line the partner will read, in the sender's voice: what they said beyond the plain cheer ("" if nothing). People named who aren't partners (a partner's family or friends, someone working out with them) can't be sent to: keep them in the message so the partner passes it on. "send cheers to hari and shonu" (Shonu not a partner): to [Hari's id], message "Cheers to you and Shonu!". Not a cheer: cheering someone who isn't a partner as a goal ("cheer up mom") is goals.
- paid: they donated what they owed: "I donated", "paid the charity", "sent the money".
- stats: they want their track record, streak or history page.
- usage: their AI use, tokens or what their messages cost.
- help: what the app can do, how it works, the commands.
- goals: anything about their own weekly goals: logging what they did ("read 25 min of zscaler", "trump account done", "slept well"), adding, dropping or moving goals or tasks ("add task: …"), questions about them ("what's left?", "how am I doing on goals?"), and follow-ups about a goal change ("I don't see it"). Also their yearly New Year resolutions: logging something for one ("finished Atomic Habits", "ran the half marathon"), and asking how they're going ("am I on track for my resolutions?").
- coach: anything else: questions about the pact, partners, the plan, fitness, a workout they couldn't do, small talk.

Use the quoted message when there is one: a reply quoting the workout card or reminder is about the workout (checkin, score or coach), never goals. Use the earlier messages for context ("same for yesterday").
"sure" is true only when the message clearly means that route; for checkin and paid, only when it clearly means that exact check-in. When unsure, pick coach with sure false.
Leave fields that don't apply empty: checkin.action "", checkin.day "today", score "", cheer.to [], cheer.message "".`;

type ParseClient = { responses: Pick<OpenAI['responses'], 'parse'> };

/** Azure OpenAI (Responses API, structured output); `model` is the deployment name (ROUTER_MODEL). */
export class GptRouter implements Router {
  readonly configured = true;

  constructor(
    private readonly client: ParseClient,
    readonly model: string,
    private readonly meter: UsageMeter = noMeter,
  ) {}

  async route(input: RouteInput): Promise<Route> {
    const facts = [
      `${input.name} wrote this. Now: ${input.now}.`,
      input.inPact ? `Today's workout: ${input.today || 'unknown'}.` : 'They are on the weekly planner only, not in a workout pact.',
      input.inPact ? `Partners (id: name): ${input.partners.map((p) => `${p.id}: ${p.name}`).join(', ') || 'none'}.` : '',
      `Their goals this week: ${input.goals.join('; ') || 'none set'}.`,
      `Quoted message: ${input.quoted || 'none'}.`,
    ].filter(Boolean);
    const res = await metered(this.meter, { feature: 'router', model: this.model, owner: input.owner }, () => this.client.responses.parse({
      model: this.model,
      instructions: INSTRUCTIONS,
      input: [
        ...input.history.map((t) => ({ role: t.role, content: t.text })),
        { role: 'user' as const, content: `${facts.join('\n')}\n\nThe message:\n${input.message.slice(0, 1000)}` },
      ],
      reasoning: { effort: 'low' },
      max_output_tokens: 2000,
      text: { format: zodTextFormat(out, 'route') },
    }));
    const o = res.output_parsed;
    if (res.status !== 'completed' || !o) throw new Error(`router ${res.status ?? 'empty'}`);
    const partners = new Set(input.partners.map((p) => p.id));
    return {
      route: o.route,
      sure: o.sure,
      ...(o.route === 'checkin' && o.checkin.action ? { checkin: { action: o.checkin.action, day: o.checkin.day } } : {}),
      ...(o.route === 'score' && o.score.trim() ? { score: o.score.trim().slice(0, 60) } : {}),
      ...(o.route === 'cheer'
        ? { cheer: { to: o.cheer.to.filter((id) => partners.has(id)), ...(o.cheer.message.trim() ? { message: o.cheer.message.trim().slice(0, 140) } : {}) } }
        : {}),
    };
  }
}
