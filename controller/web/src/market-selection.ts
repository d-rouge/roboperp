import { isBotConfiguration, isRecord, type BotConfiguration } from './bot.types.ts'

export interface AvailableMarket {
  market: string;
  symbol: string;
  kind: 'spot' | 'perpetual';
  isCanonical: boolean;
}

export interface MarketCatalog {
  network: 'mainnet' | 'testnet';
  kind: 'spot' | 'perpetual';
  markets: AvailableMarket[];
}

export function isMarketCatalog(value: unknown): value is MarketCatalog {
  return isRecord(value) && (value.network === 'testnet' || value.network === 'mainnet') &&
    (value.kind === 'spot' || value.kind === 'perpetual') &&
    Array.isArray(value.markets) && value.markets.every((entry) =>
      isRecord(entry) && typeof entry.market === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(entry.market) &&
      typeof entry.symbol === 'string' && entry.symbol.endsWith('/USDC') &&
      entry.kind === value.kind && typeof entry.isCanonical === 'boolean',
    )
}

async function responseBody(response: Response): Promise<unknown> {
  const body: unknown = await response.json()
  if (!response.ok) {
    throw new Error(isRecord(body) && typeof body.message === 'string'
      ? body.message : `Market request failed (HTTP ${response.status})`)
  }
  return body
}

export async function getMarkets(botName: string): Promise<MarketCatalog> {
  const body = await responseBody(await fetch(`/api/bots/${encodeURIComponent(botName)}/markets`))
  if (!isMarketCatalog(body)) throw new Error('Invalid market list response')
  return body
}

export async function selectMarket(
  botName: string, market: string, kind: 'spot' | 'perpetual',
): Promise<BotConfiguration> {
  const body = await responseBody(await fetch(`/api/bots/${encodeURIComponent(botName)}/market`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ market, kind }),
  }))
  if (!isBotConfiguration(body, botName)) throw new Error('Invalid bot configuration response')
  return body
}
