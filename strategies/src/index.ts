export { ema, atr } from "./indicators.js";
export { EmaAtrPullback } from "./ema-atr-pullback.js";
export * from "./parameters.js";
export type * from "./contracts.js";
export { emaAtrPullbackDefinition, emaAtrPullbackMetadata, emaAtrBaselineSeedPolicyId } from "./ema-atr-initialization.js";
import { emaAtrPullbackMetadata } from "./ema-atr-initialization.js";

export const strategyCatalog = Object.freeze([emaAtrPullbackMetadata]);
