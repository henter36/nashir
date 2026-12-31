import { useCallback, useEffect, useRef, useState } from "react";
import { getStoreStrategyApi } from "../../utils/storeStrategyApi.js";
import { activeIntake, currentApprovedPlan, matchingSuggestion } from "./approvedStrategyIntake.js";

const INITIAL = { status: "loading", value: null, selection: null, notice: "", checkedAt: null };
const LOST = "لم تعد التوصية المختارة متحققة؛ أزيلت التعبئة الاستراتيجية وبقيت القيم اليدوية.";

function errorState(error) {
  if (error.status === 404) return "absent";
  if ([401, 403].includes(error.status)) return "denied";
  return "failed";
}

export function useApprovedCampaignStrategy(enabled) {
  const [snapshot, setSnapshot] = useState(INITIAL);
  const generation = useRef(0);
  const selection = useRef(null);
  const manualEpoch = useRef(0);
  const invalidate = useCallback(() => { generation.current += 1; }, []);

  const refresh = useCallback(async (refreshCatalog, proposed) => {
    if (!enabled) return;
    const n = ++generation.current;
    const epoch = manualEpoch.current;
    setSnapshot({ ...INITIAL, checkingSelection: Boolean(proposed || selection.current) });
    try {
      // An explicit adoption also re-reads the canonical Product API before
      // asking the server for the latest, live applicability of the plan.
      const products = refreshCatalog ? await refreshCatalog() : undefined;
      const value = await getStoreStrategyApi().read("approved");
      if (n !== generation.current) return;
      const plan = currentApprovedPlan(value);
      const selected = proposed && epoch === manualEpoch.current ? proposed : selection.current;
      let retained = matchingSuggestion(plan, selected) ? selected : null;
      if (retained && refreshCatalog && (!products || !activeIntake(value, retained, { status: "ready", products }))) retained = null;
      selection.current = retained;
      setSnapshot({ status: value.applicability, value, selection: retained, checkedAt: new Date().toISOString(),
        notice: selected && !retained ? LOST : "" });
    } catch (error) {
      if (n !== generation.current) return;
      const notice = proposed || selection.current ? LOST : "";
      selection.current = null;
      setSnapshot({ ...INITIAL, status: errorState(error), notice });
    }
  }, [enabled]);

  const adopt = useCallback((reference, refreshCatalog) => {
    selection.current = null;
    return refresh(refreshCatalog, reference);
  }, [refresh]);

  const detach = useCallback(() => {
    manualEpoch.current += 1;
    selection.current = null;
    setSnapshot(s => ({ ...s, selection: null, notice: "", checkingSelection: false }));
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    const check = () => { void refresh(); };
    check();
    for (const event of ["focus", "nashir-live-product-catalog-updated", "nashir-store-strategic-plan-updated"]) window.addEventListener(event, check);
    return () => {
      invalidate();
      for (const event of ["focus", "nashir-live-product-catalog-updated", "nashir-store-strategic-plan-updated"]) window.removeEventListener(event, check);
    };
  }, [enabled, invalidate, refresh]);

  return { ...snapshot, refresh, adopt, detach };
}
