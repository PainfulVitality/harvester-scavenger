import test from "node:test";
import assert from "node:assert/strict";
import { stableStringify, assertJSONData, dataChecksum } from "../scripts/data.mjs";

test("canonical comparisons ignore object key order while preserving strings, array order and meaningful values", () => {
  const first = { text: "Actor.hero.Item.herb", description: "effectId", nested: { b: 2, a: 1 }, list: [1, 2] };
  const reordered = { list: [1, 2], nested: { a: 1, b: 2 }, description: "effectId", text: "Actor.hero.Item.herb" };
  assert.equal(stableStringify(first), stableStringify(reordered));
  assert.notEqual(stableStringify(first), stableStringify({ ...reordered, list: [2, 1] }));
  assert.notEqual(stableStringify(first), stableStringify({ ...reordered, description: "otherEffectId" }));
  assert.equal(dataChecksum(first), dataChecksum(reordered));
  assert.notEqual(dataChecksum(first), dataChecksum({ ...reordered, description: "otherEffectId" }));
});

test("storage rejects data JSON would silently drop, flatten or convert", () => {
  const cyclic = {}; cyclic.self = cyclic;
  for (const value of [undefined, NaN, Infinity, -Infinity, 1n, () => {}, Symbol(), new Date(), new Map(), cyclic,
    { missing: undefined }, { invalid: NaN }, Array(1)]) {
    assert.throws(() => assertJSONData(value), /invalid JSON/);
  }
  assert.doesNotThrow(() => assertJSONData({ enabled: true, description: "", quantity: 0, missing: null, entries: [] }));
  const shared = { value: 1 };
  assert.doesNotThrow(() => assertJSONData({ first: shared, second: shared }));
});
