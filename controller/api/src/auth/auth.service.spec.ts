import { HttpException, Logger, UnauthorizedException } from '@nestjs/common';
import { Db, MongoClient } from 'mongodb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service.js';
import { hashPassword } from './password.js';
import { hashSessionToken } from './session.js';

const PASSWORD = 'correct horse battery staple';

interface Collections {
  users: Record<string, ReturnType<typeof vi.fn>>;
  auth_sessions: Record<string, ReturnType<typeof vi.fn>>;
}

function mockDatabase(users: unknown, sessions: unknown[] = []): Collections {
  const collections: Collections = {
    users: {
      findOne: vi.fn(async () => users),
      updateOne: vi.fn(async () => ({ upsertedCount: 1 })),
    },
    auth_sessions: {
      createIndex: vi.fn(async () => 'expiresAt_1'),
      insertOne: vi.fn(async () => ({ insertedId: 'id' })),
      findOne: vi.fn(async () => sessions[0] ?? null),
      deleteOne: vi.fn(async () => ({ deletedCount: 1 })),
    },
  };
  vi.spyOn(MongoClient.prototype, 'db').mockImplementation(function (this: MongoClient) {
    return Object.assign(new Db(this, 'samplebot'), {
      collection: (name: keyof Collections) => collections[name],
    });
  });
  return collections;
}

