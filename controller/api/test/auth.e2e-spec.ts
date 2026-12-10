import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Test, type TestingModule } from '@nestjs/testing';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import type { Server } from 'node:http';
import request from 'supertest';
import { AppModule } from './../src/app.module.js';
import { AuthService } from './../src/auth/auth.service.js';
import { SESSION_COOKIE_NAME, createSessionToken } from './../src/auth/session.js';
import { BotsService } from './../src/bots/bots.service.js';
import { WEB_DIST, configureHttp } from './../src/http-setup.js';

const sessionToken = createSessionToken();
const webBuilt = existsSync(join(WEB_DIST, 'index.html'));

function fakeAuth(): AuthService {
  return {
    loginRequired: true,
    cookieSecure: false,
    sessionTtlMs: 60 * 60 * 1000,
    authenticate: async (token: string) => (token === sessionToken ? { username: 'admin' } : null),
    login: async (username: string, password: string) => {
      if (username.toLowerCase() !== 'admin' || password !== 'correct horse battery staple') {
        throw new (await import('@nestjs/common')).UnauthorizedException('Invalid username or password');
      }
      return { token: sessionToken, expiresAt: new Date(Date.now() + 60_000), user: { username: 'admin' } };
    },
    logout: async () => undefined,
  } as unknown as AuthService;
}

describe('Controller authentication (e2e)', () => {
  let app: NestExpressApplication<Server>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthService)
      .useValue(fakeAuth())
      .overrideProvider(BotsService)
      .useValue({ list: async () => [] })
      .compile();
    app = moduleFixture.createNestApplication<NestExpressApplication>(new ExpressAdapter(), { bodyParser: false });
    configureHttp(app);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('reports the login requirement without a session', async () => {
    await request(app.getHttpServer()).get('/api/auth/session')
      .expect(200).expect({ authRequired: true, user: null });
  });

  it('keeps the health check public and protects everything else', async () => {
    await request(app.getHttpServer()).get('/api/health').expect(200).expect({ status: 'ok' });
    await request(app.getHttpServer()).get('/api/bots').expect(401);
    await request(app.getHttpServer()).post('/api/bots/sampleBot/strategy/start').expect(401);
  });

  it('answers a malformed JSON payload with a generic message', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/auth/login')
      .set('content-type', 'application/json')
      .send('{"username":')
      .expect(400);
    expect(response.body).toEqual({
      statusCode: 400, message: 'Invalid request body', error: 'Bad Request',
    });
    expect(JSON.stringify(response.body)).not.toMatch(/JSON input|Unexpected token|Unexpected end/);
  });

  it('validates the login payload before checking credentials', async () => {
    for (const body of [{}, { username: 'admin' }, { username: 'admin', password: 'x', extra: 1 }, []]) {
      await request(app.getHttpServer()).post('/api/auth/login').send(body).expect(400);
    }
    await request(app.getHttpServer()).post('/api/auth/login')
      .send({ username: 'admin', password: 'wrong password' }).expect(401);
  });

  it('sets an httpOnly strict session cookie on success', async () => {
    const response = await request(app.getHttpServer()).post('/api/auth/login')
      .send({ username: 'admin', password: 'correct horse battery staple' })
      .expect(200).expect({ user: { username: 'admin' } });
    const cookies = response.headers['set-cookie'] as unknown as string[];
    const session = cookies.find((cookie) => cookie.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(session).toBeDefined();
    expect(session).toMatch(/HttpOnly/i);
    expect(session).toMatch(/SameSite=Strict/i);
    expect(session).toMatch(/Path=\//);
    expect(session).not.toMatch(/Secure/i);

    await request(app.getHttpServer()).get('/api/auth/session')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)
      .expect(200).expect({ authRequired: true, user: { username: 'admin' } });
    await request(app.getHttpServer()).get('/api/bots')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)
      .expect(200).expect({ bots: [] });
  });

  it('rejects state changes announced by another origin and clears the session on logout', async () => {
    await request(app.getHttpServer()).post('/api/bots/sampleBot/strategy/start')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)
      .set('Origin', 'https://evil.example.com')
      .expect(403);

    const logout = await request(app.getHttpServer()).post('/api/auth/logout')
      .set('Cookie', `${SESSION_COOKIE_NAME}=${sessionToken}`)
      .expect(204);
    const cleared = (logout.headers['set-cookie'] as unknown as string[])
      .find((cookie) => cookie.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
  });
});

describe.runIf(webBuilt)('Controller dashboard hosting (e2e)', () => {
  let app: NestExpressApplication<Server>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AuthService)
      .useValue({ loginRequired: false, cookieSecure: false })
      .overrideProvider(BotsService)
      .useValue({ list: async () => [] })
      .compile();
    app = moduleFixture.createNestApplication<NestExpressApplication>(new ExpressAdapter(), { bodyParser: false });
    configureHttp(app);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves the dashboard shell and its client-side routes', async () => {
    const root = await request(app.getHttpServer()).get('/').expect(200);
    expect(root.headers['content-type']).toMatch(/text\/html/);
    expect(root.text).toContain('<div id="root">');
    const deepLink = await request(app.getHttpServer()).get('/bots/sampleBot/configuration').expect(200);
    expect(deepLink.text).toContain('<div id="root">');
  });

  it('keeps API answers as JSON instead of the shell', async () => {
    const missing = await request(app.getHttpServer()).get('/api/unknown').expect(404);
    expect(missing.headers['content-type']).toMatch(/application\/json/);
  });

  it('does not answer dotfile paths with the dashboard shell', async () => {
    for (const path of ['/.env', '/controller/api/.env', '/sampleBot/.env', '/.htpasswd']) {
      const response = await request(app.getHttpServer()).get(path).expect(404);
      expect(response.headers['content-type']).toMatch(/application\/json/);
    }
    await request(app.getHttpServer()).get('/bots/sampleBot/configuration').expect(200);
  });

  it('marks API answers as non-cacheable and hides the framework', async () => {
    const response = await request(app.getHttpServer()).get('/api/health').expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-powered-by']).toBeUndefined();
  });
});
