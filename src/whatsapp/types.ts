import type { Line } from './lines';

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
  /** A tap on a button of an interactive message the app sent (inside the 24-hour window). */
  interactive?: { type?: string; button_reply?: { id: string; title: string } };
  /** Set when the person swiped to reply to (quoted) one of the app's messages: that message's wamid. */
  context?: { id?: string; from?: string };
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
      /** Which of the business's numbers it was sent to (Meta's phone number id); picks the line. */
      phoneNumberId?: string;
      timestamp: string;
      type: string;
      text?: string;
      /** A tapped quick-reply button's payload, e.g. `done:2026-12-07` from a morning card. */
      payload?: string;
      /** The wamid of the message they quoted (swiped to reply to), if any. */
      replyTo?: string;
    };

/**
 * Request placed on the outbound queue: a template (allowed any time), or text (only allowed within 24 hours
 * of the person's last message to the number). Text with `buttons` goes as an interactive message with
 * up to 3 reply buttons; a tap comes back with the button's id as the payload.
 */
export type OutboundNotification = {
  requestId: string;
  to: string;
  reference?: string;
  /** Which number sends it. Default: workouts. */
  line?: Line;
} & ({ template: TemplateMessage; text?: never; buttons?: never } | { text: string; buttons?: ReplyButton[]; template?: never });

/** A reply button: `id` comes back when tapped (at most 256 characters), `title` is shown (at most 20). */
export interface ReplyButton {
  id: string;
  title: string;
}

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
            ...(v.metadata?.phone_number_id ? { phoneNumberId: v.metadata.phone_number_id } : {}),
            timestamp: m.timestamp,
            type: m.type,
            text: m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title,
            ...(m.button?.payload ? { payload: m.button.payload } : m.interactive?.button_reply?.id ? { payload: m.interactive.button_reply.id } : {}),
            ...(m.context?.id ? { replyTo: m.context.id } : {}),
          },
        });
      }
    }
  }
  return out;
}
