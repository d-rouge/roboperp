import Joi from "joi";
import type { ConfigModuleOptions } from "@nestjs/config";
import { emaAtrPullbackMetadata, strategyCatalog } from "@algo-trading/strategies";
import { MARKET_IDENTIFIER } from "./market-data/market-selection.js";

export const CONFIG_SCHEMA = Joi.object({
  PORT: Joi.number().port().default(3000),
  // Keep the unauthenticated bot API on loopback locally; containers set 0.0.0.0
  // and rely on the private network for isolation.
  HOST: Joi.string().hostname().default("127.0.0.1"),
  MONGODB_URI: Joi.string().uri({ scheme: ["mongodb", "mongodb+srv"] }).required(),
  BOT_NAME: Joi.string().trim().min(1).max(100).default("sampleBot"),
  BOT_DISPLAY_NAME: Joi.string().trim().min(1).max(100).default("RoboPerp"),
  PAPER_CAPITAL_USD: Joi.number().positive().default(10000),
  PERPETUAL_LEVERAGE: Joi.number().integer().min(1).max(50).default(1),
  MARKET: Joi.string().max(64).pattern(MARKET_IDENTIFIER).default("BTC"),
  STRATEGY_ID: Joi.string().valid(...strategyCatalog.map((strategy) => strategy.id))
    .default(emaAtrPullbackMetadata.id),
  HYPERLIQUID_NETWORK: Joi.string().valid("mainnet", "testnet").default("mainnet"),
  HYPERLIQUID_ACCOUNT_ADDRESS: Joi.string().pattern(/^0x[0-9a-fA-F]{40}$/).when(
    "HYPERLIQUID_NETWORK", { is: "testnet", then: Joi.required() },
  ).when(
    "HYPERLIQUID_AGENT_PRIVATE_KEY", { is: Joi.exist(), then: Joi.required() },
  ),
  HYPERLIQUID_AGENT_ADDRESS: Joi.string().pattern(/^0x[0-9a-fA-F]{40}$/).when(
    "HYPERLIQUID_NETWORK", { is: "testnet", then: Joi.required() },
  ).when(
    "HYPERLIQUID_AGENT_PRIVATE_KEY", { is: Joi.exist(), then: Joi.required() },
  ),
  HYPERLIQUID_AGENT_PRIVATE_KEY: Joi.string().pattern(/^0x[0-9a-fA-F]{64}$/),
  MARKET_DATA_TIMEOUT_MS: Joi.number().integer().min(1000).max(30000).default(10000),
  MARKET_QUOTE_MAX_AGE_MS: Joi.number().integer().min(1000).max(30000).default(10000),
  MARKET_MONITOR_ENABLED: Joi.boolean().default(true),
  MARKET_MONITOR_INTERVAL_MS: Joi.number().integer().min(5000).max(60000).default(10000),
  TREND_FAST_EMA: Joi.number().integer().min(2).max(49).default(20),
  TREND_SLOW_EMA: Joi.number().integer().greater(Joi.ref("TREND_FAST_EMA")).max(200).default(50),
  SIGNAL_EMA: Joi.number().integer().min(2).max(100).default(20),
  ATR_PERIOD: Joi.number().integer().min(2).max(100).default(14),
  STOP_ATR_MULTIPLIER: Joi.number().positive().default(1.2),
  TARGET_R_MULTIPLIER: Joi.number().positive().default(1.5),
  RISK_PER_TRADE: Joi.number().positive().max(0.01).default(0.0025),
  MAX_DAILY_LOSS: Joi.number().positive().max(0.1).default(0.01),
  MAX_DAILY_TRADES: Joi.number().integer().min(1).max(20).default(4),
  COOLDOWN_CANDLES: Joi.number().integer().min(0).max(20).default(2),
  FEE_BPS: Joi.number().min(0).max(100).default(4.5),
  SLIPPAGE_BPS: Joi.number().min(0).max(100).default(2),
  MIN_ORDER_VALUE_USD: Joi.number().positive().max(1000).default(10),
  EXECUTION_MODE: Joi.string().valid("paper", "exchange").default("paper"),
  BOT_LOG_RETENTION_DAYS: Joi.number().integer().min(0).max(3650).default(0),
});

export const CONFIG_OPTIONS: ConfigModuleOptions = {
  isGlobal: true,
  envFilePath: ".env",
  ignoreEnvFile: false,
  validationSchema: CONFIG_SCHEMA,
};
