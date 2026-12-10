import { describe, expect, it } from 'vitest';
import {
  SESSION_COOKIE_NAME, createSessionToken, hashSessionToken, parseCookieHeader, readSessionToken,
} from './session.js';

describe('session tokens', () => {
  it('creates unpredictable base64url tokens and stores only their digest', () => {
    const first = createSessionToken();
    const second = createSessionToken();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first).not.toBe(second);
    expect(hashSessionToken(first)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSessionToken(first)).toBe(hashSessionToken(first));
    expect(hashSessionToken(first)).not.toBe(hashSessionToken(second));
  });
});

describe('cookie parsing', () => {
  it('keeps the first occurrence and decodes values', () => {
    expect(parseCookieHeader('a=1; b=%41%42; a=2; broken; c=')).toEqual({ a: '1', b: 'AB', c: '' });
    expect(parseCookieHeader(undefined)).toEqual({});
  });

  it('reads only well-formed session cookies', () => {
    const token = createSessionToken();
    expect(readSessionToken(`${SESSION_COOKIE_NAME}=${token}`)).toBe(token);
    expect(readSessionToken('other=1')).toBeUndefined();
    expect(readSessionToken(`${SESSION_COOKIE_NAME}=not-a-token`)).toBeUndefined();
    expect(readSessionToken(undefined)).toBeUndefined();
  });
});
