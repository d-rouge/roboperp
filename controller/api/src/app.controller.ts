import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service.js';

@Controller('api')
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get('health')
  health(): { status: 'ok' } {
    return this.appService.health();
  }
}
