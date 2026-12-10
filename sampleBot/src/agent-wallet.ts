import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

export function agentWallet(key: string, expectedAddress: string): PrivateKeyAccount {
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error("HYPERLIQUID_AGENT_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key");
  }
  const wallet = privateKeyToAccount(key as `0x${string}`);
  if (wallet.address.toLowerCase() !== expectedAddress.toLowerCase()) {
    throw new Error("The agent private key does not match HYPERLIQUID_AGENT_ADDRESS");
  }
  return wallet;
}
