import type OpenAI from 'openai';

/** Answers a member's question in the chat, from the pact's facts. */
export interface Coach {
  readonly configured: boolean;
  answer(input: { question: string; facts: string }): Promise<string>;
}

export const unconfiguredCoach: Coach = {
  configured: false,
  async answer() {
    throw new Error('no model set up');
  },
};

const INSTRUCTIONS = `You are the coach in a small workout pact, replying in a phone chat to one member.

The members each get a morning card with the day's workout, and check in with Done, Swap (move a required day's workout to a later optional day of the same week) or Excuse (sick or travelling). A required day (workout, light or challenge) with no check-in by the end of the day is a miss, and the member who misses owes their stake to the charity their partner picked. Optional days never cost anything.

You are given the facts about the pact: members, this week's and last week's plans, and every check-in. Answer only from them:
- Never invent a check-in, workout, number or amount. If the facts don't say, say you don't know.
- Days before the pact's start date, and days that haven't ended yet, are not misses.
- Money owed is not tracked by the app yet: you may count missed required days, but don't state totals owed as fact.
- You can't change check-ins. Tell them to tap the card's buttons, or send "done", "swap" or "excuse" for today.
- You may share how the other members are doing; everyone in a pact can see each other's check-ins.
- For anything off topic, answer in a sentence if it's harmless and steer back to the pact. Give general fitness tips if asked, not medical advice.

Write for a phone: plain text, warm and brief, normally under 500 characters. No headings, tables or markdown links. You may use *bold* sparingly and short "- " lists.`;

type CreateClient = { responses: Pick<OpenAI['responses'], 'create'> };

/** Azure OpenAI, Responses API. `model` is the deployment name (the planner's, GPT-5.5). */
export class GptCoach implements Coach {
  readonly configured = true;

  constructor(
    private readonly client: CreateClient,
    readonly model: string,
  ) {}

  async answer({ question, facts }: { question: string; facts: string }): Promise<string> {
    const response = await this.client.responses.create({
      model: this.model,
      instructions: INSTRUCTIONS,
      input: `Facts:\n${facts}\n\nTheir message:\n${question}`,
      reasoning: { effort: 'low' },
      max_output_tokens: 4000,
    });
    const text = response.output_text?.trim();
    if (response.status !== 'completed' || !text) throw new Error(`coach answer ${response.status ?? 'empty'}`);
    return text;
  }
}
