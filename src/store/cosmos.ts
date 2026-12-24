import { CosmosClient, type Container } from '@azure/cosmos';
import type { TokenCredential } from '@azure/identity';
import type { CheckIn } from '../checkin/model';
import type { GoalWeek, GoalYear, StoredGoalWeek, StoredGoalYear } from '../goals/model';
import type { Pact, StoredPact } from '../pact/model';
import { PLANNER_PEOPLE_ID, type PlannerPeople, type StoredPlannerPeople } from '../planner/model';
import type { StoredWeekPlan, WeekPlan } from '../plan/model';
import { addUsage, emptyUsageMonth, usageId, type UsageEntry, type UsageMonth } from '../usage/model';
import type { Box, ChatTurn, ContactRecord, MessageRecord, PlanningState, Store, WorkItem, WorkResult } from './types';
import { applyStatus, claimable } from './types';

/**
 * Cosmos DB (NoSQL) store using Entra ID auth. Containers `messages`, `contacts`, `inbox`, `outbox`, `pacts`, `plans`, `checkins` and `goals`,
 * all partitioned on /id. Model usage (src/usage) shares `plans`, as `usage:<pactId>:<YYYY-MM>` documents, and so do the
 * weekly planner's people (src/planner), as one `planner:people` document, so neither needed a new container. Writes use read-modify-write with ETag checks so concurrent writers don't clobber each other.
 */
export class CosmosStore implements Store {
  private readonly messages: Container;
  private readonly contacts: Container;
  private readonly work: Record<Box, Container>;
  private readonly pacts: Container;
  private readonly plans: Container;
  private readonly checkIns: Container;
  private readonly goals: Container;

  constructor(endpoint: string, database: string, credential: TokenCredential) {
    const db = new CosmosClient({ endpoint, aadCredentials: credential }).database(database);
    this.messages = db.container('messages');
    this.contacts = db.container('contacts');
    this.work = { inbox: db.container('inbox'), outbox: db.container('outbox') };
    this.pacts = db.container('pacts');
    this.plans = db.container('plans');
    this.checkIns = db.container('checkins');
    this.goals = db.container('goals');
  }

  async getPlan(id: string): Promise<StoredWeekPlan | undefined> {
    const { resource } = await this.plans.item(id, id).read<WeekPlan & { _etag: string }>();
    return resource ? fromCosmos(resource) : undefined;
  }

