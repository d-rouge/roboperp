import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  canonicalParameterHash, descriptorHash, emaAtrDefaults, emaAtrParameterDescriptor,
  getParameterDescriptorIssues, validateEmaAtrParameters, validateParameters,
} from "../dist/parameters.js";
import { emaAtrPullbackDefinition as definition } from "../dist/index.js";

const defaults = { ...emaAtrDefaults, trendTimeframe: "15m", entryTimeframe: "5m" };
const clone = () => structuredClone(emaAtrParameterDescriptor);

test("schema defaults match the public four-parameter API without changing that API", () => {
  assert.deepEqual(getParameterDescriptorIssues(emaAtrParameterDescriptor), []);
  assert.deepEqual(validateParameters(emaAtrParameterDescriptor, {}), { ok: true, value: defaults });
  assert.deepEqual(definition.validateParameters(emaAtrDefaults), { ok: true, value: defaults });
  assert.equal(Object.keys(emaAtrDefaults).length, 4);
  assert.doesNotThrow(() => validateEmaAtrParameters(emaAtrDefaults));
  assert.throws(() => validateEmaAtrParameters(defaults), /Unknown/);
});

test("defaults apply only to absent properties; input is copied, not coerced or mutated", () => {
  const input = Object.freeze({ slowPeriod: 70 });
  const result = definition.validateParameters(input);
  assert.equal(result.ok, true);
  assert.equal(result.value.slowPeriod, 70);
  assert.deepEqual(input, { slowPeriod: 70 });
  assert.notEqual(result.value, input);
  for (const raw of [null, undefined, "", [], { fastPeriod: "20" }, { fastPeriod: null },
    { fastPeriod: "" }, { fastPeriod: undefined }, { fastPeriod: NaN },
    { fastPeriod: Infinity }, { fastPeriod: true }, { fastPeriod: 2.5 },
    { typo: 3 }, { trendTimeframe: "5m" }, { entryTimeframe: "15m" }]) {
    assert.equal(definition.validateParameters(raw).ok, false, JSON.stringify(raw));
  }
});

test("schema period bounds and cross-field checks cover every limit", () => {
  for (const [name, min, max] of [
    ["fastPeriod", 2, 49], ["slowPeriod", 3, 200], ["signalPeriod", 2, 100], ["atrPeriod", 2, 100],
  ]) {
    for (const value of [min, max]) {
      assert.equal(definition.validateParameters({ fastPeriod: 2, slowPeriod: 200, [name]: value }).ok, true);
    }
    for (const value of [min - 1, max + 1]) {
      const result = definition.validateParameters({ [name]: value });
      assert.equal(result.ok, false);
      assert.equal(result.issues[0].path, `/${name}`);
    }
  }
  const result = definition.validateParameters({ fastPeriod: 49, slowPeriod: 49 });
  assert.deepEqual(result.issues, [{
    path: "/slowPeriod", code: "slow_period_must_exceed_fast", message: "Slow period must exceed fast period.",
  }]);
});

test("parameter and descriptor hashes are canonical SHA-256 and include all metadata", async () => {
  assert.equal(canonicalParameterHash({ z: 2, a: 1 }),
    createHash("sha256").update('{"a":1,"z":2}').digest("hex"));
  assert.equal(canonicalParameterHash({ z: 2, a: 1 }), canonicalParameterHash({ a: 1, z: 2 }));
  assert.equal(canonicalParameterHash(definition.validateParameters({}).value),
    canonicalParameterHash(definition.validateParameters(defaults).value));
  const reordered = clone();
  reordered.schema.properties = Object.fromEntries(Object.entries(reordered.schema.properties).reverse());
  assert.equal(descriptorHash(reordered), descriptorHash(emaAtrParameterDescriptor));
  const changed = clone();
  changed.schema.properties.fastPeriod.title = "Different title";
  assert.notEqual(descriptorHash(changed), descriptorHash(emaAtrParameterDescriptor));
  assert.equal(definition.metadata.descriptorHash, descriptorHash(emaAtrParameterDescriptor));
  assert.equal(definition.metadata.parameterSchemaVersion, 1);
  assert.equal(definition.metadata.stateSchemaVersion, 1);
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(definition.metadata.packageVersion, manifest.version);
  assert.equal(Object.isFrozen(emaAtrParameterDescriptor.schema.properties.fastPeriod), true);
});

