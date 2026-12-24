import type { PlannerPeople, StoredPlannerPeople } from '../planner/model';
import type { CheckIn } from '../checkin/model';
import type { GoalWeek, GoalYear, StoredGoalWeek, StoredGoalYear } from '../goals/model';
import type { Pact, StoredPact } from '../pact/model';
import type { StoredWeekPlan, WeekPlan } from '../plan/model';
import { addUsage, emptyUsageMonth, usageId, type UsageEntry, type UsageMonth } from '../usage/model';
import type { Box, ChatTurn, ContactRecord, MessageRecord, PlanningState, Store, WorkItem, WorkResult } from './types';
import { applyStatus, claimable } from './types';

/** In-process store for local development and tests. Not durable. */
export class MemoryStore implements Store {
  readonly messages = new Map<string, MessageRecord>();
  readonly contacts = new Map<string, ContactRecord>();
  readonly work: Record<Box, Map<string, WorkItem>> = { inbox: new Map(), outbox: new Map() };
  readonly pacts = new Map<string, StoredPact>();
  readonly plans = new Map<string, StoredWeekPlan>();
  readonly checkIns = new Map<string, CheckIn>();
  readonly goalWeeks = new Map<string, StoredGoalWeek>();
  readonly goalYears = new Map<string, StoredGoalYear>();
  readonly usage = new Map<string, UsageMonth>();
  plannerPeople: StoredPlannerPeople | undefined;
  private versions = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  async addWork<T>(box: Box, id: string, payload: T): Promise<boolean> {
    if (this.work[box].has(id)) return false;
    const at = this.now().toISOString();
    this.work[box].set(id, { id, payload, state: 'pending', attempts: 0, createdAt: at, updatedAt: at });
    return true;
  }

  async claimWork<T>(box: Box, id: string, staleBefore: string): Promise<WorkItem<T> | undefined> {
    const item = this.work[box].get(id);
    if (!item || !claimable(item, staleBefore)) return undefined;
    const claimed = { ...item, attempts: item.attempts + 1, updatedAt: this.now().toISOString() };
    this.work[box].set(id, claimed);
    return claimed as WorkItem<T>;
  }

  async finishWork(box: Box, id: string, result: WorkResult): Promise<void> {
    const item = this.work[box].get(id);
    if (!item) return;
    const { lastError: _drop, ...rest } = item;
    this.work[box].set(id, {
      ...rest,
      state: result.state,
      updatedAt: this.now().toISOString(),
      ...(result.state === 'done' ? {} : { lastError: result.error }),
    });
  }

  async listStaleWork(box: Box, before: string, limit: number): Promise<string[]> {
    return [...this.work[box].values()]
      .filter((w) => w.state === 'pending' && w.updatedAt < before)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .slice(0, limit)
      .map((w) => w.id);
  }

  async getWork(box: Box, id: string) {
    return this.work[box].get(id);
  }

