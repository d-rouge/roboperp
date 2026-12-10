import { randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { promisify } from 'node:util';

// `promisify` narrows to the overload without options, so the signature is
// restated to keep the scrypt cost parameters typed.
const scrypt = promisify(scryptCallback) as (
  password: string, salt: Buffer, keylen: number, options: ScryptOptions,
) => Promise<Buffer>;

export const PASSWORD_KEY_LENGTH = 64;
const PASSWORD_SALT_BYTES = 16;
// 128 * N * r bytes of memory: keep `maxmem` above the default 32 MiB ceiling.
const SCRYPT_PARAMETERS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export interface StoredPassword {
  salt: string;
  hash: string;
}

async function derive(password: string, salt: Buffer): Promise<Buffer> {
  return scrypt(password.normalize('NFKC'), salt, PASSWORD_KEY_LENGTH, SCRYPT_PARAMETERS);
}

export async function hashPassword(password: string): Promise<StoredPassword> {
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  return { salt: salt.toString('base64'), hash: (await derive(password, salt)).toString('base64') };
}

export async function verifyPassword(password: string, stored: StoredPassword): Promise<boolean> {
  const salt = Buffer.from(stored.salt, 'base64');
  const expected = Buffer.from(stored.hash, 'base64');
  if (salt.length === 0 || expected.length !== PASSWORD_KEY_LENGTH) return false;
  const actual = await derive(password, salt);
  return timingSafeEqual(actual, expected);
}

let dummy: Promise<StoredPassword> | undefined;

/**
 * Hashing a throwaway password keeps the sign-in path timing comparable when
 * the requested account does not exist, without embedding a hash literal.
 */
export function dummyPassword(): Promise<StoredPassword> {
  dummy ??= hashPassword('controller-sign-in-timing-placeholder');
  return dummy;
}
