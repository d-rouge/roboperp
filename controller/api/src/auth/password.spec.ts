import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword, dummyPassword } from './password.js';

describe('password hashing', () => {
  it('accepts only the original password and uses a fresh salt', async () => {
    const first = await hashPassword('s3cret-passphrase');
    const second = await hashPassword('s3cret-passphrase');
    expect(first.hash).not.toBe(second.hash);
    expect(first.salt).not.toBe(second.salt);
    await expect(verifyPassword('s3cret-passphrase', first)).resolves.toBe(true);
    await expect(verifyPassword('s3cret-passphrasE', first)).resolves.toBe(false);
  });

  it('rejects malformed stored records instead of throwing', async () => {
    await expect(verifyPassword('anything', { salt: '', hash: '' })).resolves.toBe(false);
    await expect(verifyPassword('anything', { salt: 'AAAA', hash: 'AAAA' })).resolves.toBe(false);
  });

  it('exposes a reusable dummy record for timing equalisation', async () => {
    const [first, second] = await Promise.all([dummyPassword(), dummyPassword()]);
    expect(first).toBe(second);
  });
});
