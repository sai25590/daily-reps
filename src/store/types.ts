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
  id: string; // phone number (wa_id)
  optedOut: boolean;
  optOutChangedAt?: string;
  lastInboundAt?: string;
}

export interface Store {
  recordSent(r: { wamid: string; to: string; requestId: string; template: string; reference?: string }): Promise<void>;
  recordStatus(s: { wamid: string; status: DeliveryStatus; timestamp: string; errors?: MessageStatus['errors'] }): Promise<void>;
  getMessage(wamid: string): Promise<MessageRecord | undefined>;
  isOptedOut(phone: string): Promise<boolean>;
  setOptOut(phone: string, optedOut: boolean): Promise<void>;
  recordInbound(phone: string, at: string): Promise<void>;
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
