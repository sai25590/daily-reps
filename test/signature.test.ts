import { describe, expect, it } from 'vitest';
import { isValidSignature, safeEqual } from '../src/whatsapp/signature';
import { sign } from './helpers';

describe('isValidSignature', () => {
  const body = '{"object":"whatsapp_business_account"}';

  it('accepts a correct signature', () => {
    expect(isValidSignature(Buffer.from(body), sign(body, 's3cret'), 's3cret')).toBe(true);
  });

  it('rejects a wrong secret, tampered body, missing or malformed header', () => {
    expect(isValidSignature(Buffer.from(body), sign(body, 'other'), 's3cret')).toBe(false);
    expect(isValidSignature(Buffer.from(body + ' '), sign(body, 's3cret'), 's3cret')).toBe(false);
    expect(isValidSignature(Buffer.from(body), undefined, 's3cret')).toBe(false);
    expect(isValidSignature(Buffer.from(body), 'sha1=abc', 's3cret')).toBe(false);
    expect(isValidSignature(Buffer.from(body), 'sha256=zz', 's3cret')).toBe(false);
  });
});

describe('safeEqual', () => {
  it('compares strings', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('ab', 'abc')).toBe(false);
    expect(safeEqual(undefined, 'abc')).toBe(false);
  });
});
