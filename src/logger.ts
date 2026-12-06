import pino from 'pino';

/** Mask a phone number for logs: 15551234567 -> 1555*****67 */
export function maskPhone(phone: string | undefined): string | undefined {
  if (!phone) return phone;
  if (phone.length <= 6) return '*'.repeat(phone.length);
  return phone.slice(0, 4) + '*'.repeat(phone.length - 6) + phone.slice(-2);
}

export function createLogger(level: string) {
  return pino({
    level,
    redact: {
      paths: ['req.headers.authorization', 'req.headers["x-api-key"]', 'req.headers["x-hub-signature-256"]'],
      censor: '[redacted]',
    },
  });
}

export type Logger = pino.Logger;
