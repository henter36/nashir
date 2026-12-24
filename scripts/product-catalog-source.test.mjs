import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchCatalogProducts } from "../src/utils/productCatalogSource.js";
import { deleteProduct, readProductCatalog, writeProductCatalog } from "../src/utils/productCatalogStore.js";

const product = (productId, name = productId) => ({
  productId, name, workspaceId: "workspace-a", status: "active", version: "1",
  createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z"
});

test("loads all pages and preserves canonical identities without duplicate rows", async () => {
  const seen = [];
  const list = async ({ cursor }) => {
    seen.push(cursor);
    return cursor === null
      ? { products: [product("a")], hasMore: true, nextCursor: "page2" }
      : { products: [product("a", "new"), product("b")], hasMore: false, nextCursor: null };
  };
  const result = await fetchCatalogProducts(list);
  assert.deepEqual(seen, [null, "page2"]);
  assert.deepEqual(result.map(({ id, name, dataSource }) => ({ id, name, dataSource })), [
    { id: "a", name: "new", dataSource: "backend" },
    { id: "b", name: "b", dataSource: "backend" }
  ]);
});

test("empty, failed, malformed, and repeating-cursor responses never return a mock list", async () => {
  assert.deepEqual(await fetchCatalogProducts(async () => ({ products: [], hasMore: false })), []);
  await assert.rejects(() => fetchCatalogProducts(async () => { throw new Error("connection"); }), /connection/);
  await assert.rejects(() => fetchCatalogProducts(async () => null));
  await assert.rejects(() => fetchCatalogProducts(async () => ({ products: [], hasMore: true, nextCursor: "same" })));
  await assert.rejects(() => fetchCatalogProducts(async () => ({ products: [], hasMore: true, nextCursor: "next" }), { maxPages: 1 }));
});

test("an intentionally empty demo catalog stays empty instead of reseeding", () => {
  const storage = new Map();
  globalThis.window = {
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    dispatchEvent: () => {}
  };
  try {
    const seed = [{ id: "demo-one", name: "demo" }];
    assert.deepEqual(readProductCatalog([]), []);
    assert.equal(readProductCatalog(seed).length, 1);
    writeProductCatalog(seed);
    deleteProduct("demo-one", seed);
    assert.deepEqual(readProductCatalog(seed), []);
  } finally {
    delete globalThis.window;
  }
});
