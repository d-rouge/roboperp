export const MARKET_IDENTIFIER = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*(?:\/USDC)?|@[0-9]+)$/;

export function validateMarketIdentifier(market: unknown): asserts market is string {
  if (typeof market !== "string" || market.length > 64 || !MARKET_IDENTIFIER.test(market)) {
    throw new Error("Invalid market identifier");
  }
}

export function spotBase(market: string, network: string): string {
  const base = market.replace(/\/USDC$/, "");
  return base === "BTC" && network === "mainnet" ? "UBTC" : base;
}

export function validSizeDecimals(value: unknown, maximum = 8): value is number {
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= maximum;
}
