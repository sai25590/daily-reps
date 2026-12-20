import type { Pact } from '../pact/model';
import { addTally, costOf, emptyTally, FEATURES, priceFor, PRICES, type Feature, type Price, type Tally, type UsageBucket, type UsageMonth } from './model';

/** Tokens and their cost. `cost` leaves out models with no price (listed in the report's `unpriced`). */
export interface Spend extends Tally {
  cost: number;
}

export interface MemberSpend {
  id: string;
  /** The member's name, or "(removed)" for someone no longer in the pact. */
  name: string;
  /** What this member's own messages cost (coach, goals). */
  own: Spend & { features: Partial<Record<Feature, Spend>> };
  /** Their even share of the pact's shared cost (the weekly workout plan). */
  share: number;
  /** own.cost + share. */
  cost: number;
}

export interface PactSpend {
  id: string;
  name: string;
  /** The pact's shared calls (the weekly workout plan), split evenly across the current members. */
  shared: Spend;
  members: MemberSpend[];
  /** Everything the pact's calls cost this month. */
  cost: number;
}

export interface UsageReport {
  month: string;
  pacts: PactSpend[];
  total: Spend;
  /** Models that were called but have no price in src/usage/model.ts: their tokens are counted, not their cost. */
  unpriced: string[];
  /** The prices used, per model. */
  prices: Record<string, Price>;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Pure: a month's usage across pacts, in tokens and dollars. */
export function usageReport(month: string, pacts: { pact: Pact; usage: UsageMonth | undefined }[], prices: Record<string, Price[]> = PRICES): UsageReport {
  const unpriced = new Set<string>();
  const used: Record<string, Price> = {};

  /** One feature's spend across models. */
  const spendOf = (byModel: Record<string, Tally>): Spend => {
    let tally = emptyTally();
    let cost = 0;
    for (const [model, t] of Object.entries(byModel)) {
      tally = addTally(tally, t);
      const p = priceFor(model, month, prices);
      if (p) {
        used[model] = p;
        cost += costOf(t, p);
      } else unpriced.add(model);
    }
    return { ...tally, cost };
  };
  const sum = (a: Spend, b: Spend): Spend => ({ ...addTally(a, b), cost: a.cost + b.cost });
  const zero = (): Spend => ({ ...emptyTally(), cost: 0 });
  const bucketSpend = (b: UsageBucket | undefined) => {
    const features: Partial<Record<Feature, Spend>> = {};
    let total = zero();
    for (const f of FEATURES) {
      const byModel = b?.features[f];
      if (!byModel) continue;
      features[f] = spendOf(byModel);
      total = sum(total, features[f]);
    }
    return { ...total, features };
  };

  let total = zero();
  const out: PactSpend[] = pacts.map(({ pact, usage }) => {
    const shared = bucketSpend(usage?.pact);
    const share = pact.members.length ? shared.cost / pact.members.length : 0;
    const current = pact.members.map((m) => ({ id: m.id, name: m.name, share }));
    // Members removed since: their own calls still count, with no share of the plan.
    const removed = Object.keys(usage?.members ?? {})
      .filter((id) => !pact.members.some((m) => m.id === id))
      .map((id) => ({ id, name: '(removed)', share: 0 }));
    const { features: _f, ...sharedSpend } = shared;
    let pactTotal: Spend = sharedSpend;
    const members = [...current, ...removed].map(({ id, name, share }) => {
      const { features, ...own } = bucketSpend(usage?.members[id]);
      pactTotal = sum(pactTotal, own);
      return { id, name, own: { ...own, cost: round(own.cost), features: roundAll(features) }, share: round(share), cost: round(own.cost + share) };
    });
    total = sum(total, pactTotal);
    return { id: pact.id, name: pact.name, shared: { ...sharedSpend, cost: round(shared.cost) }, members, cost: round(pactTotal.cost) };
  });

  return { month, pacts: out, total: { ...total, cost: round(total.cost) }, unpriced: [...unpriced].sort(), prices: used };
}

function roundAll(features: Partial<Record<Feature, Spend>>): Partial<Record<Feature, Spend>> {
  return Object.fromEntries(Object.entries(features).map(([f, s]) => [f, { ...s, cost: round(s.cost) }]));
}

const FEATURE_NAMES: Record<Feature, string> = { router: 'understanding your messages', coach: 'questions', 'goal-intake': 'goal logs and changes', 'goal-plan': 'planning your goals', 'week-plan': 'the weekly workout plan' };

/** 312 → "312", 28_400 → "28.4k", 312_000 → "312k", 1_250_000 → "1.25M". */
export const fmtTokens = (n: number) =>
  n < 1000 ? String(n) : n < 1e6 ? `${+(n / 1000).toFixed(n < 1e5 ? 1 : 0)}k` : `${+(n / 1e6).toFixed(2)}M`;
const fmtUsd = (n: number) => (n > 0 && n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`);
const monthName = (month: string) => new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${month}-01T00:00:00Z`));

/**
 * The chat reply to "usage": one member's AI use this month (UTC, like the Azure bill), from the stored tokens and
 * the price table, never from a model. Their own calls by feature, today's, and their share of the pact's plan.
 */
export function usageText(pact: Pact, usage: UsageMonth | undefined, memberId: string, month: string, utcToday: string, prices: Record<string, Price[]> = PRICES): string {
  const report = usageReport(month, [{ pact, usage }], prices);
  const me = report.pacts[0]!.members.find((m) => m.id === memberId);
  const title = `🤖 *Your AI use in ${monthName(month)}*`;
  if (!me || (!me.own.calls && !me.share)) return `${title}\nNothing yet this month.`;
  const { own } = me;
  const lines = [title];
  if (own.calls) {
    lines.push(`- ${own.calls} ${own.calls === 1 ? 'reply' : 'replies'} from the AI · ${fmtTokens(own.input + own.output)} tokens (${fmtTokens(own.input)} in, ${fmtTokens(own.output)} out)`);
    const parts = FEATURES.flatMap((f) => (own.features[f]?.calls ? [`${FEATURE_NAMES[f]} ${own.features[f]!.calls}`] : []));
    if (parts.length > 1) lines.push(`- ${parts.join(' · ')}`);
  }
  lines.push(me.share ? `- Cost: ${fmtUsd(me.cost)} (${fmtUsd(own.cost)} your messages + ${fmtUsd(me.share)} your share of the weekly workout plan)` : `- Cost: ${fmtUsd(me.cost)}`);
  const today = usage?.members[memberId]?.days[utcToday];
  if (today?.calls) lines.push(`- Today (UTC): ${today.calls} ${today.calls === 1 ? 'reply' : 'replies'} · ${fmtTokens(today.input + today.output)} tokens`);
  lines.push('', `At list prices${report.unpriced.length ? `, leaving out ${report.unpriced.join(', ')} (no price set)` : ''}. Months and days are UTC, like the Azure bill.`);
  return lines.join('\n');
}
