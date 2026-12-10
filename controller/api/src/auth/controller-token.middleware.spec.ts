import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  CONTROLLER_TOKEN_HEADER,
  controllerTokenMiddleware,
} from './controller-token.middleware.js';

interface Recorded {
  statusCode?: number;
  body?: unknown;
  nextCalls: number;
}

function run(tokenHeader: string | string[] | undefined, expectedToken: string | undefined): Recorded {
  const recorded: Recorded = { nextCalls: 0 };
  const previous = process.env.CONTROLLER_API_TOKEN;
  if (expectedToken === undefined) delete process.env.CONTROLLER_API_TOKEN;
  else process.env.CONTROLLER_API_TOKEN = expectedToken;
  try {
    controllerTokenMiddleware(
      { headers: tokenHeader === undefined ? {} : { [CONTROLLER_TOKEN_HEADER]: tokenHeader } },
      {
        status(code: number) {
          recorded.statusCode = code;
          return { json: (body: unknown) => { recorded.body = body; } };
        },
      },
      () => { recorded.nextCalls += 1; },
    );
  } finally {
    if (previous === undefined) delete process.env.CONTROLLER_API_TOKEN;
    else process.env.CONTROLLER_API_TOKEN = previous;
  }
  return recorded;
}

describe('controllerTokenMiddleware', () => {
  beforeEach(() => { delete process.env.CONTROLLER_API_TOKEN; });
  afterEach(() => { delete process.env.CONTROLLER_API_TOKEN; });

  it('allows every request when no token is configured', () => {
    const result = run(undefined, undefined);
    expect(result.nextCalls).toBe(1);
    expect(result.statusCode).toBeUndefined();
  });

  it('rejects a request without the header when a token is configured', () => {
    const result = run(undefined, 'local-secret');
    expect(result.nextCalls).toBe(0);
    expect(result.statusCode).toBe(401);
  });

  it('rejects a request with the wrong token', () => {
    const result = run('wrong', 'local-secret');
    expect(result.nextCalls).toBe(0);
    expect(result.statusCode).toBe(401);
  });

  it('accepts a request with the expected token', () => {
    const result = run('local-secret', 'local-secret');
    expect(result.nextCalls).toBe(1);
    expect(result.statusCode).toBeUndefined();
  });

  it('accepts the first value when the header is repeated', () => {
    const result = run(['local-secret', 'other'], 'local-secret');
    expect(result.nextCalls).toBe(1);
  });

  it('compares tokens of different length without throwing', () => {
    const result = run('short', 'a-much-longer-token');
    expect(result.nextCalls).toBe(0);
    expect(result.statusCode).toBe(401);
  });
});
