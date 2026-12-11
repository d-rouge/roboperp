import { Injectable, Optional, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectConnection } from "@nestjs/mongoose";
import { type Connection, type Types } from "mongoose";
import { BotsService } from "../bots/bots.service.js";
import { JournalService } from "../journal/journal.service.js";
import { PaperExecutionService } from "../paper-execution/paper-execution.service.js";
import { RuntimeStateService } from "../safety/runtime-state.service.js";
import { AccountRiskService } from "../safety/account-risk.service.js";
import { MarketMonitorService } from "../market-data/market-monitor.service.js";
import type { RuntimeSnapshot } from "../safety/types.js";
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
    @Optional() private readonly runtime?: RuntimeStateService,
    @Optional() private readonly accountRisk?: AccountRiskService,
    @Optional() private readonly marketMonitor?: MarketMonitorService,
  ) {}

  async status() {
    this.requireJournal();
    const state = await this.execution.replay();
    const position = state.position;
    const tradingEnabled = await this.bots.isStrategyEnabled();
    const safety = this.runtime?.snapshot() ?? null;
    return {
      status: position ? "position_open" : "idle",
      mode: this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"),
      tradingEnabled,
      automaticTrading: tradingEnabled,
      serviceState: safety?.state ?? null,
      entriesAllowed: safety?.entriesAllowed ?? null,
      exposure: safety?.exposure ?? null,
      portfolio: this.accountRisk?.status() ?? null,
      marketMonitor: this.marketMonitor?.freshness() ?? null,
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

  /** Liveness only: the process answers even when the journal or venue is down. */
  live() {
    return { status: "ok", uptimeSeconds: Math.round(process.uptime()) };
  }

  /**
   * Readiness. It never reports `ok` from journal replay alone: entry readiness
   * and verified exposure safety must both hold, and a database outage is a 503.
   */
  async health() {
    if (this.connection.readyState !== 1) {
      throw new ServiceUnavailableException({
        status: "error",
        reason: "journal_unavailable",
        ...(this.runtime ? runtimeFields(this.runtime.snapshot()) : {}),
      });
    }
    await this.execution.replay();
    if (!this.runtime) return { status: "ok", executionJournal: "ready" };
    const { status, snapshot } = this.runtime.health();
    const body = {
      status,
      executionJournal: "ready",
      ...runtimeFields(snapshot),
    };
    if (status === "error") throw new ServiceUnavailableException(body);
    return body;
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
    // A REDUCE realizes P&L but leaves the trade open, so only CLOSE events
    // count as completed trades or daily wins/losses.
    const completed = events.filter((event) => event.type === "CLOSE"
      && event.timestamp >= start && event.timestamp < end);
    const exits = events.filter((event) => event.type === "CLOSE" || event.type === "REDUCE");
    // Funding is debited hourly: attribute each charge to its own UTC day
    // instead of the day the trade happens to close.
    const pricePnl = exits
      .filter((event) => event.timestamp >= start && event.timestamp < end)
      .reduce((total, event) => total + (event.realizedPnl ?? 0) + (event.funding ?? 0), 0);
    const funding = exits
      .flatMap((event) => event.fundingCharges ?? [])
      .filter((charge) => charge.timestamp >= start && charge.timestamp < end)
      .reduce((total, charge) => total + charge.amount, 0);
    const fundingUnavailable = exits
      .filter((event) => event.timestamp >= start && event.timestamp < end)
      .some((event) => event.fundingUnavailable === true);
    return {
      date,
      openedTrades: state.openedAt.filter((timestamp) =>
        timestamp >= start && timestamp < end).length,
      completedTrades: completed.length,
      wins: completed.filter((event) => (event.realizedPnl ?? 0) > 0).length,
      losses: completed.filter((event) => (event.realizedPnl ?? 0) < 0).length,
      pricePnl,
      funding,
      fundingUnavailable,
      realizedPnl: pricePnl - funding,
      totalCompletedTrades: events.filter((event) => event.type === "CLOSE").length,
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

function runtimeFields(snapshot: RuntimeSnapshot) {
  return {
    serviceState: snapshot.state,
    entriesAllowed: snapshot.entriesAllowed,
    exposure: snapshot.exposure,
    unresolvedIntents: snapshot.unresolvedIntents,
    oldestUnresolvedIntentAt: snapshot.oldestUnresolvedIntentAt,
    scopeBlockReason: snapshot.scopeBlockReason,
    historyUnavailable: snapshot.historyUnavailable,
    ownershipEpoch: snapshot.ownershipEpoch,
    lastDbReadAt: snapshot.lastDbReadAt,
    lastDbWriteAt: snapshot.lastDbWriteAt,
    lastVenueReadAt: snapshot.lastVenueReadAt,
    lastReconciliationAt: snapshot.lastReconciliationAt,
    lastQuoteAt: snapshot.lastQuoteAt,
    lastCandleAt: snapshot.lastCandleAt,
    lastError: snapshot.lastError,
  };
}
