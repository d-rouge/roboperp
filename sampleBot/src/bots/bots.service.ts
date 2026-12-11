import { Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { type Model } from "mongoose";
import { ConfigService } from "@nestjs/config";
import { BOT_MODEL, type BotApiWallet, type BotRecord, type BotSettings } from "./bot.schema.js";
import { botDescription } from "./bot-description.js";
import { agentWallet } from "../agent-wallet.js";
import { marketInfoClient } from "../market-data/market-data.module.js";
import { DEFAULT_STRATEGY_ID, StrategyRegistry } from "../strategy/strategy.registry.js";
import { isDeepStrictEqual } from "node:util";
import { validateMarketIdentifier } from "../market-data/market-selection.js";
import { canonicalStrategySettings } from "../strategy/strategy-configuration.js";
import { strategyCapabilities } from "../strategy/strategy-capabilities.js";
import { updateBotSnapshot } from "./bot-snapshot.js";
import { ScopeGuardService } from "../safety/scope-guard.service.js";
import type { RuntimeSnapshot } from "../safety/types.js";

const HEARTBEAT_INTERVAL_MS = 5_000;

@Injectable()
export class BotsService implements OnModuleDestroy, OnModuleInit {
  private readonly logger = new Logger(BotsService.name);
  private botName: string | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlight: Promise<void> | null = null;
  private activeSettings: BotSettings | null = null;

  constructor(
    @InjectModel(BOT_MODEL) private readonly bots: Model<BotRecord>,
    private readonly config: ConfigService,
    private readonly strategies: StrategyRegistry,
    @Optional() private readonly scopeGuard?: ScopeGuardService,
  ) {}

  async onModuleInit(): Promise<void> {
    const name = this.config.getOrThrow<string>("BOT_NAME");
    this.botName = name;
    const defaults: BotSettings = {
      market: this.config.getOrThrow<string>("MARKET"),
      operationContext: "perpetual",
      strategyId: this.config.getOrThrow<string>("STRATEGY_ID"),
      paperCapitalUsd: this.config.getOrThrow<number>("PAPER_CAPITAL_USD"),
      leverage: this.config.getOrThrow<number>("PERPETUAL_LEVERAGE"),
      marketMonitorEnabled: this.config.getOrThrow<boolean>("MARKET_MONITOR_ENABLED"),
      marketMonitorIntervalMs: this.config.getOrThrow<number>("MARKET_MONITOR_INTERVAL_MS"),
      strategy: {
        trendFastEma: this.config.getOrThrow<number>("TREND_FAST_EMA"),
        trendSlowEma: this.config.getOrThrow<number>("TREND_SLOW_EMA"),
        signalEma: this.config.getOrThrow<number>("SIGNAL_EMA"),
        atrPeriod: this.config.getOrThrow<number>("ATR_PERIOD"),
      },
      risk: {
        riskPerTrade: this.config.getOrThrow<number>("RISK_PER_TRADE"),
        maxDailyLoss: this.config.getOrThrow<number>("MAX_DAILY_LOSS"),
        maxDailyTrades: this.config.getOrThrow<number>("MAX_DAILY_TRADES"),
        cooldownCandles: this.config.getOrThrow<number>("COOLDOWN_CANDLES"),
      },
      execution: {
        mode: this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"),
        stopAtrMultiplier: this.config.getOrThrow<number>("STOP_ATR_MULTIPLIER"),
        targetRMultiplier: this.config.getOrThrow<number>("TARGET_R_MULTIPLIER"),
        feeBps: this.config.getOrThrow<number>("FEE_BPS"),
        slippageBps: this.config.getOrThrow<number>("SLIPPAGE_BPS"),
      },
    };
    const existing = await this.bots.findById(name, { settings: 1 }).lean().exec();
    const savedSettings = existing?.settings ?? defaults;
    const operationContext = savedSettings.operationContext ?? "perpetual";
    if (operationContext !== "spot" && operationContext !== "perpetual") {
      throw new Error("Invalid saved operation context");
    }
    const strategyId = savedSettings.strategyId ?? DEFAULT_STRATEGY_ID;
    this.strategies.select(strategyId);
    const metadata = this.strategies.metadata(strategyId);
    const { marginMode: _legacyMarginMode, ...settingsWithoutLegacyMarginMode } = savedSettings as
      BotSettings & { marginMode?: "cross" | "isolated" };
    const settings = canonicalStrategySettings(
      { ...settingsWithoutLegacyMarginMode, leverage: savedSettings.leverage ?? 1,
        strategyId, operationContext },
      metadata.descriptorHash!, true,
    );
    if (!settings.execution.mode) {
      // Records saved before execution modes existed were traded on the exchange.
      settings.execution.mode = this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE");
    }
    validateMarketIdentifier(settings.market);
    this.config.set("OPERATION_CONTEXT", operationContext);
    if (existing?.settings) {
      this.config.set("MARKET", settings.market);
      this.config.set("EXECUTION_MODE", settings.execution.mode ?? "exchange");
      this.config.set("PAPER_CAPITAL_USD", settings.paperCapitalUsd);
      this.config.set("PERPETUAL_LEVERAGE", settings.leverage);
      this.config.set("MARKET_MONITOR_ENABLED", settings.marketMonitorEnabled);
      this.config.set("MARKET_MONITOR_INTERVAL_MS", settings.marketMonitorIntervalMs);
      this.config.set("TREND_FAST_EMA", settings.strategy.trendFastEma);
      this.config.set("TREND_SLOW_EMA", settings.strategy.trendSlowEma);
      this.config.set("SIGNAL_EMA", settings.strategy.signalEma);
      this.config.set("ATR_PERIOD", settings.strategy.atrPeriod);
      this.config.set("RISK_PER_TRADE", settings.risk.riskPerTrade);
      this.config.set("MAX_DAILY_LOSS", settings.risk.maxDailyLoss);
      this.config.set("MAX_DAILY_TRADES", settings.risk.maxDailyTrades);
      this.config.set("COOLDOWN_CANDLES", settings.risk.cooldownCandles);
      this.config.set("STOP_ATR_MULTIPLIER", settings.execution.stopAtrMultiplier);
      this.config.set("TARGET_R_MULTIPLIER", settings.execution.targetRMultiplier);
      this.config.set("FEE_BPS", settings.execution.feeBps);
      this.config.set("SLIPPAGE_BPS", settings.execution.slippageBps);
    }
    const now = new Date();
    const network = this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK");
    const accountAddress = this.config.get<string>("HYPERLIQUID_ACCOUNT_ADDRESS");
    const agentAddress = this.config.get<string>("HYPERLIQUID_AGENT_ADDRESS");
    if (this.config.get<string>("HYPERLIQUID_AGENT_PRIVATE_KEY") && (!accountAddress || !agentAddress)) {
      throw new Error("An API-agent key requires both account and agent addresses");
    }
    const apiWallet: BotApiWallet | null = accountAddress && agentAddress ? {
      accountAddress, agentAddress, status: "missing_key",
    } : null;
    if (apiWallet) {
      const key = this.config.get<string>("HYPERLIQUID_AGENT_PRIVATE_KEY");
      if (key) {
        agentWallet(key, apiWallet.agentAddress);
        apiWallet.status = "configured";
      }
    }
    let effectiveSettings = settings;
    // Fees are public account data: read them even without an agent key so
    // paper mode trades with the same real rates.
    if (accountAddress) {
      const fees = await marketInfoClient(this.config).userFees({
        user: accountAddress as `0x${string}`,
      });
      const fee = operationContext === "spot" ? fees.userSpotCrossRate : fees.userCrossRate;
      if (!/^\d+(?:\.\d+)?$/.test(fee)) {
        throw new Error("Invalid taker fee in Hyperliquid account response");
      }
      const rate = Number((Number(fee) * 10_000).toFixed(4));
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        throw new Error("Invalid taker fee in Hyperliquid account response");
      }
      effectiveSettings = {
        ...settings,
        operationContext,
        strategyId,
        execution: { ...settings.execution, feeBps: rate },
      };
      this.config.set("FEE_BPS", rate);
    }
    if (operationContext === "spot") {
      this.config.set("MARKET_MONITOR_ENABLED", false);
    }
    if (existing && !existing.settings) {
      await this.bots.updateOne(
        { _id: name, settings: { $exists: false } },
        { $set: { settings: effectiveSettings } },
      );
    } else if (existing?.settings && (effectiveSettings.execution.feeBps !== savedSettings.execution.feeBps ||
      !savedSettings.operationContext || !savedSettings.strategyId || !savedSettings.strategyParameters ||
      !savedSettings.execution?.mode || _legacyMarginMode !== undefined)) {
      const changedSettings: Record<string, unknown> = {};
      if (effectiveSettings.execution.feeBps !== settings.execution.feeBps) {
        changedSettings["settings.execution.feeBps"] = effectiveSettings.execution.feeBps;
      }
      if (!savedSettings.operationContext) changedSettings["settings.operationContext"] = operationContext;
      if (!savedSettings.execution?.mode) changedSettings["settings.execution.mode"] = settings.execution.mode;
      if (!savedSettings.strategyId) changedSettings["settings.strategyId"] = strategyId;
      if (!savedSettings.leverage) changedSettings["settings.leverage"] = settings.leverage;
      if (!savedSettings.strategyParameters) {
        changedSettings["settings.strategyParameters"] = settings.strategyParameters;
        changedSettings["settings.strategyDescriptorHash"] = settings.strategyDescriptorHash;
      }
      // Raw collection writes preserve BSON key order in the exact saved snapshot.
      const migrated = await updateBotSnapshot(this.bots,
        { _id: name, settings: existing.settings },
        { $set: Object.fromEntries(Object.entries(changedSettings).filter(([, value]) => value !== undefined)),
          ...(_legacyMarginMode === undefined ? {} : { $unset: { "settings.marginMode": "" } }) },
      );
      if (migrated?.matchedCount === 0) throw new Error("Saved settings changed during startup migration; restart and revalidate");
    }
    await this.bots.updateOne(
      { _id: name },
      {
        $set: {
          name, lastSeenAt: now, startedAt: now,
          displayName: this.config.getOrThrow<string>("BOT_DISPLAY_NAME"),
          description: botDescription(network, operationContext, settings.market),
          availableStrategies: this.strategies.availableStrategies,
          capabilities: strategyCapabilities(null, this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE")),
          activeStrategyConfiguration: {
            strategyId, parameters: settings.strategyParameters,
            descriptorHash: metadata.descriptorHash,
            implementationVersion: metadata.implementationVersion,
            parameterSchemaVersion: metadata.parameterSchemaVersion,
            capturedAt: now.getTime(),
          },
          network,
          apiWallet,
          strategyEnabled: false, allocationPendingRestart: false,
        },
        ...(existing?.settings ? {} : { $setOnInsert: { settings: effectiveSettings } }),
      },
      { upsert: true },
    );
    this.activeSettings = structuredClone({ ...effectiveSettings, operationContext, strategyId });
    this.heartbeatTimer = setInterval(
      () => this.recordHeartbeat(),
      HEARTBEAT_INTERVAL_MS,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.heartbeatInFlight) await this.heartbeatInFlight;
  }

  async isStrategyEnabled(): Promise<boolean> {
    return await this.entryBlockReason(true) === null;
  }

  async entryBlockReason(requireEnabled = false): Promise<string | null> {
    const name = this.config.getOrThrow<string>("BOT_NAME");
    const bot = await this.bots.findById(name, {
      strategyEnabled: 1, allocationPendingRestart: 1, settings: 1, apiWallet: 1,
    }).lean().exec();
    if (!bot?.settings || !this.activeSettings) return "settings_unavailable";
    const settings = {
      ...bot.settings,
      operationContext: bot.settings.operationContext ?? "perpetual",
      strategyId: bot.settings.strategyId ?? DEFAULT_STRATEGY_ID,
    };
    if (bot.allocationPendingRestart || !isDeepStrictEqual(settings, this.activeSettings)) {
      return "settings_pending_restart";
    }
    if (settings.operationContext === "spot") return "spot_execution_not_implemented";
    if (bot.settings.execution?.mode !== "paper"
      && (!bot.apiWallet || bot.apiWallet.status !== "configured")) {
      return "execution_agent_unavailable";
    }
    if (this.strategies.compatibilityBlockReason) return this.strategies.compatibilityBlockReason;
    if (this.scopeGuard) {
      try {
        const scopeBlock = await this.scopeGuard.blockReason();
        if (scopeBlock) return scopeBlock;
      } catch {
        // Cross-scope state is part of the entry authority; an unreadable guard
        // fails closed instead of assuming the other ledger is flat.
        return "scope_state_unavailable";
      }
    }
    if (requireEnabled && bot.strategyEnabled !== true) return "strategy_stopped";
    return null;
  }

  async operationContext(): Promise<"spot" | "perpetual"> {
    const name = this.config.getOrThrow<string>("BOT_NAME");
    const bot = await this.bots.findById(name, { "settings.operationContext": 1 }).lean().exec();
    if (!bot?.settings) throw new Error("Bot settings are unavailable");
    const kind = bot.settings.operationContext ?? "perpetual";
    if (kind !== "spot" && kind !== "perpetual") throw new Error("Invalid saved operation context");
    return kind;
  }

  /**
   * Publishes the verified safety view for the controller. The controller uses
   * it as one input to scope changes; it never treats it as a venue command.
   */
  async publishSafety(snapshot: RuntimeSnapshot): Promise<void> {
    const name = this.config.getOrThrow<string>("BOT_NAME");
    await this.bots.updateOne({ _id: name }, {
      $set: {
        safety: {
          state: snapshot.state,
          entriesAllowed: snapshot.entriesAllowed,
          exposure: snapshot.exposure,
          unresolvedIntents: snapshot.unresolvedIntents,
          oldestUnresolvedIntentAt: snapshot.oldestUnresolvedIntentAt,
          scopeBlockReason: snapshot.scopeBlockReason,
          ownershipEpoch: snapshot.ownershipEpoch,
          reconciliationAt: snapshot.lastReconciliationAt,
          asOf: Date.now(),
          network: this.config.getOrThrow<"mainnet" | "testnet">("HYPERLIQUID_NETWORK"),
          market: this.config.getOrThrow<string>("MARKET"),
          mode: this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE"),
        },
      },
    });
  }

  async setStrategyEnabled(enabled: boolean): Promise<boolean> {
    const name = this.config.getOrThrow<string>("BOT_NAME");
    const result = await this.bots.updateOne({ _id: name }, { $set: { strategyEnabled: enabled } });
    return result.matchedCount === 1;
  }

  private recordHeartbeat(): void {
    if (this.heartbeatInFlight || !this.botName) return;
    const name = this.botName;
    this.heartbeatInFlight = this.bots
      .updateOne({ _id: name }, { $set: { lastSeenAt: new Date() } })
      .then(() => undefined)
      .catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.logger.error(JSON.stringify({
          event: "bot_heartbeat_error",
          bot: name,
          message: failure.message,
        }));
      })
      .finally(() => {
        this.heartbeatInFlight = null;
      });
  }
}
