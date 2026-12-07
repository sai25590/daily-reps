import { PermanentError } from '../errors';
import type { Logger } from '../logger';
import type { Box, Store } from '../store/types';
import type { Handlers } from './handlers';

export interface RunnerOptions {
  /** Attempts before an item is marked failed. */
  maxAttempts?: number;
  /** A pending item untouched for this long is retried by the sweep. Longer than one attempt can take. */
  staleAfterMs?: number;
  /** Most items per box in one sweep. */
  batchSize?: number;
  now?: () => Date;
}

export type Outcome ='done' | 'pending' | 'failed' | 'skipped';
export type SweepResult = Record<Box, Record<Exclude<Outcome, 'skipped'>, number>>;

const BOXES: Box[] = ['inbox', 'outbox']; // inbox first: handling an event can add to the outbox

/**
 * Runs inbox and outbox items: once straight away when they arrive, and again from `sweep()`
 * (called by the scheduled job every 15 minutes) for anything a failure, crash or restart left pending.
 */
export class WorkRunner {
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly maxAttempts: number;
  private readonly staleAfterMs: number;
  private readonly batchSize: number;
  private readonly now: () => Date;

  constructor(
    private readonly store: Store,
    private readonly handlers: Handlers,
    private readonly log: Logger,
    opts: RunnerOptions = {},
  ) {
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.staleAfterMs = opts.staleAfterMs ?? 5 * 60_000;
    this.batchSize = opts.batchSize ?? 100;
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Save new work and start it in the background. Resolves once the item is saved, so the caller
   * can answer its HTTP request. Returns false if an item with this id was saved before (a duplicate).
   */
  async submit<B extends Box>(box: B, id: string, payload: Parameters<Handlers[B]>[0]): Promise<boolean> {
    const created = await this.store.addWork(box, id, payload);
    if (created) {
      const p = this.run(box, id)
        .catch((err) => this.log.error({ err, box, id }, 'work item could not be run; the next sweep retries it'))
        .finally(() => this.inFlight.delete(p));
      this.inFlight.add(p);
    }
    return created;
  }

  /**
   * Save new work and make one attempt now, waiting for it: for callers that need the answer, such as
   * a test send from the setup page. A failure that can be retried stays pending for the sweep.
   */
  async submitAndWait<B extends Box>(box: B, id: string, payload: Parameters<Handlers[B]>[0]): Promise<{ outcome: Outcome; error?: string }> {
    await this.store.addWork(box, id, payload);
    const outcome = await this.run(box, id);
    if (outcome === 'done') return { outcome };
    return { outcome, error: (await this.store.getWork(box, id))?.lastError };
  }

  /** One attempt at one item. Handler failures are recorded on the item, not thrown. */
  async run(box: Box, id: string): Promise<Outcome> {
    const item = await this.store.claimWork(box, id, this.staleBefore());
    if (!item) return 'skipped'; // done, failed, or an attempt is in progress
    try {
      await (this.handlers[box] as (p: unknown) => Promise<void>)(item.payload);
      await this.store.finishWork(box, id, { state: 'done' });
      return 'done';
    } catch (err) {
      const giveUp = err instanceof PermanentError || item.attempts >= this.maxAttempts;
      const state = giveUp ? 'failed' : 'pending';
      if (giveUp) this.log.error({ err, box, id, attempts: item.attempts }, 'work item failed');
      else this.log.warn({ err, box, id, attempts: item.attempts }, 'work item failed; the next sweep retries it');
      await this.store.finishWork(box, id, { state, error: (err as Error).message ?? String(err) });
      return state;
    }
  }

  /** Retry pending items nobody is working on. */
  async sweep(): Promise<SweepResult> {
    const before = this.staleBefore();
    const result = {} as SweepResult;
    for (const box of BOXES) {
      const counts = { done: 0, pending: 0, failed: 0 };
      for (const id of await this.store.listStaleWork(box, before, this.batchSize)) {
        const outcome = await this.run(box, id);
        if (outcome !== 'skipped') counts[outcome]++;
      }
      result[box] = counts;
    }
    return result;
  }

  private staleBefore(): string {
    return new Date(this.now().getTime() - this.staleAfterMs).toISOString();
  }

  /** Wait for background work started by submit() (tests and shutdown). */
  async drain(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight]);
  }
}
