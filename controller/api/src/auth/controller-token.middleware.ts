import { timingSafeEqual } from 'node:crypto';

export const CONTROLLER_TOKEN_HEADER = 'x-controller-token';

type HeaderValue = string | string[] | undefined;

export interface TokenRequest {
  headers: Record<string, HeaderValue>;
}

export interface TokenResponse {
  status(code: number): { json(body: unknown): void };
}

function headerValue(value: HeaderValue): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function sameToken(expected: string, provided: string): boolean {
  const expectedBytes = Buffer.from(expected, 'utf8');
  const providedBytes = Buffer.from(provided, 'utf8');
  if (expectedBytes.length !== providedBytes.length) return false;
  return timingSafeEqual(expectedBytes, providedBytes);
}

/**
 * Rejects requests without the shared controller token when
 * `CONTROLLER_API_TOKEN` is configured. When the variable is unset the
 * controller stays open, so local development keeps working unchanged.
 */
export function controllerTokenMiddleware(
  request: TokenRequest,
  response: TokenResponse,
  next: () => void,
): void {
  const expected = process.env.CONTROLLER_API_TOKEN?.trim();
  if (!expected) {
    next();
    return;
  }
  const provided = headerValue(request.headers[CONTROLLER_TOKEN_HEADER]);
  if (provided !== undefined && sameToken(expected, provided)) {
    next();
    return;
  }
  response.status(401).json({
    statusCode: 401,
    message: 'Invalid or missing controller token',
    error: 'Unauthorized',
  });
}
