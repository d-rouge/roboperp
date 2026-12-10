import type { EmaAtrParameters } from "./contracts.js";
import type { FromSchema } from "json-schema-to-ts";
import { deepFreeze } from "./canonical-json.js";

export { validateParameters, descriptorHash, canonicalParameterHash, getParameterDescriptorIssues } from "./parameter-descriptor.js";
export type {
  ParameterDescriptor, ParameterConstraint, ParameterScalar, ParameterPropertySchema, ParameterSchema, Validation, Issue,
} from "./initialization-contracts.js";

export const emaAtrParameterSchema = deepFreeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  properties: {
    fastPeriod: { type: "integer", title: "Fast EMA period", minimum: 2, maximum: 49, default: 20 },
    slowPeriod: { type: "integer", title: "Slow EMA period", minimum: 3, maximum: 200, default: 50 },
    signalPeriod: { type: "integer", title: "Entry EMA period", minimum: 2, maximum: 100, default: 20 },
    atrPeriod: { type: "integer", title: "ATR period", minimum: 2, maximum: 100, default: 14 },
    trendTimeframe: { type: "string", title: "Trend timeframe", enum: ["15m"], default: "15m" },
    entryTimeframe: { type: "string", title: "Entry timeframe", enum: ["5m"], default: "5m" },
  },
  required: ["fastPeriod", "slowPeriod", "signalPeriod", "atrPeriod", "trendTimeframe", "entryTimeframe"],
} as const);

export type EmaAtrStrategyParameters = Readonly<FromSchema<typeof emaAtrParameterSchema>>;

export const emaAtrParameterDescriptor = deepFreeze({
  schema: emaAtrParameterSchema,
  constraints: [{
    left: "slowPeriod", operator: "gt", right: "fastPeriod",
    code: "slow_period_must_exceed_fast", message: "Slow period must exceed fast period.",
  }],
  order: ["fastPeriod", "slowPeriod", "signalPeriod", "atrPeriod", "trendTimeframe", "entryTimeframe"],
  units: { fastPeriod: "bars", slowPeriod: "bars", signalPeriod: "bars", atrPeriod: "bars" },
} as const);

export const emaAtrDefaults: EmaAtrParameters = Object.freeze({
  fastPeriod: 20,
  slowPeriod: 50,
  signalPeriod: 20,
  atrPeriod: 14,
});

export function validateEmaAtrParameters(parameters: EmaAtrParameters): void {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    throw new Error("Invalid EMA/ATR parameters");
  }
  const fields = ["fastPeriod", "slowPeriod", "signalPeriod", "atrPeriod"];
  for (const field of Object.keys(parameters)) {
    if (!fields.includes(field)) throw new Error(`Unknown EMA/ATR parameter: ${field}`);
  }
  for (const [name, value, min, max] of [
    ["fastPeriod", parameters.fastPeriod, 2, 49],
    ["slowPeriod", parameters.slowPeriod, 3, 200],
    ["signalPeriod", parameters.signalPeriod, 2, 100],
    ["atrPeriod", parameters.atrPeriod, 2, 100],
  ] as const) {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`Invalid EMA/ATR parameter: ${name}`);
    }
  }
  if (parameters.slowPeriod <= parameters.fastPeriod) {
    throw new Error("Slow EMA period must exceed fast EMA period");
  }
}