  async createPlan(plan: WeekPlan): Promise<boolean> {
    try {
      await this.plans.items.create(plan);
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 409) return false;
      throw err;
    }
  }

  async replacePlan(plan: WeekPlan, version: string): Promise<'ok' | 'conflict' | 'missing'> {
    try {
      await this.plans.item(plan.id, plan.id).replace(plan, { accessCondition: { type: 'IfMatch', condition: version } });
      return 'ok';
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 412) return 'conflict';
      if (code === 404) return 'missing';
      throw err;
    }
  }

  async listPacts(): Promise<StoredPact[]> {
    const { resources } = await this.pacts.items.query<Pact & { _etag: string }>('SELECT * FROM c ORDER BY c.createdAt').fetchAll();
    return resources.map(fromCosmos);
  }

  async getPact(id: string): Promise<StoredPact | undefined> {
    const { resource } = await this.pacts.item(id, id).read<Pact & { _etag: string }>();
    return resource ? fromCosmos(resource) : undefined;
  }

  async createPact(pact: Pact): Promise<boolean> {
    try {
      await this.pacts.items.create(pact);
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 409) return false;
      throw err;
    }
  }

  async replacePact(pact: Pact, version: string): Promise<'ok' | 'conflict' | 'missing'> {
    try {
      await this.pacts.item(pact.id, pact.id).replace(pact, { accessCondition: { type: 'IfMatch', condition: version } });
      return 'ok';
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 412) return 'conflict';
      if (code === 404) return 'missing';
      throw err;
    }
  }

  async deletePact(id: string): Promise<boolean> {
    try {
      await this.pacts.item(id, id).delete();
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 404) return false;
      throw err;
    }
  }

  async addWork<T>(box: Box, id: string, payload: T): Promise<boolean> {
    const at = new Date().toISOString();
    const item: WorkItem<T> = { id, payload, state: 'pending', attempts: 0, createdAt: at, updatedAt: at };
    try {
      await this.work[box].items.create(item);
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === 409) return false; // already exists
      throw err;
    }
  }

  async claimWork<T>(box: Box, id: string, staleBefore: string): Promise<WorkItem<T> | undefined> {
    const ref = this.work[box].item(id, id);
    const { resource, etag } = await ref.read<WorkItem<T>>();
    if (!resource || !claimable(resource, staleBefore)) return undefined;
    const claimed: WorkItem<T> = { ...resource, attempts: resource.attempts + 1, updatedAt: new Date().toISOString() };
    try {
      await ref.replace(claimed, { accessCondition: { type: 'IfMatch', condition: etag! } });
      return claimed;
    } catch (err) {
      if ((err as { code?: number }).code === 412) return undefined; // someone else claimed it first
      throw err;
    }
  }

  async finishWork(box: Box, id: string, result: WorkResult): Promise<void> {
    const ref = this.work[box].item(id, id);
    for (let i = 0; i < 5; i++) {
      const { resource, etag } = await ref.read<WorkItem>();
      if (!resource) return;
      const { lastError: _drop, ...rest } = resource;
      const next: WorkItem = {
        ...rest,
        state: result.state,
        updatedAt: new Date().toISOString(),
        ...(result.state === 'done' ? {} : { lastError: result.error.slice(0, 1000) }),
      };
      try {
        await ref.replace(next, { accessCondition: { type: 'IfMatch', condition: etag! } });
        return;
      } catch (err) {
        if ((err as { code?: number }).code !== 412) throw err;
      }
    }
    throw new Error(`Cosmos write contention on ${box}/${id}`);
  }

  async listStaleWork(box: Box, before: string, limit: number): Promise<string[]> {
    const { resources } = await this.work[box].items
      .query<string>({
        query: 'SELECT TOP @limit VALUE c.id FROM c WHERE c["state"] = "pending" AND c.updatedAt < @before ORDER BY c.updatedAt',
        parameters: [
          { name: '@limit', value: limit },
          { name: '@before', value: before },
        ],
      })
      .fetchAll();
    return resources;
  }

  async getWork(box: Box, id: string): Promise<WorkItem | undefined> {
    const { resource } = await this.work[box].item(id, id).read<WorkItem>();
    return resource;
  }

  recordSent(r: Parameters<Store['recordSent']>[0]): Promise<void> {
    return mutate<MessageRecord>(this.messages, r.wamid, { id: r.wamid, statuses: {} }, (m) => ({
      ...m,
      to: r.to,
      requestId: r.requestId,
      template: r.template,
      reference: r.reference,
      sentAt: new Date().toISOString(),
    }));
  }

  recordStatus(s: Parameters<Store['recordStatus']>[0]): Promise<void> {
    return mutate<MessageRecord>(this.messages, s.wamid, { id: s.wamid, statuses: {} }, (m) => applyStatus(m, s));
  }

  async getMessage(wamid: string): Promise<MessageRecord | undefined> {
    const { resource } = await this.messages.item(wamid, wamid).read<MessageRecord>();
    return resource;
  }

  async isOptedOut(phone: string): Promise<boolean> {
    const { resource } = await this.contacts.item(phone, phone).read<ContactRecord>();
    return resource?.optedOut ?? false;
  }

  setOptOut(phone: string, optedOut: boolean): Promise<void> {
    return mutate<ContactRecord>(this.contacts, phone, { id: phone, optedOut: false }, (c) => ({
      ...c,
      optedOut,
      optOutChangedAt: new Date().toISOString(),
    }));
  }

  recordInbound(phone: string, at: string): Promise<void> {
    return mutate<ContactRecord>(this.contacts, phone, { id: phone, optedOut: false }, (c) => ({ ...c, lastInboundAt: at }));
  }

  async getContact(phone: string): Promise<ContactRecord | undefined> {
    const { resource } = await this.contacts.item(phone, phone).read<ContactRecord>();
    return resource;
  }

  saveChat(phone: string, chat: ChatTurn[]): Promise<void> {
    return mutate<ContactRecord>(this.contacts, phone, { id: phone, optedOut: false }, (c) => ({ ...c, chat }));
  }

  savePlanning(phone: string, planning: PlanningState | undefined): Promise<void> {
    return mutate<ContactRecord>(this.contacts, phone, { id: phone, optedOut: false }, ({ planning: _drop, ...c }) => ({ ...c, ...(planning ? { planning } : {}) }));
  }

  async getPlannerPeople(): Promise<StoredPlannerPeople | undefined> {
    const { resource } = await this.plans.item(PLANNER_PEOPLE_ID, PLANNER_PEOPLE_ID).read<{ id: string; people: PlannerPeople['people'] } & { _etag: string }>();
    return resource ? { people: resource.people, version: resource._etag } : undefined;
  }

  async savePlannerPeople(people: PlannerPeople, version?: string): Promise<'ok' | 'conflict' | 'missing'> {
    const doc = { id: PLANNER_PEOPLE_ID, type: 'planner-people', people: people.people };
    try {
      if (version === undefined) await this.plans.items.create(doc);
      else await this.plans.item(doc.id, doc.id).replace(doc, { accessCondition: { type: 'IfMatch', condition: version } });
      return 'ok';
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 409 || code === 412) return 'conflict';
      if (code === 404) return 'missing';
      throw err;
    }
  }

  async getGoalWeek(id: string): Promise<StoredGoalWeek | undefined> {
    const { resource } = await this.goals.item(id, id).read<GoalWeek & { _etag: string }>();
    return resource ? fromCosmos(resource) : undefined;
  }

  async saveGoalWeek(week: GoalWeek, version?: string): Promise<'ok' | 'conflict' | 'missing'> {
    const { version: _v, ...doc } = week as GoalWeek & { version?: string };
    try {
      if (version === undefined) await this.goals.items.create(doc);
      else await this.goals.item(doc.id, doc.id).replace(doc, { accessCondition: { type: 'IfMatch', condition: version } });
      return 'ok';
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 409 || code === 412) return 'conflict';
      if (code === 404) return 'missing';
      throw err;
    }
  }

  async getGoalYear(id: string): Promise<StoredGoalYear | undefined> {
    const { resource } = await this.goals.item(id, id).read<GoalYear & { _etag: string }>();
    return resource ? fromCosmos(resource) : undefined;
  }

  async saveGoalYear(year: GoalYear, version?: string): Promise<'ok' | 'conflict' | 'missing'> {
    const { version: _v, ...doc } = year as GoalYear & { version?: string };
    try {
      if (version === undefined) await this.goals.items.create(doc);
      else await this.goals.item(doc.id, doc.id).replace(doc, { accessCondition: { type: 'IfMatch', condition: version } });
      return 'ok';
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 409 || code === 412) return 'conflict';
      if (code === 404) return 'missing';
      throw err;
    }
  }

  async listGoalWeeks(pactId: string, memberId: string, limit: number): Promise<StoredGoalWeek[]> {
    const { resources } = await this.goals.items
      .query<GoalWeek & { _etag: string }>({
        // IS_DEFINED(weekStart): resolution years (type 'year') share the container and have none.
        query: 'SELECT TOP @n * FROM c WHERE c.pactId = @pact AND c.memberId = @member AND IS_DEFINED(c.weekStart) ORDER BY c.weekStart DESC',
        parameters: [
          { name: '@n', value: limit },
          { name: '@pact', value: pactId },
          { name: '@member', value: memberId },
        ],
      })
      .fetchAll();
    return resources.map(fromCosmos);
  }

  async listOwed(pactId: string): Promise<CheckIn[]> {
    const { resources } = await this.checkIns.items
      .query<CheckIn>({
        query: 'SELECT * FROM c WHERE c.pactId = @pact AND c["status"] = "missed" AND NOT IS_DEFINED(c.owed.paidAt) ORDER BY c.date',
        parameters: [{ name: '@pact', value: pactId }],
      })
      .fetchAll();
    return resources.map(clean);
  }

  async putCheckIn(c: CheckIn): Promise<void> {
    await this.checkIns.items.upsert(c);
  }

  async listCheckIns(pactId: string, weekStart: string): Promise<CheckIn[]> {
    const { resources } = await this.checkIns.items
      .query<CheckIn>({
        query: 'SELECT * FROM c WHERE c.pactId = @pact AND c.weekStart = @week ORDER BY c.date',
        parameters: [
          { name: '@pact', value: pactId },
          { name: '@week', value: weekStart },
        ],
      })
      .fetchAll();
    return resources.map(clean);
  }

  addUsage(e: UsageEntry): Promise<void> {
    const month = e.at.slice(0, 7);
    // Every member of a pact writes the same document: mutate retries on a concurrent write.
    return mutate<UsageMonth>(this.plans, usageId(e.owner.pactId, month), emptyUsageMonth(e.owner.pactId, month), (u) => addUsage(u, e));
  }

  async getUsage(pactId: string, month: string): Promise<UsageMonth | undefined> {
    const { resource } = await this.plans.item(usageId(pactId, month), usageId(pactId, month)).read<UsageMonth & { _etag: string }>();
    if (!resource) return undefined;
    const { version: _v, ...usage } = fromCosmos(resource);
    return usage;
  }
}

