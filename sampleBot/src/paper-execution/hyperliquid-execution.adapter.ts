import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { createHash } from "node:crypto";
import { agentWallet } from "../agent-wallet.js";
import type { Direction } from "../strategy/strategy.types.js";
import type { MarketQuote } from "../market-data/market-data.types.js";

import type {
  AccountSnapshot, ClientOrderFill, ExchangeFill, ExchangeProtection, ExecutionVenue,
  FundingCharge, OpenOrderSnapshot, ProtectiveFill,
} from "../execution/execution-venue.js";

export type {
  ClientOrderFill, ExchangeFill, ExchangeProtection, OpenOrderSnapshot, ProtectiveFill,
} from "../execution/execution-venue.js";

/** Hyperliquid caps one fill response at 2,000 rows; pagination must continue past a full page. */
const FILLS_PAGE_LIMIT = 2_000;
/** Hard ceiling on forward pagination; beyond it the history is unresolved, not empty. */
const MAX_FILL_PAGES = 50;

type VenueFill = Awaited<ReturnType<InfoClient["userFillsByTime"]>>[number];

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

/** Venue decimal that may legitimately be zero or negative (P&L, signed size). */
function accountNumber(value: string, label: string, allowNegative = false): number {
  if (typeof value !== "string"
    || !(allowNegative ? /^-?\d+(?:\.\d+)?$/ : /^\d+(?:\.\d+)?$/).test(value)) {
    throw new Error(`Invalid ${label} from Hyperliquid`);
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > Number.MAX_SAFE_INTEGER) {
    throw new Error(`Invalid ${label} from Hyperliquid`);
  }
  return parsed;
}

