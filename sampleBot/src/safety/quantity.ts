/**
 * Exchange quantity precision helpers.
 *
 * Sizes are reported with the market's `szDecimals`. A tolerance larger than
 * half a quantum can hide a real partial reduction, so every comparison uses
 * the same bound and eight-decimal markets are explicitly supported.
 */

export function quantityQuantum(sizeDecimals: number): number {
  if (!Number.isInteger(sizeDecimals) || sizeDecimals < 0 || sizeDecimals > 8) {
    throw new Error("Invalid quantity precision");
  }
  return 10 ** -sizeDecimals;
}

/** Half a quantum, with a floor for very fine markets. */
export function quantityTolerance(sizeDecimals: number): number {
  return Math.max(1e-12, quantityQuantum(sizeDecimals) / 2);
}

export function quantitiesMatch(left: number, right: number, sizeDecimals: number): boolean {
  return Number.isFinite(left) && Number.isFinite(right)
    && Math.abs(left - right) <= quantityTolerance(sizeDecimals);
}

/** Floor to the exchange grid without losing a quantum to float rounding. */
export function quantizeQuantity(value: number, sizeDecimals: number): number {
  if (!Number.isFinite(value) || value < 0) throw new Error("Invalid quantity");
  const scale = 10 ** sizeDecimals;
  return Math.floor(value * scale + 1e-9) / scale;
}
