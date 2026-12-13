import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";

test("adds and finds an item", () => {
  const s = new Store();
  s.add({ sku: "A1", name: "Widget", qty: 3, price: 2.5 });
  assert.equal(s.find("A1").name, "Widget");
});
