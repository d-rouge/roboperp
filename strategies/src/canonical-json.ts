import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { JsonValue } from "./initialization-contracts.js";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Reject values JSON.stringify would silently discard, execute, or coerce.
export function isJsonValue(value: unknown, ancestors = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || ancestors.has(value)) return false;
  if (!Array.isArray(value) && !isPlainObject(value)) return false;
  if (Object.getOwnPropertySymbols(value).length) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Array.isArray(value) && (Object.keys(descriptors).length !== value.length + 1
    || !Array.from({ length: value.length }, (_, index) => String(index)).every((key) => Object.hasOwn(descriptors, key)))) return false;
  ancestors.add(value);
  const valid = Object.entries(descriptors).every(([key, descriptor]) =>
    Array.isArray(value) && key === "length"
      || descriptor.enumerable && "value" in descriptor && isJsonValue(descriptor.value, ancestors));
  ancestors.delete(value);
  return valid;
}

export function canonicalJson(value: unknown): string {
  if (!isJsonValue(value)) throw new TypeError("Expected finite, plain serializable JSON");
  const encode = (item: JsonValue): string => {
    if (item === null || typeof item !== "object") return JSON.stringify(item);
    if (Array.isArray(item)) return `[${item.map(encode).join(",")}]`;
    return `{${Object.keys(item).sort().map((key) =>
      `${JSON.stringify(key)}:${encode((item as Record<string, JsonValue>)[key])}`).join(",")}}`;
  };
  return encode(value);
}

export function jsonHash(value: unknown): string {
  return bytesToHex(sha256(new TextEncoder().encode(canonicalJson(value))));
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}
