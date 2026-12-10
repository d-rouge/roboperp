import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { BotsService } from './bots.service.js';
import { parseBotSettings } from './bot-settings.validation.js';
import { parseStrategyParameterUpdate } from './strategy-configuration.js';

@Controller('api')
export class BotsController {
  constructor(private readonly bots: BotsService) {}

  @Get('bots')
  async list() {
    return { bots: await this.bots.list() };
  }

  @Get('bots/:name/configuration')
  async configuration(@Param('name') name: string) {
    if (name.length < 1 || name.length > 100) {
      throw new BadRequestException('Invalid bot name');
    }
    const configuration = await this.bots.getConfiguration(name);
    if (!configuration) throw new NotFoundException('Bot not found');
    return configuration;
  }

  @Get('bots/:name/market-account')
  async marketAccount(@Param('name') name: string) {
    if (name.length < 1 || name.length > 100) {
      throw new BadRequestException('Invalid bot name');
    }
    const account = await this.bots.getMarketAccount(name);
    if (!account) throw new NotFoundException('Bot not found');
    return account;
  }

  @Put('bots/:name/strategy/parameters')
  async strategyParameters(@Param('name') name: string, @Body() body: unknown) {
    if (name.length < 1 || name.length > 100) throw new BadRequestException('Invalid bot name');
    const configuration = await this.bots.updateStrategyParameters(name, parseStrategyParameterUpdate(body));
    if (!configuration) throw new NotFoundException('Bot not found');
    return configuration;
  }

  @Post('bots/:name/strategy/initialization')
  async initializeStrategy(@Param('name') name: string, @Body() body: unknown) {
    if (name.length < 1 || name.length > 100) throw new BadRequestException('Invalid bot name');
    if (body !== undefined && body !== null && (typeof body !== 'object' ||
      Array.isArray(body) || Object.keys(body).length !== 0)) {
      throw new BadRequestException('Initialization uses the saved configuration and accepts no parameters');
    }
    const result = await this.bots.simulateInitialization(name);
    if (!result) throw new NotFoundException('Bot not found');
    return result;
  }

  @Get('bots/:name/markets')
  async markets(@Param('name') name: string) {
    if (name.length < 1 || name.length > 100) throw new BadRequestException('Invalid bot name');
    const markets = await this.bots.getMarkets(name);
    if (!markets) throw new NotFoundException('Bot not found');
    return markets;
  }

  @Put('bots/:name/market')
  async switchMarket(@Param('name') name: string, @Body() body: unknown) {
    if (name.length < 1 || name.length > 100) throw new BadRequestException('Invalid bot name');
    if (typeof body !== 'object' || body === null || Array.isArray(body) ||
      Object.keys(body).length !== 2 || !('market' in body) || !('kind' in body) ||
      typeof body.market !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(body.market) ||
      (body.kind !== 'spot' && body.kind !== 'perpetual')) {
      throw new BadRequestException('Invalid market selection');
    }
    const configuration = await this.bots.setMarket(name, body.market, body.kind);
    if (!configuration) throw new NotFoundException('Bot not found');
    return configuration;
  }

  @Get('bots/:name/trades')
  async trades(@Param('name') name: string, @Query('limit') limit?: string) {
    if (name.length < 1 || name.length > 100) {
      throw new BadRequestException('Invalid bot name');
    }
    const parsed = Number(limit ?? 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 50) {
      throw new BadRequestException('limit must be an integer between 1 and 50');
    }
    const result = await this.bots.getTrades(name, parsed);
    if (!result) throw new NotFoundException('Bot not found');
    return result;
  }

  @Get('bots/:name/trades/:tradeId')
  async trade(@Param('name') name: string, @Param('tradeId') tradeId: string) {
    if (name.length < 1 || name.length > 100) {
      throw new BadRequestException('Invalid bot name');
    }
    if (tradeId.length < 1 || tradeId.length > 120) {
      throw new BadRequestException('Invalid trade id');
    }
    const result = await this.bots.getTrade(name, tradeId);
    if (!result) throw new NotFoundException('Trade not found');
    return result;
  }

  @Get('bots/:name/logs')
  async logs(@Param('name') name: string, @Query('limit') limit?: string) {
    if (name.length < 1 || name.length > 100) {
      throw new BadRequestException('Invalid bot name');
    }
    const parsed = Number(limit ?? 50);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) {
      throw new BadRequestException('limit must be an integer between 1 and 200');
    }
    const result = await this.bots.getLogs(name, parsed);
    if (!result) throw new NotFoundException('Bot not found');
    return result;
  }

  @Get('bots/:name/performance')
  async performance(@Param('name') name: string, @Query('date') date?: string) {
    if (name.length < 1 || name.length > 100) {
      throw new BadRequestException('Invalid bot name');
    }
    const selected = date ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(selected)
      || !Number.isFinite(Date.parse(`${selected}T00:00:00.000Z`))
      || new Date(`${selected}T00:00:00.000Z`).toISOString().slice(0, 10) !== selected) {
      throw new BadRequestException('date must be a valid UTC date in YYYY-MM-DD format');
    }
    const performance = await this.bots.getPerformance(name, selected);
    if (!performance) throw new NotFoundException('Bot not found');
    return performance;
  }

  @Get('bots/:name/agent-validity')
  async agentValidity(@Param('name') name: string) {
    if (name.length < 1 || name.length > 100) {
      throw new BadRequestException('Invalid bot name');
    }
    const validity = await this.bots.getAgentValidity(name);
    if (!validity) throw new NotFoundException('Bot not found');
    return validity;
  }

  @Put('bots/:name/configuration')
  async updateConfiguration(@Param('name') name: string, @Body() body: unknown) {
    if (name.length < 1 || name.length > 100) {
      throw new BadRequestException('Invalid bot name');
    }
    const settings = parseBotSettings(body);
    const configuration = await this.bots.updateSettings(name, settings);
    if (!configuration) throw new NotFoundException('Bot not found');
    return configuration;
  }

  @Put('bots/:name/operation-context')
  async switchOperationContext(@Param('name') name: string, @Body() body: unknown) {
    if (name.length < 1 || name.length > 100) throw new BadRequestException('Invalid bot name');
    if (typeof body !== 'object' || body === null || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !('kind' in body) ||
      (body.kind !== 'spot' && body.kind !== 'perpetual')) {
      throw new BadRequestException('Invalid operation context');
    }
    const configuration = await this.bots.setOperationContext(name, body.kind);
    if (!configuration) throw new NotFoundException('Bot not found');
    return configuration;
  }

  @Post('bots/:name/strategy/start')
  async startStrategy(@Param('name') name: string) {
    return this.setStrategyEnabled(name, true);
  }

  @Post('bots/:name/strategy/stop')
  async stopStrategy(@Param('name') name: string) {
    return this.setStrategyEnabled(name, false);
  }

  private async setStrategyEnabled(name: string, enabled: boolean) {
    if (name.length < 1 || name.length > 100) {
      throw new BadRequestException('Invalid bot name');
    }
    const bot = await this.bots.setStrategyEnabled(name, enabled);
    if (!bot) throw new NotFoundException('Bot not found');
    return bot;
  }
}
