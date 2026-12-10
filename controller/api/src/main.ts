import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { controllerTokenMiddleware } from './auth/controller-token.middleware.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.use(controllerTokenMiddleware);
  const port = Number(process.env.PORT ?? 3100);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be a valid TCP port');
  }
  await app.listen(port, '127.0.0.1');
}
await bootstrap();