  async listPacts(): Promise<StoredPact[]> {
    return [...this.pacts.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async getPact(id: string) {
    return this.pacts.get(id);
  }

  async createPact(pact: Pact): Promise<boolean> {
    if (this.pacts.has(pact.id)) return false;
    this.pacts.set(pact.id, { ...pact, version: String(++this.versions) });
    return true;
  }

  async replacePact(pact: Pact, version: string): Promise<'ok' | 'conflict' | 'missing'> {
    const cur = this.pacts.get(pact.id);
    if (!cur) return 'missing';
    if (cur.version !== version) return 'conflict';
    this.pacts.set(pact.id, { ...pact, version: String(++this.versions) });
    return 'ok';
  }

  async deletePact(id: string): Promise<boolean> {
    return this.pacts.delete(id);
  }

  async getPlan(id: string) {
    return this.plans.get(id);
  }

  async createPlan(plan: WeekPlan): Promise<boolean> {
    if (this.plans.has(plan.id)) return false;
    this.plans.set(plan.id, { ...plan, version: String(++this.versions) });
    return true;
  }

  async replacePlan(plan: WeekPlan, version: string): Promise<'ok' | 'conflict' | 'missing'> {
    const cur = this.plans.get(plan.id);
    if (!cur) return 'missing';
    if (cur.version !== version) return 'conflict';
    this.plans.set(plan.id, { ...plan, version: String(++this.versions) });
    return 'ok';
  }

  async recordSent(r: Parameters<Store['recordSent']>[0]): Promise<void> {
    const existing = this.messages.get(r.wamid) ?? { id: r.wamid, statuses: {} };
    this.messages.set(r.wamid, {
      ...existing,
      to: r.to,
      requestId: r.requestId,
      template: r.template,
      reference: r.reference,
      sentAt: new Date().toISOString(),
    });
  }

  async recordStatus(s: Parameters<Store['recordStatus']>[0]): Promise<void> {
    const existing = this.messages.get(s.wamid) ?? { id: s.wamid, statuses: {} };
    this.messages.set(s.wamid, applyStatus(existing, s));
  }

  async getMessage(wamid: string) {
    return this.messages.get(wamid);
  }

  async isOptedOut(phone: string): Promise<boolean> {
    return this.contacts.get(phone)?.optedOut ?? false;
  }

  async setOptOut(phone: string, optedOut: boolean): Promise<void> {
    const c = this.contacts.get(phone) ?? { id: phone, optedOut: false };
    this.contacts.set(phone, { ...c, optedOut, optOutChangedAt: new Date().toISOString() });
  }

  async recordInbound(phone: string, at: string): Promise<void> {
    const c = this.contacts.get(phone) ?? { id: phone, optedOut: false };
    this.contacts.set(phone, { ...c, lastInboundAt: at });
  }

  async getContact(phone: string) {
    return this.contacts.get(phone);
  }

  async saveChat(phone: string, chat: ChatTurn[]): Promise<void> {
    const c = this.contacts.get(phone) ?? { id: phone, optedOut: false };
    this.contacts.set(phone, { ...c, chat });
  }

  async savePlanning(phone: string, planning: PlanningState | undefined): Promise<void> {
    const { planning: _drop, ...c } = this.contacts.get(phone) ?? { id: phone, optedOut: false };
    this.contacts.set(phone, { ...c, ...(planning ? { planning } : {}) });
  }

  async getPlannerPeople() {
    return this.plannerPeople ? structuredClone(this.plannerPeople) : undefined;
  }

  async savePlannerPeople(people: PlannerPeople, version?: string): Promise<'ok' | 'conflict' | 'missing'> {
    if (version === undefined && this.plannerPeople) return 'conflict';
    if (version !== undefined && !this.plannerPeople) return 'missing';
    if (version !== undefined && this.plannerPeople!.version !== version) return 'conflict';
    this.plannerPeople = { people: structuredClone(people.people), version: String(++this.versions) };
    return 'ok';
  }

  async getGoalWeek(id: string) {
    const w = this.goalWeeks.get(id);
    return w && structuredClone(w);
  }

  async saveGoalWeek(week: GoalWeek, version?: string): Promise<'ok' | 'conflict' | 'missing'> {
    const cur = this.goalWeeks.get(week.id);
    if (version === undefined && cur) return 'conflict';
    if (version !== undefined && !cur) return 'missing';
    if (version !== undefined && cur!.version !== version) return 'conflict';
    this.goalWeeks.set(week.id, { ...structuredClone(week), version: String(++this.versions) });
    return 'ok';
  }

  async getGoalYear(id: string) {
    const y = this.goalYears.get(id);
    return y && structuredClone(y);
  }

  async saveGoalYear(year: GoalYear, version?: string): Promise<'ok' | 'conflict' | 'missing'> {
    const cur = this.goalYears.get(year.id);
    if (version === undefined && cur) return 'conflict';
    if (version !== undefined && !cur) return 'missing';
    if (version !== undefined && cur!.version !== version) return 'conflict';
    this.goalYears.set(year.id, { ...structuredClone(year), version: String(++this.versions) });
    return 'ok';
  }

  async listGoalWeeks(pactId: string, memberId: string, limit: number): Promise<StoredGoalWeek[]> {
    return [...this.goalWeeks.values()]
      .filter((w) => w.pactId === pactId && w.memberId === memberId)
      .sort((a, b) => b.weekStart.localeCompare(a.weekStart))
      .slice(0, limit)
      .map((w) => structuredClone(w));
  }

  async listOwed(pactId: string): Promise<CheckIn[]> {
    return [...this.checkIns.values()]
      .filter((c) => c.pactId === pactId && c.status === 'missed' && c.owed && !c.owed.paidAt)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  async putCheckIn(c: CheckIn): Promise<void> {
    this.checkIns.set(c.id, c);
  }

  async listCheckIns(pactId: string, weekStart: string): Promise<CheckIn[]> {
    return [...this.checkIns.values()].filter((c) => c.pactId === pactId && c.weekStart === weekStart).sort((a, b) => a.date.localeCompare(b.date));
  }

  async addUsage(e: UsageEntry): Promise<void> {
    const month = e.at.slice(0, 7);
    const id = usageId(e.owner.pactId, month);
    this.usage.set(id, addUsage(this.usage.get(id) ?? emptyUsageMonth(e.owner.pactId, month), e));
  }

  async getUsage(pactId: string, month: string): Promise<UsageMonth | undefined> {
    return this.usage.get(usageId(pactId, month));
  }
}
