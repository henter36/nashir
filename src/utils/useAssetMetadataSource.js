import { useCallback, useEffect, useRef, useState } from "react";
import { fetchAssets } from "./assetMetadataApi.js";

// Canonical, read-only metadata source. Never substitute browser/demo data.
export function useAssetMetadataSource(configured) {
  const generation = useRef(0);
  const [snapshot, setSnapshot] = useState({ status: "loading", assets: [], error: "" });
  const refresh = useCallback(async () => {
    if (!configured) return;
    const request = ++generation.current;
    setSnapshot({ status: "loading", assets: [], error: "" });
    try {
      const assets = await fetchAssets();
      if (request === generation.current) setSnapshot({ status: "ready", assets, error: "" });
    } catch (error) {
      if (request === generation.current) setSnapshot({ status: "failed", assets: [], error: error.message });
    }
  }, [configured]);
  useEffect(() => {
    if (!configured) return;
    let active = true;
    void Promise.resolve().then(() => { if (active) return refresh(); });
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      generation.current += 1;
      window.removeEventListener("focus", onFocus);
    };
  }, [configured, refresh]);

  return { ...snapshot, configured, refresh };
}