function sortedFills(collected: Map<number, VenueFill>): VenueFill[] {
  return [...collected.values()].sort((left, right) =>
    left.time - right.time || left.tid - right.tid);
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
    explicitClientOrderIds?: readonly [`0x${string}`, `0x${string}`],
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
    const clientOrderIds: [`0x${string}`, `0x${string}`] = explicitClientOrderIds
      ? [explicitClientOrderIds[0], explicitClientOrderIds[1]]
      : [
        clientOrderId(`${tradeId}:stop`),
        clientOrderId(`${tradeId}:target`),
      ];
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

  /**
   * Account-wide exposure used by the portfolio guard. Hyperliquid reports all
   * perpetual positions in one clearinghouse state, so this is authoritative
   * across every bot that trades the same account.
   */
  async accountSnapshot(): Promise<AccountSnapshot> {
    const { info } = this.clients();
    const user = this.config.getOrThrow<`0x${string}`>("HYPERLIQUID_ACCOUNT_ADDRESS");
    const state = await info.clearinghouseState({ user });
    const positions = state.assetPositions
      .map((entry) => entry.position)
      .filter((position) => accountNumber(position.szi, "position size", true) !== 0);
    const notionalUsd = positions.reduce(
      (total, position) => total + Math.abs(accountNumber(position.positionValue, "position value")),
      0,
    );
    const unrealizedPnlUsd = positions.reduce(
      (total, position) => total + accountNumber(position.unrealizedPnl, "unrealized P&L", true),
      0,
    );
    return {
      accountValueUsd: accountNumber(state.marginSummary.accountValue, "account value"),
      marginUsedUsd: accountNumber(state.marginSummary.totalMarginUsed, "margin used"),
      notionalUsd,
      unrealizedPnlUsd,
      openPositions: positions.length,
      asOf: Number.isSafeInteger(state.time) && state.time > 0 ? state.time : Date.now(),
      source: "venue",
    };
  }

  async orderFills(orderId: number, clientOrderId: `0x${string}`, startTime: number) {
    const fills = await this.fillsSince(startTime);
    const matching = fills.filter((fill) => fill.oid === orderId && fill.cloid === clientOrderId);
    if (!matching.length) throw new ExchangeFillUnavailableError(orderId);
    return this.totals(matching, orderId);
  }

  async findOrderFills(clientOrderId: `0x${string}`, startTime: number): Promise<ClientOrderFill | null> {
    const fills = await this.fillsSince(startTime);
    const matching = fills.filter((fill) => fill.cloid === clientOrderId);
    if (!matching.length) return null;
    const orderIds = [...new Set(matching.map((fill) => fill.oid))];
    return { ...this.totals(matching, orderIds[0]), orderIds };
  }

  async openOrders(market: string): Promise<OpenOrderSnapshot[]> {
    const { info } = this.clients();
    const orders = await info.frontendOpenOrders({
      user: this.config.getOrThrow<`0x${string}`>("HYPERLIQUID_ACCOUNT_ADDRESS"),
    });
    return orders.filter((order) => order.coin === market).map((order) => {
      const size = Number(order.sz);
      if (!Number.isFinite(size) || size < 0) throw new Error("Invalid Hyperliquid open-order size");
      const triggerPrice = order.isTrigger && order.triggerPx
        ? positiveNumber(order.triggerPx, "trigger price") : null;
      return {
        clientOrderId: order.cloid,
        orderId: order.oid,
        coin: order.coin,
        side: order.side,
        size,
        reduceOnly: order.reduceOnly,
        isTrigger: order.isTrigger,
        triggerPrice,
        isPositionTpsl: order.isPositionTpsl,
      };
    });
  }

  /**
   * Complete fill history for the window, paged forward past the venue's
   * 2,000-row response cap and deduplicated by `tid`. A truncated or
   * non-advancing page throws: inconclusive evidence is never reported as an
   * absent fill.
   */
  private async fillsSince(startTime: number): Promise<VenueFill[]> {
    const { info } = this.clients();
    const user = this.config.getOrThrow<`0x${string}`>("HYPERLIQUID_ACCOUNT_ADDRESS");
    const endTime = Date.now();
    const collected = new Map<number, VenueFill>();
    let cursor = startTime;
    for (let page = 0; page < MAX_FILL_PAGES; page += 1) {
      const batch = await info.userFillsByTime({ user, startTime: cursor, endTime });
      if (batch.length === 0) return sortedFills(collected);
      let newest = cursor;
      let oldest = Number.POSITIVE_INFINITY;
      let added = 0;
      for (const fill of batch) {
        if (!Number.isSafeInteger(fill.tid) || !Number.isSafeInteger(fill.time)
          || fill.time <= 0 || fill.time > endTime) {
          throw new Error("Invalid Hyperliquid fill identity; fill history is ambiguous");
        }
        newest = Math.max(newest, fill.time);
        oldest = Math.min(oldest, fill.time);
        if (!collected.has(fill.tid)) {
          collected.set(fill.tid, fill);
          added += 1;
        }
      }
      if (batch.length < FILLS_PAGE_LIMIT) return sortedFills(collected);
      if (newest === oldest) {
        throw new Error(
          "Hyperliquid returned a full fill page inside one timestamp; "
          + "fill history cannot be paged without losing rows and must be reconciled manually",
        );
      }
      if (added === 0) {
        throw new Error(
          "Hyperliquid fill pagination made no progress; fill history is ambiguous "
          + "and must be reconciled manually",
        );
      }
      if (newest >= endTime) {
        // The requested window ends at `newest`; a full page here cannot be
        // advanced any further inside the same instant.
        throw new Error(
          "Hyperliquid fill history reaches the current instant on a full page; "
          + "fill evidence is incomplete and must be reconciled manually",
        );
      }
      cursor = newest + 1;
    }
    throw new Error(
      "Hyperliquid fill history exceeds the pagination limit; "
      + "fill evidence is incomplete and must be reconciled manually",
    );
  }

  private totals(
    matching: readonly {
      oid: number; sz: string; px: string; fee: string; closedPnl: string; time: number;
    }[],
    orderId: number,
  ) {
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
    const fills = await this.fillsSince(startTime);
    return fills
      .filter((fill) => fill.coin === market && fill.cloid !== undefined &&
        clientOrderIds.includes(fill.cloid))
      .map((fill) => ({ ...fill, priceSource: "venue_fill" as const }));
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
