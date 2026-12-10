const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;
const MINIMUM_PASSWORD_LENGTH = 16;
const MAXIMUM_SESSION_HOURS = 24 * 14;

export interface AuthSettings {
  enabled: boolean;
  adminUsername: string;
  adminPassword: string | undefined;
  sessionTtlMs: number;
  cookieSecure: boolean;
}

function booleanValue(value: string | undefined, fallback: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (normalized === undefined || normalized === '') return fallback;
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error('COOKIE_SECURE must be "true" or "false"');
}

/**
 * Login is mandatory by default in production and opt-in elsewhere, so local
 * development and the end-to-end suite keep running without a database-backed
 * account. `CONTROLLER_AUTH` makes the choice explicit in either direction.
 */
export function readAuthSettings(env: NodeJS.ProcessEnv = process.env): AuthSettings {
  const production = env.NODE_ENV === 'production';
  const mode = env.CONTROLLER_AUTH?.trim().toLowerCase();
  if (mode !== undefined && mode !== '' && mode !== 'required' && mode !== 'disabled') {
    throw new Error('CONTROLLER_AUTH must be "required" or "disabled"');
  }
  const enabled = mode === 'required' || (mode !== 'disabled' && production);

  // Sign-in lower-cases the submitted name, so the seeded account must match.
  const adminUsername = (env.CONTROLLER_ADMIN_USERNAME?.trim() || 'admin').toLowerCase();
  if (enabled && !USERNAME_PATTERN.test(adminUsername)) {
    throw new Error(
      'CONTROLLER_ADMIN_USERNAME must be 3-64 characters of letters, digits, dot, dash or underscore',
    );
  }

  const adminPassword = env.CONTROLLER_ADMIN_PASSWORD;
  if (enabled) {
    if (!adminPassword || adminPassword.length < MINIMUM_PASSWORD_LENGTH) {
      throw new Error(
        `CONTROLLER_ADMIN_PASSWORD must be set with at least ${MINIMUM_PASSWORD_LENGTH} characters when login is required`,
      );
    }
    // A stray space or a CRLF from an editor would otherwise look like a wrong
    // password at every sign-in attempt.
    if (adminPassword !== adminPassword.trim() || adminPassword.includes('\r')) {
      throw new Error(
        'CONTROLLER_ADMIN_PASSWORD must not contain leading or trailing whitespace or carriage returns',
      );
    }
    if (adminPassword.length > 1024) {
      throw new Error('CONTROLLER_ADMIN_PASSWORD must be at most 1024 characters');
    }
  }

  const rawHours = env.CONTROLLER_SESSION_HOURS?.trim();
  const hours = rawHours === undefined || rawHours === '' ? 12 : Number(rawHours);
  if (!Number.isInteger(hours) || hours < 1 || hours > MAXIMUM_SESSION_HOURS) {
    throw new Error(`CONTROLLER_SESSION_HOURS must be an integer between 1 and ${MAXIMUM_SESSION_HOURS}`);
  }

  return {
    enabled,
    adminUsername,
    adminPassword,
    sessionTtlMs: hours * 60 * 60 * 1000,
    cookieSecure: booleanValue(env.COOKIE_SECURE, production),
  };
}
