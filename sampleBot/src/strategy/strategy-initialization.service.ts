import { ConflictException, Injectable, NotFoundException, type OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { randomUUID } from "node:crypto";
import { canonicalParameterHash, emaAtrPullbackDefinition } from "@algo-trading/strategies";
import type { Issue, Requirements } from "@algo-trading/strategies/contracts";
import { BOT_MODEL, type BotRecord, type BotSettings } from "../bots/bot.schema.js";
import { updateBotSnapshot } from "../bots/bot-snapshot.js";
import { marketInfoClient } from "../market-data/market-data.module.js";
import { CandleHistoryError, HyperliquidMarketDataAdapter } from "../market-data/hyperliquid-market-data.adapter.js";
import { PaperExecutionService } from "../paper-execution/paper-execution.service.js";
import { StrategyRegistry } from "./strategy.registry.js";
import { canonicalStrategySettings, strategySettingsHash } from "./strategy-configuration.js";
import { compatibilityIssues, strategyCapabilities } from "./strategy-capabilities.js";
import { CandleHistoryService } from "../market-data/candle-history.service.js";

export interface InitializationReport {
  [key: string]: unknown;
  botName: string;
  mode: "simulation";
  status: "ready" | "warming_up" | "blocked";
  strategyId: string;
  parametersHash: string | null;
  descriptorHash: string | null;
  settingsHash: string | null;
  network: "testnet" | "mainnet";
  market: string;
  asOf: number;
  completedAt: number;
  requirements: Requirements | null;
  streams: {
    id: string; timeframe: string; requiredBars: number; receivedBars: number;
    firstOpenTime: number | null; lastCloseTime: number | null;
  }[];
  issues?: readonly Issue[];
  nextEligibleCloseTime: number | null;
  ordersSubmitted: 0;
}

@Injectable()
export class StrategyInitializationService implements OnModuleInit {
  private running = false;

  constructor(
    @InjectModel(BOT_MODEL) private readonly bots: Model<BotRecord>,
    private readonly config: ConfigService,
    private readonly strategies: StrategyRegistry,
    private readonly execution: PaperExecutionService,
    private readonly history: CandleHistoryService,
  ) {}

  private adapter(settings: BotSettings) {
    const config = new ConfigService({
      MARKET: settings.market,
      OPERATION_CONTEXT: settings.operationContext ?? "perpetual",
      HYPERLIQUID_NETWORK: this.config.getOrThrow<string>("HYPERLIQUID_NETWORK"),
      MARKET_DATA_TIMEOUT_MS: this.config.getOrThrow<number>("MARKET_DATA_TIMEOUT_MS"),
    });
    return new HyperliquidMarketDataAdapter(marketInfoClient(config), config);
  }

  async onModuleInit(): Promise<void> {
    const name = this.config.getOrThrow<string>("BOT_NAME");
    const bot = await this.bots.findById(name).lean().exec();
    if (!bot?.settings) return;
    let instrument = null;
    let issues: readonly Issue[];
    try {
      instrument = await this.adapter(bot.settings).getVerifiedInstrument();
      const metadata = this.strategies.metadata(bot.settings.strategyId);
      const settings = canonicalStrategySettings(bot.settings, metadata.descriptorHash!);
      const setup = emaAtrPullbackDefinition.init({
        instanceId: `${name}:capability-check`, parameters: settings.strategyParameters, instrument,
      });
      issues = setup.ok ? compatibilityIssues(instrument, setup.value.requirements) : setup.issues;
    } catch (error) {
      issues = [{ path: "capabilities.instrument", code: "instrument_unverified", message: this.message(error) }];
    }
    this.strategies.setCompatibility(issues);
    await updateBotSnapshot(this.bots,
      { _id: name, settings: bot.settings, startedAt: bot.startedAt },
      { $set: {
        capabilities: strategyCapabilities(instrument, this.config.getOrThrow<"paper" | "exchange">("EXECUTION_MODE")),
        availableStrategies: this.strategies.availableStrategies,
      } },
    );
  }

  async catalog(name: string) {
    this.assertIdentity(name);
    const bot = await this.bots.findById(name).lean().exec();
    if (!bot) throw new NotFoundException("Bot is not registered");
    return {
      botName: name,
      availableStrategies: this.strategies.availableStrategies,
      capabilities: bot.capabilities ?? null,
      activeStrategyConfiguration: bot.activeStrategyConfiguration ?? null,
    };
  }

  async simulate(name: string): Promise<InitializationReport> {
    this.assertIdentity(name);
    if (this.running) throw new ConflictException("An initialization simulation is already running");
    this.running = true;
    try {
      return await this.run(name);
    } finally {
      this.running = false;
    }
  }

  private async run(name: string): Promise<InitializationReport> {
    const bot = await this.bots.findById(name).lean().exec();
    if (!bot?.settings) throw new NotFoundException("Bot settings are unavailable");
    if (bot.strategyEnabled !== false) throw new ConflictException("Stop the strategy before initialization simulation");
    const network = this.config.getOrThrow<"testnet" | "mainnet">("HYPERLIQUID_NETWORK");
    const report: InitializationReport = {
      botName: name, mode: "simulation", status: "blocked",
      strategyId: bot.settings.strategyId, parametersHash: null,
      descriptorHash: bot.settings.strategyDescriptorHash ?? null, settingsHash: null,
      network, market: bot.settings.market, asOf: Date.now(), completedAt: Date.now(),
      requirements: null, streams: [], nextEligibleCloseTime: null, ordersSubmitted: 0,
    };
    try {
      report.settingsHash = strategySettingsHash(bot.settings);
      if (bot.network !== network) throw new Error("Saved bot network does not match this bot process");
      const metadata = this.strategies.metadata(bot.settings.strategyId);
      const settings = canonicalStrategySettings(bot.settings, metadata.descriptorHash!);
      report.descriptorHash = metadata.descriptorHash!;
      report.parametersHash = canonicalParameterHash(settings.strategyParameters!);
      const adapter = this.adapter(settings);
      const instrument = await adapter.getVerifiedInstrument();
      const setup = emaAtrPullbackDefinition.init({
        instanceId: `${name}:initialization-simulation`,
        parameters: settings.strategyParameters,
        instrument,
      });
      if (!setup.ok) {
        report.issues = setup.issues;
      } else {
        report.parametersHash = setup.value.binding.parametersHash;
        report.requirements = setup.value.requirements;
        report.streams = setup.value.requirements.streams.map((stream) => ({
          id: stream.id, timeframe: stream.timeframe,
          requiredBars: Math.max(stream.minimumBars, stream.warmupBars),
          receivedBars: 0, firstOpenTime: null, lastCloseTime: null,
        }));
        const issues = compatibilityIssues(instrument, setup.value.requirements);
        if (issues.length) {
          report.issues = issues;
        } else {
          const before = await this.execution.readSimulationSnapshot();
          if (before.position || before.pending.length) throw new Error("Initialization simulation is blocked while an exchange position or execution is pending");
          const history: Record<string, Parameters<typeof emaAtrPullbackDefinition.warmup>[0]["history"][string]> = {};
          const requestedAt = Date.now();
          const consumerId = `${name}:simulation:${randomUUID()}`;
          for (const stream of setup.value.requirements.streams) {
            const count = Math.max(stream.minimumBars, stream.warmupBars);
            const summary = report.streams.find((item) => item.id === stream.id)!;
            let candles;
            try {
              candles = await this.history.getClosedCandles(stream.timeframe, count, requestedAt, adapter, consumerId);
            } catch (error) {
              if (error instanceof CandleHistoryError) {
                summary.receivedBars = error.receivedBars;
                if (error.receivedBars < count) report.missing = [{
                  streamId: stream.id, requiredBars: count, receivedBars: error.receivedBars,
                }];
              }
              throw error;
            }
            summary.receivedBars = candles.length;
            summary.firstOpenTime = candles[0]?.openTime ?? null;
            summary.lastCloseTime = candles.at(-1)?.closeTime ?? null;
            history[stream.id] = candles.map((candle) => ({
              instrumentId: instrument.id, streamId: stream.id,
              openTime: candle.openTime, closeTime: candle.closeTime, observedAt: candle.sourceObservedAt,
              revision: candle.revision,
              open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: candle.volume,
            }));
          }
          const after = await this.execution.readSimulationSnapshot();
          if (after.position || after.pending.length || after.revision !== before.revision) {
            throw new Error("Exchange execution state changed during initialization simulation");
          }
          report.asOf = Date.now();
          const result = emaAtrPullbackDefinition.warmup({
            setup: setup.value,
            history,
            context: {
              asOf: report.asOf,
              execution: { revision: after.revision, observedAt: after.observedAt, position: null, pending: [] },
            },
          });
          report.status = result.status;
          if (result.status === "blocked") {
            report.issues = result.issues;
          } else {
            report.state = structuredClone(result.nextState);
            if (result.status === "warming_up") report.missing = result.missing;
            const trigger = setup.value.requirements.streams.find((stream) => stream.id === setup.value.requirements.triggerStreamId)!;
            const last = history[trigger.id]?.at(-1);
            if (last) report.nextEligibleCloseTime = last.closeTime + (trigger.timeframe === "5m" ? 300_000 : 900_000);
          }
        }
      }
    } catch (error) {
      report.status = "blocked";
      report.issues = [{ path: "initialization", code: "simulation_blocked", message: this.message(error) }];
      report.asOf = Date.now();
    }
    report.completedAt = Date.now();
    // A candidate is never an active state or a durable execution checkpoint.
    const saved = await updateBotSnapshot(this.bots,
      { _id: name, settings: bot.settings, strategyEnabled: false, network: bot.network, startedAt: bot.startedAt },
      { $set: { strategyInitialization: structuredClone(report) } },
    );
    if (saved.matchedCount !== 1) throw new ConflictException("Desired configuration or pause state changed; simulation result was not saved");
    return structuredClone(report);
  }

  private assertIdentity(name: string) {
    if (name !== this.config.getOrThrow<string>("BOT_NAME")) throw new NotFoundException("This process does not own the requested bot");
  }

  private message(error: unknown): string {
    return (error instanceof Error ? error.message : "Initialization failed").slice(0, 500);
  }
}
