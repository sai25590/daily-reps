import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Validates Meta's X-Hub-Signature-256 header ("sha256=<hex>") against the raw request body.
 * Must be computed over the exact bytes received, never over re-serialized JSON.
 */
export function isValidSignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const received = Buffer.from(header.slice('sha256='.length), 'hex');
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** Constant-time string comparison (for API keys / verify tokens). */
export function safeEqual(a: string | undefined, b: string): boolean {
  if (a === undefined) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
