import { createHmac, timingSafeEqual } from 'node:crypto';
import { addDays } from '../plan/model';

/** How long a "Show me how" link keeps working after the day it is for. */
export const LINK_DAYS = 14;

/**
 * Tokens for the workout page links on the morning card (`/w/<token>`, the card's Show me how button). A
 * token names a pact and the date whose plan it shows, signed so links can't be guessed or edited. The
 * signing key is derived from API_KEY, so there's no extra secret to manage; changing API_KEY ends old links.
 */
export class WorkoutLinks {
  private readonly key: Buffer;

  constructor(apiKey: string) {
    this.key = createHmac('sha256', apiKey).update('workout-link').digest();
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest().subarray(0, 16).toString('base64url');
  }

  /** The token for one pact's plan on one date (YYYY-MM-DD). */
  token(pactId: string, date: string): string {
    const body = Buffer.from(`${pactId}|${date}`).toString('base64url');
    return `${body}.${this.sign(body)}`;
  }

  /** The pact and date a token names, or undefined if it's malformed, tampered with or older than LINK_DAYS. */
  read(token: string, today: string): { pactId: string; date: string } | undefined {
    const m = /^([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{22})$/.exec(token);
    if (!m) return undefined;
    const [, body, sig] = m as unknown as [string, string, string];
    const want = Buffer.from(this.sign(body));
    if (want.length !== sig.length || !timingSafeEqual(want, Buffer.from(sig))) return undefined;
    const parts = /^(.+)\|(\d{4}-\d{2}-\d{2})$/.exec(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parts) return undefined;
    const [, pactId, date] = parts as unknown as [string, string, string];
    if (addDays(date, LINK_DAYS) < today) return undefined;
    return { pactId, date };
  }
}

/** How long a track-record link keeps working after the day it was sent. */
export const RECORD_LINK_DAYS = 30;

/**
 * Tokens for a member's track-record page (`/me/<token>`): sent when they text "stats" and with the Sunday
 * summary. A token names a pact, a member and the day it was issued, signed with a key of its own (derived
 * from API_KEY like the workout links', but never valid as one), so a link opens only that member's page.
 */
export class RecordLinks {
  private readonly key: Buffer;

  constructor(apiKey: string) {
    this.key = createHmac('sha256', apiKey).update('record-link').digest();
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest().subarray(0, 16).toString('base64url');
  }

  /** The token for a member's page, issued on `date` (YYYY-MM-DD). */
  token(pactId: string, memberId: string, date: string): string {
    const body = Buffer.from(JSON.stringify([pactId, memberId, date])).toString('base64url');
    return `${body}.${this.sign(body)}`;
  }

  /** The pact and member a token names, or undefined if it's malformed, tampered with or older than RECORD_LINK_DAYS. */
  read(token: string, today: string): { pactId: string; memberId: string } | undefined {
    const m = /^([A-Za-z0-9_-]{1,400})\.([A-Za-z0-9_-]{22})$/.exec(token);
    if (!m) return undefined;
    const [, body, sig] = m as unknown as [string, string, string];
    const want = Buffer.from(this.sign(body));
    if (want.length !== sig.length || !timingSafeEqual(want, Buffer.from(sig))) return undefined;
    let parts: unknown;
    try {
      parts = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return undefined;
    }
    if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((p) => typeof p === 'string')) return undefined;
    const [pactId, memberId, date] = parts as [string, string, string];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || addDays(date, RECORD_LINK_DAYS) < today) return undefined;
    return { pactId, memberId };
  }
}
