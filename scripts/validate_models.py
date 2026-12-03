"""Strict GLB 2.0 structural, geometry, material, and pivot validator."""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import math
from pathlib import Path
import re
import struct
import sys
from typing import Any

import numpy as np


REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SPEC_PATH = REPO_ROOT / "docs" / "models" / "model_spec.json"
DEFAULT_MODELS_DIR = REPO_ROOT / "build" / "models"

MAX_FILE_BYTES = 700_000  # < 0.7 MB (decimal)
REQUIRED_MATERIAL_NAMES = frozenset(
    {
        "dark_base",
        "body_steel",
        "bright_metal",
        "glass_dark",
        "indicator",
        "accent_amber",
    }
)
MOVING_NODES_BY_ASSET: dict[str, tuple[str, ...]] = {
    "CNC1": ("CNC1_spindle_quill", "CNC1_spindle_tool"),
    "PRS1": ("PRS1_ram_rod", "PRS1_ram_head", "PRS1_upper_die"),
    "CNV1": ("CNV1_belt_surface", "CNV1_idler_rollers"),
    "CHL1": (
        "CHL1_fan_1_hub",
        "CHL1_fan_2_hub",
        *(f"CHL1_fan_blade_{i}" for i in range(1, 11)),
    ),
}
COMPONENT_DTYPES: dict[int, np.dtype[Any]] = {
    5120: np.dtype("<i1"),
    5121: np.dtype("<u1"),
    5122: np.dtype("<i2"),
    5123: np.dtype("<u2"),
    5125: np.dtype("<u4"),
    5126: np.dtype("<f4"),
}
TYPE_COMPONENTS: dict[str, int] = {
    "SCALAR": 1,
    "VEC2": 2,
    "VEC3": 3,
    "VEC4": 4,
    "MAT4": 16,
}


@dataclass
class CheckResult:
    """Single named validation check outcome."""

    name: str
    passed: bool
    detail: str


def _linear_to_srgb_hex(rgba: list[float]) -> str:
    """Convert glTF linear RGBA baseColorFactor to #RRGGBB sRGB hex string."""
    vals: list[int] = []
    for c in rgba[:3]:
        c_clamped = max(0.0, min(1.0, float(c)))
        if c_clamped <= 0.0031308:
            srgb = c_clamped * 12.92
        else:
            srgb = 1.055 * (c_clamped ** (1.0 / 2.4)) - 0.055
        vals.append(int(round(max(0.0, min(1.0, srgb)) * 255.0)))
    return "#{:02x}{:02x}{:02x}".format(*vals)


