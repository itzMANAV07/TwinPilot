import { describe, expect, it } from "vitest";
import {
  FALLBACK_MACHINE_SIZES,
  computeAutoFitCamera,
  computeProductionLineLayout,
} from "./lineLayout";

describe("plant3d single-line production layout", () => {
  it("lays out CNC1 -> bay1 -> PRS1 -> bay2 -> CNV1 -> gap -> CHL1 centered at x = 0", () => {
    const layout = computeProductionLineLayout(FALLBACK_MACHINE_SIZES, 1.6, 1.2);

    expect(layout.totalLengthM).toBeCloseTo(16.42, 2);
    expect(layout.minX).toBeCloseTo(-layout.totalLengthM / 2, 4);
    expect(layout.maxX).toBeCloseTo(layout.totalLengthM / 2, 4);

    // Strictly ordered left-to-right along X
    expect(layout.centers.CNC1).toBeLessThan(layout.bay1X);
    expect(layout.bay1X).toBeLessThan(layout.centers.PRS1);
    expect(layout.centers.PRS1).toBeLessThan(layout.bay2X);
    expect(layout.bay2X).toBeLessThan(layout.centers.CNV1);
    expect(layout.centers.CNV1).toBeLessThan(layout.centers.CHL1);

    // Verify exact gap preservation between CNC1->PRS1 (1.6m), PRS1->CNV1 (1.6m), CNV1->CHL1 (1.2m)
    const cncRight = layout.centers.CNC1 + FALLBACK_MACHINE_SIZES.CNC1.width / 2;
    const prsLeft = layout.centers.PRS1 - FALLBACK_MACHINE_SIZES.PRS1.width / 2;
    const prsRight = layout.centers.PRS1 + FALLBACK_MACHINE_SIZES.PRS1.width / 2;
    const cnvLeft = layout.centers.CNV1 - FALLBACK_MACHINE_SIZES.CNV1.width / 2;
    const cnvRight = layout.centers.CNV1 + FALLBACK_MACHINE_SIZES.CNV1.width / 2;
    const chlLeft = layout.centers.CHL1 - FALLBACK_MACHINE_SIZES.CHL1.width / 2;

    expect(prsLeft - cncRight).toBeCloseTo(1.6, 4);
    expect(cnvLeft - prsRight).toBeCloseTo(1.6, 4);
    expect(chlLeft - cnvRight).toBeCloseTo(1.2, 4);
  });

  it("fits the full row inside camera viewport at 16:7 with positive distance and bounds", () => {
    const layout = computeProductionLineLayout(FALLBACK_MACHINE_SIZES);
    const cam = computeAutoFitCamera({
      layout,
      fovDeg: 28,
      aspect: 16 / 7,
      elevationDeg: 26,
      azimuthDeg: -15,
      marginRatio: 0.06,
      rearIncludeZ: -6.8,
    });

    expect(cam.distance).toBeGreaterThan(15);
    expect(cam.position[2]).toBeGreaterThan(0);
    expect(cam.position[1]).toBeGreaterThan(4);
    expect(cam.minDistance).toBeLessThan(cam.distance);
    expect(cam.maxDistance).toBeGreaterThan(cam.distance);
  });
});
