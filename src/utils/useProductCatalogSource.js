import { useCallback, useEffect, useRef, useState } from "react";
import { getProductCatalogApiConfig, listProducts } from "./productCatalogApi.js";
import { readProductCatalog } from "./productCatalogStore.js";
import { fetchCatalogProducts } from "./productCatalogSource.js";

export function useProductCatalogSource(seed = []) {
  const configured = getProductCatalogApiConfig().configured;
  const seedRef = useRef(seed);
  const generation = useRef(0);
  const [snapshot, setSnapshot] = useState(() => configured
    ? { products: [], status: "loading", error: "" }
    : { products: readProductCatalog(seed), status: "demo", error: "" });

  const refresh = useCallback(async () => {
    const request = ++generation.current;
    if (!configured) {
      const products = readProductCatalog(seedRef.current);
      setSnapshot({ products, status: "demo", error: "" });
      return products;
    }

    setSnapshot({ products: [], status: "loading", error: "" });
    try {
      const products = await fetchCatalogProducts(listProducts);
      if (request !== generation.current) return null;
      setSnapshot({ products, status: "ready", error: "" });
      return products;
    } catch (error) {
      if (request !== generation.current) return null;
      setSnapshot({ products: [], status: "failed", error: error.message });
      return null;
    }
  }, [configured]);

  useEffect(() => {
    // Initial live fetch and subsequent refreshes use only the Product API.
    refresh();
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    window.addEventListener(configured ? "nashir-live-product-catalog-updated" : "nashir-product-catalog-updated", onFocus);
    if (!configured) window.addEventListener("storage", onFocus);
    return () => {
      generation.current += 1;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(configured ? "nashir-live-product-catalog-updated" : "nashir-product-catalog-updated", onFocus);
      if (!configured) window.removeEventListener("storage", onFocus);
    };
  }, [configured, refresh]);

  return { ...snapshot, configured, refresh };
}
