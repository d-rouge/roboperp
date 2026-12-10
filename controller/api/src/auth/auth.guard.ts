import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthService } from './auth.service.js';
import { PUBLIC_ROUTE_KEY } from './public.decorator.js';
import { readSessionToken } from './session.js';
import type { AuthenticatedUser } from './auth.types.js';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface GuardedRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  user?: AuthenticatedUser;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Requires a valid controller session for every route except the ones marked
 * with `@Public()`. The session cookie is `SameSite=Strict`; the Origin check
 * below rejects cross-site state changes that would otherwise ride on it.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);

  constructor(
    private readonly auth: AuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.auth.loginRequired) return true;
    const request = context.switchToHttp().getRequest<GuardedRequest>();
    if (request.method !== undefined && UNSAFE_METHODS.has(request.method.toUpperCase())) {
      assertSameOrigin(request, this.logger);
    }
    const token = readSessionToken(headerValue(request.headers.cookie));
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]) === true;
    if (isPublic) {
      if (token) request.user = (await this.auth.authenticate(token)) ?? undefined;
      return true;
    }
    if (!token) throw new UnauthorizedException('Authentication required');
    const user = await this.auth.authenticate(token);
    if (!user) throw new UnauthorizedException('Session expired; sign in again');
    request.user = user;
    return true;
  }
}

function assertSameOrigin(request: GuardedRequest, logger: Logger): void {
  const origin = headerValue(request.headers.origin);
  if (origin === undefined) return;
  const host = headerValue(request.headers.host);
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    logger.warn(`Rejected ${request.method ?? 'request'} with an invalid Origin header: ${origin}`);
    throw new ForbiddenException('Invalid Origin header');
  }
  if (host === undefined || originHost !== host) {
    logger.warn(
      `Rejected cross-origin ${request.method ?? 'request'} from ${originHost} to ${host ?? 'unknown host'}`,
    );
    throw new ForbiddenException('Cross-origin request rejected');
  }
}
