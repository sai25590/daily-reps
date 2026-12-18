import type { Response } from 'openai/resources/responses/responses';
import type { Logger } from '../logger';
import type { Store } from '../store/types';
import { emptyTally, type Feature, type Tally, type UsageOwner } from './model';

/** Records what each model call used. Never throws: losing a count must not lose a member's reply. */
export interface UsageMeter {
  record(call: { feature: Feature; model: string; owner?: UsageOwner; tally: Tally }): Promise<void>;
}

/** For tests and anything that doesn't count usage. */
export const noMeter: UsageMeter = { async record() {} };

/** The tokens one response used, and whether it failed (incomplete or refused). */
export function tallyOf(res: Pick<Response, 'status' | 'usage' | 'output'>): Tally {
  const u = res.usage;
  const refused = (res.output ?? []).some((o) => o.type === 'message' && o.content.some((c) => c.type === 'refusal'));
  return {
    calls: 1,
    failed: res.status !== 'completed' || refused ? 1 : 0,
    input: u?.input_tokens ?? 0,
    cached: u?.input_tokens_details?.cached_tokens ?? 0,
    output: u?.output_tokens ?? 0,
    reasoning: u?.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

/**
 * Make one model call and record its usage, whatever the outcome: an incomplete or refused answer is billed too,
 * so it's counted before the caller decides to throw. A call that errors (no response) counts as a failed call
 * with no tokens: Azure doesn't bill a request it rejected.
 */
export async function metered<R extends Pick<Response, 'status' | 'usage' | 'output'>>(
  meter: UsageMeter,
  call: { feature: Feature; model: string; owner?: UsageOwner | undefined },
  run: () => Promise<R>,
): Promise<R> {
  const { owner, ...rest } = call;
  const base = { ...rest, ...(owner ? { owner } : {}) };
  let res: R;
  try {
    res = await run();
  } catch (err) {
    await meter.record({ ...base, tally: { ...emptyTally(), calls: 1, failed: 1 } });
    throw err;
  }
  await meter.record({ ...base, tally: tallyOf(res) });
  return res;
}

/**
 * Logs each call (`model usage`, with the pact and member ids: searchable in Log Analytics) and adds it to the
 * pact's month in the store. Calls without an owner are only logged.
 */
export class StoreUsageMeter implements UsageMeter {
  constructor(
    private readonly store: Pick<Store, 'addUsage'>,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async record({ feature, model, owner, tally }: Parameters<UsageMeter['record']>[0]): Promise<void> {
    const at = this.now().toISOString();
    this.logger.info({ feature, model, pact: owner?.pactId, member: owner?.memberId, ...tally }, 'model usage');
    if (!owner) return;
    try {
      await this.store.addUsage({ owner, feature, model, at, tally });
    } catch (err) {
      this.logger.error({ err, feature, pact: owner.pactId, member: owner.memberId }, 'could not record model usage');
    }
  }
}
