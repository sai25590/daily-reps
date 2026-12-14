import { PermanentError, RetryableError } from '../errors';
import type { TemplateMessage } from './types';

// Graph API error codes that indicate throttling or temporary unavailability.
// https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 341, 80007, 130429, 131000, 131016, 131048, 131056, 133004]);

export class WhatsAppApiError extends Error {
  override name = 'WhatsAppApiError';
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly code: number | undefined,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface WhatsAppClientOptions {
  graphApiVersion: string;
  phoneNumberId: string;
  accessToken: string;
  maxAttempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class WhatsAppClient {
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: WhatsAppClientOptions) {
    this.maxAttempts = opts.maxAttempts ?? 4;
    this.baseDelayMs = opts.baseDelayMs ?? 500;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  // `from` is the sending number's phone number id; by default the one in the options (workouts).

  /** Send an approved template (works outside the 24h customer-service window). Returns the wamid. */
  sendTemplate(to: string, template: TemplateMessage, from?: string): Promise<string> {
    return this.send(from, {
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: template.name,
        language: { code: template.language },
        ...(template.components ? { components: template.components } : {}),
      },
    });
  }

  /** Send text with up to 3 reply buttons (only allowed within 24h of the user's last message). Returns the wamid. */
  sendButtons(to: string, body: string, buttons: Array<{ id: string; title: string }>, from?: string): Promise<string> {
    return this.send(from, {
      messaging_product: 'whatsapp',
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body.slice(0, 1024) },
        action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id.slice(0, 256), title: b.title.slice(0, 20) } })) },
      },
    });
  }

  /** Send free-form text (only allowed within 24h of the user's last message). Returns the wamid. */
  sendText(to: string, body: string, from?: string): Promise<string> {
    return this.send(from, { messaging_product: 'whatsapp', to, type: 'text', text: { body } });
  }

  private async send(from: string | undefined, payload: unknown): Promise<string> {
    const url = `https://graph.facebook.com/${this.opts.graphApiVersion}/${from ?? this.opts.phoneNumberId}/messages`;
    let lastError: WhatsAppApiError | undefined;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      let retryAfterMs: number | undefined;
      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.opts.accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const body = (await res.json().catch(() => ({}))) as GraphResponse;

        if (res.ok) {
          const wamid = body.messages?.[0]?.id;
          if (!wamid) throw new PermanentError('Graph API returned success without a message id');
          return wamid;
        }

        const code = body.error?.code;
        const retryable = res.status === 429 || res.status >= 500 || (code !== undefined && RETRYABLE_CODES.has(code));
        lastError = new WhatsAppApiError(
          `Graph API ${res.status}: ${body.error?.message ?? 'unknown error'}${code ? ` (code ${code})` : ''}`,
          res.status,
          code,
          retryable,
        );
        if (!retryable) throw new PermanentError(lastError.message, { cause: lastError });
        const ra = Number(res.headers.get('retry-after'));
        if (Number.isFinite(ra) && ra > 0) retryAfterMs = ra * 1000;
      } catch (err) {
        if (err instanceof PermanentError) throw err;
        if (!(err instanceof WhatsAppApiError)) {
          // Network error or timeout.
          lastError = new WhatsAppApiError(`Network error: ${(err as Error).message}`, 0, undefined, true);
        }
      }

      if (attempt < this.maxAttempts) {
        const backoff = this.baseDelayMs * 2 ** (attempt - 1);
        await this.sleep(retryAfterMs ?? backoff + Math.random() * backoff * 0.2);
      }
    }

    throw new RetryableError(lastError?.message ?? 'Graph API request failed', { cause: lastError });
  }
}

interface GraphResponse {
  messages?: Array<{ id: string }>;
  error?: { message?: string; code?: number; error_subcode?: number; fbtrace_id?: string };
}
