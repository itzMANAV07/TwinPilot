/**
 * Pure, framework-free mesh role classifier for local TwinPilot GLB models.
 * Assigns each mesh primitive a styling role from its node name and source
 * material name before geometry merging by role.
 */

export type ModelRole = "structure" | "dark" | "bright" | "screen" | "accent";

export const MODEL_ROLES: readonly ModelRole[] = [
  "structure",
  "dark",
  "bright",
  "screen",
  "accent",
] as const;

export interface RoleClassification {
  role: ModelRole;
  matchedKeyword: string;
  fellBackToDefault: boolean;
}

export interface NodeRoleInput {
  nodeName: string;
  materialName?: string | null;
}

export interface NodeRoleSummaryRow {
  nodeName: string;
  materialName: string;
  role: ModelRole;
  matchedKeyword: string;
  fellBackToDefault: boolean;
}

export interface AssetRoleSummary {
  beforeDrawCalls: number;
  afterDrawCalls: number;
  rows: NodeRoleSummaryRow[];
  defaultedNodes: string[];
  rolesPresent: ModelRole[];
}

const BRIGHT_KEYWORDS: readonly string[] = [
  "ram_rod",
  "spindle_head",
  "pipe",
  "flange",
  "lip",
  "fan_hub",
  "fan_blade",
  "work_surface",
  "rail_top_lip",
];

const SCREEN_KEYWORDS: readonly string[] = [
  "inspection_window",
  "window",
  "panel_screen",
  "status_display",
  "control_face",
  "panel_button",
];

const DARK_KEYWORDS: readonly string[] = [
  "plinth",
  "foundation",
  "base",
  "skid",
  "bed",
  "bolster",
  "foot",
  "feet",
  "pad",
  "roller",
  "fan_housing",
  "louver",
  "seam",
  "handle",
  "pedestal",
  "spindle_nose",
];

const STRUCTURE_KEYWORDS: readonly string[] = [
  "cabinet",
  "shell",
  "door_panel",
  "frame_upright",
  "crossbeam",
  "top_cap",
  "side_rail",
  "underframe",
  "hydraulic_cylinder",
  "spindle_housing",
  "press_head",
];

/**
 * Normalize minor numbering variations in node names (e.g. `fan_1_blade_3` -> `fan_blade`).
 */
function normalizeNodeName(nodeName: string): string {
  return nodeName.toLowerCase().replace(/fan_\d+_blade/g, "fan_blade");
}

/**
 * Classify a mesh node into its PBR role (`structure` is the default fallback).
 * Checks existing Safety Amber Accent material first so amber trim retains its role.
 */
export function classifyNodeRole(
  nodeName: string,
  materialName?: string | null
): RoleClassification {
  const matLow = (materialName ?? "").toLowerCase();
  const normalized = normalizeNodeName(nodeName);

  if (matLow.includes("amber") || normalized.includes("amber")) {
    return {
      role: "accent",
      matchedKeyword: matLow.includes("amber") ? "material:amber" : "amber",
      fellBackToDefault: false,
    };
  }

  for (const kw of BRIGHT_KEYWORDS) {
    if (normalized.includes(kw)) {
      return { role: "bright", matchedKeyword: kw, fellBackToDefault: false };
    }
  }

  for (const kw of SCREEN_KEYWORDS) {
    if (normalized.includes(kw)) {
      return { role: "screen", matchedKeyword: kw, fellBackToDefault: false };
    }
  }

  for (const kw of DARK_KEYWORDS) {
    if (normalized.includes(kw)) {
      return { role: "dark", matchedKeyword: kw, fellBackToDefault: false };
    }
  }

  for (const kw of STRUCTURE_KEYWORDS) {
    if (normalized.includes(kw)) {
      return { role: "structure", matchedKeyword: kw, fellBackToDefault: false };
    }
  }

  return {
    role: "structure",
    matchedKeyword: "(default)",
    fellBackToDefault: true,
  };
}

/**
 * Summarize role assignments and merged draw call reduction for a list of mesh primitives.
 */
export function summarizeAssetRoles(
  primitives: readonly NodeRoleInput[]
): AssetRoleSummary {
  const rows: NodeRoleSummaryRow[] = [];
  const defaultedNodes: string[] = [];
  const rolesSet = new Set<ModelRole>();

  for (const item of primitives) {
    const cls = classifyNodeRole(item.nodeName, item.materialName);
    rows.push({
      nodeName: item.nodeName,
      materialName: item.materialName ?? "",
      role: cls.role,
      matchedKeyword: cls.matchedKeyword,
      fellBackToDefault: cls.fellBackToDefault,
    });
    rolesSet.add(cls.role);
    if (cls.fellBackToDefault) {
      defaultedNodes.push(item.nodeName);
    }
  }

  return {
    beforeDrawCalls: primitives.length,
    afterDrawCalls: rolesSet.size,
    rows,
    defaultedNodes,
    rolesPresent: MODEL_ROLES.filter((r) => rolesSet.has(r)),
  };
}
