import { Module } from '@nestjs/common';
import { BotsController } from './bots.controller.js';
import { BotsService } from './bots.service.js';
import { MarketAccountService } from './market-account.service.js';

@Module({
  controllers: [BotsController],
  providers: [BotsService, MarketAccountService],
})
export class BotsModule {}
