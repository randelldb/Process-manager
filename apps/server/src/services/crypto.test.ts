import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decrypt, encrypt } from './crypto.ts';

describe('crypto', () => {
  const key = randomBytes(32);

  it('round-trips a value', () => {
    const enc = encrypt('s3cret', key, 'id-1');
    expect(enc).not.toContain('s3cret');
    expect(decrypt(enc, key, 'id-1')).toBe('s3cret');
  });

  it('uses a fresh IV every time', () => {
    expect(encrypt('same', key)).not.toBe(encrypt('same', key));
  });

  it('rejects a wrong key, wrong AAD or tampered ciphertext', () => {
    const enc = encrypt('s3cret', key, 'id-1');
    expect(() => decrypt(enc, randomBytes(32), 'id-1')).toThrow();
    expect(() => decrypt(enc, key, 'id-2')).toThrow();
    const parts = enc.split(':');
    const data = Buffer.from(parts[3]!, 'base64');
    data[0] = data[0]! ^ 1;
    parts[3] = data.toString('base64');
    expect(() => decrypt(parts.join(':'), key, 'id-1')).toThrow();
  });
});
