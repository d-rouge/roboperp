import { isRecord } from './bot.types.ts'

export interface MarketAccount {
  accountAbstraction: 'unifiedAccount' | 'portfolioMargin' | 'disabled' | 'default' | null;
  market: {
    symbol: string;
    kind: 'spot' | 'perpetual';
    isCanonical: boolean;
  };
  price: {
    usd: number | null;
    source: 'spot mid' | 'spot mark' | 'perpetual mark';
    bidUsd: number | null;
    askUsd: number | null;
  };
  balances: {
    availableUsd: number;
    availableBase: number | null;
  } | null;
  fees: {
    takerBps: number;
    makerBps: number;
  } | null;
  perpetual: {
    hourlyFundingRate: number;
    maxLeverage: number;
    accountLeverage: { value: number; type: 'cross' | 'isolated' } | null;
    realizedPnl: number;
    position: {
      direction: 'LONG' | 'SHORT';
      quantity: number;
      entryPrice: number;
      unrealizedPnl: number;
    } | null;
  } | null;
  asOf: string;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function nonnegative(value: unknown): value is number {
  return finite(value) && value >= 0
}

export function isMarketAccount(value: unknown): value is MarketAccount {
  if (!isRecord(value) || !isRecord(value.market) ||
    (value.accountAbstraction !== null && value.accountAbstraction !== 'unifiedAccount' &&
      value.accountAbstraction !== 'portfolioMargin' && value.accountAbstraction !== 'disabled' &&
      value.accountAbstraction !== 'default') ||
    typeof value.market.symbol !== 'string' ||
    (value.market.kind !== 'spot' && value.market.kind !== 'perpetual') ||
    typeof value.market.isCanonical !== 'boolean' ||
    typeof value.asOf !== 'string' || Number.isNaN(Date.parse(value.asOf)) ||
    !isRecord(value.price) ||
    (value.price.source !== 'spot mid' && value.price.source !== 'spot mark' &&
      value.price.source !== 'perpetual mark') ||
    (value.price.usd !== null && (!finite(value.price.usd) || value.price.usd <= 0)) ||
    (value.price.bidUsd !== null && (!finite(value.price.bidUsd) || value.price.bidUsd <= 0)) ||
    (value.price.askUsd !== null && (!finite(value.price.askUsd) || value.price.askUsd <= 0))) {
    return false
  }
  if (value.market.kind === 'spot' &&
    value.price.source !== 'spot mid' && value.price.source !== 'spot mark' ||
    value.market.kind === 'perpetual' && value.price.source !== 'perpetual mark') return false
  const balances = value.balances
  if (balances !== null && (!isRecord(balances) ||
    !nonnegative(balances.availableUsd) ||
    (value.market.kind === 'spot' ? !nonnegative(balances.availableBase) : balances.availableBase !== null))) {
    return false
  }
  const fees = value.fees
  if (fees !== null && (!isRecord(fees) ||
    !nonnegative(fees.takerBps) || !finite(fees.makerBps))) return false
  const perp = value.perpetual
  if (value.market.kind === 'spot') return perp === null
  return isRecord(perp) && finite(perp.hourlyFundingRate) &&
    finite(perp.maxLeverage) && perp.maxLeverage > 0 && finite(perp.realizedPnl) &&
    (perp.accountLeverage === null || (isRecord(perp.accountLeverage) &&
      finite(perp.accountLeverage.value) && perp.accountLeverage.value > 0 &&
      (perp.accountLeverage.type === 'cross' || perp.accountLeverage.type === 'isolated'))) &&
    (perp.position === null || (isRecord(perp.position) &&
      (perp.position.direction === 'LONG' || perp.position.direction === 'SHORT') &&
      nonnegative(perp.position.quantity) && perp.position.quantity > 0 &&
      finite(perp.position.entryPrice) && perp.position.entryPrice > 0 &&
      finite(perp.position.unrealizedPnl)))
}

export async function getMarketAccount(name: string, signal?: AbortSignal): Promise<MarketAccount> {
  const response = await fetch(`/api/bots/${encodeURIComponent(name)}/market-account`, { signal })
  if (!response.ok) throw new Error(`Market/account request failed (HTTP ${response.status})`)
  const body: unknown = await response.json()
  if (!isMarketAccount(body)) throw new Error('Invalid market/account response')
  return body
}
