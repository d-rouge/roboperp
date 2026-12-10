import { Ajv2020 } from "ajv/dist/2020.js";
import { isJsonValue, isPlainObject, jsonHash } from "./canonical-json.js";
import type { Issue, ParameterDescriptor, ParameterScalar, Validation } from "./initialization-contracts.js";

const createValidator = () => new Ajv2020({
  strict: true, allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false,
});
const rootKeywords = new Set([
  "$schema", "type", "properties", "required", "additionalProperties", "title", "description",
]);
const fieldKeywords = new Set([
  "type", "enum", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "minLength", "maxLength", "pattern", "title", "description", "default",
]);
const numericKeywords = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"];
const stringKeywords = ["minLength", "maxLength", "pattern"];
const forbiddenNames = new Set(["__proto__", "prototype", "constructor"]);
const pointer = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");

export function getParameterDescriptorIssues(raw: unknown): readonly Issue[] {
  const issues: Issue[] = [];
  const issue = (path: string, message: string) =>
    issues.push({ path, code: "unsupported_parameter_descriptor", message });
  if (!isJsonValue(raw) || !isPlainObject(raw)) {
    return [{ path: "", code: "unsupported_parameter_descriptor", message: "Descriptor must be plain finite JSON." }];
  }
  for (const key of Object.keys(raw)) {
    if (!["schema", "constraints", "order", "units"].includes(key)) issue(`/${pointer(key)}`, "Unsupported descriptor field.");
  }
  const schema = raw.schema;
  if (!isPlainObject(schema)) {
    issue("/schema", "A flat object schema is required.");
    return issues;
  }
  for (const key of Object.keys(schema)) {
    if (!rootKeywords.has(key)) issue(`/schema/${pointer(key)}`, "Unsupported schema keyword.");
  }
  if (schema.$schema !== "https://json-schema.org/draft/2020-12/schema") {
    issue("/schema/$schema", "JSON Schema draft 2020-12 is required.");
  }
  if (schema.type !== "object" || schema.additionalProperties !== false) {
    issue("/schema", "An object with additionalProperties:false is required.");
  }
  const properties = schema.properties;
  if (!isPlainObject(properties)) {
    issue("/schema/properties", "Named scalar properties are required.");
    return issues;
  }
  const names = Object.keys(properties);
  for (const [name, property] of Object.entries(properties)) {
    const path = `/schema/properties/${pointer(name)}`;
    if (forbiddenNames.has(name) || !name) issue(path, "Unsupported property name.");
    if (!isPlainObject(property)) {
      issue(path, "A scalar property schema is required.");
      continue;
    }
    for (const key of Object.keys(property)) {
      if (!fieldKeywords.has(key)) issue(`${path}/${pointer(key)}`, "Unsupported property keyword.");
    }
    if (typeof property.type !== "string" || !["boolean", "string", "integer", "number"].includes(property.type)) {
      issue(`${path}/type`, "Only boolean, string, integer and number properties are supported.");
    }
    if (numericKeywords.some((key) => key in property)
      && property.type !== "number" && property.type !== "integer") issue(path, "Numeric bounds require a numeric property.");
    if (stringKeywords.some((key) => key in property) && property.type !== "string") {
      issue(path, "String restrictions require a string property.");
    }
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required)
    || schema.required.some((name) => typeof name !== "string" || !names.includes(name))
    || new Set(schema.required).size !== schema.required.length)) {
    issue("/schema/required", "Required must contain unique declared property names.");
  }
  if (!Array.isArray(raw.order) || raw.order.length !== names.length
    || new Set(raw.order).size !== names.length || raw.order.some((name) => typeof name !== "string" || !names.includes(name))) {
    issue("/order", "Order must include every property exactly once.");
  }
  if (!isPlainObject(raw.units) || Object.entries(raw.units).some(([name, unit]) => !names.includes(name) || typeof unit !== "string")) {
    issue("/units", "Units must map declared properties to strings.");
  }
  if (!Array.isArray(raw.constraints)) {
    issue("/constraints", "A constraints array is required.");
  } else {
    raw.constraints.forEach((constraint, index) => {
      const path = `/constraints/${index}`;
      if (!isPlainObject(constraint)) {
        issue(path, "A declarative numeric comparison is required.");
        return;
      }
      if (Object.keys(constraint).some((key) => !["left", "operator", "right", "code", "message"].includes(key))
        || typeof constraint.operator !== "string" || !["gt", "gte", "lt", "lte"].includes(constraint.operator)
        || typeof constraint.code !== "string" || !constraint.code
        || typeof constraint.message !== "string" || !constraint.message
        || [constraint.left, constraint.right].some((name) => {
          const property = typeof name === "string" && Object.hasOwn(properties, name) ? properties[name] : undefined;
          return !isPlainObject(property) || !["number", "integer"].includes(String(property.type));
        })) issue(path, "Constraints must compare declared numeric properties using gt/gte/lt/lte.");
    });
  }
  if (issues.length) return issues;
  try {
    const ajv = createValidator();
    ajv.compile(schema);
    for (const [name, property] of Object.entries(properties)) {
      const field = property as Record<string, unknown>;
      const validate = ajv.compile(field);
      if (Object.hasOwn(field, "default") && !validate(field.default)) {
        issue(`/schema/properties/${pointer(name)}/default`, "Default must satisfy its property schema.");
      }
      if (Array.isArray(field.enum) && field.enum.some((value) => !validate(value))) {
        issue(`/schema/properties/${pointer(name)}/enum`, "Enum values must satisfy their property schema.");
      }
    }
  } catch (error) {
    issue("/schema", `Invalid strict schema: ${error instanceof Error ? error.message : "validation failed"}`);
  }
  return issues;
}

