import { createHash, randomBytes } from 'node:crypto';

export const SESSION_COOKIE_NAME = 'controller_session';
export const SESSION_TOKEN_BYTES = 32;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Opaque bearer value handed to the browser; never stored server side. */
export function createSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString('base64url');
}

/** Only the digest is persisted, so a database leak cannot be replayed. */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    if (name === '' || name in cookies) continue;
    const rawValue = part.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

export function readSessionToken(cookieHeader: string | undefined): string | undefined {
  const token = parseCookieHeader(cookieHeader)[SESSION_COOKIE_NAME];
  return token !== undefined && SESSION_TOKEN_PATTERN.test(token) ? token : undefined;
}
