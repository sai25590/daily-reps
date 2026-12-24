import type { CheckIn } from '../checkin/model';
import type { Goal, GoalWeek, GoalYear, PlanItem, Resolution, StoredGoalWeek, StoredGoalYear } from '../goals/model';
import type { Pact, StoredPact } from '../pact/model';
import type { PlannerPeople, StoredPlannerPeople } from '../planner/model';
import type { StoredWeekPlan, WeekPlan } from '../plan/model';
import type { UsageEntry, UsageMonth } from '../usage/model';
import type { DeliveryStatus, MessageStatus } from '../whatsapp/types';

export interface MessageRecord {
  id: string; // wamid
  to?: string;
  requestId?: string;
  template?: string;
  reference?: string;
  sentAt?: string;
  /** Latest status by lifecycle order (sent < delivered < read; failed is terminal). */
  status?: DeliveryStatus;
  /** One entry per status; keyed so redelivered webhooks are idempotent. */
  statuses: Partial<Record<DeliveryStatus, { timestamp: string; errors?: MessageStatus['errors'] }>>;
}

export interface ContactRecord {
  /** contactId(line, phone): the phone number (wa_id) for workouts, `todo:<phone>` for the to-do number. */
  id: string;
  optedOut: boolean;
  optOutChangedAt?: string;
  lastInboundAt?: string;
  /** The last few questions and the coach's answers, so a follow-up question makes sense. */
  chat?: ChatTurn[];
  /** A week of goals being planned with the AI in the chat (src/goals/service.ts); unset when not planning. */
  planning?: PlanningState;
}

export interface PlanningState {
  /** The Monday of the week being planned (when setting resolutions: the Monday they started on). */
  weekStart: string;
  /** Set when this is a conversation about the year's resolutions, not a week: the year being set. */
  year?: number;
  startedAt: string;
  /** The planning conversation so far: the member's messages and the planner's questions or proposals. */
  turns: ChatTurn[];
  /** The planner's latest proposal, waiting for "ok". */
  draft?: { goals: Goal[]; days: Record<string, PlanItem[]>; summary: string; resolutions?: Resolution[] };
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

export type Box = 'inbox' | 'outbox';

/**
 * One unit of work in the inbox (webhook events from Meta) or outbox (messages to send).
 * The id is the dedupe key: a second item with the same id is never created.
 */
export interface WorkItem<T = unknown> {
  id: string;
  payload: T;
  state: 'pending' | 'done' | 'failed';
  /** Attempts started so far, counted when an attempt claims the item. */
  attempts: number;
  createdAt: string;
  /** Set on every change; a pending item whose updatedAt is old has been abandoned (crash, restart, failure). */
  updatedAt: string;
  lastError?: string;
}

export type WorkResult = { state: 'done' } | { state: 'pending' | 'failed'; error: string };

export interface Store {
  /** Create a pending item. Returns false, and changes nothing, if an item with this id already exists. */
  addWork<T>(box: Box, id: string, payload: T): Promise<boolean>;
  /**
   * Start an attempt. Only a pending item can be claimed, and only if it was never tried or was last
   * touched before `staleBefore` (ISO time): an attempt in progress is left alone. Of two concurrent
   * claims, one loses. Bumps attempts and updatedAt. Returns undefined if not claimed.
   */
  claimWork<T>(box: Box, id: string, staleBefore: string): Promise<WorkItem<T> | undefined>;
  finishWork(box: Box, id: string, result: WorkResult): Promise<void>;
  /** Ids of pending items not touched since `before` (ISO time), oldest first. */
  listStaleWork(box: Box, before: string, limit: number): Promise<string[]>;
  getWork(box: Box, id: string): Promise<WorkItem | undefined>;

  listPacts(): Promise<StoredPact[]>;
  getPact(id: string): Promise<StoredPact | undefined>;
  /** Returns false, and changes nothing, if a pact with this id exists. */
  createPact(pact: Pact): Promise<boolean>;
  /** Replace only if the stored version is still `version`: 'conflict' means someone saved in between. */
  replacePact(pact: Pact, version: string): Promise<'ok' | 'conflict' | 'missing'>;
  deletePact(id: string): Promise<boolean>;

