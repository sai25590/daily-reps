// Subset of the WhatsApp Cloud API webhook payload that this service consumes.
// https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples

export interface WebhookPayload {
  object: string;
  entry?: Array<{
    id: string;
    changes?: Array<{ field: string; value: ChangeValue }>;
  }>;
}

export interface ChangeValue {
  messaging_product?: 'whatsapp';
  metadata?: { display_phone_number: string; phone_number_id: string };
  contacts?: Array<{ wa_id: string; profile?: { name?: string } }>;
  messages?: InboundMessage[];
  statuses?: MessageStatus[];
}

export interface InboundMessage {
  id: string;
  from: string;
  timestamp: string;
  type: string;
  text?: { body: string };
  button?: { text: string; payload?: string };
  interactive?: Record<string, unknown>;
}

export type DeliveryStatus = 'sent' | 'delivered' | 'read' | 'failed';

export interface MessageStatus {
  id: string; // wamid
  status: DeliveryStatus;
  timestamp: string;
  recipient_id: string;
  errors?: Array<{ code: number; title: string; message?: string; error_data?: { details?: string } }>;
}

/** Normalized events placed on the inbound queue. */
export type InboundEvent =
  | {
      kind: 'status';
      wamid: string;
      status: DeliveryStatus;
      timestamp: string;
      recipientId: string;
      errors?: MessageStatus['errors'];
    }
  | {
      kind: 'message';
      messageId: string;
      from: string;
      timestamp: string;
      type: string;
      text?: string;
      /** A tapped quick-reply button's payload, e.g. `done:2026-12-07` from a morning card. */
      payload?: string;
    };

/**
 * Request placed on the outbound queue: a template (allowed any time), or plain text (a reply, only
 * allowed within 24 hours of the person's last message to the number).
 */
export type OutboundNotification = {
  requestId: string;
  to: string;
  reference?: string;
} & ({ template: TemplateMessage; text?: never } | { text: string; template?: never });

export interface TemplateMessage {
  name: string;
  language: string;
  components?: unknown[];
}

/** Flatten a webhook payload into one event per message/status, with a stable dedupe id. */
export function extractEvents(payload: WebhookPayload): Array<{ dedupeId: string; event: InboundEvent }> {
  const out: Array<{ dedupeId: string; event: InboundEvent }> = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'messages') continue;
      const v = change.value;
      for (const s of v.statuses ?? []) {
        out.push({
          dedupeId: `status:${s.id}:${s.status}`,
          event: {
            kind: 'status',
            wamid: s.id,
            status: s.status,
            timestamp: s.timestamp,
            recipientId: s.recipient_id,
            errors: s.errors,
          },
        });
      }
      for (const m of v.messages ?? []) {
        out.push({
          dedupeId: `message:${m.id}`,
          event: {
            kind: 'message',
            messageId: m.id,
            from: m.from,
            timestamp: m.timestamp,
            type: m.type,
            text: m.text?.body ?? m.button?.text,
            ...(m.button?.payload ? { payload: m.button.payload } : {}),
          },
        });
      }
    }
  }
  return out;
}
