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

export interface OpenTrade {
  tradeId: string;
  timestamp: number;
  market: string;
  direction: 'LONG' | 'SHORT';
  price: number;
  quantity: number;
  fee: number;
  stop: number;
  target: number;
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
  type: 'OPEN' | 'CLOSE' | 'REDUCE';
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
  /** Older bot events were written without a payload, so it may be absent. */
  payload?: Record<string, unknown>;
}

/** Reads the optional human-readable message from an operational log entry. */
export function logMessage(log: TradeLog): string | null {
  const message = log.payload?.message
  return typeof message === 'string' ? message : null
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

export function isOpenTrade(value: unknown): value is OpenTrade {
  if (!isRecord(value)) return false
  return typeof value.tradeId === 'string' && typeof value.market === 'string' &&
    (value.direction === 'LONG' || value.direction === 'SHORT') &&
    ['timestamp', 'price', 'quantity', 'fee', 'stop', 'target'].every((key) => {
      const item = value[key]
      return typeof item === 'number' && Number.isFinite(item)
    })
}

export interface TradeList {
  mode: 'paper' | 'exchange';
  openTrade: OpenTrade | null;
  trades: TradeSummary[];
}

export async function getTrades(name: string, limit = 5): Promise<TradeList> {
  return requestJson(`/api/bots/${encodeURIComponent(name)}/trades?limit=${limit}`,
    (body) => isRecord(body) && Array.isArray(body.trades) &&
      body.trades.every(isTradeSummary) &&
      (body.openTrade === null || isOpenTrade(body.openTrade)),
    'Invalid trades response') as Promise<TradeList>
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
