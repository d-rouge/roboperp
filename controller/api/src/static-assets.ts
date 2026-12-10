import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';

/** Built dashboard shipped next to the API inside the controller image. */
export const WEB_DIST = join(import.meta.dirname, '..', '..', 'web', 'dist');

/**
 * Serves the compiled dashboard from the API process so the browser talks to a
 * single origin and never needs the session cookie for a second host. Must run
 * before `app.init()`/`app.listen()` so the handlers precede the router.
 */
export function configureStaticAssets(app: NestExpressApplication): void {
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
    response.sendFile(join(WEB_DIST, 'index.html'));
  });
}
