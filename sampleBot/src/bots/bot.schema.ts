import { Schema } from "mongoose";
import type { StrategyMetadata } from "../strategy/strategy.types.js";

export const BOT_MODEL = "Bot";
export const BOT_COLLECTION = "bots";

export interface BotDescription {
  market: string;
  venue: string;
  network: string;
  execution: string;
  summary: string;
  details: string;
}

export interface BotApiWallet {
  accountAddress: string;
  agentAddress: string;
  status: "configured" | "missing_key";
}

export interface BotSettings {
  market: string;
  operationContext: "spot" | "perpetual";
  strategyId: string;
  strategyParameters?: {
    fastPeriod: number;
    slowPeriod: number;
    signalPeriod: number;
    atrPeriod: number;
    trendTimeframe: "15m";
    entryTimeframe: "5m";
  };
  strategyDescriptorHash?: string;
  paperCapitalUsd: number;
  leverage: number;
  marketMonitorEnabled: boolean;
  marketMonitorIntervalMs: number;
  strategy: {
    trendFastEma: number;
    trendSlowEma: number;
    signalEma: number;
    atrPeriod: number;
  };
  risk: {
    riskPerTrade: number;
    maxDailyLoss: number;
    maxDailyTrades: number;
    cooldownCandles: number;
  };
  execution: {
    mode: "paper" | "exchange";
    stopAtrMultiplier: number;
    targetRMultiplier: number;
    feeBps: number;
    slippageBps: number;
  };
}

export interface BotRecord {
  _id: string;
  name: string;
  displayName?: string;
  lastSeenAt: Date;
  startedAt: Date;
  description: BotDescription;
  availableStrategies: StrategyMetadata[];
  network: "mainnet" | "testnet";
  apiWallet: BotApiWallet | null;
  settings: BotSettings;
  strategyEnabled: boolean;
  allocationPendingRestart: boolean;
  capabilities?: Record<string, unknown>;
  activeStrategyConfiguration?: {
    strategyId: string;
    parameters: NonNullable<BotSettings["strategyParameters"]>;
    descriptorHash: string;
    implementationVersion: string;
    parameterSchemaVersion: number;
    capturedAt: number;
  };
  strategyInitialization?: Record<string, unknown>;
  safety?: Record<string, unknown>;
  pendingCapitalAdjustment?: {
    adjustmentUsd: number;
    requestedAt: number;
    note?: string | null;
  };
}

const BotSettingsSchema = new Schema<BotSettings>(
  {
    market: { type: String, required: true },
    operationContext: { type: String, enum: ["spot", "perpetual"], default: "perpetual" },
    strategyId: { type: String, required: true },
    strategyParameters: { type: Schema.Types.Mixed },
    strategyDescriptorHash: { type: String },
    paperCapitalUsd: { type: Number, required: true },
    leverage: { type: Number, required: true, min: 1, max: 50 },
    marketMonitorEnabled: { type: Boolean, required: true },
    marketMonitorIntervalMs: { type: Number, required: true },
    strategy: {
      trendFastEma: { type: Number, required: true },
      trendSlowEma: { type: Number, required: true },
      signalEma: { type: Number, required: true },
      atrPeriod: { type: Number, required: true },
    },
    risk: {
      riskPerTrade: { type: Number, required: true },
      maxDailyLoss: { type: Number, required: true },
      maxDailyTrades: { type: Number, required: true },
      cooldownCandles: { type: Number, required: true },
    },
    execution: {
      mode: { type: String, enum: ["paper", "exchange"], required: true, default: "paper" },
      stopAtrMultiplier: { type: Number, required: true },
      targetRMultiplier: { type: Number, required: true },
      feeBps: { type: Number, required: true },
      slippageBps: { type: Number, required: true },
    },
  },
  { _id: false },
);

const BotDescriptionSchema = new Schema<BotDescription>(
  {
    market: { type: String, required: true },
    venue: { type: String, required: true },
    network: { type: String, required: true },
    execution: { type: String, required: true },
    summary: { type: String, required: true },
    details: { type: String, required: true },
  },
  { _id: false },
);

const BotApiWalletSchema = new Schema<BotApiWallet>(
  {
    accountAddress: { type: String, required: true },
    agentAddress: { type: String, required: true },
    status: { type: String, enum: ["configured", "missing_key"], required: true },
  },
  { _id: false },
);

const StrategyMetadataSchema = new Schema<StrategyMetadata>(
  {
    id: { type: String, required: true },
    label: { type: String, required: true },
    description: { type: String, required: true },
    operationContexts: [{ type: String, enum: ["spot", "perpetual"], required: true }],
    parameters: { type: Schema.Types.Mixed },
    descriptorHash: { type: String },
    packageVersion: { type: String },
    implementationVersion: { type: String },
    parameterSchemaVersion: { type: Number },
    stateSchemaVersion: { type: Number },
    compatibility: { type: Schema.Types.Mixed },
  },
  { _id: false },
);

export const BotSchema = new Schema<BotRecord>(
  {
    _id: { type: String, required: true },
    name: { type: String, required: true },
    displayName: { type: String },
    lastSeenAt: { type: Date, required: true },
    startedAt: { type: Date, required: true },
    description: { type: BotDescriptionSchema, required: true },
    availableStrategies: { type: [StrategyMetadataSchema], required: true },
    network: { type: String, enum: ["mainnet", "testnet"], required: true },
    apiWallet: { type: BotApiWalletSchema, default: null },
    settings: { type: BotSettingsSchema, required: true },
    strategyEnabled: { type: Boolean, required: true, default: false },
    allocationPendingRestart: { type: Boolean, required: true, default: false },
    capabilities: { type: Schema.Types.Mixed },
    activeStrategyConfiguration: { type: Schema.Types.Mixed },
    strategyInitialization: { type: Schema.Types.Mixed },
    safety: { type: Schema.Types.Mixed },
    pendingCapitalAdjustment: { type: Schema.Types.Mixed },
  },
  { collection: BOT_COLLECTION },
);