  getPlan(id: string): Promise<StoredWeekPlan | undefined>;
  /** false if a plan with this id exists already. */
  createPlan(plan: WeekPlan): Promise<boolean>;
  replacePlan(plan: WeekPlan, version: string): Promise<'ok' | 'conflict' | 'missing'>;

  recordSent(r: { wamid: string; to: string; requestId: string; template: string; reference?: string }): Promise<void>;
  recordStatus(s: { wamid: string; status: DeliveryStatus; timestamp: string; errors?: MessageStatus['errors'] }): Promise<void>;
  getMessage(wamid: string): Promise<MessageRecord | undefined>;
  isOptedOut(phone: string): Promise<boolean>;
  setOptOut(phone: string, optedOut: boolean): Promise<void>;
  recordInbound(phone: string, at: string): Promise<void>;
  getContact(phone: string): Promise<ContactRecord | undefined>;
  /** Replace the contact's chat history. */
  saveChat(phone: string, chat: ChatTurn[]): Promise<void>;
  /** Set or clear (undefined) the goals planning conversation. */
  savePlanning(phone: string, planning: PlanningState | undefined): Promise<void>;

  /** Everyone on the weekly planner without a pact (src/planner), or undefined before the first is added. */
  getPlannerPeople(): Promise<StoredPlannerPeople | undefined>;
  /** Without `version`: create, 'conflict' if it exists. With it: replace only if still that version. */
  savePlannerPeople(people: PlannerPeople, version?: string): Promise<'ok' | 'conflict' | 'missing'>;

  getGoalWeek(id: string): Promise<StoredGoalWeek | undefined>;
  /** Without `version`: create, 'conflict' if it exists. With it: replace only if still that version. */
  saveGoalWeek(week: GoalWeek, version?: string): Promise<'ok' | 'conflict' | 'missing'>;
  /** A member's goal weeks in a pact, newest first (never their resolution years, kept in the same container). */
  listGoalWeeks(pactId: string, memberId: string, limit: number): Promise<StoredGoalWeek[]>;
  getGoalYear(id: string): Promise<StoredGoalYear | undefined>;
  /** Without `version`: create, 'conflict' if it exists. With it: replace only if still that version. */
  saveGoalYear(year: GoalYear, version?: string): Promise<'ok' | 'conflict' | 'missing'>;

  /** Create or replace the member's check-in for that day. */
  putCheckIn(c: CheckIn): Promise<void>;
  /** Every member's check-ins for one week of a pact (by the Monday of each member's day). */
  listCheckIns(pactId: string, weekStart: string): Promise<CheckIn[]>;
  /** Every miss in a pact that isn't paid yet, oldest first. */
  listOwed(pactId: string): Promise<CheckIn[]>;

  /** Add one model call to its pact's month (src/usage). */
  addUsage(e: UsageEntry): Promise<void>;
  /** A pact's model use in one UTC month (YYYY-MM), or undefined if nothing was used. */
  getUsage(pactId: string, month: string): Promise<UsageMonth | undefined>;
}

/** Shared claim rule: pending, and either never tried or idle since `staleBefore`. */
export function claimable(item: WorkItem, staleBefore: string): boolean {
  return item.state === 'pending' && (item.attempts === 0 || item.updatedAt < staleBefore);
}

const RANK: Record<DeliveryStatus, number> = { sent: 1, delivered: 2, read: 3, failed: 4 };

/** Pure merge used by every store implementation. */
export function applyStatus(
  rec: MessageRecord,
  s: { status: DeliveryStatus; timestamp: string; errors?: MessageStatus['errors'] },
): MessageRecord {
  const statuses = { ...rec.statuses, [s.status]: { timestamp: s.timestamp, ...(s.errors ? { errors: s.errors } : {}) } };
  const status = !rec.status || RANK[s.status] > RANK[rec.status] ? s.status : rec.status;
  return { ...rec, statuses, status };
}
