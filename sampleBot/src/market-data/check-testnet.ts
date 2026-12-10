import { ConfigModule, ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import type { PrivateKeyAccount } from "viem/accounts";
import { CONFIG_OPTIONS } from "../config.schema.js";
import { agentWallet } from "../agent-wallet.js";

export async function verifyTestnetAccess(
  config: ConfigService,
  info: Pick<InfoClient, "clearinghouseState">,
  exchangeFor: (wallet: PrivateKeyAccount) => Pick<ExchangeClient, "noop">,
): Promise<{ account: string; agent: string; signedAction: "ok" }> {
  if (config.getOrThrow<string>("HYPERLIQUID_NETWORK") !== "testnet") {
    throw new Error("The access check is only available on testnet");
  }
  const key = config.get<string>("HYPERLIQUID_AGENT_PRIVATE_KEY");
  if (!key) {
    throw new Error("Set HYPERLIQUID_AGENT_PRIVATE_KEY in .env or the process environment to check testnet access");
  }
  const agent = config.getOrThrow<string>("HYPERLIQUID_AGENT_ADDRESS");
  const wallet = agentWallet(key, agent);
  const account = config.getOrThrow<`0x${string}`>("HYPERLIQUID_ACCOUNT_ADDRESS");
  await info.clearinghouseState({ user: account });
  await exchangeFor(wallet).noop({ nonce: Date.now() });
  return { account, agent, signedAction: "ok" };
}

async function checkTestnet(): Promise<void> {
  const module = await ConfigModule.forRoot(CONFIG_OPTIONS);
  const app = await NestFactory.createApplicationContext(module, {
    logger: ["error", "warn"],
  });
  try {
    const config = app.get(ConfigService);
    const transport = new HttpTransport({
      isTestnet: true,
      timeout: config.getOrThrow<number>("MARKET_DATA_TIMEOUT_MS"),
    });
    const result = await verifyTestnetAccess(
      config,
      new InfoClient({ transport }),
      (wallet) => new ExchangeClient({ transport, wallet }),
    );
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await app.close();
  }
}

if (process.argv[1]?.endsWith("/check-testnet.js")) {
  void checkTestnet().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
