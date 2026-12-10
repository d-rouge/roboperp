import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';

/** Built dashboard shipped next to the API inside the controller image. */
export const WEB_DIST = join(import.meta.dirname, '..', '..', 'web', 'dist');

/**
 * Parses JSON bodies and answers a malformed payload with a generic 400. The
 * body parser runs outside Nest's exception layer, so this middleware owns its
 * error instead of letting the parser's message reach the client.
 *
 * The application must be created with `{ bodyParser: false }` and this function
 * called before `app.init()`/`app.listen()`.
 */
function configureBodyParsing(app: NestExpressApplication): void {
  app.useBodyParser('json', { limit: '100kb' });
  app.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (!isBodyParseError(error)) {
      next(error);
      return;
    }
    response.status(400).json({ statusCode: 400, message: 'Invalid request body', error: 'Bad Request' });
  });
}

function isBodyParseError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { type?: unknown; status?: unknown; statusCode?: unknown };
  if (candidate.type === 'entity.parse.failed') return true;
  return error instanceof SyntaxError && (candidate.status === 400 || candidate.statusCode === 400);
}

/**
 * Applies the transport-level hardening, body parsing and the compiled
 * dashboard, so the browser talks to a single origin. Must run before
 * `app.init()`/`app.listen()` so the handlers precede the router.
 */
export function configureHttp(app: NestExpressApplication): void {
  app.disable('x-powered-by');
  configureBodyParsing(app);
  // Authenticated answers must never be stored by a proxy or the browser.
  app.use('/api', (_request: Request, response: Response, next: NextFunction) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  configureStaticAssets(app);
}

function configureStaticAssets(app: NestExpressApplication): void {
  if (!existsSync(join(WEB_DIST, 'index.html'))) {
    // API-only process: unit and end-to-end suites run without a web build.
    return;
  }
  app.useStaticAssets(WEB_DIST);
  // Client-side routes have no file extension; hand them the SPA shell while
  // leaving `/api/*` to the controller so unknown endpoints still answer JSON.
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return next();
    if (request.path === '/api' || request.path.startsWith('/api/')) return next();
    if (extname(request.path) !== '') return next();
    // Dotfiles such as `/.env` carry no extension either. Answering them with
    // the shell hides a deployment mistake and confuses security scanners.
    const lastSegment = request.path.slice(request.path.lastIndexOf('/') + 1);
    if (lastSegment.startsWith('.')) return next();
    response.sendFile(join(WEB_DIST, 'index.html'));
  });
}