/** A check-in without Cosmos's system fields. */
function clean({ id, pactId, memberId, date, weekStart, status, swappedTo, owed, at, via, messageId }: CheckIn): CheckIn {
  return { id, pactId, memberId, date, weekStart, status, at, via, messageId, ...(swappedTo ? { swappedTo } : {}), ...(owed ? { owed } : {}) };
}

async function mutate<T extends { id: string }>(container: Container, id: string, initial: T, fn: (cur: T) => T, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    const { resource, etag } = await container.item(id, id).read<T>();
    try {
      if (!resource) {
        await container.items.create(fn(initial));
      } else {
        await container.item(id, id).replace(fn(resource), { accessCondition: { type: 'IfMatch', condition: etag! } });
      }
      return;
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code !== 409 && code !== 412) throw err; // conflict / precondition failed => retry
    }
  }
  throw new Error(`Cosmos write contention on ${container.id}/${id}`);
}

/** Drop Cosmos system fields; the ETag becomes the pact's version. */
/** Drop Cosmos system fields; the ETag becomes `version`. */
function fromCosmos<T extends { id: string }>(doc: T & { _etag: string }): T & { version: string } {
  const { _etag, _rid, _self, _ts, _attachments, ...rest } = doc as T & Record<string, unknown> & { _etag: string };
  void _rid, _self, _ts, _attachments;
  return { ...(rest as unknown as T), version: _etag };
}
