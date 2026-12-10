import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { MarketQuote } from "../market-data/market-data.types.js";
import type { Direction } from "../strategy/strategy.types.js";
import { HyperliquidExecutionAdapter } from "../paper-execution/hyperliquid-execution.adapter.js";
import type {
  ExchangeFill, ExchangeProtection, ExecutionMode, ExecutionVenue, FillTotals, FundingCharge,
  ProtectiveFill,
} from "./execution-venue.js";
import { PaperVenue } from "./paper-venue.js";

/**
 * Picks the broker for the current mode. `EXECUTION_MODE` is seeded from the
 * bot's saved settings at startup, so switching brokers requires a restart.
 */
@Injectable()
export class ExecutionVenueRouter implements ExecutionVenue {
  constructor(
    private readonly config: ConfigService,
    private readonly paper: PaperVenue,
    private readonly exchange: HyperliquidExecutionAdapter,
  ) {}

  mode(): ExecutionMode {
    const mode = this.config.getOrThrow<string>("EXECUTION_MODE");
    if (mode !== "paper" && mode !== "exchange") {
      throw new Error(`Invalid execution mode: ${mode}`);
    }
    return mode;
  }

  private venue(): ExecutionVenue {
    return this.mode() === "paper" ? this.paper : this.exchange;
  }

  prepareMarket(market: string, leverage: number): Promise<number> {
    return this.venue().prepareMarket(market, leverage);
  }

  availableUsd(): Promise<number> {
    return this.venue().availableUsd();
  }

  positionSize(market: string): Promise<number> {
    return this.venue().positionSize(market);
  }

  executeIoc(
    market: string, direction: Direction, quote: MarketQuote, quantity: number,
    reduceOnly: boolean, clientOrderId: `0x${string}`,
  ): Promise<ExchangeFill> {
    return this.venue().executeIoc(market, direction, quote, quantity, reduceOnly, clientOrderId);
  }

  orderFills(
    orderId: number, clientOrderId: `0x${string}`, startTime: number,
  ): Promise<FillTotals> {
    return this.venue().orderFills(orderId, clientOrderId, startTime);
  }

  placeProtection(
    market: string, direction: Direction, quantity: number, stop: number, target: number,
    sizeDecimals: number, tradeId: string,
  ): Promise<ExchangeProtection> {
    return this.venue().placeProtection(market, direction, quantity, stop, target, sizeDecimals, tradeId);
  }

  protectiveFills(
    market: string, startTime: number, clientOrderIds: `0x${string}`[],
  ): Promise<ProtectiveFill[]> {
    return this.venue().protectiveFills(market, startTime, clientOrderIds);
  }

  fundingCharges(market: string, startTime: number, endTime: number): Promise<FundingCharge[]> {
    return this.venue().fundingCharges(market, startTime, endTime);
  }

  cancelByClientOrderIds(market: string, clientOrderIds: `0x${string}`[]): Promise<void> {
    return this.venue().cancelByClientOrderIds(market, clientOrderIds);
  }
}
