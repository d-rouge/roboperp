import { BadRequestException, Controller, Get, Query } from "@nestjs/common";
import { ObservabilityService } from "./observability.service.js";
import { BotLogService } from "./bot-log.service.js";
import { parsePage } from "./pagination.js";

@Controller()
export class StatusController {
  constructor(
    private readonly observability: ObservabilityService,
    private readonly logs: BotLogService,
  ) {}

  @Get("health")
  health() {
    return this.observability.health();
  }

  @Get("live")
  live() {
    return this.observability.live();
  }

  @Get("status")
  status() {
    return this.observability.status();
  }

  @Get("logs")
  async logsPage(@Query("limit") limit?: string) {
    const page = parsePage(limit);
    return { entries: await this.logs.page(page.limit) };
  }

  @Get("journal")
  journal(
    @Query("limit") limit?: string,
    @Query("before") before?: string,
    @Query("tradeId") tradeId?: string,
  ) {
    if (tradeId !== undefined && (tradeId.length < 1 || tradeId.length > 120)) {
      throw new BadRequestException("invalid tradeId");
    }
    const page = parsePage(limit, before);
    return this.observability.journalPage(page.limit, page.before, tradeId);
  }

  @Get("trades")
  trades(@Query("limit") limit?: string, @Query("before") before?: string) {
    const page = parsePage(limit, before);
    return this.observability.tradesPage(page.limit, page.before);
  }

  @Get("signals/decisions")
  decisions(@Query("limit") limit?: string, @Query("before") before?: string) {
    const page = parsePage(limit, before);
    return this.observability.decisionsPage(page.limit, page.before);
  }

  @Get("signals/rejected")
  rejected(@Query("limit") limit?: string, @Query("before") before?: string) {
    const page = parsePage(limit, before);
    return this.observability.decisionsPage(page.limit, page.before, true);
  }

  @Get("performance")
  performance(@Query("date") date?: string) {
    const selected = date ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(selected)
      || !Number.isFinite(Date.parse(`${selected}T00:00:00.000Z`))
      || new Date(`${selected}T00:00:00.000Z`).toISOString().slice(0, 10) !== selected) {
      throw new BadRequestException("date must be a valid UTC date in YYYY-MM-DD format");
    }
    return this.observability.performance(selected);
  }
}
