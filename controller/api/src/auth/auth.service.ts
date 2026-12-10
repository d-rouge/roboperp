import {
  BadRequestException, HttpException, HttpStatus, Injectable, Logger,
  OnModuleDestroy, OnModuleInit, UnauthorizedException,
} from '@nestjs/common';
import { readAuthSettings, type AuthSettings } from './auth-config.js';
import { AuthRepository } from './auth.repository.js';
import { dummyPassword, hashPassword, verifyPassword, type StoredPassword } from './password.js';
import { createSessionToken, hashSessionToken } from './session.js';
import type { AuthRequestContext, AuthenticatedUser, IssuedSession } from './auth.types.js';

const MAX_FAILED_ATTEMPTS = 10;
// A single address may rotate user names, so the account limit alone is not
// enough to stop password guessing.
const MAX_FAILED_ATTEMPTS_PER_ADDRESS = 20;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_ATTEMPTS = 2_000;

interface FailureWindow {
  count: number;
  resetAt: number;
}

@Injectable()
export class AuthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuthService.name);
  private readonly repository = new AuthRepository();
  private readonly settings: AuthSettings = readAuthSettings();
  private readonly failures = new Map<string, FailureWindow>();
  private readonly addressFailures = new Map<string, FailureWindow>();

  get loginRequired(): boolean {
    return this.settings.enabled;
  }

  get cookieSecure(): boolean {
    return this.settings.cookieSecure;
  }

  get sessionTtlMs(): number {
    return this.settings.sessionTtlMs;
  }

  async onModuleInit(): Promise<void> {
    if (!this.settings.enabled) {
      this.logger.warn('Controller login is disabled; set CONTROLLER_AUTH=required before exposing the API');
      return;
    }
    await this.repository.ensureIndexes();
    await this.seedAdministrator();
  }

  async onModuleDestroy(): Promise<void> {
    await this.repository.close();
  }

  /**
   * The environment is the source of truth for the administrator account so a
   * rotation only needs `CONTROLLER_ADMIN_PASSWORD` plus a restart.
   */
  private async seedAdministrator(): Promise<void> {
    const { adminUsername, adminPassword } = this.settings;
    if (!adminPassword) throw new Error('CONTROLLER_ADMIN_PASSWORD is required when login is enabled');
    const users = this.repository.users();
    const existing = await users.findOne({ _id: adminUsername });
    if (existing && existing.disabled !== true &&
      await verifyPassword(adminPassword, { salt: existing.passwordSalt, hash: existing.passwordHash })) {
      this.logger.log(`Administrator credentials unchanged for "${adminUsername}"`);
      return;
    }
    const stored: StoredPassword = await hashPassword(adminPassword);
    const now = new Date();
    await users.updateOne(
      { _id: adminUsername },
      {
        $set: { passwordSalt: stored.salt, passwordHash: stored.hash, updatedAt: now },
        $setOnInsert: { createdAt: now },
        $unset: { disabled: '' },
      },
      { upsert: true },
    );
    this.logger.log(
      `Administrator credentials ${existing ? 'updated' : 'created'} for "${adminUsername}"`,
    );
  }

  async login(username: string, password: string, context: AuthRequestContext): Promise<IssuedSession> {
    if (!this.settings.enabled) {
      throw new BadRequestException('Login is not enabled on this controller');
    }
    const account = normalizeUsername(username);
    if (account === undefined || password.length === 0 || password.length > 1024) {
      throw new UnauthorizedException('Invalid username or password');
    }
    const address = context.ip ?? 'unknown';
    const attemptKey = `${address}|${account}`;
    this.assertNotThrottled(this.failures, attemptKey, MAX_FAILED_ATTEMPTS, `"${account}" from ${address}`);
    this.assertNotThrottled(this.addressFailures, address, MAX_FAILED_ATTEMPTS_PER_ADDRESS, `address ${address}`);
    const user = await this.repository.users().findOne({ _id: account });
    const stored = user ? { salt: user.passwordSalt, hash: user.passwordHash } : await dummyPassword();
    const matches = await verifyPassword(password, stored);
    if (!user || user.disabled === true || !matches) {
      this.recordFailure(this.failures, attemptKey);
      this.recordFailure(this.addressFailures, address);
      const reason = !user ? 'unknown user' : user.disabled === true ? 'disabled account' : 'password mismatch';
      this.logger.warn(`Sign-in failed for "${account}" from ${address}: ${reason}`);
      throw new UnauthorizedException('Invalid username or password');
    }
    this.failures.delete(attemptKey);
    this.addressFailures.delete(address);
    this.logger.log(`Sign-in succeeded for "${account}" from ${address}`);
    const token = createSessionToken();
    const expiresAt = new Date(Date.now() + this.settings.sessionTtlMs);
    await this.repository.sessions().insertOne({
      _id: hashSessionToken(token),
      username: account,
      createdAt: new Date(),
      expiresAt,
      ...(context.ip === undefined ? {} : { ip: context.ip }),
      ...(context.userAgent === undefined ? {} : { userAgent: context.userAgent.slice(0, 256) }),
    });
    return { token, expiresAt, user: { username: account } };
  }

  async authenticate(token: string): Promise<AuthenticatedUser | null> {
    const id = hashSessionToken(token);
    const sessions = this.repository.sessions();
    const session = await sessions.findOne({ _id: id });
    if (!session) return null;
    if (session.expiresAt.getTime() <= Date.now()) {
      await sessions.deleteOne({ _id: id });
      return null;
    }
    const user = await this.repository.users().findOne({ _id: session.username });
    if (!user || user.disabled === true) return null;
    return { username: session.username };
  }

  async logout(token: string): Promise<void> {
    await this.repository.sessions().deleteOne({ _id: hashSessionToken(token) });
  }

  private assertNotThrottled(
    store: Map<string, FailureWindow>,
    key: string,
    limit: number,
    label: string,
  ): void {
    const window = store.get(key);
    if (!window) return;
    if (window.resetAt <= Date.now()) {
      store.delete(key);
      return;
    }
    if (window.count < limit) return;
    const retryAfterSeconds = Math.max(1, Math.ceil((window.resetAt - Date.now()) / 1000));
    this.logger.warn(`Sign-in throttled for ${label} for another ${retryAfterSeconds}s`);
    throw new HttpException(
      { statusCode: HttpStatus.TOO_MANY_REQUESTS, message: 'Too many failed sign-in attempts; retry later', retryAfterSeconds },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private recordFailure(store: Map<string, FailureWindow>, key: string): void {
    if (store.size >= MAX_TRACKED_ATTEMPTS) prune(store);
    const current = store.get(key);
    if (!current || current.resetAt <= Date.now()) {
      store.set(key, { count: 1, resetAt: Date.now() + ATTEMPT_WINDOW_MS });
      return;
    }
    current.count += 1;
  }
}

function prune(store: Map<string, FailureWindow>): void {
  const now = Date.now();
  for (const [key, window] of store) {
    if (window.resetAt <= now) store.delete(key);
  }
}

function normalizeUsername(username: string): string | undefined {
  const normalized = username.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{2,63}$/.test(normalized) ? normalized : undefined;
}
