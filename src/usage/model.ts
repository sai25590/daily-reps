/**
 * What the AI models cost, per member and per pact (README 3.8).
 *
 * Every model call adds its tokens to one document per pact per month. Tokens are stored, never dollars: the price
 * table below turns them into dollars when they're read, so a price change never rewrites past months.
 */

/** Which part of the app made a model call. */
export const FEATURES = ['router', 'coach', 'goal-plan', 'goal-intake', 'week-plan'] as const;
export type Feature = (typeof FEATURES)[number];

/** Who a call is charged to: a member of a pact, or the pact as a whole (the weekly workout plan). */
export interface UsageOwner {
  pactId: string;
  /** Unset: the pact's shared cost, split evenly across its members when shown. */
  memberId?: string;
}

/** Calls and tokens, added up. `input` includes `cached`; `output` includes `reasoning` (as Azure counts them). */
export interface Tally {
  calls: number;
  /** Calls that errored or came back incomplete or refused. Their tokens are billed all the same. */
  failed: number;
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

export const emptyTally = (): Tally => ({ calls: 0, failed: 0, input: 0, cached: 0, output: 0, reasoning: 0 });

export function addTally(a: Tally, b: Tally): Tally {
  return {
    calls: a.calls + b.calls,
    failed: a.failed + b.failed,
    input: a.input + b.input,
    cached: a.cached + b.cached,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
  };
}

/** One owner's use in a month: by feature, then by model deployment (each has its own price). */
export interface UsageBucket {
  features: Partial<Record<Feature, Record<string, Tally>>>;
  /** By UTC date (YYYY-MM-DD), all features and models together: for daily limits later. */
  days: Record<string, Tally>;
}

/** One pact's model use in one UTC month. Stored in the `plans` container, id `usage:<pactId>:<YYYY-MM>`. */
export interface UsageMonth {
  id: string;
  type: 'usage';
  pactId: string;
  /** YYYY-MM, UTC: the same months the Azure bill uses. */
  month: string;
  /** Calls made for one member, by member id. */
  members: Record<string, UsageBucket>;
  /** Calls made for the pact as a whole (the weekly workout plan). */
  pact: UsageBucket;
  updatedAt: string;
}

export const usageId = (pactId: string, month: string) => `usage:${pactId}:${month}`;

export const emptyBucket = (): UsageBucket => ({ features: {}, days: {} });

export function emptyUsageMonth(pactId: string, month: string): UsageMonth {
  return { id: usageId(pactId, month), type: 'usage', pactId, month, members: {}, pact: emptyBucket(), updatedAt: '' };
}

/** One call to add to a month. */
export interface UsageEntry {
  owner: UsageOwner;
  feature: Feature;
  model: string;
  /** ISO time of the call. Its UTC date picks the month and the day. */
  at: string;
  tally: Tally;
}

/** Pure: the month with one more call added. */
export function addUsage(month: UsageMonth, e: UsageEntry): UsageMonth {
  const day = e.at.slice(0, 10);
  const add = (b: UsageBucket): UsageBucket => {
    const byModel = b.features[e.feature] ?? {};
    return {
      features: { ...b.features, [e.feature]: { ...byModel, [e.model]: addTally(byModel[e.model] ?? emptyTally(), e.tally) } },
      days: { ...b.days, [day]: addTally(b.days[day] ?? emptyTally(), e.tally) },
    };
  };
  const { memberId } = e.owner;
  return memberId
    ? { ...month, members: { ...month.members, [memberId]: add(month.members[memberId] ?? emptyBucket()) }, updatedAt: e.at }
    : { ...month, pact: add(month.pact), updatedAt: e.at };
}

// ---- prices ------------------------------------------------------------------------------------------------

/** US dollars per 1 million tokens. */
export interface Price {
  /** YYYY-MM-DD: the first day this price applies. */
  since: string;
  input: number;
  cached: number;
  output: number;
}

/**
 * List prices by deployment name, oldest first; Visual Studio credits are charged at these. Only the deployments
 * the app calls. To check or update them, see README 3.8 (Azure's public price list, prices.azure.com).
 */
export const PRICES: Record<string, Price[]> = {
  // gpt-5.5, Data Zone Standard, short context, eastus2.
  'gpt-5.5': [{ since: '2026-01-01', input: 5.5, cached: 0.55, output: 33 }],
};

/** The price in effect on the first day of `month`, or undefined for a deployment with no price. */
export function priceFor(model: string, month: string, prices: Record<string, Price[]> = PRICES): Price | undefined {
  const start = `${month}-01`;
  return (prices[model] ?? []).filter((p) => p.since <= start).at(-1);
}

/** Dollars for one tally at one price. Cached input is cheaper; reasoning is already part of output. */
export function costOf(t: Tally, p: Price): number {
  return ((t.input - t.cached) * p.input + t.cached * p.cached + t.output * p.output) / 1_000_000;
}
