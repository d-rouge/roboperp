import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { emaAtrPullbackDefinition } from "@algo-trading/strategies";
import type { BotSettings } from "../bots/bot.schema.js";

export function strategySettingsHash(settings: BotSettings): string {
  const canonical = (value: unknown): string => {
    if (value === null || typeof value === "string" || typeof value === "boolean"
      || (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
      return `{${Object.keys(value).sort().map((key) =>
        `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
    }
    throw new Error("Saved settings must be finite plain JSON");
  };
  return createHash("sha256").update(canonical(settings)).digest("hex");
}

export function canonicalStrategySettings(settings: BotSettings, descriptorHash: string, migrateLegacy = false): BotSettings {
  if (settings.strategyId !== emaAtrPullbackDefinition.metadata.id) {
    throw new Error(`Unknown saved strategy ID: ${settings.strategyId}`);
  }
  const legacy = settings.strategy;
  const mapped = {
    fastPeriod: legacy.trendFastEma,
    slowPeriod: legacy.trendSlowEma,
    signalPeriod: legacy.signalEma,
    atrPeriod: legacy.atrPeriod,
    trendTimeframe: "15m",
    entryTimeframe: "5m",
  };
  const isLegacy = settings.strategyParameters === undefined && settings.strategyDescriptorHash === undefined;
  if (isLegacy && !migrateLegacy) {
    throw new Error("Legacy strategy settings require explicit startup migration");
  }
  if (!isLegacy && settings.strategyDescriptorHash !== descriptorHash) {
    throw new Error("Saved strategy descriptor hash differs from the installed definition; refresh and explicitly revalidate");
  }
  if (!isLegacy && settings.strategyParameters === undefined) {
    throw new Error("Saved strategy parameters are missing");
  }
  const result = emaAtrPullbackDefinition.validateParameters(isLegacy ? mapped : settings.strategyParameters);
  if (!result.ok) throw new Error(result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
  if (!isDeepStrictEqual(result.value, mapped)) {
    throw new Error("Canonical strategy parameters and the legacy strategy mirror disagree");
  }
  return structuredClone({ ...settings, strategyParameters: result.value, strategyDescriptorHash: descriptorHash });
}
