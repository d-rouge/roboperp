import { BadRequestException, Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import { AuthService } from './auth.service.js';
import { Public } from './public.decorator.js';
import { SESSION_COOKIE_NAME, readSessionToken } from './session.js';
import type { AuthenticatedUser } from './auth.types.js';

interface SessionBody {
  authRequired: boolean;
  user: AuthenticatedUser | null;
}

interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

function parseLoginBody(body: unknown): { username: string; password: string } {
  const invalid = () => new BadRequestException('Login requires a username and a password');
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid();
  const keys = Object.keys(body);
  if (keys.length !== 2 || !('username' in body) || !('password' in body)) throw invalid();
  const { username, password } = body as { username: unknown; password: unknown };
  if (typeof username !== 'string' || typeof password !== 'string' ||
    username.length < 1 || username.length > 100 || password.length < 1 || password.length > 1024) {
    throw invalid();
  }
  return { username, password };
}

@Controller('api/auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Get('session')
  session(@Req() request: AuthenticatedRequest): SessionBody {
    return { authRequired: this.auth.loginRequired, user: request.user ?? null };
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ user: AuthenticatedUser }> {
    const credentials = parseLoginBody(body);
    const userAgent = request.headers['user-agent'];
    const issued = await this.auth.login(credentials.username, credentials.password, {
      ip: request.ip,
      ...(typeof userAgent === 'string' ? { userAgent } : {}),
    });
    response.cookie(SESSION_COOKIE_NAME, issued.token, this.cookieOptions(issued.expiresAt));
    return { user: issued.user };
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const token = readSessionToken(request.headers.cookie);
    if (token) await this.auth.logout(token);
    response.clearCookie(SESSION_COOKIE_NAME, this.cookieOptions());
  }

  private cookieOptions(expires?: Date): CookieOptions {
    return {
      httpOnly: true,
      sameSite: 'strict',
      secure: this.auth.cookieSecure,
      path: '/',
      ...(expires === undefined ? {} : { expires }),
    };
  }
}
