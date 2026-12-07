import type { AssetId } from "../types/api";

export const ASSET_DISPLAY_NAMES: Record<AssetId, string> = {
  CNC1: "Cutter",
  PRS1: "Press",
  CNV1: "Belt",
  CHL1: "Cooler",
};

export function displayAssetName(assetId: string | null | undefined): string {
  if (!assetId) return "Machine";
  return ASSET_DISPLAY_NAMES[assetId as AssetId] ?? assetId;
}

export function humanizeAssetReferences(text: string): string {
  return text.replace(
    /(^|[^A-Z0-9])(CNC1|PRS1|CNV1|CHL1)(?=$|[^A-Z0-9])/gi,
    (_match, prefix: string, assetId: string) =>
      `${prefix}${displayAssetName(assetId.toUpperCase())}`
  );
}
