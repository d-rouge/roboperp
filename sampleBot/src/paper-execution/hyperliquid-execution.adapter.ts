import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { createHash } from "node:crypto";
import { agentWallet } from "../agent-wallet.js";
import type { Direction } from "../strategy/strategy.types.js";
import type { MarketQuote } from "../market-data/market-data.types.js";

import type {
  ExchangeFill, ExchangeProtection, ExecutionVenue, FundingCharge, ProtectiveFill,
} from "../execution/execution-venue.js";

export type {
  ExchangeFill, ExchangeProtection, ProtectiveFill,
} from "../execution/execution-venue.js";

export class ExchangeFillUnavailableError extends Error {
  constructor(orderId: number) {
    super(`Hyperliquid fill ${orderId} is not yet available`);
    this.name = "ExchangeFillUnavailableError";
  }
}

/** Hyperliquid reports the USDC delta: a negative delta is a funding cost. */
export function fundingChargesFromUpdates(
  updates: readonly { time: number; delta: { coin: string; usdc: string } }[],
  market: string,
): FundingCharge[] {
  return updates
    .filter((update) => update.delta.coin === market)
    .map((update) => {
      const usdc = Number(update.delta.usdc);
      if (!Number.isFinite(usdc)) throw new Error("Invalid Hyperliquid funding update");
      return { timestamp: update.time, amount: -usdc };
    })
    .filter((charge) => Number.isFinite(charge.amount) && Number.isSafeInteger(charge.timestamp));
}

