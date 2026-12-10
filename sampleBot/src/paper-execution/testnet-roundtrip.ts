import { ConfigModule, ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { CONFIG_OPTIONS } from "../config.schema.js";
import { HyperliquidMarketDataAdapter } from "../market-data/hyperliquid-market-data.adapter.js";
import {
  clientOrderId, HyperliquidExecutionAdapter,
} from "./hyperliquid-execution.adapter.js";

/** Minimum notional used by the probe; Hyperliquid rejects orders below $10. */
const PROBE_NOTIONAL_USD = 12;
const STOP_DISTANCE = 0.005;
const TARGET_DISTANCE = 0.005;

function report(step: string, values: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ step, ...values }));
}

function rounded(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

export async function probeTestnetOrders(config: ConfigService): Promise<void> {
  if (config.getOrThrow<string>("HYPERLIQUID_NETWORK") !== "testnet") {
    throw new Error("The order probe only runs on testnet");
  }
  const market = config.getOrThrow<string>("MARKET");
  const transport = new HttpTransport({
    isTestnet: true,
    timeout: config.getOrThrow<number>("MARKET_DATA_TIMEOUT_MS"),
  });
  const marketData = new HyperliquidMarketDataAdapter(new InfoClient({ transport }), config);
  const exchange = new HyperliquidExecutionAdapter(config);
  const tradeId = `probe:${Date.now()}`;
  let openQuantity = 0;
  let protectionIds: `0x${string}`[] = [];
  let entryPrice = 0;

  try {
    const quote = await marketData.getTopOfBook();
    report("quote", { bid: quote.bid, ask: quote.ask, bidSize: quote.bidSize, askSize: quote.askSize });

    const sizeDecimals = await exchange.setLeverage(market, 1);
    const step = 10 ** -sizeDecimals;
    const quantity = rounded(Math.ceil(PROBE_NOTIONAL_USD / quote.ask / step) * step, sizeDecimals);
    if (!(quantity > 0) || quantity * quote.ask < 10) {
      throw new Error(`Probe size ${quantity} ${market} is below the exchange minimum`);
    }
    report("sizing", { market, sizeDecimals, quantity, notional: rounded(quantity * quote.ask, 2) });

    const entry = await exchange.executeIoc(
      market, "LONG", quote, quantity, false, clientOrderId(`${tradeId}:entry`),
    );
    openQuantity = entry.quantity;
    entryPrice = entry.price;
    report("entry", { orderId: entry.orderId, price: entry.price, quantity: entry.quantity });

    const fills = await exchange.orderFills(entry.orderId, entry.clientOrderId, Date.now() - 120_000);
    report("fills", { price: fills.price, quantity: fills.quantity, fee: fills.fee });

    const position = await exchange.positionSize(market);
    report("position", { size: position });
    if (Math.abs(position - entry.quantity) > step / 2) {
      throw new Error(`Exchange position ${position} does not match the filled quantity ${entry.quantity}`);
    }

    const protection = await exchange.placeProtection(
      market, "LONG", entry.quantity,
      rounded(entry.price * (1 - STOP_DISTANCE), 1),
      rounded(entry.price * (1 + TARGET_DISTANCE), 1),
      sizeDecimals, tradeId,
    );
    protectionIds = [...protection.clientOrderIds];
    report("protection", { clientOrderIds: protectionIds });
  } finally {
    const remaining = await exchange.positionSize(market).catch((error: unknown) => {
      console.error(JSON.stringify({ step: "cleanup:position", error: String(error) }));
      return openQuantity;
    });
    if (remaining > 0) {
      try {
        const quote = await marketData.getTopOfBook();
        const direction = remaining > 0 ? "SHORT" : "LONG";
        const close = await exchange.executeIoc(
          market, direction, quote, Math.abs(remaining), true, clientOrderId(`${tradeId}:exit`),
        );
        report("cleanup:close", { orderId: close.orderId, price: close.price, quantity: close.quantity });
      } catch (error) {
        console.error(JSON.stringify({
          step: "cleanup:close", error: String(error),
          hint: `Close ${remaining} ${market} manually on Hyperliquid testnet`,
        }));
      }
    }
    if (protectionIds.length > 0) {
      try {
        await exchange.cancelByClientOrderIds(market, protectionIds);
        report("cleanup:cancel", { clientOrderIds: protectionIds });
      } catch (error) {
        // Hyperliquid already cancels reduce-only triggers when the position closes.
        const flat = await exchange.positionSize(market).catch(() => NaN);
        if (flat === 0) {
          report("cleanup:cancel", { skipped: "position already closed; triggers cleared by the exchange" });
        } else {
          console.error(JSON.stringify({ step: "cleanup:cancel", error: String(error), clientOrderIds: protectionIds }));
        }
      }
    }
    const flat = await exchange.positionSize(market).catch(() => NaN);
    report("cleanup:state", { position: flat, entryPrice });
    if (flat !== 0) process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  if (!process.argv.includes("--confirm")) {
    console.error("Dry run: pass --confirm to place real orders on Hyperliquid testnet.");
    process.exitCode = 2;
    return;
  }
  const module = await ConfigModule.forRoot(CONFIG_OPTIONS);
  const app = await NestFactory.createApplicationContext(module, { logger: ["error", "warn"] });
  try {
    await probeTestnetOrders(app.get(ConfigService));
  } finally {
    await app.close();
  }
}

if (process.argv[1]?.endsWith("/testnet-roundtrip.js")) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
