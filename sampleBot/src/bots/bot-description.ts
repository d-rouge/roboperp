import type { BotDescription } from "./bot.schema.js";
import { spotBase } from "../market-data/market-selection.js";

export function botDescription(
  network: "mainnet" | "testnet",
  operationContext: "spot" | "perpetual" = "perpetual",
  market = "BTC",
): BotDescription {
  if (operationContext === "spot") {
    const pair = market.startsWith("@") ? market : `${spotBase(market, network)}/USDC`;
    return {
      market: `${pair} spot`,
      venue: "Hyperliquid",
      network: network === "testnet" ? "Testnet" : "Mainnet",
      execution: "Spot market observation only",
      summary: `Reads ${pair} spot market and account data; spot order execution is not implemented.`,
      details: "This operation context reads Hyperliquid spot market and account data. The strategy cannot be started in spot mode. No orders are placed. The controller refreshes displayed market data while this bot is online and its configuration page is open.",
    };
  }
  return {
    market: `${market} perpetual`,
    venue: "Hyperliquid",
    network: network === "testnet" ? "Testnet" : "Mainnet",
    execution: network === "testnet" ? "Hyperliquid testnet orders" : "Hyperliquid orders",
    summary: `Tracks the ${market} trend on 15-minute candles and submits protected IOC orders from 5-minute signals.`,
    details:
      `This bot trades the native USDC ${market} perpetual market on Hyperliquid ${network}. It reads closed candles and the order book, enters with protected IOC orders, and attaches exchange-native stop-loss and take-profit orders. The configured API agent signs exchange orders for the selected network.\n\n` +
      "The strategy uses EMAs to determine the trend on 15-minute candles and looks for entries on 5-minute candles using EMA and ATR. Per-trade risk, daily losses, the number of trades, and the cooldown between trades are limited. The configuration page refreshes market and account data while open.",
  };
}