export function clientOrderId(value: string): `0x${string}` {
  return `0x${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;
}

function positiveNumber(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`Invalid ${label} from Hyperliquid`);
  return parsed;
}

function orderPrice(value: number, direction: Direction, sizeDecimals: number): string {
  const priceDecimals = Math.min(6 - sizeDecimals, Math.max(0, 4 - Math.floor(Math.log10(value))));
  const magnitude = 10 ** priceDecimals;
  const rounded = direction === "LONG"
    ? Math.floor(value * magnitude) / magnitude
    : Math.ceil(value * magnitude) / magnitude;
  if (!Number.isFinite(rounded) || rounded <= 0) throw new Error("Invalid protected order price");
  return String(rounded);
}

@Injectable()
export class HyperliquidExecutionAdapter implements ExecutionVenue {
  private readonly transport: HttpTransport;

  constructor(private readonly config: ConfigService) {
    this.transport = new HttpTransport({
      isTestnet: config.getOrThrow<string>("HYPERLIQUID_NETWORK") === "testnet",
      timeout: config.getOrThrow<number>("MARKET_DATA_TIMEOUT_MS"),
    });
  }

  prepareMarket(market: string, leverage: number): Promise<number> {
    return this.setLeverage(market, leverage);
  }

  async setLeverage(
    market: string, leverage: number,
  ): Promise<number> {
    const { exchange, info } = this.clients();
    const meta = await info.meta();
    const asset = meta.universe.findIndex((entry) => entry.name === market && !entry.isDelisted);
    if (asset < 0) throw new Error(`Perpetual market ${market} is unavailable on the configured network`);
    const maximum = meta.universe[asset].maxLeverage;
    if (!Number.isSafeInteger(maximum) || leverage < 1 || leverage > maximum) {
      throw new Error(`Leverage must be between 1 and ${maximum}x for ${market}`);
    }
    await exchange.updateLeverage({ asset, isCross: false, leverage });
    return meta.universe[asset].szDecimals;
  }

  async executeIoc(
    market: string,
    direction: Direction,
    quote: MarketQuote,
    quantity: number,
    reduceOnly: boolean,
    clientOrderId: `0x${string}`,
  ): Promise<ExchangeFill> {
    const { exchange, info } = this.clients();
    const meta = await info.meta();
    const asset = meta.universe.findIndex((entry) => entry.name === market && !entry.isDelisted);
    if (asset < 0) throw new Error(`Perpetual market ${market} is unavailable on the configured network`);
    const slippage = this.config.getOrThrow<number>("SLIPPAGE_BPS") / 10_000;
    const reference = direction === "LONG" ? quote.ask : quote.bid;
    const protectedPrice = reference * (direction === "LONG" ? 1 + slippage : 1 - slippage);
    const response = await exchange.order({
      grouping: "na",
      orders: [{
        a: asset,
        b: direction === "LONG",
        p: orderPrice(protectedPrice, direction, meta.universe[asset].szDecimals),
        s: quantity.toFixed(meta.universe[asset].szDecimals),
        r: reduceOnly,
        t: { limit: { tif: "Ioc" } },
        c: clientOrderId,
      }],
    });
    const status = response.response.data.statuses[0];
    if (!status || typeof status === "string" || !("filled" in status)) {
      const detail = status && typeof status !== "string" && "error" in status
        ? status.error : "The protected IOC order was not filled";
      throw new Error(`Hyperliquid order was not filled: ${detail}`);
    }
    const fill = {
      orderId: status.filled.oid,
      price: positiveNumber(status.filled.avgPx, "average fill price"),
      quantity: positiveNumber(status.filled.totalSz, "filled size"),
    };
    return { ...fill, fee: null, realizedPnl: null, clientOrderId };
  }

  async placeProtection(
    market: string,
    direction: Direction,
    quantity: number,
    stop: number,
    target: number,
    sizeDecimals: number,
    tradeId: string,
  ): Promise<ExchangeProtection> {
    const { exchange, info } = this.clients();
    const meta = await info.meta();
    const asset = meta.universe.findIndex((entry) => entry.name === market && !entry.isDelisted);
    if (asset < 0) throw new Error(`Perpetual market ${market} is unavailable on the configured network`);
    const closingSide = direction === "SHORT";
    const size = quantity.toFixed(sizeDecimals);
    const closingDirection = direction === "LONG" ? "SHORT" : "LONG";
    const stopPrice = orderPrice(stop, closingDirection, sizeDecimals);
    const targetPrice = orderPrice(target, closingDirection, sizeDecimals);
    const clientOrderIds = [
      clientOrderId(`${tradeId}:stop`),
      clientOrderId(`${tradeId}:target`),
    ] as const;
    const response = await exchange.order({
      grouping: "positionTpsl",
      orders: [
        {
          a: asset, b: closingSide, p: stopPrice,
          s: size, r: true,
          t: { trigger: { isMarket: true, triggerPx: stopPrice, tpsl: "sl" } },
          c: clientOrderIds[0],
        },
        {
          a: asset, b: closingSide, p: targetPrice,
          s: size, r: true,
          t: { trigger: { isMarket: true, triggerPx: targetPrice, tpsl: "tp" } },
          c: clientOrderIds[1],
        },
      ],
    });
    const statuses = response.response.data.statuses;
    const stopStatus = statuses[0];
    const targetStatus = statuses[1];
    const accepted = (status: typeof stopStatus) => status === "waitingForTrigger" ||
      (status !== undefined && typeof status !== "string" && "resting" in status);
    if (!stopStatus || !targetStatus || !accepted(stopStatus) || !accepted(targetStatus)) {
      throw new Error("Hyperliquid did not accept both protective trigger orders");
    }
    return { clientOrderIds: [...clientOrderIds] };
  }

  async positionSize(market: string): Promise<number> {
    const { info } = this.clients();
    const state = await info.clearinghouseState({
      user: this.config.getOrThrow<`0x${string}`>("HYPERLIQUID_ACCOUNT_ADDRESS"),
    });
    const position = state.assetPositions.find((entry) => entry.position.coin === market)?.position;
    const size = Number(position?.szi ?? "0");
    if (!Number.isFinite(size)) throw new Error("Invalid Hyperliquid position size");
    return size;
  }

  async orderFills(orderId: number, clientOrderId: `0x${string}`, startTime: number) {
    const { info } = this.clients();
    const fills = await info.userFillsByTime({
      user: this.config.getOrThrow<`0x${string}`>("HYPERLIQUID_ACCOUNT_ADDRESS"),
      startTime,
      endTime: Date.now(),
    });
    const matching = fills.filter((fill) => fill.oid === orderId && fill.cloid === clientOrderId);
    if (!matching.length) throw new ExchangeFillUnavailableError(orderId);
    const quantity = matching.reduce((total, fill) => total + positiveNumber(fill.sz, "fill size"), 0);
    const notional = matching.reduce((total, fill) =>
      total + positiveNumber(fill.px, "fill price") * positiveNumber(fill.sz, "fill size"), 0);
    const fee = matching.reduce((total, fill) => {
      const amount = Number(fill.fee);
      if (!Number.isFinite(amount)) throw new Error("Invalid fill fee from Hyperliquid");
      return total + amount;
    }, 0);
    const realizedPnl = matching.reduce((total, fill) => {
      const amount = Number(fill.closedPnl);
      if (!Number.isFinite(amount)) throw new Error("Invalid realized P&L from Hyperliquid fill");
      return total + amount;
    }, 0);
    const timestamp = Math.max(...matching.map((fill) => fill.time));
    if (!Number.isFinite(realizedPnl) || !Number.isFinite(notional) || quantity <= 0 ||
      !Number.isSafeInteger(timestamp) || timestamp <= 0) {
      throw new Error(`Invalid fill totals for Hyperliquid order ${orderId}`);
    }
    return { fee, realizedPnl, quantity, price: notional / quantity, timestamp };
  }

  async availableUsd(): Promise<number> {
    const { info } = this.clients();
    const user = this.config.getOrThrow<`0x${string}`>("HYPERLIQUID_ACCOUNT_ADDRESS");
    const abstraction = await info.userAbstraction({ user });
    if (abstraction === "unifiedAccount") {
      const [state, meta] = await Promise.all([
        info.spotClearinghouseState({ user }),
        info.spotMeta(),
      ]);
      const usdc = meta.tokens.find((token) => token.name === "USDC" && token.isCanonical);
      const balance = usdc && state.balances.find((entry) => "token" in entry && entry.token === usdc.index);
      if (!usdc || !balance) return 0;
      const total = Number(balance.total);
      const hold = Number(balance.hold);
      if (!Number.isFinite(total) || total < 0 ||
        !Number.isFinite(hold) || hold < 0 || hold > total) {
        throw new Error("Invalid unified USDC hold from Hyperliquid");
      }
      const free = total - hold;
      const limits = state.tokenToAvailableAfterMaintenance?.filter(([index]) => index === usdc.index) ?? [];
      if (limits.length > 1) throw new Error("Duplicate unified USDC maintenance availability");
      if (limits.length === 0) {
        if (free > 0) throw new Error("Unified USDC maintenance availability is missing");
        return 0;
      }
      const maintenanceAvailable = Number(limits[0][1]);
      if (!Number.isFinite(maintenanceAvailable) || maintenanceAvailable < 0) {
        throw new Error("Invalid unified USDC maintenance availability");
      }
      return Math.min(free, maintenanceAvailable);
    }
    if (abstraction !== "disabled" && abstraction !== "default") {
      throw new Error(`Unsupported Hyperliquid account abstraction: ${String(abstraction)}`);
    }
    const state = await info.clearinghouseState({ user });
    const available = Number(state.withdrawable);
    if (!Number.isFinite(available) || available < 0) {
      throw new Error("Invalid perpetual available balance from Hyperliquid");
    }
    return available;
  }

  async fundingCharges(
    market: string, startTime: number, endTime: number,
  ): Promise<FundingCharge[]> {
    const { info } = this.clients();
    const updates = await info.userFunding({
      user: this.config.getOrThrow<`0x${string}`>("HYPERLIQUID_ACCOUNT_ADDRESS"),
      startTime,
      endTime,
    });
    return fundingChargesFromUpdates(updates, market);
  }

  async protectiveFills(
    market: string,
    startTime: number,
    clientOrderIds: `0x${string}`[],
  ): Promise<ProtectiveFill[]> {
    const { info } = this.clients();
    const fills = await info.userFillsByTime({
      user: this.config.getOrThrow<`0x${string}`>("HYPERLIQUID_ACCOUNT_ADDRESS"),
      startTime,
      endTime: Date.now(),
    });
    return fills.filter((fill) => fill.coin === market && fill.cloid !== undefined &&
      clientOrderIds.includes(fill.cloid));
  }

  async cancelByClientOrderIds(
    market: string,
    clientOrderIds: `0x${string}`[],
  ): Promise<void> {
    if (clientOrderIds.length === 0) return;
    const { exchange, info } = this.clients();
    const meta = await info.meta();
    const asset = meta.universe.findIndex((entry) => entry.name === market && !entry.isDelisted);
    if (asset < 0) throw new Error(`Perpetual market ${market} is unavailable on the configured network`);
    const result = await exchange.cancelByCloid({
      cancels: clientOrderIds.map((cloid) => ({ asset, cloid })),
    });
    const errors = result.response.data.statuses.filter((status) => status !== "success");
    if (errors.length) throw new Error(`Unable to cancel Hyperliquid protection orders: ${JSON.stringify(errors)}`);
  }

  private clients() {
    const network = this.config.getOrThrow<string>("HYPERLIQUID_NETWORK");
    if (network !== "testnet" && network !== "mainnet") {
      throw new Error("Invalid Hyperliquid network for order execution");
    }
    const privateKey = this.config.get<string>("HYPERLIQUID_AGENT_PRIVATE_KEY");
    if (!privateKey) throw new Error("An API-agent private key is required to place orders");
    const agent = this.config.get<string>("HYPERLIQUID_AGENT_ADDRESS");
    if (!agent) throw new Error("An API-agent address is required to place orders");
    const wallet = agentWallet(privateKey, agent);
    return {
      exchange: new ExchangeClient({ transport: this.transport, wallet }),
      info: new InfoClient({ transport: this.transport }),
    };
  }
}