def _read_accessor_array(
    gltf: dict[str, Any], bin_bytes: bytes, accessor_idx: int
) -> np.ndarray:
    """Extract tightly or strided typed NumPy array for a glTF accessor."""
    acc = gltf["accessors"][accessor_idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    dtype = COMPONENT_DTYPES[int(acc["componentType"])]
    comp_count = TYPE_COMPONENTS[str(acc["type"])]
    count = int(acc["count"])
    offset = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
    stride = int(bv.get("byteStride") or (dtype.itemsize * comp_count))
    elem_bytes = dtype.itemsize * comp_count

    if stride == elem_bytes:
        arr = np.frombuffer(bin_bytes, dtype=dtype, count=count * comp_count, offset=offset)
        return arr.reshape((count, comp_count)) if comp_count > 1 else arr.copy()

    out = np.empty((count, comp_count), dtype=dtype)
    for row in range(count):
        row_off = offset + row * stride
        out[row] = np.frombuffer(bin_bytes, dtype=dtype, count=comp_count, offset=row_off)
    return out if comp_count > 1 else out.reshape((count,))


def _node_local_matrix(node: dict[str, Any]) -> np.ndarray:
    """Compute 4x4 local transform matrix from node TRS or matrix property."""
    if "matrix" in node:
        return np.asarray(node["matrix"], dtype=np.float64).reshape((4, 4), order="F")

    mat = np.eye(4, dtype=np.float64)
    if "rotation" in node:
        qx, qy, qz, qw = [float(v) for v in node["rotation"]]
        rot = np.array(
            [
                [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
                [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
                [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
            ],
            dtype=np.float64,
        )
        mat[:3, :3] = rot
    if "scale" in node:
        sx, sy, sz = [float(v) for v in node["scale"]]
        mat[:3, :3] = mat[:3, :3] * np.array([sx, sy, sz], dtype=np.float64)
    if "translation" in node:
        mat[:3, 3] = np.asarray(node["translation"], dtype=np.float64)
    return mat


def validate_single_glb(
    glb_path: Path, spec_entry: dict[str, Any]
) -> tuple[list[CheckResult], dict[str, Any] | None]:
    """Validate one .glb file against all checks and return measured report dict."""
    checks: list[CheckResult] = []
    if not glb_path.exists():
        checks.append(CheckResult("file_exists", False, f"Missing file: {glb_path}"))
        return checks, None

    raw = glb_path.read_bytes()
    file_size = len(raw)

    # 1. GLB 2.0 magic & chunk structure
    magic_ok = False
    gltf: dict[str, Any] = {}
    bin_bytes = b""
    magic_detail = "Invalid GLB header"
    if len(raw) >= 20:
        magic, version, total_len = struct.unpack_from("<III", raw, 0)
        if magic == 0x46546C67 and version == 2 and total_len == file_size:
            pos = 12
            json_data: bytes | None = None
            bin_data: bytes | None = None
            while pos + 8 <= file_size:
                chunk_len, chunk_type = struct.unpack_from("<II", raw, pos)
                chunk_payload = raw[pos + 8 : pos + 8 + chunk_len]
                pos += 8 + chunk_len
                if chunk_type == 0x4E4F534A:
                    json_data = chunk_payload
                elif chunk_type == 0x004E4942:
                    bin_data = chunk_payload
            if json_data is not None and bin_data is not None and pos == file_size:
                gltf = json.loads(json_data.decode("utf-8"))
                bin_bytes = bin_data
                magic_ok = True
                magic_detail = f"GLB v2 valid ({file_size:,} B)"
    checks.append(CheckResult("glb_2_0_magic", magic_ok, magic_detail))
    if not magic_ok:
        return checks, None

    # 2. File size under 0.7 MB
    size_ok = file_size < MAX_FILE_BYTES
    checks.append(
        CheckResult(
            "file_size_under_0_7_mb",
            size_ok,
            f"{file_size:,} B ({file_size / 1_000_000:.3f} MB < 0.700 MB)",
        )
    )

    # Traverse scenes/nodes to gather transforms, bounds, tris, normals, pivots
    nodes = gltf.get("nodes", [])
    meshes = gltf.get("meshes", [])
    materials = gltf.get("materials", [])
    scenes = gltf.get("scenes", [])
    default_scene = scenes[int(gltf.get("scene", 0))] if scenes else {"nodes": []}
    scene_roots = default_scene.get("nodes", [])

    # 6. Root node name check
    expected_root = str(spec_entry["root_node"])
    root_ok = (
        len(scene_roots) == 1
        and 0 <= scene_roots[0] < len(nodes)
        and nodes[scene_roots[0]].get("name") == expected_root
    )
    root_actual = (
        [nodes[r].get("name") for r in scene_roots if 0 <= r < len(nodes)]
        if scene_roots
        else []
    )
    checks.append(
        CheckResult(
            "root_node_name",
            root_ok,
            f"actual={root_actual} expected=[{expected_root!r}]",
        )
    )

    # 7. Node names exact + no geometry_N + CHL1 fan hierarchy check
    node_names_in_glb = [str(n.get("name", "")) for n in nodes]
    unnamed_or_geom = [
        nm for nm in node_names_in_glb if not nm or re.match(r"^geometry_\d+$", nm)
    ]
    spec_node_names = list(spec_entry["node_names"])
    expected_all = set(spec_node_names) | {expected_root}
    actual_set = set(node_names_in_glb)
    missing_nodes = sorted(expected_all - actual_set)
    extra_nodes = sorted(actual_set - expected_all)
    mesh_nodes_missing_mesh = [
        str(n.get("name", ""))
        for n in nodes
        if n.get("name") in set(spec_node_names) and "mesh" not in n
    ]
    fan_parent_ok = True
    fan_parent_detail = ""
    if spec_entry["asset"] == "CHL1":
        node_by_name = {str(n.get("name", "")): idx for idx, n in enumerate(nodes)}
        for hub_name, expected_blades in (
            ("CHL1_fan_1_hub", [f"CHL1_fan_blade_{k}" for k in range(1, 6)]),
            ("CHL1_fan_2_hub", [f"CHL1_fan_blade_{k}" for k in range(6, 11)]),
        ):
            h_idx = node_by_name.get(hub_name)
            if h_idx is None:
                fan_parent_ok = False
                fan_parent_detail = f"Missing {hub_name}"
                break
            ch_names = sorted(nodes[c].get("name", "") for c in nodes[h_idx].get("children", []))
            if ch_names != sorted(expected_blades):
                fan_parent_ok = False
                fan_parent_detail = f"{hub_name} children={ch_names}"
                break

    nodes_ok = (
        not unnamed_or_geom
        and not missing_nodes
        and not extra_nodes
        and not mesh_nodes_missing_mesh
        and len(node_names_in_glb) == len(expected_all)
        and fan_parent_ok
    )
    checks.append(
        CheckResult(
            "node_names_exact",
            nodes_ok,
            (
                f"count={len(node_names_in_glb)}/{len(expected_all)} "
                f"missing={missing_nodes} extra={extra_nodes} "
                f"bad_names={unnamed_or_geom} missing_mesh={mesh_nodes_missing_mesh} "
                f"{fan_parent_detail}"
            ).strip(),
        )
    )

    # 8. Exactly six material names
    mat_names = [str(m.get("name", "")) for m in materials]
    mats_ok = len(mat_names) == 6 and set(mat_names) == REQUIRED_MATERIAL_NAMES
    checks.append(
        CheckResult(
            "six_materials_exact",
            mats_ok,
            f"materials={mat_names}",
        )
    )

    # 9. No COLOR_0, no TEXCOORD_0, no images/textures, no animations, no extensions
    bad_attrs: list[str] = []
    for m_idx, mesh in enumerate(meshes):
        for p_idx, prim in enumerate(mesh.get("primitives", [])):
            attrs = prim.get("attributes", {})
            for forbidden in ("COLOR_0", "TEXCOORD_0", "TEXCOORD_1"):
                if forbidden in attrs:
                    bad_attrs.append(f"mesh[{m_idx}].prim[{p_idx}].{forbidden}")
    images = gltf.get("images", [])
    textures = gltf.get("textures", [])
    animations = gltf.get("animations", [])
    ext_used = gltf.get("extensionsUsed", [])
    ext_req = gltf.get("extensionsRequired", [])
    clean_extras_ok = (
        not bad_attrs
        and len(images) == 0
        and len(textures) == 0
        and len(animations) == 0
        and len(ext_used) == 0
        and len(ext_req) == 0
    )
    checks.append(
        CheckResult(
            "no_color0_images_animations_extensions",
            clean_extras_ok,
            (
                f"bad_attrs={bad_attrs} images={len(images)} animations={len(animations)} "
                f"ext_used={ext_used} ext_req={ext_req}"
            ),
        )
    )

    # Walk hierarchy to evaluate world bbox, triangles, normals, degenerate tris, local pivots
    world_pts: list[np.ndarray] = []
    local_bounds_by_node: dict[str, tuple[np.ndarray, np.ndarray]] = {}
    total_tris = 0
    normals_ok = True
    normals_err = ""
    degen_count = 0

    def walk(node_idx: int, parent_mat: np.ndarray) -> None:
        nonlocal total_tris, normals_ok, normals_err, degen_count
        nd = nodes[node_idx]
        nd_name = str(nd.get("name", ""))
        world_mat = parent_mat @ _node_local_matrix(nd)

        if "mesh" in nd:
            mesh = meshes[int(nd["mesh"])]
            n_local_mins: list[np.ndarray] = []
            n_local_maxs: list[np.ndarray] = []
            for prim in mesh.get("primitives", []):
                attrs = prim.get("attributes", {})
                if "POSITION" not in attrs or "NORMAL" not in attrs:
                    normals_ok = False
                    normals_err = f"{nd_name} missing POSITION or NORMAL"
                    continue
                pos = _read_accessor_array(gltf, bin_bytes, int(attrs["POSITION"])).astype(np.float64)
                nrm = _read_accessor_array(gltf, bin_bytes, int(attrs["NORMAL"])).astype(np.float64)
                if not np.all(np.isfinite(nrm)):
                    normals_ok = False
                    normals_err = f"{nd_name} has non-finite normals"
                else:
                    nlen = np.linalg.norm(nrm, axis=1)
                    if np.any(nlen < 0.95) or np.any(nlen > 1.05):
                        normals_ok = False
                        normals_err = f"{nd_name} unnormalized normals min={nlen.min():.3f} max={nlen.max():.3f}"

                if "indices" in prim:
                    idx_raw = _read_accessor_array(gltf, bin_bytes, int(prim["indices"])).reshape(-1)
                    tris = idx_raw.reshape((-1, 3))
                else:
                    tris = np.arange(len(pos)).reshape((-1, 3))

                total_tris += len(tris)
                p0 = pos[tris[:, 0]]
                p1 = pos[tris[:, 1]]
                p2 = pos[tris[:, 2]]
                areas = 0.5 * np.linalg.norm(np.cross(p1 - p0, p2 - p0), axis=1)
                degen_count += int(np.sum(areas <= 1e-12))

                n_local_mins.append(pos.min(axis=0))
                n_local_maxs.append(pos.max(axis=0))
                wpos = pos @ world_mat[:3, :3].T + world_mat[:3, 3]
                world_pts.append(wpos)

            if n_local_mins:
                local_bounds_by_node[nd_name] = (
                    np.min(np.vstack(n_local_mins), axis=0),
                    np.max(np.vstack(n_local_maxs), axis=0),
                )

        for ch_idx in nd.get("children", []):
            walk(int(ch_idx), world_mat)

    for root_idx in scene_roots:
        walk(int(root_idx), np.eye(4, dtype=np.float64))

    # 3. Triangles 70%-130% of spec
    spec_tris = int(spec_entry["triangle_count"])
    tri_low = math.ceil(0.70 * spec_tris)
    tri_high = math.floor(1.30 * spec_tris)
    tris_ok = tri_low <= total_tris <= tri_high
    checks.append(
        CheckResult(
            "triangles_70_to_130_pct",
            tris_ok,
            f"{total_tris:,} (spec={spec_tris:,}, allowed=[{tri_low:,}, {tri_high:,}])",
        )
    )

    # 4 & 5. World bounding box within 1%, min y = 0, centered x/z
    all_w = np.vstack(world_pts)
    wmin = all_w.min(axis=0)
    wmax = all_w.max(axis=0)
    dims = wmax - wmin
    spec_dims = np.asarray(spec_entry["bounding_box_m"]["width_height_depth"], dtype=np.float64)
    rel_errs = np.abs(dims - spec_dims) / spec_dims
    bbox_ok = bool(np.all(rel_errs <= 0.01))
    checks.append(
        CheckResult(
            "bbox_within_1_pct",
            bbox_ok,
            (
                f"measured=({dims[0]:.4f}, {dims[1]:.4f}, {dims[2]:.4f}) "
                f"spec=({spec_dims[0]:.4f}, {spec_dims[1]:.4f}, {spec_dims[2]:.4f}) "
                f"max_err={rel_errs.max()*100:.3f}%"
            ),
        )
    )

    cx = 0.5 * (wmin[0] + wmax[0])
    cz = 0.5 * (wmin[2] + wmax[2])
    origin_ok = abs(wmin[1]) <= 1e-4 and abs(cx) <= 1e-4 and abs(cz) <= 1e-4
    checks.append(
        CheckResult(
            "origin_min_y_0_centered_xz",
            origin_ok,
            f"min_y={wmin[1]:.5f} center_x={cx:.5f} center_z={cz:.5f}",
        )
    )

    # 10 & 11. Normals & non-degenerate triangles
    checks.append(
        CheckResult(
            "normals_on_every_primitive",
            normals_ok,
            normals_err or "all primitives have unit NORMALs",
        )
    )
    checks.append(
        CheckResult(
            "no_degenerate_triangles",
            degen_count == 0,
            f"degenerate_count={degen_count}",
        )
    )

    # 12. Moving-part pivots inside their own bounding box
    asset_id = str(spec_entry["asset"])
    pivot_failures: list[str] = []
    eps = 1e-4
    for mv_name in MOVING_NODES_BY_ASSET.get(asset_id, ()):
        b = local_bounds_by_node.get(mv_name)
        if b is None:
            pivot_failures.append(f"{mv_name}: missing mesh")
            continue
        lmin, lmax = b
        inside = bool(np.all(lmin <= eps) and np.all(lmax >= -eps))
        if not inside:
            pivot_failures.append(
                f"{mv_name}: min={np.round(lmin, 4).tolist()} max={np.round(lmax, 4).tolist()}"
            )
    checks.append(
        CheckResult(
            "moving_part_pivots_inside_bbox",
            len(pivot_failures) == 0,
            "all moving pivots inside local AABB"
            if not pivot_failures
            else "; ".join(pivot_failures),
        )
    )

    report_materials = []
    for mat in materials:
        pbr = mat.get("pbrMetallicRoughness", {})
        report_materials.append(
            {
                "name": str(mat.get("name", "")),
                "hex": _linear_to_srgb_hex(pbr.get("baseColorFactor", [1.0, 1.0, 1.0, 1.0])),
                "metallic": round(float(pbr.get("metallicFactor", 0.0)), 4),
                "roughness": round(float(pbr.get("roughnessFactor", 1.0)), 4),
            }
        )

    measured_entry: dict[str, Any] = {
        "asset": asset_id,
        "file": str(spec_entry["file"]),
        "file_size_bytes": file_size,
        "file_size_mb_decimal": round(file_size / 1_000_000.0, 3),
        "triangle_count": total_tris,
        "bounding_box_m": {
            "min": [round(float(v), 5) for v in wmin],
            "max": [round(float(v), 5) for v in wmax],
            "width_height_depth": [round(float(v), 5) for v in dims],
        },
        "part_count": len(spec_node_names),
        "node_names": [nm for nm in node_names_in_glb if nm != expected_root],
        "root_node": expected_root,
        "materials": report_materials,
        "images": len(images),
        "textures": len(textures),
        "cameras": len(gltf.get("cameras", [])),
        "animations": len(animations),
        "extensions_used": list(ext_used),
    }
    return checks, measured_entry


def validate_directory(
    models_dir: Path = DEFAULT_MODELS_DIR,
    spec_path: Path = DEFAULT_SPEC_PATH,
    report_out: Path | None = None,
) -> tuple[bool, list[dict[str, Any]]]:
    """Validate all four asset GLBs in models_dir against spec_path."""
    specs = json.loads(spec_path.read_text(encoding="utf-8"))
    all_ok = True
    report_entries: list[dict[str, Any]] = []

    for spec_entry in specs:
        glb_path = models_dir / str(spec_entry["file"])
        checks, measured = validate_single_glb(glb_path, spec_entry)
        file_ok = all(c.passed for c in checks)
        if not file_ok:
            all_ok = False
        print(f"=== {spec_entry['asset']} ({glb_path}) ===")
        for chk in checks:
            tag = "PASS" if chk.passed else "FAIL"
            print(f"  [{tag}] {chk.name}: {chk.detail}")
        if measured is not None:
            report_entries.append(measured)

    dest_report = report_out if report_out is not None else models_dir / "model_report.json"
    dest_report.parent.mkdir(parents=True, exist_ok=True)
    dest_report.write_text(json.dumps(report_entries, indent=2) + "\n", encoding="utf-8")
    return all_ok, report_entries


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint returning 0 if all checks pass and 1 on any failure."""
    parser = argparse.ArgumentParser(description="Validate TwinPilot generated GLB models.")
    parser.add_argument(
        "models_dir",
        nargs="?",
        default=str(DEFAULT_MODELS_DIR),
        help="Directory containing cnc1.glb, prs1.glb, cnv1.glb, chl1.glb",
    )
    parser.add_argument(
        "--spec",
        default=str(DEFAULT_SPEC_PATH),
        help="Path to docs/models/model_spec.json",
    )
    parser.add_argument(
        "--report",
        default=None,
        help="Optional output path for measured model_report.json",
    )
    args = parser.parse_args(argv)
    models_dir = Path(args.models_dir)
    spec_path = Path(args.spec)
    report_path = Path(args.report) if args.report else models_dir / "model_report.json"
    ok, _ = validate_directory(models_dir, spec_path, report_out=report_path)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
