import * as THREE from "three";
import type { AssetId } from "../types/api";

export interface ModelSpecMaterial {
  name: string;
  hex: string;
  metallic: number;
  roughness: number;
}

export interface ModelSpecEntry {
  asset: AssetId;
  file: string;
  file_size_bytes: number;
  triangle_count: number;
  bounding_box_m: {
    min: [number, number, number];
    max: [number, number, number];
    width_height_depth: [number, number, number];
  };
  part_count: number;
  node_names: string[];
  root_node: string;
  materials: ModelSpecMaterial[];
}

export interface NodeValidationResult {
  valid: boolean;
  missingNodes: string[];
  missingAnimatedNodes: string[];
  presentNodes: Set<string>;
}

const REQUIRED_ANIMATED_NODES: Record<AssetId, readonly string[]> = {
  CNC1: ["CNC1_spindle_quill", "CNC1_spindle_tool"],
  PRS1: [
    "PRS1_ram_rod",
    "PRS1_ram_head",
    "PRS1_upper_die",
    "PRS1_light_curtain_amber",
  ],
  CNV1: ["CNV1_belt_surface", "CNV1_idler_rollers"],
  CHL1: [
    "CHL1_fan_1_hub",
    "CHL1_fan_2_hub",
    "CHL1_fan_blade_1",
    "CHL1_fan_blade_2",
    "CHL1_fan_blade_3",
    "CHL1_fan_blade_4",
    "CHL1_fan_blade_5",
    "CHL1_fan_blade_6",
    "CHL1_fan_blade_7",
    "CHL1_fan_blade_8",
    "CHL1_fan_blade_9",
    "CHL1_fan_blade_10",
  ],
};

let cachedReportPromise: Promise<ModelSpecEntry[]> | null = null;
const warnedAssets = new Set<string>();

/**
 * Load local `/models/model_report.json` once on 3D activation (strictly offline).
 */
export function loadModelReport(): Promise<ModelSpecEntry[]> {
  if (!cachedReportPromise) {
    cachedReportPromise = fetch("/models/model_report.json")
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Failed to load model_report.json: HTTP ${res.status}`);
        }
        return (await res.json()) as ModelSpecEntry[];
      })
      .catch((err) => {
        cachedReportPromise = null;
        throw err;
      });
  }
  return cachedReportPromise;
}

/**
 * Reset cached model_report promise (for tests only).
 */
export function resetModelReportCacheForTests(): void {
  cachedReportPromise = null;
  warnedAssets.clear();
}

/**
 * Validate loaded GLTF scene node names against `model_report.json`.
 * Logs at most one console warning per asset if any node is missing so the caller
 * can skip only the affected animation while rendering the machine safely.
 */
export function validateAssetNodesAgainstReport(
  assetId: AssetId,
  gltfScene: THREE.Object3D,
  reportEntries: readonly ModelSpecEntry[]
): NodeValidationResult {
  const presentNodes = new Set<string>();
  gltfScene.traverse((obj) => {
    if (obj.name) {
      presentNodes.add(obj.name);
    }
  });

  const entry = reportEntries.find((e) => e.asset === assetId);
  if (!entry) {
    return {
      valid: false,
      missingNodes: [`missing_report_entry:${assetId}`],
      missingAnimatedNodes: [],
      presentNodes,
    };
  }

  const missingNodes = entry.node_names.filter((name) => !presentNodes.has(name));
  const animSet = new Set(REQUIRED_ANIMATED_NODES[assetId]);
  const missingAnimatedNodes = missingNodes.filter((n) => animSet.has(n));

  if (missingNodes.length > 0 && !warnedAssets.has(assetId)) {
    warnedAssets.add(assetId);
    console.warn(
      `[plant3d] Model ${assetId} missing expected node(s) from model_report.json: ${missingNodes.join(", ")}`
    );
  }

  return {
    valid: missingNodes.length === 0,
    missingNodes,
    missingAnimatedNodes,
    presentNodes,
  };
}
