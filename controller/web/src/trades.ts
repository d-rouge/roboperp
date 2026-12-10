export interface TradeSummary {
  tradeId: string;
  timestamp: number;
  market: string;
  direction: 'LONG' | 'SHORT';
  price: number;
  quantity: number;
  fee: number;
  funding: number;
  realizedPnl: number;
  reason: 'STOP' | 'TARGET' | 'EMERGENCY';
}

export interface TradeCandle {
  openTime: number;
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  trades: number;
}

export interface TradeEvent {
  type: 'OPEN' | 'CLOSE';
  timestamp: number;
  price: number;
  quantity: number;
  fee: number;
  bid: number;
  ask: number;
  spread: number;
  slippage: number;
  stop: number;
  target: number;
  reason: string;
  realizedPnl: number | null;
  funding?: number;
  fundingCharges?: { timestamp: number; amount: number }[];
  indicators?: Record<string, number>;
  context?: { trendCandles: TradeCandle[]; entryCandles: TradeCandle[] };
  exitCandle?: TradeCandle | null;
}

export interface TradeLog {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  event: string;
  payload: Record<string, unknown>;
}

export interface TradeDetail {
  mode: 'paper' | 'exchange';
  tradeId: string;
  events: TradeEvent[];
  logs: TradeLog[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isTradeSummary(value: unknown): value is TradeSummary {
  if (!isRecord(value)) return false
  return typeof value.tradeId === 'string' && typeof value.timestamp === 'number' &&
    (value.direction === 'LONG' || value.direction === 'SHORT') &&
    typeof value.price === 'number' && typeof value.quantity === 'number' &&
    typeof value.realizedPnl === 'number'
}

export async function getTrades(name: string, limit = 5): Promise<{ trades: TradeSummary[] }> {
  return requestJson(`/api/bots/${encodeURIComponent(name)}/trades?limit=${limit}`,
    (body) => isRecord(body) && Array.isArray(body.trades) && body.trades.every(isTradeSummary),
    'Invalid trades response') as Promise<{ trades: TradeSummary[] }>
}

export async function getTradeDetail(name: string, tradeId: string): Promise<TradeDetail> {
  return requestJson(
    `/api/bots/${encodeURIComponent(name)}/trades/${encodeURIComponent(tradeId)}`,
    (body) => isRecord(body) && Array.isArray(body.events) && Array.isArray(body.logs),
    'Invalid trade response',
  ) as Promise<TradeDetail>
}

export async function getLogs(name: string, limit = 20): Promise<{ logs: TradeLog[] }> {
  return requestJson(`/api/bots/${encodeURIComponent(name)}/logs?limit=${limit}`,
    (body) => isRecord(body) && Array.isArray(body.logs),
    'Invalid logs response') as Promise<{ logs: TradeLog[] }>
}

async function requestJson(
  url: string, valid: (body: unknown) => boolean, message: string,
): Promise<unknown> {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(response.status === 404 ? 'Not found' : `Server responded with HTTP ${response.status}`)
  }
  const body: unknown = await response.json()
  if (!valid(body)) throw new Error(message)
  return body
}