export function validateParameters(
  descriptor: ParameterDescriptor,
  raw: unknown,
): Validation<Record<string, ParameterScalar>> {
  const issues = getParameterDescriptorIssues(descriptor);
  if (issues.length) return { ok: false, issues };
  if (!isJsonValue(raw) || !isPlainObject(raw)) {
    return { ok: false, issues: [{ path: "", code: "type", message: "Parameters must be a plain finite JSON object." }] };
  }
  const value: Record<string, unknown> = { ...raw };
  const properties = descriptor.schema.properties as Record<string, Record<string, unknown>>;
  for (const [name, property] of Object.entries(properties)) {
    if (!Object.hasOwn(value, name) && Object.hasOwn(property, "default")) value[name] = property.default;
  }
  const validate = createValidator().compile(descriptor.schema);
  if (!validate(value)) {
    return { ok: false, issues: (validate.errors ?? []).map((error) => ({
      path: error.keyword === "required" ? `${error.instancePath}/${pointer(String(error.params.missingProperty))}`
        : error.keyword === "additionalProperties" ? `${error.instancePath}/${pointer(String(error.params.additionalProperty))}`
          : error.instancePath,
      code: error.keyword,
      message: error.message ?? "Invalid parameter.",
    })) };
  }
  const comparisons = {
    gt: (a: number, b: number) => a > b,
    gte: (a: number, b: number) => a >= b,
    lt: (a: number, b: number) => a < b,
    lte: (a: number, b: number) => a <= b,
  };
  const comparisonIssues = descriptor.constraints.filter(({ left, right, operator }) =>
    typeof value[left] !== "number" || typeof value[right] !== "number"
      || !comparisons[operator](value[left], value[right])).map(({ left, code, message }) =>
    ({ path: `/${pointer(left)}`, code, message }));
  return comparisonIssues.length ? { ok: false, issues: comparisonIssues }
    : { ok: true, value: value as Record<string, ParameterScalar> };
}

export function descriptorHash(descriptor: ParameterDescriptor): string {
  const issues = getParameterDescriptorIssues(descriptor);
  if (issues.length) throw new TypeError(issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "));
  return jsonHash(descriptor);
}

export function canonicalParameterHash(parameters: Readonly<Record<string, ParameterScalar>>): string {
  if (!isJsonValue(parameters) || !isPlainObject(parameters)
    || Object.values(parameters).some((value) => !["string", "boolean", "number"].includes(typeof value))) {
    throw new TypeError("Parameters must be a flat finite scalar object.");
  }
  return jsonHash(parameters);
}
