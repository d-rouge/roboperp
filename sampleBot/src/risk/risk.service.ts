import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { MarketQuote } from "../market-data/market-data.types.js";
import type { StrategySignal } from "../strategy/strategy.types.js";
import type { PaperState, RiskDecision } from "./risk.types.js";
import { validSizeDecimals } from "../market-data/market-selection.js";
import { quantizeQuantity } from "../safety/quantity.js";

@Injectable()
export class RiskService {
  constructor(private readonly config: ConfigService) {}

  evaluate(signal: StrategySignal, quote: MarketQuote, state: PaperState): RiskDecision {
    if (signal.market !== this.config.getOrThrow<string>("MARKET")
      || (quote.market !== undefined && quote.market !== signal.market)
      || !["LONG", "SHORT"].includes(signal.direction)
      || signal.id !== `${signal.market}:${signal.candle.openTime}:${signal.direction}`) {
      throw new Error("Invalid paper signal market, direction or ID");
    }
    const szDecimals = quote.szDecimals === undefined
      ? (signal.market === "BTC" ? 5 : undefined) : quote.szDecimals;
    if (!validSizeDecimals(szDecimals)) {
      throw new Error(`Missing or invalid size precision for ${signal.market}`);
    }
    if (state.position) return { allowed: false, reason: "position_open" };
    if (state.processedSignals.includes(signal.id)) {
      return { allowed: false, reason: "duplicate_signal" };
    }
    if (quote.timestamp < signal.candle.closeTime
      || quote.timestamp - signal.candle.closeTime >= 300_000) {
      return { allowed: false, reason: "stale_signal_or_quote" };
    }
    const day = new Date(quote.timestamp).toISOString().slice(0, 10);
    if (state.openedAt.filter((time) => new Date(time).toISOString().startsWith(day)).length
      >= this.config.getOrThrow<number>("MAX_DAILY_TRADES")) {
      return { allowed: false, reason: "daily_trade_limit" };
    }
    const capitalUsd = state.capitalUsd ?? this.config.getOrThrow<number>("PAPER_CAPITAL_USD");
    const dailyPnl = state.closedTrades
      .filter((trade) => new Date(trade.timestamp).toISOString().startsWith(day))
      .reduce((total, trade) => total + trade.pnl, 0);
    if (dailyPnl <= -capitalUsd * this.config.getOrThrow<number>("MAX_DAILY_LOSS")) {
      return { allowed: false, reason: "daily_loss_limit" };
    }
    const maxDrawdown = this.config.get<number>("MAX_DRAWDOWN_PCT") ?? 0;
    const peakBalance = state.peakBalance ?? state.balance;
    if (maxDrawdown > 0 && peakBalance > 0
      && (peakBalance - state.balance) / peakBalance >= maxDrawdown) {
      return { allowed: false, reason: "drawdown_limit" };
    }
    const mid = (quote.bid + quote.ask) / 2;
    const maxSpreadBps = this.config.get<number>("MAX_SPREAD_BPS") ?? 0;
    if (maxSpreadBps > 0 && Number.isFinite(mid) && mid > 0
      && (quote.ask - quote.bid) / mid * 10_000 > maxSpreadBps) {
      return { allowed: false, reason: "spread_limit" };
    }
    const maxAtrPct = this.config.get<number>("MAX_ATR_PCT") ?? 0;
    if (maxAtrPct > 0 && Number.isFinite(mid) && mid > 0
      && signal.indicators.atr / mid > maxAtrPct) {
      return { allowed: false, reason: "volatility_limit" };
    }
    if (state.lastClosedAt !== null) {
      const threshold = Math.floor(state.lastClosedAt / 300_000) * 300_000
        + this.config.getOrThrow<number>("COOLDOWN_CANDLES") * 300_000;
      if (signal.candle.closeTime <= threshold) {
        return { allowed: false, reason: "cooldown" };
      }
    }

    const atr = signal.indicators.atr;
    const feeRate = this.config.getOrThrow<number>("FEE_BPS") / 10_000;
    const slippageRate = this.config.getOrThrow<number>("SLIPPAGE_BPS") / 10_000;
    const long = signal.direction === "LONG";
    const observedEntry = long ? quote.ask : quote.bid;
    const price = observedEntry * (long ? 1 + slippageRate : 1 - slippageRate);
    const distance = atr * this.config.getOrThrow<number>("STOP_ATR_MULTIPLIER");
    const stop = price + (long ? -distance : distance);
    const target = price + (long ? distance : -distance)
      * this.config.getOrThrow<number>("TARGET_R_MULTIPLIER");
    if (!Number.isFinite(distance) || distance <= 0 || stop <= 0 || target <= 0
      || !Number.isFinite(price) || price <= 0 || !Number.isFinite(state.balance)
      || state.balance <= 0 || !Number.isFinite(quote.bid) || !Number.isFinite(quote.ask)
      || quote.bid <= 0 || quote.ask <= quote.bid
      || !Number.isFinite(quote.bidSize) || quote.bidSize < 0
      || !Number.isFinite(quote.askSize) || quote.askSize < 0) {
      throw new Error("Invalid prices, capital or ATR for paper sizing");
    }
    const stopExitPrice = stop * (long ? 1 - slippageRate : 1 + slippageRate);
    const riskPerUnit = Math.abs(price - stopExitPrice)
      + feeRate * (price + stopExitPrice);
    const riskBudget = state.balance * this.config.getOrThrow<number>("RISK_PER_TRADE");
    const leverage = this.config.get<number>("PERPETUAL_LEVERAGE") ?? 1;
    if (!Number.isSafeInteger(leverage) || leverage < 1 || leverage > 50) {
      throw new Error("Invalid perpetual leverage");
    }
    const minOrderValue = this.config.get<number>("MIN_ORDER_VALUE_USD") ?? 10;
    if (!Number.isFinite(minOrderValue) || minOrderValue <= 0) {
      throw new Error("Invalid minimum order value");
    }
    const maxByCash = state.balance * leverage / (price * (1 + feeRate));
    const marginUtilization = this.config.get<number>("MAX_MARGIN_UTILIZATION") ?? 1;
    // Required margin is notional/leverage plus the taker fee on notional.
    const maxByMargin = state.balance * marginUtilization
      / (price * (1 / leverage + feeRate));
    const maxNotional = this.config.get<number>("MAX_ACCOUNT_NOTIONAL_USD") ?? 0;
    const maxByPortfolio = maxNotional > 0 ? maxNotional / price : Number.POSITIVE_INFINITY;
    const maxByRisk = riskBudget / riskPerUnit;
    // Only the side the entry consumes is executable for a protected IOC.
    const depth = long ? quote.askSize : quote.bidSize;
    const quantity = quantizeQuantity(
      Math.min(maxByCash, maxByMargin, maxByPortfolio, maxByRisk, depth), szDecimals,
    );
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return { allowed: false, reason: depth <= 0 ? "insufficient_liquidity" : "order_below_minimum" };
    }
    if (!Number.isFinite(quantity * price) || quantity * price < minOrderValue) {
      return { allowed: false, reason: "order_below_minimum" };
    }
    return {
      allowed: true,
      plan: {
        signal,
        timestamp: quote.timestamp,
        price,
        quantity,
        fee: price * quantity * feeRate,
        spread: quote.ask - quote.bid,
        slippage: Math.abs(price - observedEntry),
        stop,
        target,
      },
    };
  }
}