test("unsupported editor metadata, remote schemas and executable values fail visibly", () => {
  const changes = [
    (d) => { d.schema.$ref = "https://example.test/schema"; },
    (d) => { d.schema.allOf = []; },
    (d) => { d.widget = "custom"; },
    (d) => { d.schema.properties.fastPeriod.widget = "slider"; },
    (d) => { d.schema.properties.fastPeriod.type = ["integer"]; },
    (d) => { d.schema.properties.fastPeriod.type = "object"; },
    (d) => { d.schema.properties.fastPeriod.default = "20"; },
    (d) => { d.schema.properties.fastPeriod.default = 100; },
    (d) => { d.schema.properties.fastPeriod.enum = [2, "3"]; },
    (d) => { d.schema.properties.fastPeriod.pattern = "a"; },
    (d) => { d.schema.additionalProperties = true; },
    (d) => { d.schema.required.push("missing"); },
    (d) => { d.order.pop(); },
    (d) => { d.order[0] = "slowPeriod"; },
    (d) => { d.units.hidden = "bars"; },
    (d) => { d.constraints[0].operator = "eq"; },
    (d) => { d.constraints[0].left = "trendTimeframe"; },
    (d) => { d.constraints[0].code = ""; },
    (d) => { d.schema.properties.__proto__ = { type: "string" }; },
    (d) => { d.constraints[0].evaluate = () => true; },
  ];
  for (const change of changes) {
    const descriptor = clone();
    change(descriptor);
    assert.ok(getParameterDescriptorIssues(descriptor).length, change.toString());
    assert.equal(validateParameters(descriptor, {}).ok, false);
    assert.throws(() => descriptorHash(descriptor), TypeError);
  }
  let invoked = false;
  const raw = { get fastPeriod() { invoked = true; return 20; } };
  assert.equal(definition.validateParameters(raw).ok, false);
  assert.equal(invoked, false);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(definition.validateParameters(cyclic).ok, false);
  for (const value of [{ nested: {} }, { nil: null }, { no: undefined }, { bad: Infinity }]) {
    assert.throws(() => canonicalParameterHash(value));
  }
});

test("generic descriptor supports all scalar fields and declared constraints", () => {
  const descriptor = {
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", additionalProperties: false,
      properties: {
        enabled: { type: "boolean", default: false },
        name: { type: "string", minLength: 2, maxLength: 5, pattern: "^[a-z]+$", default: "alpha" },
        amount: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 10, default: 2.5 },
        limit: { type: "integer", minimum: 1, maximum: 10, default: 3 },
      },
      required: ["enabled", "name", "amount", "limit"],
    },
    constraints: [{ left: "amount", operator: "lte", right: "limit", code: "limit", message: "Too large." }],
    order: ["enabled", "name", "amount", "limit"], units: { amount: "USDC" },
  };
  assert.deepEqual(validateParameters(descriptor, {}).value, { enabled: false, name: "alpha", amount: 2.5, limit: 3 });
  for (const raw of [{ enabled: "false" }, { name: "A" }, { name: "toolong" }, { amount: 0 }, { amount: 10 }, { amount: 4 }]) {
    assert.equal(validateParameters(descriptor, raw).ok, false);
  }
  for (const [operator, amount, limit, valid] of [
    ["gt", 3, 2, true], ["gte", 3, 3, true], ["lt", 2, 3, true], ["lte", 3, 3, true],
    ["gt", 3, 3, false], ["gte", 2, 3, false], ["lt", 3, 3, false], ["lte", 4, 3, false],
  ]) {
    descriptor.constraints[0].operator = operator;
    assert.equal(validateParameters(descriptor, { amount, limit }).ok, valid);
  }
  // Published descriptors may be mutable; compilation must not reuse stale schemas.
  descriptor.schema.properties.limit.maximum = 2;
  assert.equal(validateParameters(descriptor, { limit: 3 }).ok, false);
});
