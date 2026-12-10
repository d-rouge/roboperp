import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { BotsModule } from './bots/bots.module.js';

@Module({
  imports: [BotsModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