async function withLoginRequired<T>(run: () => Promise<T>): Promise<T> {
  const previous = {
    CONTROLLER_AUTH: process.env.CONTROLLER_AUTH,
    CONTROLLER_ADMIN_PASSWORD: process.env.CONTROLLER_ADMIN_PASSWORD,
    CONTROLLER_ADMIN_USERNAME: process.env.CONTROLLER_ADMIN_USERNAME,
  };
  process.env.CONTROLLER_AUTH = 'required';
  process.env.CONTROLLER_ADMIN_PASSWORD = PASSWORD;
  delete process.env.CONTROLLER_ADMIN_USERNAME;
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('AuthService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('seeds the administrator once and reuses a matching password', async () => {
    await withLoginRequired(async () => {
      const stored = await hashPassword(PASSWORD);
      const collections = mockDatabase({
        _id: 'admin', passwordSalt: stored.salt, passwordHash: stored.hash,
        createdAt: new Date(), updatedAt: new Date(),
      });
      const service = new AuthService();
      await service.onModuleInit();
      expect(collections.users.updateOne).not.toHaveBeenCalled();
      await service.onModuleDestroy();
    });
  });

  it('replaces stored credentials when the configured password changed', async () => {
    await withLoginRequired(async () => {
      const stale = await hashPassword('an older administrator password');
      const collections = mockDatabase({
        _id: 'admin', passwordSalt: stale.salt, passwordHash: stale.hash,
        createdAt: new Date(), updatedAt: new Date(),
      });
      const service = new AuthService();
      await service.onModuleInit();
      expect(collections.users.updateOne).toHaveBeenCalledWith(
        { _id: 'admin' },
        expect.objectContaining({ $set: expect.objectContaining({ passwordSalt: expect.any(String) }) }),
        { upsert: true },
      );
      await service.onModuleDestroy();
    });
  });

  it('issues a session that stores only the token digest', async () => {
    await withLoginRequired(async () => {
      const stored = await hashPassword(PASSWORD);
      const collections = mockDatabase({
        _id: 'admin', passwordSalt: stored.salt, passwordHash: stored.hash,
        createdAt: new Date(), updatedAt: new Date(),
      });
      const service = new AuthService();
      const issued = await service.login(' Admin ', PASSWORD, { ip: '127.0.0.1', userAgent: 'vitest' });
      expect(issued.user).toEqual({ username: 'admin' });
      const [document] = collections.auth_sessions.insertOne.mock.calls[0] as [Record<string, unknown>];
      expect(document._id).toBe(hashSessionToken(issued.token));
      expect(JSON.stringify(document)).not.toContain(issued.token);
      expect(document).toMatchObject({ username: 'admin', ip: '127.0.0.1', userAgent: 'vitest' });
      await service.onModuleDestroy();
    });
  });

  it('rejects unknown accounts and wrong passwords with the same message', async () => {
    await withLoginRequired(async () => {
      const stored = await hashPassword(PASSWORD);
      mockDatabase({ _id: 'admin', passwordSalt: stored.salt, passwordHash: stored.hash, createdAt: new Date(), updatedAt: new Date() });
      const service = new AuthService();
      await expect(service.login('admin', 'wrong password', {})).rejects.toThrow('Invalid username or password');
      const messages: string[] = [];
      await service.login('nobody', 'wrong password', {}).catch((error: UnauthorizedException) => messages.push(error.message));
      expect(messages).toEqual(['Invalid username or password']);
      await service.onModuleDestroy();
    });
  });

  it('throttles repeated failures for the same account', async () => {
    await withLoginRequired(async () => {
      mockDatabase(null);
      const service = new AuthService();
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await expect(service.login('admin', 'wrong', { ip: '10.0.0.1' })).rejects.toBeInstanceOf(UnauthorizedException);
      }
      await expect(service.login('admin', 'wrong', { ip: '10.0.0.1' }))
        .rejects.toSatisfy((error: unknown) => error instanceof HttpException && error.getStatus() === 429);
      await expect(service.login('admin', PASSWORD, { ip: '10.0.0.2' })).rejects.toBeInstanceOf(HttpException);
      await service.onModuleDestroy();
    });
  });

  it('throttles an address that rotates user names', async () => {
    await withLoginRequired(async () => {
      mockDatabase(null);
      const service = new AuthService();
      const address = '203.0.113.9';
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await expect(service.login(`probe${attempt}`, 'wrong', { ip: address }))
          .rejects.toBeInstanceOf(UnauthorizedException);
      }
      await expect(service.login('probe99', 'wrong', { ip: address }))
        .rejects.toSatisfy((error: unknown) => error instanceof HttpException && error.getStatus() === 429);
      // Another address keeps its own budget.
      await expect(service.login('probe99', 'wrong', { ip: '198.51.100.7' }))
        .rejects.toBeInstanceOf(UnauthorizedException);
      await service.onModuleDestroy();
    });
  }, 30_000);

  it('drops expired sessions and disabled accounts', async () => {
    await withLoginRequired(async () => {
      const stored = await hashPassword(PASSWORD);
      let user: unknown = { _id: 'admin', passwordSalt: stored.salt, passwordHash: stored.hash, createdAt: new Date(), updatedAt: new Date() };
      const sessions: unknown[] = [{
        _id: hashSessionToken('x'), username: 'admin', createdAt: new Date(), expiresAt: new Date(Date.now() - 1000),
      }];
      const collections = mockDatabase(null, sessions);
      collections.users.findOne.mockImplementation(async () => user);
      const service = new AuthService();
      await expect(service.authenticate('x')).resolves.toBeNull();
      expect(collections.auth_sessions.deleteOne).toHaveBeenCalledWith({ _id: hashSessionToken('x') });

      sessions[0] = { _id: hashSessionToken('y'), username: 'admin', createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000) };
      await expect(service.authenticate('y')).resolves.toEqual({ username: 'admin' });
      user = { _id: 'admin', passwordSalt: stored.salt, passwordHash: stored.hash, createdAt: new Date(), updatedAt: new Date(), disabled: true };
      await expect(service.authenticate('y')).resolves.toBeNull();
      await service.onModuleDestroy();
    });
  });

  it('deletes the session digest on logout', async () => {
    await withLoginRequired(async () => {
      const collections = mockDatabase(null);
      const service = new AuthService();
      await service.logout('token-value');
      expect(collections.auth_sessions.deleteOne).toHaveBeenCalledWith({ _id: hashSessionToken('token-value') });
      await service.onModuleDestroy();
    });
  });

  it('logs the failure reason without the submitted password', async () => {
    await withLoginRequired(async () => {
      const stored = await hashPassword(PASSWORD);
      const admin = {
        _id: 'admin', passwordSalt: stored.salt, passwordHash: stored.hash,
        createdAt: new Date(), updatedAt: new Date(),
      };
      const collections = mockDatabase(admin);
      collections.users.findOne.mockImplementation(
        async (filter: { _id?: string }) => (filter?._id === 'admin' ? admin : null),
      );
      const warnings: string[] = [];
      vi.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
        warnings.push(String(message));
        return undefined;
      });
      const service = new AuthService();
      await expect(service.login('admin', 'definitely-wrong', { ip: '10.0.0.5' }))
        .rejects.toBeInstanceOf(UnauthorizedException);
      await expect(service.login('ghost', 'definitely-wrong', { ip: '10.0.0.5' }))
        .rejects.toBeInstanceOf(UnauthorizedException);
      expect(warnings).toEqual([
        'Sign-in failed for "admin" from 10.0.0.5: password mismatch',
        'Sign-in failed for "ghost" from 10.0.0.5: unknown user',
      ]);
      expect(warnings.join(' ')).not.toContain('definitely-wrong');
      await service.onModuleDestroy();
    });
  });
});
