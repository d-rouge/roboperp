import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { configureHttp } from './http-setup.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  configureHttp(app);
  const port = Number(process.env.PORT ?? 3100);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a valid TCP port');
  }
  // Behind the TLS-terminating proxy the client address and scheme come from
  // X-Forwarded-*, which Express only honours when the first hop is trusted.
  const trustProxy = process.env.TRUST_PROXY?.trim() || '1';
  app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
  const host = process.env.HOST?.trim() || '127.0.0.1';
  await app.listen(port, host);
}
await bootstrap();
