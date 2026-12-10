import { ForbiddenException, Logger, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { AuthGuard } from './auth.guard.js';
import type { AuthService } from './auth.service.js';
import { Public } from './public.decorator.js';
import { SESSION_COOKIE_NAME, createSessionToken } from './session.js';

class SampleController {
  @Public()
  publicHandler(): void {}

  privateHandler(): void {}
}

interface FakeRequest {
  method: string;
  headers: Record<string, string>;
  user?: { username: string };
}

const token = createSessionToken();

function fakeAuth(overrides: Partial<AuthService> = {}): AuthService {
  return {
    loginRequired: true,
    authenticate: vi.fn(async (candidate: string) => (candidate === token ? { username: 'admin' } : null)),
    ...overrides,
  } as unknown as AuthService;
}

function context(request: FakeRequest, handler: () => void): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
    getHandler: () => handler,
    getClass: () => SampleController,
  } as unknown as ExecutionContext;
}

const guard = (auth: AuthService) => new AuthGuard(auth, new Reflector());

describe('AuthGuard', () => {
  it('lets every request through while login is disabled', async () => {
    const request: FakeRequest = { method: 'GET', headers: {} };
    const auth = fakeAuth({ loginRequired: false });
    await expect(guard(auth).canActivate(context(request, SampleController.prototype.privateHandler))).resolves.toBe(true);
    expect(auth.authenticate).not.toHaveBeenCalled();
  });

  it('requires a session cookie on protected routes', async () => {
    const request: FakeRequest = { method: 'GET', headers: {} };
    await expect(guard(fakeAuth()).canActivate(context(request, SampleController.prototype.privateHandler)))
      .rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects unknown or expired tokens', async () => {
    const request: FakeRequest = { method: 'GET', headers: { cookie: `${SESSION_COOKIE_NAME}=${createSessionToken()}` } };
    await expect(guard(fakeAuth()).canActivate(context(request, SampleController.prototype.privateHandler)))
      .rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('attaches the authenticated user on protected routes', async () => {
    const request: FakeRequest = { method: 'GET', headers: { cookie: `theme=dark; ${SESSION_COOKIE_NAME}=${token}` } };
    await expect(guard(fakeAuth()).canActivate(context(request, SampleController.prototype.privateHandler))).resolves.toBe(true);
    expect(request.user).toEqual({ username: 'admin' });
  });

  it('keeps public routes reachable and still resolves an existing session', async () => {
    const anonymous: FakeRequest = { method: 'GET', headers: {} };
    await expect(guard(fakeAuth()).canActivate(context(anonymous, SampleController.prototype.publicHandler))).resolves.toBe(true);
    expect(anonymous.user).toBeUndefined();

    const signedIn: FakeRequest = { method: 'GET', headers: { cookie: `${SESSION_COOKIE_NAME}=${token}` } };
    await expect(guard(fakeAuth()).canActivate(context(signedIn, SampleController.prototype.publicHandler))).resolves.toBe(true);
    expect(signedIn.user).toEqual({ username: 'admin' });
  });

  it('rejects state changes announced by another origin', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const request: FakeRequest = {
      method: 'POST',
      headers: { host: 'controller.example.com', origin: 'https://evil.example.com', cookie: `${SESSION_COOKIE_NAME}=${token}` },
    };
    await expect(guard(fakeAuth()).canActivate(context(request, SampleController.prototype.privateHandler)))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(warn).toHaveBeenCalledWith('Rejected cross-origin POST from evil.example.com to controller.example.com');
  });

  it('accepts state changes from the same origin and from header-less clients', async () => {
    for (const headers of [
      { host: 'controller.example.com', origin: 'https://controller.example.com' },
      { host: 'controller.example.com' },
    ] as Record<string, string>[]) {
      const request: FakeRequest = { method: 'POST', headers: { ...headers, cookie: `${SESSION_COOKIE_NAME}=${token}` } };
      await expect(guard(fakeAuth()).canActivate(context(request, SampleController.prototype.privateHandler))).resolves.toBe(true);
    }
  });
});
