import { normalizeBackendProducts } from "./productCatalogStore.js";

// The shared read path never consults browser storage. Fail closed if the
// cursor chain is malformed, repeating, or too large to load consistently.
export async function fetchCatalogProducts(listPage, { maxPages = 100 } = {}) {
  const byId = new Map();
  const cursors = new Set();
  let cursor = null;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await listPage({ cursor });
    if (!result || !Array.isArray(result.products)) {
      throw new Error("تعذر تحميل كتالوج المنتجات.");
    }
    for (const product of normalizeBackendProducts(result.products)) {
      byId.set(product.productId, product);
    }
    if (!result.hasMore) return [...byId.values()];
    if (!result.nextCursor || cursors.has(result.nextCursor)) {
      throw new Error("تعذر إكمال تحميل صفحات الكتالوج.");
    }
    cursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new Error("يتجاوز الكتالوج حد التحميل الحالي. استخدم شاشة الكتالوج.");
}
