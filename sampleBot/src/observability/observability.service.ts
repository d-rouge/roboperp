import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection } from "@nestjs/mongoose";
import { type Connection, type Types } from "mongoose";
import { BotsService } from "../bots/bots.service.js";
import { JournalService } from "../journal/journal.service.js";
import { PaperExecutionService } from "../paper-execution/paper-execution.service.js";
import { DecisionService } from "./decision.service.js";

@Injectable()
export class ObservabilityService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly execution: PaperExecutionService,
    private readonly journal: JournalService,
    private readonly decisions: DecisionService,
    private readonly config: ConfigService,
    private readonly bots: BotsService,
  ) {}

  async status() {
    this.requireJournal();
    const state = await this.execution.replay();
    const position = state.position;
    const tradingEnabled = await this.bots.isStrategyEnabled();
    return {
      status: position ? "position_open" : "idle",
      mode: this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"),
      tradingEnabled,
      automaticTrading: tradingEnabled,
      market: this.config.getOrThrow<string>("MARKET"),
      network: this.config.getOrThrow<string>("HYPERLIQUID_NETWORK"),
      balance: state.balance,
      position: position ? {
        tradeId: position.tradeId,
        direction: position.direction,
        quantity: position.quantity,
        entryPrice: position.entryPrice,
        stop: position.stop,
        target: position.target,
        openedAt: position.openedAt,
      } : null,
      completedTrades: state.closedTrades.length,
      lastClosedAt: state.lastClosedAt,
    };
  }

  async health() {
    this.requireJournal();
    await this.execution.replay();
    return { status: "ok", executionJournal: "ready" };
  }

  async journalPage(limit: number, before?: Types.ObjectId, tradeId?: string) {
    this.requireJournal();
    return this.journal.page(limit, before, undefined, tradeId,
      this.config.getOrThrow<string>("BOT_NAME"),
      this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"));
  }

  async tradesPage(limit: number, before?: Types.ObjectId) {
    this.requireJournal();
    return this.journal.page(limit, before, "CLOSE", undefined,
      this.config.getOrThrow<string>("BOT_NAME"),
      this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"));
  }

  async decisionsPage(limit: number, before?: Types.ObjectId, rejectedOnly = false) {
    this.requireJournal();
    return this.decisions.page(limit, before, rejectedOnly ? "REJECTED" : undefined);
  }

  async performance(date: string) {
    this.requireJournal();
    const state = await this.execution.replay();
    const start = Date.parse(`${date}T00:00:00.000Z`);
    const end = start + 86_400_000;
    const closed = state.closedTrades.filter((trade) =>
      trade.timestamp >= start && trade.timestamp < end);
    const events = await this.journal.list(
      this.config.getOrThrow<string>("BOT_NAME"),
      this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
      this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"),
    );
    const closes = events.filter((event) => event.type === "CLOSE");
    // Funding is debited hourly: attribute each charge to its own UTC day
    // instead of the day the trade happens to close.
    const pricePnl = closes
      .filter((event) => event.timestamp >= start && event.timestamp < end)
      .reduce((total, event) => total + (event.realizedPnl ?? 0) + (event.funding ?? 0), 0);
    const funding = closes
      .flatMap((event) => event.fundingCharges ?? [])
      .filter((charge) => charge.timestamp >= start && charge.timestamp < end)
      .reduce((total, charge) => total + charge.amount, 0);
    return {
      date,
      openedTrades: state.openedAt.filter((timestamp) =>
        timestamp >= start && timestamp < end).length,
      completedTrades: closed.length,
      wins: closed.filter((trade) => trade.pnl > 0).length,
      losses: closed.filter((trade) => trade.pnl < 0).length,
      pricePnl,
      funding,
      realizedPnl: pricePnl - funding,
      totalCompletedTrades: state.closedTrades.length,
      currentBalance: state.balance,
    };
  }

  private requireJournal(): void {
    if (this.connection.readyState !== 1) {
      throw new ServiceUnavailableException({
        status: "error",
        reason: "journal_unavailable",
      });
    }
  }
}
