// Count only canonical metadata. Neither a declaration nor a URL proves
// accessibility, ownership, rights approval or campaign eligibility.
export function assetCountLabel(status, count) {
  if (status === "loading") return "جاري التحميل";
  if (status !== "ready") return "غير متاح";
  return String(count);
}

export function linkedMetadata(assets, productId) {
  if (!productId) return [];
  return assets.filter((asset) => asset.linkedProductId === productId);
}

export function summarizeMetadata(assets) {
  return {
    total: assets.length,
    images: assets.filter((asset) => asset.type === "image").length,
    videos: assets.filter((asset) => asset.type === "video").length,
    unconfirmed: assets.filter((asset) => asset.rightsStatus !== "approved").length,
  };
}
