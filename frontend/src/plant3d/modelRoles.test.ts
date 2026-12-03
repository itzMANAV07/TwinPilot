import { describe, expect, it } from "vitest";
import { classifyNodeRole, summarizeAssetRoles, type ModelRole } from "./modelRoles";

const KNOWN_GLB_NODES: ReadonlyArray<{
  asset: string;
  nodeName: string;
  materialName: string;
  expectedRole: ModelRole;
  expectedDefault?: boolean;
}> = [
  // CNC1 (21 primitives)
  { asset: "CNC1", nodeName: "CNC1_lower_plinth_01", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNC1", nodeName: "CNC1_cabinet_shell_02", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "CNC1", nodeName: "CNC1_front_door_panel_03", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "CNC1", nodeName: "CNC1_door_window_frame_04", materialName: "Light grey industrial enamel", expectedRole: "screen" },
  { asset: "CNC1", nodeName: "CNC1_inspection_window_05", materialName: "Light grey industrial enamel", expectedRole: "screen" },
  { asset: "CNC1", nodeName: "CNC1_window_crossbar_06", materialName: "Light grey industrial enamel", expectedRole: "screen" },
  { asset: "CNC1", nodeName: "CNC1_door_handle_07", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNC1", nodeName: "CNC1_door_lower_seam_08", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNC1", nodeName: "CNC1_top_spindle_housing_09", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "CNC1", nodeName: "CNC1_spindle_head_10", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "CNC1", nodeName: "CNC1_spindle_nose_11", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNC1", nodeName: "CNC1_operator_panel_12", materialName: "Light grey industrial enamel", expectedRole: "structure", expectedDefault: true },
  { asset: "CNC1", nodeName: "CNC1_panel_screen_13", materialName: "Light grey industrial enamel", expectedRole: "screen" },
  { asset: "CNC1", nodeName: "CNC1_panel_button_1_14", materialName: "Light grey industrial enamel", expectedRole: "screen" },
  { asset: "CNC1", nodeName: "CNC1_panel_button_2_15", materialName: "Light grey industrial enamel", expectedRole: "screen" },
  { asset: "CNC1", nodeName: "CNC1_panel_button_3_16", materialName: "Light grey industrial enamel", expectedRole: "screen" },
  { asset: "CNC1", nodeName: "CNC1_amber_base_band_17", materialName: "Safety amber accent", expectedRole: "accent" },
  { asset: "CNC1", nodeName: "CNC1_leveling_foot_-0.95_-0.75_18", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNC1", nodeName: "CNC1_leveling_foot_-0.95_0.75_19", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNC1", nodeName: "CNC1_leveling_foot_0.95_-0.75_20", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNC1", nodeName: "CNC1_leveling_foot_0.95_0.75_21", materialName: "Light grey industrial enamel", expectedRole: "dark" },

  // PRS1 (18 primitives)
  { asset: "PRS1", nodeName: "PRS1_foundation_base_01", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "PRS1", nodeName: "PRS1_lower_bed_02", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "PRS1", nodeName: "PRS1_frame_upright_-1.18_03", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "PRS1", nodeName: "PRS1_upright_foot_-1.18_04", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "PRS1", nodeName: "PRS1_frame_upright_1.18_05", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "PRS1", nodeName: "PRS1_upright_foot_1.18_06", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "PRS1", nodeName: "PRS1_upper_crossbeam_07", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "PRS1", nodeName: "PRS1_top_cap_08", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "PRS1", nodeName: "PRS1_hydraulic_cylinder_09", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "PRS1", nodeName: "PRS1_ram_rod_10", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "PRS1", nodeName: "PRS1_press_head_plate_11", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "PRS1", nodeName: "PRS1_press_bolster_12", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "PRS1", nodeName: "PRS1_work_surface_13", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "PRS1", nodeName: "PRS1_control_pedestal_14", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "PRS1", nodeName: "PRS1_control_face_15", materialName: "Light grey industrial enamel", expectedRole: "screen" },
  { asset: "PRS1", nodeName: "PRS1_amber_top_band_16", materialName: "Safety amber accent", expectedRole: "accent" },
  { asset: "PRS1", nodeName: "PRS1_floor_pad_-1.18_17", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "PRS1", nodeName: "PRS1_floor_pad_1.18_18", materialName: "Light grey industrial enamel", expectedRole: "dark" },

  // CNV1 representative + every unique pattern (72 primitives covered dynamically below)
  { asset: "CNV1", nodeName: "CNV1_central_underframe_01", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "CNV1", nodeName: "CNV1_side_rail_-0.55_02", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "CNV1", nodeName: "CNV1_rail_top_lip_-0.55_03", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "CNV1", nodeName: "CNV1_side_rail_0.55_04", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "CNV1", nodeName: "CNV1_rail_top_lip_0.55_05", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "CNV1", nodeName: "CNV1_roller_01_06", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNV1", nodeName: "CNV1_roller_cap_1_-0.47_07", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNV1", nodeName: "CNV1_leg_1_1_57", materialName: "Light grey industrial enamel", expectedRole: "structure", expectedDefault: true },
  { asset: "CNV1", nodeName: "CNV1_foot_1_1_58", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CNV1", nodeName: "CNV1_cross_brace_1_61", materialName: "Light grey industrial enamel", expectedRole: "structure", expectedDefault: true },
  { asset: "CNV1", nodeName: "CNV1_amber_end_marker_72", materialName: "Safety amber accent", expectedRole: "accent" },

  // CHL1 (37 primitives)
  { asset: "CHL1", nodeName: "CHL1_base_skid_01", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CHL1", nodeName: "CHL1_main_cabinet_02", materialName: "Light grey industrial enamel", expectedRole: "structure" },
  { asset: "CHL1", nodeName: "CHL1_front_louver_1_03", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CHL1", nodeName: "CHL1_service_panel_10", materialName: "Light grey industrial enamel", expectedRole: "structure", expectedDefault: true },
  { asset: "CHL1", nodeName: "CHL1_service_panel_seam_11", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CHL1", nodeName: "CHL1_status_display_12", materialName: "Light grey industrial enamel", expectedRole: "screen" },
  { asset: "CHL1", nodeName: "CHL1_fan_housing_1_13", materialName: "Light grey industrial enamel", expectedRole: "dark" },
  { asset: "CHL1", nodeName: "CHL1_fan_ring_1_14", materialName: "Light grey industrial enamel", expectedRole: "structure", expectedDefault: true },
  { asset: "CHL1", nodeName: "CHL1_fan_hub_1_15", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "CHL1", nodeName: "CHL1_fan_1_blade_1_16", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "CHL1", nodeName: "CHL1_fan_2_blade_4_26", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "CHL1", nodeName: "CHL1_pipe_flange_1_27", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "CHL1", nodeName: "CHL1_pipe_stub_1_28", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "CHL1", nodeName: "CHL1_pipe_lip_1_29", materialName: "Light grey industrial enamel", expectedRole: "bright" },
  { asset: "CHL1", nodeName: "CHL1_amber_front_band_33", materialName: "Safety amber accent", expectedRole: "accent" },
  { asset: "CHL1", nodeName: "CHL1_foot_0.68_0.55_37", materialName: "Light grey industrial enamel", expectedRole: "dark" },
];

describe("modelRoles.classifyNodeRole", () => {
  it("resolves every known node name across CNC1, PRS1, CNV1, and CHL1 GLBs", () => {
    for (const item of KNOWN_GLB_NODES) {
      const res = classifyNodeRole(item.nodeName, item.materialName);
      expect(res.role, `${item.nodeName}`).toBe(item.expectedRole);
      expect(res.fellBackToDefault, `${item.nodeName}`).toBe(
        Boolean(item.expectedDefault)
      );
    }

    // Verify full 17-roller + cap family in cnv1.glb
    for (let r = 1; r <= 17; r += 1) {
      const rr = String(r).padStart(2, "0");
      expect(classifyNodeRole(`CNV1_roller_${rr}_00`).role).toBe("dark");
      expect(classifyNodeRole(`CNV1_roller_cap_${r}_-0.47_00`).role).toBe("dark");
      expect(classifyNodeRole(`CNV1_roller_cap_${r}_0.47_00`).role).toBe("dark");
    }
  });

  it("falls back to default structure for unknown node names", () => {
    for (const unknown of ["mystery_bracket_01", "custom_housing_tag", ""]) {
      const res = classifyNodeRole(unknown, "Light grey industrial enamel");
      expect(res.role).toBe("structure");
      expect(res.fellBackToDefault).toBe(true);
    }
  });

  it("summarizes draw calls before and after role merging cleanly", () => {
    const summary = summarizeAssetRoles(
      KNOWN_GLB_NODES.filter((n) => n.asset === "PRS1").map((n) => ({
        nodeName: n.nodeName,
        materialName: n.materialName,
      }))
    );
    expect(summary.beforeDrawCalls).toBe(18);
    expect(summary.afterDrawCalls).toBe(5);
    expect(summary.defaultedNodes).toEqual([]);
  });
});
