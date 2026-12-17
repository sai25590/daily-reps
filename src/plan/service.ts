import { dayOf } from '../checkin/model';
import { allCheckIns } from '../checkin/record';
import { formatScore } from '../checkin/score';
import { weekday } from '../checkin/service';
import { Catalog } from '../exercise/catalog';
import type { Logger } from '../logger';
import { DAYS, type Day, type Pact } from '../pact/model';
import type { Store } from '../store/types';
import { addDays, localDate, pactWeeks, planId, weekDays, type PlannedDay, type StoredWeekPlan, type WeekPlan } from './model';
import { PlannerError, type Planner } from './planner';

type PlanStore = Pick<Store, 'listPacts' | 'getPlan' | 'createPlan' | 'replacePlan' | 'listCheckIns'>;

export type SaveResult = { ok: true; plan: StoredWeekPlan } | { ok: false; reason: 'conflict' };

/** How many days before a week starts its plan is written, so there's time to look it over and edit it. */
export const PLAN_AHEAD_DAYS = 2;

const clip = (s: unknown, max: number) => String(s ?? '').trim().slice(0, max);

/** Fit the model's answer into the stored limits instead of rejecting a plan for one long line. */
function tidy(days: Record<Day, PlannedDay>): Record<Day, PlannedDay> {
  const out = Object.fromEntries(
    DAYS.map((d) => {
      const day = days[d];
      return [
        d,
        {
          title: clip(day.title, 80) || 'Rest',
          minutes: Math.max(0, Math.min(180, Math.round(Number(day.minutes) || 0))),
          exercises: (day.exercises ?? [])
            .slice(0, 15)
            .map((e) => ({ name: clip(e.name, 80), detail: clip(e.detail, 160), ...(e.exerciseId ? { exerciseId: clip(e.exerciseId, 64) } : {}) }))
            .filter((e) => e.name),
          notes: clip(day.notes, 600),
          mind: clip(day.mind ?? '', 500),
        },
      ];
    }),
  );
  return weekDays.parse(out);
}

export class PlanService {
  constructor(
    private readonly store: PlanStore,
    readonly planner: Planner,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
    private readonly catalog: Catalog = Catalog.empty,
  ) {}

  weeks(pact: Pact) {
    return pactWeeks(pact, this.now());
  }

  get(pact: Pact, weekStart: string) {
    return this.store.getPlan(planId(pact.id, weekStart));
  }

  /**
   * Ask the planner for a week and store it. Replacing an existing plan needs its `version`, so a
   * regenerate can't silently throw away edits someone saved in the meantime.
   */
  async generate(pact: Pact, weekStart: string, version?: string): Promise<SaveResult> {
    const recent = (
      await Promise.all([1, 2, 3].map((n) => this.store.getPlan(planId(pact.id, addDays(weekStart, -7 * n)))))
    ).filter((p): p is StoredWeekPlan => !!p);
    const scores = await this.scores(pact, weekStart);
    const started = Date.now();
    const days = tidy(await this.planner.planWeek({ pact, weekStart, recent, scores }));
    this.logger.info({ pact: pact.id, week: weekStart, model: this.planner.model, ms: Date.now() - started }, 'week planned');
    return this.save(pact, weekStart, days, 'ai', version);
  }

  /**
   * The pact's challenge scores before `weekStart`, newest first (at most 30), as lines for the planner:
   * "2026-12-12 (Saturday, challenge): Sai 142 reps".
   */
  private async scores(pact: Pact, weekStart: string): Promise<string[]> {
    if (!pact.startsOn || pact.startsOn >= weekStart) return [];
    const names = new Map(pact.members.map((m) => [m.id, m.name]));
    return (await allCheckIns(this.store, pact.id, pact.startsOn, addDays(weekStart, -1)))
      .filter((c) => c.scores?.length && c.date < weekStart && names.has(c.memberId))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 30)
      .map((c) => `${c.date} (${weekday(c.date)}, ${pact.week[dayOf(c.date)].slot}): ${names.get(c.memberId)} ${c.scores!.map(formatScore).join(', ')}`);
  }

  /** Store a week written or edited on the setup page. */
  saveEdited(pact: Pact, weekStart: string, days: Record<Day, PlannedDay>, version?: string) {
    return this.save(pact, weekStart, days, 'edited', version);
  }

  private async save(pact: Pact, weekStart: string, days: Record<Day, PlannedDay>, source: WeekPlan['source'], version?: string): Promise<SaveResult> {
    const id = planId(pact.id, weekStart);
    const at = this.now().toISOString();
    days = this.withExerciseIds(days);
    const existing = await this.store.getPlan(id);
    const plan: WeekPlan = {
      id,
      pactId: pact.id,
      weekStart,
      days,
      source,
      ...(source === 'ai' ? { model: this.planner.model } : existing?.model ? { model: existing.model } : {}),
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    let result: 'ok' | 'conflict' | 'missing';
    if (existing) {
      result = version === undefined ? 'conflict' : await this.store.replacePlan(plan, version);
    } else {
      result = (await this.store.createPlan(plan)) ? 'ok' : 'conflict';
    }
    if (result !== 'ok') return { ok: false, reason: 'conflict' };
    return { ok: true, plan: (await this.store.getPlan(id))! };
  }

  /**
   * Keep an exercise's library id only if it's in the library; else look the name up (an exercise typed on
   * the setup page gets its animation when the name matches the library's). No match: no id, and no animation.
   */
  private withExerciseIds(days: Record<Day, PlannedDay>): Record<Day, PlannedDay> {
    return Object.fromEntries(
      DAYS.map((d) => [
        d,
        {
          ...days[d],
          exercises: days[d].exercises.map(({ exerciseId, ...e }) => {
            const id = this.catalog.resolve(exerciseId, e.name);
            return id ? { ...e, exerciseId: id } : e;
          }),
        },
      ]),
    ) as Record<Day, PlannedDay>;
  }

  private running: Promise<{ generated: number; failed: number }> | undefined;

  /**
   * Run by every tick: make sure each pact has a plan for this week, and for next week once it's
   * PLAN_AHEAD_DAYS away. Only missing weeks are generated; a failure is retried on the next tick.
   * A call while a run is in progress joins that run instead of starting a second one.
   */
  ensureUpcoming(): Promise<{ generated: number; failed: number }> {
    this.running ??= this.planMissing().finally(() => (this.running = undefined));
    return this.running;
  }

  private async planMissing(): Promise<{ generated: number; failed: number }> {
    const result = { generated: 0, failed: 0 };
    if (!this.planner.configured) return result;
    for (const pact of await this.store.listPacts()) {
      const { current, next } = this.weeks(pact);
      const today = localDate(this.now(), pact.members[0]?.timeZone ?? 'UTC');
      const due = [current, ...(today >= addDays(next, -PLAN_AHEAD_DAYS) ? [next] : [])];
      for (const week of due) {
        if (await this.get(pact, week)) continue;
        try {
          const saved = await this.generate(pact, week);
          if (saved.ok) result.generated++;
        } catch (err) {
          result.failed++;
          this.logger.warn({ pact: pact.id, week, err: err instanceof PlannerError ? err.message : err }, 'week plan failed; the next tick retries');
        }
      }
    }
    return result;
  }
}
