"""Deterministic procedural GLB model generator for TwinPilot cell machines.

Builds CNC1, PRS1, CNV1, and CHL1 as valid glTF 2.0 binary (.glb) assets
matching docs/models/model_spec.json and reference orthographic/3Q renders.
Writes output to build/models/ first; validation copies passing assets
into frontend/public/models/.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import math
from pathlib import Path
import shutil
import struct
from typing import Iterable

import numpy as np
import trimesh


REPO_ROOT = Path(__file__).resolve().parent.parent
SPEC_PATH = REPO_ROOT / "docs" / "models" / "model_spec.json"
BUILD_MODELS_DIR = REPO_ROOT / "build" / "models"
PUBLIC_MODELS_DIR = REPO_ROOT / "frontend" / "public" / "models"

MATERIALS_SPEC: tuple[dict[str, object], ...] = (
    {"name": "dark_base", "hex": "#26343a", "metallic": 0.48, "roughness": 0.62},
    {"name": "body_steel", "hex": "#4e5c61", "metallic": 0.48, "roughness": 0.62},
    {"name": "bright_metal", "hex": "#8fa3ab", "metallic": 0.72, "roughness": 0.28},
    {"name": "glass_dark", "hex": "#1a2630", "metallic": 0.18, "roughness": 0.24},
    {"name": "indicator", "hex": "#e34b3f", "metallic": 0.18, "roughness": 0.62},
    {"name": "accent_amber", "hex": "#d9822b", "metallic": 0.18, "roughness": 0.62},
)
MATERIAL_INDEX: dict[str, int] = {
    str(mat["name"]): idx for idx, mat in enumerate(MATERIALS_SPEC)
}


@dataclass
class MeshPart:
    """Single triangulated mesh geometry with explicit positions and normals."""

    positions: np.ndarray  # (N, 3) float32
    normals: np.ndarray  # (N, 3) float32
    indices: np.ndarray  # (M, 3) uint32


@dataclass
class NodeDef:
    """Single named glTF scene node with optional mesh and child nodes."""

    name: str
    material: str
    parts: list[MeshPart] = field(default_factory=list)
    translation: np.ndarray = field(default_factory=lambda: np.zeros(3, dtype=np.float64))
    rotation_xyzw: tuple[float, float, float, float] | None = None
    children: list[NodeDef] = field(default_factory=list)


def _srgb_hex_to_linear_rgba(hex_color: str) -> list[float]:
    """Convert #RRGGBB sRGB hex string to glTF linear RGBA factor."""
    cleaned = hex_color.lstrip("#")
    rgb_srgb = [int(cleaned[i : i + 2], 16) / 255.0 for i in (0, 2, 4)]
    rgb_lin = [
        c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
        for c in rgb_srgb
    ]
    return [round(v, 6) for v in rgb_lin] + [1.0]


def _euler_xyz_matrix(rx: float = 0.0, ry: float = 0.0, rz: float = 0.0) -> np.ndarray:
    """Return a 3x3 intrinsic XYZ rotation matrix for angles in radians."""
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    rot_x = np.array([[1.0, 0.0, 0.0], [0.0, cx, -sx], [0.0, sx, cx]], dtype=np.float64)
    rot_y = np.array([[cy, 0.0, sy], [0.0, 1.0, 0.0], [-sy, 0.0, cy]], dtype=np.float64)
    rot_z = np.array([[cz, -sz, 0.0], [sz, cz, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)
    return rot_z @ rot_y @ rot_x


def _quat_from_y_angle(angle_rad: float) -> tuple[float, float, float, float]:
    """Return unit quaternion (x, y, z, w) for rotation about +Y."""
    half = 0.5 * angle_rad
    return (0.0, round(math.sin(half), 7), 0.0, round(math.cos(half), 7))


def transform_part(
    part: MeshPart,
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
    rot_xyz: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> MeshPart:
    """Apply Euler rotation followed by translation to a MeshPart."""
    pos = part.positions.astype(np.float64)
    nrm = part.normals.astype(np.float64)
    if any(abs(a) > 1e-9 for a in rot_xyz):
        mat = _euler_xyz_matrix(*rot_xyz)
        pos = pos @ mat.T
        nrm = nrm @ mat.T
        norms = np.linalg.norm(nrm, axis=1, keepdims=True)
        norms = np.where(norms > 1e-12, norms, 1.0)
        nrm = nrm / norms
    pos = pos + np.array(offset, dtype=np.float64)
    return MeshPart(
        positions=pos.astype(np.float32),
        normals=nrm.astype(np.float32),
        indices=part.indices.copy(),
    )


def merge_parts(parts: Iterable[MeshPart]) -> MeshPart:
    """Combine multiple MeshPart buffers into one indexed MeshPart."""
    pos_list: list[np.ndarray] = []
    nrm_list: list[np.ndarray] = []
    idx_list: list[np.ndarray] = []
    vert_offset = 0
    for p in parts:
        if len(p.positions) == 0 or len(p.indices) == 0:
            continue
        pos_list.append(p.positions)
        nrm_list.append(p.normals)
        idx_list.append(p.indices.astype(np.uint32) + vert_offset)
        vert_offset += len(p.positions)
    if not pos_list:
        raise ValueError("Cannot merge empty MeshPart sequence.")
    return MeshPart(
        positions=np.vstack(pos_list).astype(np.float32),
        normals=np.vstack(nrm_list).astype(np.float32),
        indices=np.vstack(idx_list).astype(np.uint32),
    )


def make_flat_mesh_from_polys(
    vertices: np.ndarray,
    polygons: list[tuple[int, ...]],
) -> MeshPart:
    """Build flat-shaded MeshPart from outward-wound planar polygons."""
    out_pos: list[np.ndarray] = []
    out_nrm: list[np.ndarray] = []
    out_idx: list[list[int]] = []
    v_cursor = 0
    for poly in polygons:
        pts = vertices[list(poly)]
        # Newell normal guarantees consistent plane normal for triangles and quads
        n = np.zeros(3, dtype=np.float64)
        m = len(pts)
        for i in range(m):
            p0 = pts[i]
            p1 = pts[(i + 1) % m]
            n[0] += (p0[1] - p1[1]) * (p0[2] + p1[2])
            n[1] += (p0[2] - p1[2]) * (p0[0] + p1[0])
            n[2] += (p0[0] - p1[0]) * (p0[1] + p1[1])
        norm_len = float(np.linalg.norm(n))
        if norm_len < 1e-12:
            continue
        n /= norm_len
        for pt in pts:
            out_pos.append(pt)
            out_nrm.append(n)
        for k in range(1, m - 1):
            tri = [v_cursor, v_cursor + k, v_cursor + k + 1]
            p0, p1, p2 = pts[0], pts[k], pts[k + 1]
            area = 0.5 * float(np.linalg.norm(np.cross(p1 - p0, p2 - p0)))
            if area > 1e-12:
                out_idx.append(tri)
        v_cursor += m
    return MeshPart(
        positions=np.asarray(out_pos, dtype=np.float32),
        normals=np.asarray(out_nrm, dtype=np.float32),
        indices=np.asarray(out_idx, dtype=np.uint32),
    )


def make_beveled_box(
    sx: float,
    sy: float,
    sz: float,
    bevel: float = 0.006,
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
    rot_xyz: tuple[float, float, float] = (0.0, 0.0, 0.0),
    segments: int = 1,
) -> MeshPart:
    """Create a closed flat-shaded beveled box with outward normals."""
    hx, hy, hz = 0.5 * sx, 0.5 * sy, 0.5 * sz
    b = min(bevel, hx * 0.35, hy * 0.35, hz * 0.35)
    if b < 1e-5:
        b = min(hx, hy, hz) * 0.25

    if segments <= 1:
        # 8 corners x 3 beveled vertices = 24 unique corner points
        # Indexing: c in 0..7 with bits (sx_bit, sy_bit, sz_bit), sub in (0:X, 1:Y, 2:Z)
        verts = np.zeros((24, 3), dtype=np.float64)

        def vid(ix: int, iy: int, iz: int, axis: int) -> int:
            return ((ix * 4 + iy * 2 + iz) * 3) + axis

        for ix, sx_sign in enumerate((-1.0, 1.0)):
            for iy, sy_sign in enumerate((-1.0, 1.0)):
                for iz, sz_sign in enumerate((-1.0, 1.0)):
                    verts[vid(ix, iy, iz, 0)] = [
                        sx_sign * hx,
                        sy_sign * (hy - b),
                        sz_sign * (hz - b),
                    ]
                    verts[vid(ix, iy, iz, 1)] = [
                        sx_sign * (hx - b),
                        sy_sign * hy,
                        sz_sign * (hz - b),
                    ]
                    verts[vid(ix, iy, iz, 2)] = [
                        sx_sign * (hx - b),
                        sy_sign * (hy - b),
                        sz_sign * hz,
                    ]

        polys: list[tuple[int, ...]] = [
            # 6 main faces (CCW viewed from outside)
            (vid(1, 0, 1, 0), vid(1, 0, 0, 0), vid(1, 1, 0, 0), vid(1, 1, 1, 0)),  # +X
            (vid(0, 0, 0, 0), vid(0, 0, 1, 0), vid(0, 1, 1, 0), vid(0, 1, 0, 0)),  # -X
            (vid(0, 1, 1, 1), vid(1, 1, 1, 1), vid(1, 1, 0, 1), vid(0, 1, 0, 1)),  # +Y
            (vid(0, 0, 0, 1), vid(1, 0, 0, 1), vid(1, 0, 1, 1), vid(0, 0, 1, 1)),  # -Y
            (vid(0, 0, 1, 2), vid(1, 0, 1, 2), vid(1, 1, 1, 2), vid(0, 1, 1, 2)),  # +Z
            (vid(1, 0, 0, 2), vid(0, 0, 0, 2), vid(0, 1, 0, 2), vid(1, 1, 0, 2)),  # -Z
            # 4 X-edges (Y-Z chamfers)
            (vid(0, 1, 1, 2), vid(1, 1, 1, 2), vid(1, 1, 1, 1), vid(0, 1, 1, 1)),  # +Y +Z
            (vid(1, 1, 0, 2), vid(0, 1, 0, 2), vid(0, 1, 0, 1), vid(1, 1, 0, 1)),  # +Y -Z
            (vid(0, 0, 1, 1), vid(1, 0, 1, 1), vid(1, 0, 1, 2), vid(0, 0, 1, 2)),  # -Y +Z
            (vid(1, 0, 0, 1), vid(0, 0, 0, 1), vid(0, 0, 0, 2), vid(1, 0, 0, 2)),  # -Y -Z
            # 4 Y-edges (X-Z chamfers)
            (vid(1, 0, 1, 2), vid(1, 0, 1, 0), vid(1, 1, 1, 0), vid(1, 1, 1, 2)),  # +X +Z
            (vid(1, 0, 0, 0), vid(1, 0, 0, 2), vid(1, 1, 0, 2), vid(1, 1, 0, 0)),  # +X -Z
            (vid(0, 0, 1, 0), vid(0, 0, 1, 2), vid(0, 1, 1, 2), vid(0, 1, 1, 0)),  # -X +Z
            (vid(0, 0, 0, 2), vid(0, 0, 0, 0), vid(0, 1, 0, 0), vid(0, 1, 0, 2)),  # -X -Z
            # 4 Z-edges (X-Y chamfers)
            (vid(1, 1, 1, 0), vid(1, 1, 0, 0), vid(1, 1, 0, 1), vid(1, 1, 1, 1)),  # +X +Y
            (vid(0, 1, 0, 0), vid(0, 1, 1, 0), vid(0, 1, 1, 1), vid(0, 1, 0, 1)),  # -X +Y
            (vid(1, 0, 0, 0), vid(1, 0, 1, 0), vid(1, 0, 1, 1), vid(1, 0, 0, 1)),  # +X -Y
            (vid(0, 0, 1, 0), vid(0, 0, 0, 0), vid(0, 0, 0, 1), vid(0, 0, 1, 1)),  # -X -Y
        ]

        # 8 corner triangles oriented outward
        for ix, sx_sign in enumerate((-1.0, 1.0)):
            for iy, sy_sign in enumerate((-1.0, 1.0)):
                for iz, sz_sign in enumerate((-1.0, 1.0)):
                    vx = vid(ix, iy, iz, 0)
                    vy = vid(ix, iy, iz, 1)
                    vz = vid(ix, iy, iz, 2)
                    p_x, p_y, p_z = verts[vx], verts[vy], verts[vz]
                    center = 0.5 * (p_x + p_y + p_z) / 1.5
                    tri_n = np.cross(p_y - p_x, p_z - p_x)
                    out_hint = np.array([sx_sign, sy_sign, sz_sign])
                    if np.dot(tri_n, out_hint) >= 0.0:
                        polys.append((vx, vy, vz))
                    else:
                        polys.append((vx, vz, vy))
                    _ = center

        base = make_flat_mesh_from_polys(verts, polys)
        return transform_part(base, offset=offset, rot_xyz=rot_xyz)

    # Multi-segment rounded-bevel box for major panels needing extra bevel detail
    box_core = trimesh.creation.box(extents=[sx - 2 * b, sy - 2 * b, sz - 2 * b])
    sub = trimesh.creation.icosphere(subdivisions=1, radius=b)
    # Build rounded box cleanly from cube vertices + corner spheres via convex hull
    corners = np.array(
        [
            [sx_s * (hx - b), sy_s * (hy - b), sz_s * (hz - b)]
            for sx_s in (-1.0, 1.0)
            for sy_s in (-1.0, 1.0)
            for sz_s in (-1.0, 1.0)
        ]
    )
    pts = np.vstack([corners + c_sph for c_sph in sub.vertices])
    _ = box_core
    hull = trimesh.Trimesh(vertices=pts).convex_hull
    hull.fix_normals()
    # Flat-shade each triangle face cleanly
    pos = hull.vertices[hull.faces].reshape(-1, 3).astype(np.float32)
    fn = np.repeat(hull.face_normals, 3, axis=0).astype(np.float32)
    idx = np.arange(len(pos), dtype=np.uint32).reshape(-1, 3)
    return transform_part(MeshPart(pos, fn, idx), offset=offset, rot_xyz=rot_xyz)


def make_sloped_box(
    sx: float,
    sy_front: float,
    sy_back: float,
    sz: float,
    bevel: float = 0.006,
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> MeshPart:
    """Create a flat-shaded beveled box whose top height varies front (+Z) to back (-Z)."""
    hx, hz = 0.5 * sx, 0.5 * sz
    b = min(bevel, hx * 0.25, min(sy_front, sy_back) * 0.25, hz * 0.25)
    base_y_min = -0.5 * max(sy_front, sy_back)
    y_top_front = base_y_min + sy_front
    y_top_back = base_y_min + sy_back

    verts = np.zeros((24, 3), dtype=np.float64)

    def vid(ix: int, iy: int, iz: int, axis: int) -> int:
        return ((ix * 4 + iy * 2 + iz) * 3) + axis

    for ix, sx_s in enumerate((-1.0, 1.0)):
        for iz, sz_s in enumerate((-1.0, 1.0)):
            y_top = y_top_front if sz_s > 0.0 else y_top_back
            # Bottom corners (iy=0)
            verts[vid(ix, 0, iz, 0)] = [sx_s * hx, base_y_min + b, sz_s * (hz - b)]
            verts[vid(ix, 0, iz, 1)] = [sx_s * (hx - b), base_y_min, sz_s * (hz - b)]
            verts[vid(ix, 0, iz, 2)] = [sx_s * (hx - b), base_y_min + b, sz_s * hz]
            # Top corners (iy=1)
            verts[vid(ix, 1, iz, 0)] = [sx_s * hx, y_top - b, sz_s * (hz - b)]
            verts[vid(ix, 1, iz, 1)] = [sx_s * (hx - b), y_top, sz_s * (hz - b)]
            verts[vid(ix, 1, iz, 2)] = [sx_s * (hx - b), y_top - b, sz_s * hz]

    polys: list[tuple[int, ...]] = [
        (vid(1, 0, 1, 0), vid(1, 0, 0, 0), vid(1, 1, 0, 0), vid(1, 1, 1, 0)),
        (vid(0, 0, 0, 0), vid(0, 0, 1, 0), vid(0, 1, 1, 0), vid(0, 1, 0, 0)),
        (vid(0, 1, 1, 1), vid(1, 1, 1, 1), vid(1, 1, 0, 1), vid(0, 1, 0, 1)),
        (vid(0, 0, 0, 1), vid(1, 0, 0, 1), vid(1, 0, 1, 1), vid(0, 0, 1, 1)),
        (vid(0, 0, 1, 2), vid(1, 0, 1, 2), vid(1, 1, 1, 2), vid(0, 1, 1, 2)),
        (vid(1, 0, 0, 2), vid(0, 0, 0, 2), vid(0, 1, 0, 2), vid(1, 1, 0, 2)),
        (vid(0, 1, 1, 2), vid(1, 1, 1, 2), vid(1, 1, 1, 1), vid(0, 1, 1, 1)),
        (vid(1, 1, 0, 2), vid(0, 1, 0, 2), vid(0, 1, 0, 1), vid(1, 1, 0, 1)),
        (vid(0, 0, 1, 1), vid(1, 0, 1, 1), vid(1, 0, 1, 2), vid(0, 0, 1, 2)),
        (vid(1, 0, 0, 1), vid(0, 0, 0, 1), vid(0, 0, 0, 2), vid(1, 0, 0, 2)),
        (vid(1, 0, 1, 2), vid(1, 0, 1, 0), vid(1, 1, 1, 0), vid(1, 1, 1, 2)),
        (vid(1, 0, 0, 0), vid(1, 0, 0, 2), vid(1, 1, 0, 2), vid(1, 1, 0, 0)),
        (vid(0, 0, 1, 0), vid(0, 0, 1, 2), vid(0, 1, 1, 2), vid(0, 1, 1, 0)),
        (vid(0, 0, 0, 2), vid(0, 0, 0, 0), vid(0, 1, 0, 0), vid(0, 1, 0, 2)),
        (vid(1, 1, 1, 0), vid(1, 1, 0, 0), vid(1, 1, 0, 1), vid(1, 1, 1, 1)),
        (vid(0, 1, 0, 0), vid(0, 1, 1, 0), vid(0, 1, 1, 1), vid(0, 1, 0, 1)),
        (vid(1, 0, 0, 0), vid(1, 0, 1, 0), vid(1, 0, 1, 1), vid(1, 0, 0, 1)),
        (vid(0, 0, 1, 0), vid(0, 0, 0, 0), vid(0, 0, 0, 1), vid(0, 0, 1, 1)),
    ]
    for ix, sx_s in enumerate((-1.0, 1.0)):
        for iy, sy_s in enumerate((-1.0, 1.0)):
            for iz, sz_s in enumerate((-1.0, 1.0)):
                vx, vy, vz = vid(ix, iy, iz, 0), vid(ix, iy, iz, 1), vid(ix, iy, iz, 2)
                n_tri = np.cross(verts[vy] - verts[vx], verts[vz] - verts[vx])
                if np.dot(n_tri, np.array([sx_s, sy_s, sz_s])) >= 0.0:
                    polys.append((vx, vy, vz))
                else:
                    polys.append((vx, vz, vy))

    return transform_part(make_flat_mesh_from_polys(verts, polys), offset=offset)


def make_beveled_cylinder(
    radius: float,
    height: float,
    radial_segments: int = 24,
    bevel: float = 0.004,
    axis: str = "y",
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> MeshPart:
    """Create a smooth-barrel, flat-cap beveled cylinder aligned along X, Y, or Z."""
    b = min(bevel, radius * 0.3, height * 0.25)
    hy = 0.5 * height
    r_cap = max(1e-4, radius - b)
    n = radial_segments
    angles = np.linspace(0.0, 2.0 * math.pi, n, endpoint=False)
    cos_a = np.cos(angles)
    sin_a = np.sin(angles)

    positions: list[list[float]] = []
    normals: list[list[float]] = []
    indices: list[list[int]] = []

    def add_ring(r: float, y: float, nr: float, ny: float) -> int:
        start = len(positions)
        inv_len = 1.0 / math.hypot(nr, ny)
        rn, yn = nr * inv_len, ny * inv_len
        for c, s in zip(cos_a, sin_a):
            positions.append([r * c, y, -r * s])
            normals.append([rn * c, yn, -rn * s])
        return start

    def connect_rings(r0: int, r1: int) -> None:
        for i in range(n):
            j = (i + 1) % n
            a, b_idx, c, d = r0 + i, r0 + j, r1 + i, r1 + j
            indices.append([a, b_idx, d])
            indices.append([a, d, c])

    # Smooth barrel + smooth 45-deg edge bevels
    s_inv = math.sqrt(0.5)
    ring_bot_bevel_in = add_ring(r_cap, -hy, s_inv, -s_inv)
    ring_bot_bevel_out = add_ring(radius, -hy + b, s_inv, -s_inv)
    ring_bot_wall = add_ring(radius, -hy + b, 1.0, 0.0)
    ring_top_wall = add_ring(radius, hy - b, 1.0, 0.0)
    ring_top_bevel_out = add_ring(radius, hy - b, s_inv, s_inv)
    ring_top_bevel_in = add_ring(r_cap, hy, s_inv, s_inv)

    connect_rings(ring_bot_bevel_in, ring_bot_bevel_out)
    connect_rings(ring_bot_wall, ring_top_wall)
    connect_rings(ring_top_bevel_out, ring_top_bevel_in)

    # Flat top & bottom caps (separate vertices for crisp cap normals)
    top_center = len(positions)
    positions.append([0.0, hy, 0.0])
    normals.append([0.0, 1.0, 0.0])
    top_ring = add_ring(r_cap, hy, 0.0, 1.0)
    for i in range(n):
        j = (i + 1) % n
        indices.append([top_center, top_ring + i, top_ring + j])

    bot_center = len(positions)
    positions.append([0.0, -hy, 0.0])
    normals.append([0.0, -1.0, 0.0])
    bot_ring = add_ring(r_cap, -hy, 0.0, -1.0)
    for i in range(n):
        j = (i + 1) % n
        indices.append([bot_center, bot_ring + j, bot_ring + i])

    part = MeshPart(
        positions=np.asarray(positions, dtype=np.float32),
        normals=np.asarray(normals, dtype=np.float32),
        indices=np.asarray(indices, dtype=np.uint32),
    )
    rot_xyz = (0.0, 0.0, 0.0)
    if axis == "x":
        rot_xyz = (0.0, 0.0, -0.5 * math.pi)
    elif axis == "z":
        rot_xyz = (0.5 * math.pi, 0.0, 0.0)
    return transform_part(part, offset=offset, rot_xyz=rot_xyz)


def make_beveled_ring(
    major_radius: float,
    tube_radius: float,
    major_segments: int = 32,
    minor_segments: int = 12,
    axis: str = "y",
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> MeshPart:
    """Create a smooth torus ring aligned perpendicular to axis."""
    u_vals = np.linspace(0.0, 2.0 * math.pi, major_segments, endpoint=False)
    v_vals = np.linspace(0.0, 2.0 * math.pi, minor_segments, endpoint=False)
    positions: list[list[float]] = []
    normals: list[list[float]] = []
    indices: list[list[int]] = []

    for u in u_vals:
        cu, su = math.cos(u), math.sin(u)
        for v in v_vals:
            cv, sv = math.cos(v), math.sin(v)
            r = major_radius + tube_radius * cv
            positions.append([r * cu, tube_radius * sv, -r * su])
            normals.append([cv * cu, sv, -cv * su])

    for iu in range(major_segments):
        ju = (iu + 1) % major_segments
        for iv in range(minor_segments):
            jv = (iv + 1) % minor_segments
            a = iu * minor_segments + iv
            b = ju * minor_segments + iv
            c = ju * minor_segments + jv
            d = iu * minor_segments + jv
            indices.append([a, b, c])
            indices.append([a, c, d])

    part = MeshPart(
        positions=np.asarray(positions, dtype=np.float32),
        normals=np.asarray(normals, dtype=np.float32),
        indices=np.asarray(indices, dtype=np.uint32),
    )
    rot_xyz = (0.0, 0.0, 0.0)
    if axis == "x":
        rot_xyz = (0.0, 0.0, -0.5 * math.pi)
    elif axis == "z":
        rot_xyz = (0.5 * math.pi, 0.0, 0.0)
    return transform_part(part, offset=offset, rot_xyz=rot_xyz)


def make_smooth_sphere(
    radius: float,
    subdivisions: int = 2,
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> MeshPart:
    """Create a smooth spherical lamp bulb using trimesh icosphere."""
    sph = trimesh.creation.icosphere(subdivisions=subdivisions, radius=radius)
    sph.fix_normals()
    verts = sph.vertices.astype(np.float64)
    norms = np.linalg.norm(verts, axis=1, keepdims=True)
    norms = np.where(norms > 1e-12, norms, 1.0)
    nrm = (verts / norms).astype(np.float32)
    return transform_part(
        MeshPart(
            positions=verts.astype(np.float32),
            normals=nrm,
            indices=sph.faces.astype(np.uint32),
        ),
        offset=offset,
    )


def make_smooth_tube(
    points: list[tuple[float, float, float]],
    radius: float,
    radial_segments: int = 12,
    caps: bool = True,
) -> MeshPart:
    """Sweep a circular cross-section along a 3D polyline with parallel-transport frames."""
    pts = np.asarray(points, dtype=np.float64)
    if len(pts) < 2:
        raise ValueError("Tube path requires at least 2 points.")

    tangents: list[np.ndarray] = []
    for i in range(len(pts)):
        if i == 0:
            t = pts[1] - pts[0]
        elif i == len(pts) - 1:
            t = pts[-1] - pts[-2]
        else:
            t1 = pts[i] - pts[i - 1]
            t2 = pts[i + 1] - pts[i]
            n1 = t1 / max(1e-12, np.linalg.norm(t1))
            n2 = t2 / max(1e-12, np.linalg.norm(t2))
            t = n1 + n2
            if np.linalg.norm(t) < 1e-6:
                t = n2
        tangents.append(t / max(1e-12, np.linalg.norm(t)))

    t0 = tangents[0]
    ref = np.array([0.0, 1.0, 0.0]) if abs(t0[1]) < 0.9 else np.array([1.0, 0.0, 0.0])
    u_vec = np.cross(ref, t0)
    u_vec /= max(1e-12, np.linalg.norm(u_vec))
    v_vec = np.cross(t0, u_vec)

    angles = np.linspace(0.0, 2.0 * math.pi, radial_segments, endpoint=False)
    cos_a = np.cos(angles)
    sin_a = np.sin(angles)

    positions: list[np.ndarray] = []
    normals: list[np.ndarray] = []
    indices: list[list[int]] = []

    rings: list[int] = []
    for i, p in enumerate(pts):
        t = tangents[i]
        if i > 0:
            axis_cross = np.cross(tangents[i - 1], t)
            axis_norm = float(np.linalg.norm(axis_cross))
            if axis_norm > 1e-6:
                axis_k = axis_cross / axis_norm
                dot = float(np.clip(np.dot(tangents[i - 1], t), -1.0, 1.0))
                ang = math.acos(dot)
                # Rodrigues rotation
                u_vec = (
                    u_vec * math.cos(ang)
                    + np.cross(axis_k, u_vec) * math.sin(ang)
                    + axis_k * np.dot(axis_k, u_vec) * (1.0 - math.cos(ang))
                )
                u_vec -= t * np.dot(u_vec, t)
                u_vec /= max(1e-12, np.linalg.norm(u_vec))
            v_vec = np.cross(t, u_vec)
        start = len(positions)
        rings.append(start)
        for c, s in zip(cos_a, sin_a):
            n = c * u_vec + s * v_vec
            n /= max(1e-12, np.linalg.norm(n))
            positions.append(p + radius * n)
            normals.append(n)

    for ir in range(len(rings) - 1):
        r0, r1 = rings[ir], rings[ir + 1]
        for k in range(radial_segments):
            nk = (k + 1) % radial_segments
            a, b, c, d = r0 + k, r0 + nk, r1 + k, r1 + nk
            indices.append([a, d, b])
            indices.append([a, c, d])

    if caps:
        # Start cap facing -tangents[0]
        c0 = len(positions)
        n_start = -tangents[0]
        positions.append(pts[0])
        normals.append(n_start)
        ring0_pts = positions[rings[0] : rings[0] + radial_segments]
        ring0_start = len(positions)
        for p in ring0_pts:
            positions.append(p)
            normals.append(n_start)
        for k in range(radial_segments):
            nk = (k + 1) % radial_segments
            indices.append([c0, ring0_start + k, ring0_start + nk])

        # End cap facing +tangents[-1]
        c1 = len(positions)
        n_end = tangents[-1]
        positions.append(pts[-1])
        normals.append(n_end)
        ringn_pts = positions[rings[-1] : rings[-1] + radial_segments]
        ringn_start = len(positions)
        for p in ringn_pts:
            positions.append(p)
            normals.append(n_end)
        for k in range(radial_segments):
            nk = (k + 1) % radial_segments
            indices.append([c1, ringn_start + nk, ringn_start + k])

    return MeshPart(
        positions=np.asarray(positions, dtype=np.float32),
        normals=np.asarray(normals, dtype=np.float32),
        indices=np.asarray(indices, dtype=np.uint32),
    )


def _node(
    name: str,
    material: str,
    parts: MeshPart | list[MeshPart],
    *,
    translation: tuple[float, float, float] | None = None,
    rotation_xyzw: tuple[float, float, float, float] | None = None,
    children: list[NodeDef] | None = None,
) -> NodeDef:
    """Create a NodeDef centering vertices around translation (part centroid by default)."""
    merged = merge_parts([parts] if isinstance(parts, MeshPart) else parts)
    if translation is None:
        mn = merged.positions.min(axis=0)
        mx = merged.positions.max(axis=0)
        tx = 0.5 * (mn + mx)
    else:
        tx = np.asarray(translation, dtype=np.float64)
    local_pos = (merged.positions.astype(np.float64) - tx).astype(np.float32)
    centered = MeshPart(positions=local_pos, normals=merged.normals, indices=merged.indices)
    return NodeDef(
        name=name,
        material=material,
        parts=[centered],
        translation=tx,
        rotation_xyzw=rotation_xyzw,
        children=list(children or []),
    )


def _compute_world_bounds(nodes: list[NodeDef]) -> tuple[np.ndarray, np.ndarray]:
    """Compute exact combined world-space AABB over a tree of NodeDef items."""
    mins: list[np.ndarray] = []
    maxs: list[np.ndarray] = []

    def visit(node: NodeDef, parent_mat: np.ndarray) -> None:
        rot = np.eye(3, dtype=np.float64)
        if node.rotation_xyzw is not None:
            qx, qy, qz, qw = node.rotation_xyzw
            rot = np.array(
                [
                    [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
                    [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
                    [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
                ],
                dtype=np.float64,
            )
        local_m = np.eye(4, dtype=np.float64)
        local_m[:3, :3] = rot
        local_m[:3, 3] = node.translation
        world_m = parent_mat @ local_m
        for part in node.parts:
            wpos = part.positions.astype(np.float64) @ world_m[:3, :3].T + world_m[:3, 3]
            mins.append(wpos.min(axis=0))
            maxs.append(wpos.max(axis=0))
        for ch in node.children:
            visit(ch, world_m)

    ident = np.eye(4, dtype=np.float64)
    for n in nodes:
        visit(n, ident)
    return np.min(np.vstack(mins), axis=0), np.max(np.vstack(maxs), axis=0)


def _center_root_children(children: list[NodeDef], target_whd: tuple[float, float, float]) -> list[NodeDef]:
    """Shift top-level child translations so min y = 0, centered x/z, matching WxHxD."""
    wmin, wmax = _compute_world_bounds(children)
    shift = np.array(
        [
            -0.5 * (wmin[0] + wmax[0]),
            -wmin[1],
            -0.5 * (wmin[2] + wmax[2]),
        ],
        dtype=np.float64,
    )
    for node in children:
        node.translation = node.translation + shift

    cmin, cmax = _compute_world_bounds(children)
    measured = cmax - cmin
    tw, th, td = target_whd
    for idx, (m_val, t_val, label) in enumerate(
        ((measured[0], tw, "width"), (measured[1], th, "height"), (measured[2], td, "depth"))
    ):
        rel_err = abs(m_val - t_val) / t_val
        if rel_err > 0.009:
            raise ValueError(
                f"Model {label} {m_val:.4f} differs from target {t_val:.4f} by {rel_err*100:.2f}%"
            )
    return children


# ---------------------------------------------------------------------------
# Machine Builders
# ---------------------------------------------------------------------------


def build_cnc1() -> list[NodeDef]:
    """Build CNC1 3-axis machining center (2.55 x 3.07 x 2.17 m, 32 parts)."""
    # Cabinet centered slightly right (+X) and forward (+Z) before final centering
    # Overall bounds target: X span 2.55 (pendant left to chip chute right), Z span 2.17, H 3.07
    cab_cx, cab_cz = 0.08, -0.02
    cab_w, cab_d = 1.94, 1.84

    nodes: list[NodeDef] = []

    # 1-2: Levelling feet (y=0..0.07) & Plinth (y=0.07..0.34)
    feet_parts = []
    for fx in (cab_cx - 0.88, cab_cx, cab_cx + 0.88):
        for fz in (cab_cz - 0.82, cab_cz + 0.82):
            feet_parts.append(make_beveled_cylinder(0.065, 0.07, 16, 0.005, offset=(fx, 0.035, fz)))
    nodes.append(_node("CNC1_levelling_feet", "dark_base", feet_parts))

    nodes.append(
        _node(
            "CNC1_plinth",
            "dark_base",
            [
                make_beveled_box(2.04, 0.27, 1.98, bevel=0.012, offset=(cab_cx, 0.205, cab_cz), segments=2),
                make_beveled_box(1.98, 0.06, 1.90, bevel=0.008, offset=(cab_cx, 0.365, cab_cz), segments=2),
            ],
        )
    )

    # 3: Cabinet shell (open front right-2/3 cavity so spindle & work table stay inside)
    shell_parts = [
        # Back wall
        make_beveled_box(cab_w, 2.02, 0.22, bevel=0.008, offset=(cab_cx, 1.40, cab_cz - cab_d / 2 + 0.11), segments=2),
        # Left wall (solid)
        make_beveled_box(0.24, 2.02, cab_d, bevel=0.008, offset=(cab_cx - cab_w / 2 + 0.12, 1.40, cab_cz), segments=2),
        # Right wall
        make_beveled_box(0.20, 2.02, cab_d, bevel=0.008, offset=(cab_cx + cab_w / 2 - 0.10, 1.40, cab_cz), segments=2),
        # Front-left fixed column beside door
        make_beveled_box(0.56, 2.02, 0.22, bevel=0.008, offset=(cab_cx - 0.69, 1.40, cab_cz + cab_d / 2 - 0.11), segments=2),
        # Front-right pillar
        make_beveled_box(0.18, 2.02, 0.22, bevel=0.008, offset=(cab_cx + 0.88, 1.40, cab_cz + cab_d / 2 - 0.11), segments=2),
        # Front sill below door & header above door
        make_beveled_box(1.24, 0.22, 0.20, bevel=0.006, offset=(cab_cx + 0.18, 0.50, cab_cz + cab_d / 2 - 0.10), segments=2),
        make_beveled_box(1.24, 0.24, 0.20, bevel=0.006, offset=(cab_cx + 0.18, 2.29, cab_cz + cab_d / 2 - 0.10), segments=2),
        # Cabinet base floor deck
        make_beveled_box(cab_w - 0.16, 0.12, cab_d - 0.16, bevel=0.006, offset=(cab_cx, 0.45, cab_cz), segments=2),
    ]
    nodes.append(_node("CNC1_cabinet_shell", "body_steel", shell_parts))

    # 4-5: Sloped roof & cable duct (front y~2.62, back y~2.70; overhang front/sides)
    nodes.append(
        _node(
            "CNC1_sloped_roof",
            "body_steel",
            [
                make_sloped_box(2.02, 0.17, 0.25, 1.94, bevel=0.010, offset=(cab_cx, 2.535, cab_cz + 0.02)),
                make_beveled_box(1.98, 0.05, 1.90, bevel=0.006, offset=(cab_cx, 2.42, cab_cz), segments=2),
            ],
        )
    )
    nodes.append(
        _node(
            "CNC1_roof_cable_duct",
            "dark_base",
            make_beveled_box(0.08, 0.018, 0.96, bevel=0.004, offset=(cab_cx + 0.56, 2.615, cab_cz - 0.14)),
        )
    )

    # 6-9: Sliding front door, dark window glass, handle, sliding tracks
    door_cx = cab_cx + 0.17
    door_z = cab_cz + cab_d / 2 + 0.01
    door_parts = [
        # Left, right, top, bottom perimeter stiles framing window
        make_beveled_box(0.11, 1.66, 0.06, bevel=0.005, offset=(door_cx - 0.53, 1.40, door_z)),
        make_beveled_box(0.12, 1.66, 0.06, bevel=0.005, offset=(door_cx + 0.52, 1.40, door_z)),
        make_beveled_box(1.16, 0.13, 0.06, bevel=0.005, offset=(door_cx, 2.165, door_z)),
        make_beveled_box(1.16, 0.16, 0.06, bevel=0.005, offset=(door_cx, 0.65, door_z)),
    ]
    nodes.append(_node("CNC1_front_door", "body_steel", door_parts))
    nodes.append(
        _node(
            "CNC1_door_glass",
            "glass_dark",
            make_beveled_box(0.92, 1.38, 0.025, bevel=0.003, offset=(door_cx - 0.01, 1.42, door_z - 0.01)),
        )
    )
    nodes.append(
        _node(
            "CNC1_door_handle",
            "bright_metal",
            [
                make_beveled_cylinder(0.018, 0.34, 16, 0.004, axis="y", offset=(door_cx + 0.50, 1.35, door_z + 0.055)),
                make_beveled_cylinder(0.016, 0.04, 12, 0.003, axis="z", offset=(door_cx + 0.50, 1.49, door_z + 0.035)),
                make_beveled_cylinder(0.016, 0.04, 12, 0.003, axis="z", offset=(door_cx + 0.50, 1.21, door_z + 0.035)),
            ],
        )
    )
    nodes.append(
        _node(
            "CNC1_door_track",
            "bright_metal",
            [
                make_beveled_box(1.42, 0.035, 0.05, bevel=0.004, offset=(door_cx + 0.04, 2.25, door_z + 0.01)),
                make_beveled_box(1.42, 0.03, 0.05, bevel=0.004, offset=(door_cx + 0.04, 0.56, door_z + 0.01)),
            ],
        )
    )

    # 10-14: Internal spindle carriage, quill (rotates Y), tool (rotates Y), work table, axis bellows
    sp_x, sp_z = door_cx - 0.02, cab_cz + 0.05
    nodes.append(
        _node(
            "CNC1_spindle_carriage",
            "body_steel",
            [
                make_beveled_box(0.42, 0.58, 0.36, bevel=0.008, offset=(sp_x, 1.85, sp_z - 0.14), segments=2),
                make_beveled_cylinder(0.11, 0.34, 32, 0.005, axis="y", offset=(sp_x, 1.66, sp_z)),
            ],
        )
    )
    nodes.append(
        _node(
            "CNC1_spindle_quill",
            "bright_metal",
            [
                make_beveled_cylinder(0.075, 0.24, 32, 0.005, axis="y", offset=(sp_x, 1.41, sp_z)),
                make_beveled_cylinder(0.095, 0.05, 32, 0.004, axis="y", offset=(sp_x, 1.32, sp_z)),
            ],
            translation=(sp_x, 1.41, sp_z),
        )
    )
    nodes.append(
        _node(
            "CNC1_spindle_tool",
            "bright_metal",
            [
                make_beveled_cylinder(0.055, 0.10, 32, 0.004, axis="y", offset=(sp_x, 1.24, sp_z)),
                make_beveled_cylinder(0.022, 0.14, 24, 0.003, axis="y", offset=(sp_x, 1.13, sp_z)),
            ],
            translation=(sp_x, 1.19, sp_z),
        )
    )
    nodes.append(
        _node(
            "CNC1_work_table",
            "bright_metal",
            [
                make_beveled_box(0.84, 0.10, 0.62, bevel=0.006, offset=(sp_x, 0.84, sp_z), segments=2),
                make_beveled_box(0.48, 0.08, 0.42, bevel=0.005, offset=(sp_x, 0.93, sp_z), segments=2),
            ],
        )
    )
    bellow_parts = [
        make_beveled_box(0.70, 0.032, 0.10, bevel=0.004, offset=(sp_x, 0.62 + i * 0.045, sp_z - 0.34))
        for i in range(6)
    ]
    nodes.append(_node("CNC1_axis_bellows", "dark_base", bellow_parts))

    # 15-19: Control pendant on front-left (-X) extending out to X_min
    pen_x = cab_cx - cab_w / 2 - 0.205
    pen_z = cab_cz + 0.56
    nodes.append(
        _node(
            "CNC1_pendant_arm",
            "dark_base",
            [
                make_beveled_box(0.24, 0.09, 0.09, bevel=0.006, offset=(cab_cx - cab_w / 2 - 0.08, 1.56, pen_z)),
                make_beveled_cylinder(0.045, 0.18, 20, 0.004, axis="y", offset=(pen_x + 0.03, 1.52, pen_z)),
            ],
        )
    )
    nodes.append(
        _node(
            "CNC1_control_pendant",
            "body_steel",
            make_beveled_box(0.32, 0.64, 0.20, bevel=0.010, offset=(pen_x, 1.24, pen_z), segments=2),
        )
    )
    nodes.append(
        _node(
            "CNC1_control_screen",
            "glass_dark",
            make_beveled_box(0.24, 0.22, 0.025, bevel=0.003, offset=(pen_x, 1.40, pen_z + 0.105)),
        )
    )
    key_parts = []
    for r in range(3):
        for c in range(4):
            key_parts.append(
                make_beveled_box(
                    0.038,
                    0.032,
                    0.02,
                    bevel=0.003,
                    offset=(pen_x - 0.072 + c * 0.048, 1.15 + r * 0.046, pen_z + 0.105),
                )
            )
    nodes.append(_node("CNC1_control_keys", "bright_metal", key_parts))
    nodes.append(
        _node(
            "CNC1_emergency_stop",
            "indicator",
            [
                make_beveled_cylinder(0.038, 0.032, 24, 0.004, axis="z", offset=(pen_x - 0.055, 1.00, pen_z + 0.11)),
                make_beveled_cylinder(0.024, 0.024, 20, 0.003, axis="z", offset=(pen_x - 0.055, 1.00, pen_z + 0.13)),
            ],
        )
    )

    # 20-21: Side louvres & vent recesses (clearly visible square dark panel on side walls)
    nodes.append(
        _node(
            "CNC1_vent_recesses",
            "dark_base",
            [
                make_beveled_box(0.025, 0.68, 0.66, bevel=0.006, offset=(cab_cx + cab_w / 2 + 0.002, 1.38, cab_cz - 0.28), segments=2),
                make_beveled_box(0.025, 0.68, 0.66, bevel=0.006, offset=(cab_cx - cab_w / 2 - 0.002, 1.38, cab_cz - 0.28), segments=2),
            ],
        )
    )
    louvre_parts = []
    for side_x in (cab_cx + cab_w / 2 + 0.012, cab_cx - cab_w / 2 - 0.012):
        for k in range(11):
            louvre_parts.append(
                make_beveled_box(
                    0.014,
                    0.020,
                    0.56,
                    bevel=0.003,
                    offset=(side_x, 1.10 + k * 0.052, cab_cz - 0.28),
                    rot_xyz=(0.0, 0.0, 0.25 if side_x > 0 else -0.25),
                )
            )
    nodes.append(_node("CNC1_side_louvres", "body_steel", louvre_parts))

    # 22-23: Coolant tank & fittings on rear (-Z) extending to Z_min (~2.17 total depth)
    tank_z = cab_cz - cab_d / 2 - 0.105
    tank_x = cab_cx - 0.45
    nodes.append(
        _node(
            "CNC1_coolant_tank",
            "dark_base",
            make_beveled_box(0.68, 0.46, 0.28, bevel=0.008, offset=(tank_x, 0.40, tank_z), segments=2),
        )
    )
    nodes.append(
        _node(
            "CNC1_coolant_fittings",
            "bright_metal",
            [
                make_beveled_cylinder(0.032, 0.12, 20, 0.004, axis="y", offset=(tank_x - 0.14, 0.68, tank_z)),
                make_beveled_cylinder(0.032, 0.12, 20, 0.004, axis="y", offset=(tank_x + 0.14, 0.68, tank_z)),
                make_beveled_box(0.18, 0.04, 0.08, bevel=0.004, offset=(tank_x, 0.65, tank_z + 0.04)),
            ],
        )
    )

    # 24-25: Chip conveyor & rollers sticking out on RIGHT (+X) side to X_max
    chute_x = cab_cx + cab_w / 2 + 0.115
    nodes.append(
        _node(
            "CNC1_chip_conveyor",
            "dark_base",
            [
                make_beveled_box(0.26, 0.24, 1.15, bevel=0.008, offset=(chute_x, 0.68, cab_cz + 0.10), segments=2),
                make_beveled_box(0.22, 0.18, 0.32, bevel=0.006, offset=(chute_x, 0.63, cab_cz + 0.72), segments=2),
            ],
        )
    )
    nodes.append(
        _node(
            "CNC1_chip_conveyor_rollers",
            "bright_metal",
            [
                make_beveled_cylinder(0.072, 0.44, 28, 0.005, axis="z", offset=(chute_x + 0.01, 0.64, cab_cz + 0.72)),
                make_beveled_cylinder(0.042, 0.22, 24, 0.004, axis="z", offset=(chute_x + 0.02, 0.64, cab_cz + 0.02)),
            ],
        )
    )

    # 26-30: Stack light on roof (top red tip reaches y = 3.07)
    tw_x = cab_cx - 0.76
    tw_z = cab_cz - 0.54
    nodes.append(
        _node(
            "CNC1_tower_mount",
            "dark_base",
            make_beveled_cylinder(0.065, 0.05, 20, 0.004, axis="y", offset=(tw_x, 2.68, tw_z)),
        )
    )
    nodes.append(
        _node(
            "CNC1_tower_post",
            "bright_metal",
            make_beveled_cylinder(0.026, 0.16, 20, 0.003, axis="y", offset=(tw_x, 2.77, tw_z)),
        )
    )
    for cname, cy in (
        ("CNC1_tower_green_indicator", 2.86),
        ("CNC1_tower_yellow_indicator", 2.94),
        ("CNC1_tower_red_indicator", 3.025),
    ):
        nodes.append(
            _node(
                cname,
                "indicator",
                make_smooth_sphere(0.045, subdivisions=2, offset=(tw_x, cy, tw_z)),
            )
        )

    # 31-32: Rear access grille & front-left amber safety stripe on plinth
    nodes.append(
        _node(
            "CNC1_rear_access_grille",
            "body_steel",
            [
                make_beveled_box(0.56, 0.34, 0.035, bevel=0.005, offset=(cab_cx + 0.34, 1.38, cab_cz - cab_d / 2 - 0.01)),
            ]
            + [
                make_beveled_box(0.46, 0.022, 0.018, bevel=0.003, offset=(cab_cx + 0.34, 1.26 + i * 0.048, cab_cz - cab_d / 2 - 0.025))
                for i in range(6)
            ],
        )
    )
    nodes.append(
        _node(
            "CNC1_safety_stripe",
            "accent_amber",
            make_beveled_box(0.52, 0.032, 0.04, bevel=0.004, offset=(cab_cx - 0.66, 0.345, cab_cz + cab_d / 2 + 0.05)),
        )
    )

    return _center_root_children(nodes, (2.55, 3.07, 2.17))


def build_prs1() -> list[NodeDef]:
    """Build PRS1 hydraulic forming press (3.40 x 3.43 x 1.95 m, 31 parts)."""
    # Symmetric X base span ~ 3.16m; control pedestal sticks forward (+Z) and left (-X)
    # Light curtain posts & right ribs stay within [-1.70, +1.70]; pedestal + hoses span [-0.975, +0.975]
    base_cx = 0.08
    nodes: list[NodeDef] = []

    # 1: Base frame (y=0..0.34)
    nodes.append(
        _node(
            "PRS1_base_frame",
            "dark_base",
            [
                make_beveled_box(3.04, 0.28, 1.48, bevel=0.012, offset=(base_cx, 0.14, 0.0), segments=2),
                make_beveled_box(2.90, 0.08, 1.34, bevel=0.008, offset=(base_cx, 0.31, 0.0), segments=2),
            ],
        )
    )

    # 2: Hazard stripes across front edge of base frame (+Z)
    stripe_parts = [
        make_beveled_box(0.11, 0.19, 0.025, bevel=0.004, offset=(base_cx - 1.30 + i * 0.20, 0.14, 0.742))
        for i in range(14)
    ]
    nodes.append(_node("PRS1_base_hazard_stripes", "accent_amber", stripe_parts))

    # 3-4: Column feet & anchor bolts
    feet_parts = []
    bolt_parts = []
    for col_x in (base_cx - 1.06, base_cx + 1.06):
        feet_parts.append(make_beveled_box(0.56, 0.10, 0.86, bevel=0.008, offset=(col_x, 0.40, 0.0)))
        for bx in (col_x - 0.21, col_x + 0.21):
            for bz in (-0.34, 0.34):
                bolt_parts.append(make_beveled_cylinder(0.026, 0.06, 12, 0.003, offset=(bx, 0.46, bz)))
    nodes.append(_node("PRS1_column_feet", "dark_base", feet_parts))
    nodes.append(_node("PRS1_anchor_bolts", "bright_metal", bolt_parts))

    # 5-6: Twin portal columns (y=0.45..2.88)
    nodes.append(
        _node(
            "PRS1_left_column",
            "body_steel",
            make_beveled_box(0.42, 2.44, 0.72, bevel=0.012, offset=(base_cx - 1.06, 1.67, 0.0), segments=2),
        )
    )
    nodes.append(
        _node(
            "PRS1_right_column",
            "body_steel",
            make_beveled_box(0.42, 2.44, 0.72, bevel=0.012, offset=(base_cx + 1.06, 1.67, 0.0), segments=2),
        )
    )

    # 7-8: Crown beam (top reaches y=3.43) & front panel
    nodes.append(
        _node(
            "PRS1_crown_beam",
            "body_steel",
            [
                make_beveled_box(2.74, 0.56, 0.82, bevel=0.014, offset=(base_cx, 3.15, 0.0), segments=2),
                make_beveled_box(2.60, 0.08, 0.72, bevel=0.008, offset=(base_cx, 2.86, 0.0), segments=2),
            ],
        )
    )
    nodes.append(
        _node(
            "PRS1_crown_front_panel",
            "dark_base",
            make_beveled_box(2.38, 0.22, 0.05, bevel=0.006, offset=(base_cx, 3.15, 0.42)),
        )
    )

    # 9: Frame ribbing (vertical gussets & side ribs on columns/crown)
    rib_parts = []
    for rx in (base_cx - 1.29, base_cx + 1.29):
        rib_parts.append(make_beveled_box(0.06, 1.95, 0.44, bevel=0.005, offset=(rx, 1.48, 0.0)))
    for rx in (base_cx - 0.82, base_cx + 0.82):
        rib_parts.append(make_beveled_box(0.08, 0.34, 0.52, bevel=0.005, offset=(rx, 2.74, 0.0)))
    nodes.append(_node("PRS1_frame_ribbing", "dark_base", rib_parts))

    # 10-14: Cylinder housing, moving ram rod, ram head, platen, guide rails
    nodes.append(
        _node(
            "PRS1_cylinder_housing",
            "dark_base",
            make_beveled_cylinder(0.32, 0.52, 28, 0.010, offset=(base_cx, 2.66, 0.0)),
        )
    )
    nodes.append(
        _node(
            "PRS1_ram_rod",
            "bright_metal",
            make_beveled_cylinder(0.16, 0.78, 28, 0.006, offset=(base_cx, 2.10, 0.0)),
            translation=(base_cx, 2.10, 0.0),
        )
    )
    nodes.append(
        _node(
            "PRS1_ram_head",
            "dark_base",
            [
                make_beveled_box(0.68, 0.24, 0.56, bevel=0.010, offset=(base_cx, 1.66, 0.0)),
                make_beveled_cylinder(0.22, 0.10, 24, 0.005, offset=(base_cx, 1.80, 0.0)),
            ],
            translation=(base_cx, 1.70, 0.0),
        )
    )
    nodes.append(
        _node(
            "PRS1_platen",
            "body_steel",
            [
                make_beveled_box(1.66, 0.24, 0.74, bevel=0.010, offset=(base_cx, 1.42, 0.0)),
                make_beveled_cylinder(0.07, 0.26, 20, 0.004, offset=(base_cx - 0.62, 1.42, 0.0)),
                make_beveled_cylinder(0.07, 0.26, 20, 0.004, offset=(base_cx + 0.62, 1.42, 0.0)),
            ],
        )
    )
    nodes.append(
        _node(
            "PRS1_guide_rails",
            "bright_metal",
            [
                make_beveled_cylinder(0.052, 1.98, 20, 0.004, offset=(base_cx - 0.62, 1.90, 0.0)),
                make_beveled_cylinder(0.052, 1.98, 20, 0.004, offset=(base_cx + 0.62, 1.90, 0.0)),
            ],
        )
    )

    # 15-18: Upper die (moving Y), Lower die, Bolster plate, T-slots
    nodes.append(
        _node(
            "PRS1_upper_die",
            "dark_base",
            make_beveled_box(1.36, 0.11, 0.58, bevel=0.007, offset=(base_cx, 1.24, 0.0)),
            translation=(base_cx, 1.24, 0.0),
        )
    )
    nodes.append(
        _node(
            "PRS1_lower_die",
            "dark_base",
            make_beveled_box(1.36, 0.11, 0.58, bevel=0.007, offset=(base_cx, 0.88, 0.0)),
        )
    )
    nodes.append(
        _node(
            "PRS1_bolster_plate",
            "body_steel",
            make_beveled_box(1.70, 0.16, 0.86, bevel=0.008, offset=(base_cx, 0.74, 0.0)),
        )
    )
    tslot_parts = [
        make_beveled_box(1.68, 0.025, 0.032, bevel=0.003, offset=(base_cx, 0.825, -0.22 + i * 0.22))
        for i in range(3)
    ]
    nodes.append(_node("PRS1_t_slots", "bright_metal", tslot_parts))

    # 19-23: Hydraulic tank, motor, cooling fins, hoses & couplings on back-left (-X, -Z)
    tank_x, tank_z = base_cx - 1.26, -0.58
    nodes.append(
        _node(
            "PRS1_hydraulic_tank",
            "dark_base",
            make_beveled_box(0.58, 1.02, 0.62, bevel=0.010, offset=(tank_x, 0.86, tank_z)),
        )
    )
    nodes.append(
        _node(
            "PRS1_hydraulic_motor",
            "body_steel",
            make_beveled_cylinder(0.16, 0.42, 24, 0.008, offset=(tank_x, 1.58, tank_z)),
        )
    )
    fin_parts = [
        make_beveled_cylinder(0.20, 0.024, 24, 0.004, offset=(tank_x, 1.44 + i * 0.065, tank_z))
        for i in range(5)
    ]
    nodes.append(_node("PRS1_hydraulic_motor_fins", "bright_metal", fin_parts))

    hose1 = make_smooth_tube(
        [
            (tank_x + 0.05, 1.78, tank_z + 0.04),
            (tank_x + 0.08, 2.22, -0.40),
            (base_cx - 0.56, 2.68, -0.18),
            (base_cx - 0.24, 2.74, -0.05),
        ],
        radius=0.030,
        radial_segments=12,
    )
    hose2 = make_smooth_tube(
        [
            (tank_x - 0.06, 1.78, tank_z + 0.06),
            (tank_x - 0.02, 2.34, -0.34),
            (base_cx - 0.64, 2.78, -0.14),
            (base_cx - 0.24, 2.86, -0.05),
        ],
        radius=0.026,
        radial_segments=12,
    )
    nodes.append(_node("PRS1_hydraulic_hoses", "dark_base", [hose1, hose2]))
    nodes.append(
        _node(
            "PRS1_hose_couplings",
            "bright_metal",
            [
                make_beveled_cylinder(0.046, 0.06, 16, 0.004, offset=(tank_x + 0.05, 1.80, tank_z + 0.04)),
                make_beveled_cylinder(0.042, 0.06, 16, 0.004, offset=(tank_x - 0.06, 1.80, tank_z + 0.06)),
                make_beveled_cylinder(0.046, 0.06, 16, 0.004, axis="x", offset=(base_cx - 0.28, 2.74, -0.05)),
                make_beveled_cylinder(0.042, 0.06, 16, 0.004, axis="x", offset=(base_cx - 0.28, 2.86, -0.05)),
            ],
        )
    )

    # 24-25: Pressure gauge + pointer on crown front-left
    gx, gy, gz = base_cx - 0.58, 3.04, 0.49
    nodes.append(
        _node(
            "PRS1_pressure_gauge",
            "bright_metal",
            [
                make_beveled_cylinder(0.11, 0.07, 24, 0.005, axis="z", offset=(gx, gy, gz)),
                make_beveled_cylinder(0.088, 0.015, 24, 0.002, axis="z", offset=(gx, gy, gz + 0.035)),
            ],
        )
    )
    nodes.append(
        _node(
            "PRS1_pressure_gauge_pointer",
            "dark_base",
            make_beveled_box(0.014, 0.075, 0.012, bevel=0.002, offset=(gx + 0.015, gy + 0.015, gz + 0.048), rot_xyz=(0.0, 0.0, -0.45)),
        )
    )

    # 26-28: Safety light curtain posts, emitters, amber strip (max_x reaches ~base_cx + 1.54; span 3.40!)
    # Pedestal extends left to base_cx - 1.86 => width = (base_cx + 1.54) - (base_cx - 1.86) = 3.40
    lc_right_x = base_cx + 1.50
    lc_left_x = base_cx - 1.38
    lc_z = 0.52
    nodes.append(
        _node(
            "PRS1_light_curtain_posts",
            "dark_base",
            [
                make_beveled_box(0.08, 1.76, 0.08, bevel=0.006, offset=(lc_left_x, 1.30, lc_z)),
                make_beveled_box(0.08, 1.76, 0.08, bevel=0.006, offset=(lc_right_x, 1.30, lc_z)),
                make_beveled_box(0.18, 0.06, 0.08, bevel=0.005, offset=(lc_left_x + 0.08, 0.45, lc_z)),
                make_beveled_box(0.18, 0.06, 0.08, bevel=0.005, offset=(lc_right_x - 0.08, 0.45, lc_z)),
            ],
        )
    )
    emitter_parts = []
    for ex in (lc_left_x + 0.032, lc_right_x - 0.032):
        for k in range(10):
            emitter_parts.append(
                make_beveled_cylinder(0.014, 0.02, 12, 0.002, axis="x", offset=(ex, 0.62 + k * 0.14, lc_z))
            )
    nodes.append(_node("PRS1_light_curtain_emitters", "glass_dark", emitter_parts))
    nodes.append(
        _node(
            "PRS1_light_curtain_amber",
            "accent_amber",
            [
                make_beveled_box(0.025, 1.62, 0.042, bevel=0.003, offset=(lc_left_x - 0.035, 1.30, lc_z + 0.01)),
                make_beveled_box(0.025, 1.62, 0.042, bevel=0.003, offset=(lc_right_x + 0.035, 1.30, lc_z + 0.01)),
            ],
        )
    )

    # 29-31: Control pedestal front-left (ped_z=+0.84 -> Z span [-0.89..+1.06]=1.95; ped_x=-1.64 -> X span 3.40!)
    ped_x, ped_z = base_cx - 1.64, 0.84
    nodes.append(
        _node(
            "PRS1_control_pedestal",
            "body_steel",
            [
                make_beveled_box(0.38, 1.06, 0.36, bevel=0.010, offset=(ped_x, 0.54, ped_z)),
                make_beveled_box(0.44, 0.08, 0.44, bevel=0.008, offset=(ped_x, 1.06, ped_z)),
            ],
        )
    )
    nodes.append(
        _node(
            "PRS1_control_screen",
            "glass_dark",
            make_beveled_box(0.28, 0.16, 0.04, bevel=0.004, offset=(ped_x, 0.86, ped_z + 0.18)),
        )
    )
    nodes.append(
        _node(
            "PRS1_control_e_stop",
            "indicator",
            [
                make_beveled_cylinder(0.055, 0.055, 20, 0.005, offset=(ped_x + 0.05, 1.13, ped_z + 0.03)),
                make_beveled_cylinder(0.032, 0.04, 16, 0.003, offset=(ped_x + 0.05, 1.17, ped_z + 0.03)),
            ],
        )
    )

    return _center_root_children(nodes, (3.40, 3.43, 1.95))


def build_cnv1() -> list[NodeDef]:
    """Build CNV1 belt conveyor (3.64 x 1.42 x 1.27 m, 26 parts)."""
    # Conveyor centered along X (drums reach +/-1.62; gearbox left to -1.82; belt length ~ 3.24)
    # Center deck around x = +0.10 before auto-centering so drive end + right drum = 3.64m
    cx = 0.08
    belt_w = 0.78  # Z width of belt surface
    deck_len = 3.04  # distance between end drum centers
    half_len = 0.5 * deck_len
    drum_r = 0.17
    belt_top_y = 0.96
    belt_center_y = belt_top_y - drum_r  # ~0.79

    nodes: list[NodeDef] = []

    # 1: Deck frame (side beams & end plates)
    nodes.append(
        _node(
            "CNV1_deck_frame",
            "body_steel",
            [
                make_beveled_box(deck_len, 0.18, 0.08, bevel=0.006, offset=(cx, belt_center_y, -0.45)),
                make_beveled_box(deck_len, 0.18, 0.08, bevel=0.006, offset=(cx, belt_center_y, +0.45)),
                make_beveled_box(deck_len - 0.12, 0.06, belt_w - 0.06, bevel=0.005, offset=(cx, belt_center_y + 0.07, 0.0)),
            ],
        )
    )

    # 2: Belt surface (moving belt node centered at own bbox center)
    nodes.append(
        _node(
            "CNV1_belt_surface",
            "dark_base",
            [
                make_beveled_box(deck_len, 0.04, belt_w, bevel=0.005, offset=(cx, belt_top_y - 0.02, 0.0)),
                make_beveled_cylinder(drum_r + 0.012, belt_w, 32, 0.004, axis="z", offset=(cx - half_len, belt_center_y, 0.0)),
                make_beveled_cylinder(drum_r + 0.012, belt_w, 32, 0.004, axis="z", offset=(cx + half_len, belt_center_y, 0.0)),
            ],
            translation=(cx, belt_center_y + 0.01, 0.0),
        )
    )

    # 3-5: Side rails, bright metal guide lips, rail brackets
    nodes.append(
        _node(
            "CNV1_side_rails",
            "body_steel",
            [
                make_beveled_box(deck_len + 0.12, 0.09, 0.032, bevel=0.004, offset=(cx, belt_top_y + 0.10, -0.44)),
                make_beveled_box(deck_len + 0.12, 0.09, 0.032, bevel=0.004, offset=(cx, belt_top_y + 0.10, +0.44)),
            ],
        )
    )
    nodes.append(
        _node(
            "CNV1_side_guide_lips",
            "bright_metal",
            [
                make_beveled_box(deck_len + 0.12, 0.025, 0.045, bevel=0.004, offset=(cx, belt_top_y + 0.155, -0.44)),
                make_beveled_box(deck_len + 0.12, 0.025, 0.045, bevel=0.004, offset=(cx, belt_top_y + 0.155, +0.44)),
            ],
        )
    )
    br_parts = []
    for bx in np.linspace(cx - half_len + 0.16, cx + half_len - 0.16, 13):
        for bz, sgn in ((-0.45, -1.0), (0.45, 1.0)):
            br_parts.append(make_beveled_box(0.045, 0.19, 0.032, bevel=0.004, offset=(float(bx), belt_top_y + 0.04, bz)))
    nodes.append(_node("CNV1_rail_brackets", "bright_metal", br_parts))

    # 6-7: End drums, drum axles
    nodes.append(
        _node(
            "CNV1_end_drums",
            "bright_metal",
            [
                make_beveled_cylinder(drum_r, belt_w + 0.04, 32, 0.006, axis="z", offset=(cx - half_len, belt_center_y, 0.0)),
                make_beveled_cylinder(drum_r, belt_w + 0.04, 32, 0.006, axis="z", offset=(cx + half_len, belt_center_y, 0.0)),
            ],
        )
    )
    nodes.append(
        _node(
            "CNV1_drum_axles",
            "bright_metal",
            [
                make_beveled_cylinder(0.036, 1.04, 24, 0.004, axis="z", offset=(cx - half_len, belt_center_y, 0.0)),
                make_beveled_cylinder(0.036, 1.04, 24, 0.004, axis="z", offset=(cx + half_len, belt_center_y, 0.0)),
            ],
        )
    )

    # 8-9: Row of idler rollers (rotating node!) & bearings
    roller_xs = np.linspace(cx - half_len + 0.22, cx + half_len - 0.22, 21)
    roller_parts = [
        make_beveled_cylinder(0.056, belt_w + 0.02, 24, 0.004, axis="z", offset=(float(rx), belt_center_y - 0.11, 0.0))
        for rx in roller_xs
    ]
    nodes.append(
        _node(
            "CNV1_idler_rollers",
            "dark_base",
            roller_parts,
            translation=(cx, belt_center_y - 0.11, 0.0),
        )
    )
    bearing_parts = []
    for rx in roller_xs:
        for bz in (-0.43, 0.43):
            bearing_parts.append(
                make_beveled_cylinder(0.032, 0.038, 18, 0.003, axis="z", offset=(float(rx), belt_center_y - 0.11, bz))
            )
    nodes.append(_node("CNV1_roller_bearings", "bright_metal", bearing_parts))

    # 10-13: 3 pairs support legs (6 legs), cross braces, foot pads, foot adjusters
    leg_xs = (cx - 1.18, cx, cx + 1.18)
    leg_parts = []
    brace_parts = []
    pad_parts = []
    adj_parts = []
    for lx in leg_xs:
        for lz in (-0.45, 0.45):
            leg_parts.append(make_beveled_box(0.09, 0.68, 0.09, bevel=0.005, offset=(lx, 0.44, lz)))
            pad_parts.append(make_beveled_box(0.15, 0.038, 0.15, bevel=0.004, offset=(lx, 0.019, lz)))
            adj_parts.append(make_beveled_cylinder(0.024, 0.08, 20, 0.003, offset=(lx, 0.07, lz)))
        brace_parts.append(make_beveled_box(0.07, 0.07, 0.90, bevel=0.004, offset=(lx, 0.34, 0.0)))
    for bx in (cx - 0.92, cx + 0.92):
        brace_parts.append(make_beveled_box(0.52, 0.06, 0.06, bevel=0.004, offset=(bx, 0.34, 0.45)))
        brace_parts.append(make_beveled_box(0.52, 0.06, 0.06, bevel=0.004, offset=(bx, 0.34, -0.45)))

    nodes.append(_node("CNV1_support_legs", "body_steel", leg_parts))
    nodes.append(_node("CNV1_cross_braces", "dark_base", brace_parts))
    nodes.append(_node("CNV1_levelling_foot_pads", "dark_base", pad_parts))
    nodes.append(_node("CNV1_foot_adjusters", "bright_metal", adj_parts))

    # 14-17, 24-26: Drive assembly at LEFT (-X) / rear (-Z) side
    drv_x = cx - half_len + 0.18
    nodes.append(
        _node(
            "CNV1_gearbox",
            "dark_base",
            make_beveled_box(0.24, 0.24, 0.20, bevel=0.008, offset=(drv_x, belt_center_y - 0.16, -0.50)),
        )
    )
    nodes.append(
        _node(
            "CNV1_drive_motor",
            "body_steel",
            make_beveled_cylinder(0.105, 0.34, 32, 0.008, axis="x", offset=(drv_x + 0.26, belt_center_y - 0.16, -0.52)),
        )
    )
    motor_fin_parts = [
        make_beveled_cylinder(0.122, 0.018, 28, 0.003, axis="x", offset=(drv_x + 0.15 + i * 0.045, belt_center_y - 0.16, -0.52))
        for i in range(6)
    ]
    nodes.append(_node("CNV1_motor_fins", "bright_metal", motor_fin_parts))
    nodes.append(
        _node(
            "CNV1_drive_guard",
            "dark_base",
            [
                make_beveled_box(0.46, 0.36, 0.16, bevel=0.008, offset=(cx - half_len - 0.06, belt_center_y - 0.08, -0.45)),
                make_beveled_cylinder(0.16, 0.16, 24, 0.006, axis="z", offset=(cx - half_len - 0.19, belt_center_y - 0.04, -0.45)),
            ],
        )
    )
    nodes.append(
        _node(
            "CNV1_drum_guard",
            "body_steel",
            [
                make_beveled_cylinder(0.20, belt_w + 0.10, 32, 0.006, axis="z", offset=(cx + half_len + 0.03, belt_center_y, 0.0)),
                make_beveled_box(0.14, 0.30, belt_w + 0.14, bevel=0.008, offset=(cx + half_len + 0.08, belt_center_y, 0.0)),
            ],
        )
    )
    nodes.append(
        _node(
            "CNV1_belt_scraper",
            "dark_base",
            make_beveled_box(0.08, 0.06, belt_w - 0.04, bevel=0.004, offset=(cx + half_len - 0.12, belt_center_y - 0.20, 0.0)),
        )
    )
    nodes.append(
        _node(
            "CNV1_drive_safety_stripe",
            "accent_amber",
            make_beveled_box(0.32, 0.045, 0.04, bevel=0.004, offset=(cx - half_len - 0.06, belt_center_y + 0.06, -0.54)),
        )
    )

    # 18-20: Control box + screen + red indicator on front-right leg (+X, +Z)
    cb_x, cb_y, cb_z = cx + 1.06, 0.56, 0.51
    nodes.append(
        _node(
            "CNV1_control_box",
            "dark_base",
            make_beveled_box(0.30, 0.26, 0.16, bevel=0.007, offset=(cb_x, cb_y, cb_z)),
        )
    )
    nodes.append(
        _node(
            "CNV1_control_box_screen",
            "glass_dark",
            make_beveled_box(0.18, 0.12, 0.02, bevel=0.003, offset=(cb_x + 0.02, cb_y + 0.03, cb_z + 0.085)),
        )
    )
    nodes.append(
        _node(
            "CNV1_control_indicator",
            "indicator",
            make_smooth_sphere(0.026, subdivisions=2, offset=(cb_x - 0.09, cb_y - 0.05, cb_z + 0.088)),
        )
    )

    # 21-23: Photoeye arm bracket, sensor head, indicator above front rail (reaches y = 1.42 m!)
    pe_x, pe_z = cx - 0.72, 0.44
    nodes.append(
        _node(
            "CNV1_photoeye_bracket",
            "dark_base",
            [
                make_beveled_box(0.045, 0.28, 0.045, bevel=0.004, offset=(pe_x, 1.24, pe_z)),
                make_beveled_box(0.20, 0.045, 0.045, bevel=0.004, offset=(pe_x + 0.08, 1.385, pe_z)),
            ],
        )
    )
    nodes.append(
        _node(
            "CNV1_photoeye_sensor",
            "dark_base",
            make_beveled_box(0.12, 0.10, 0.09, bevel=0.006, offset=(pe_x + 0.19, 1.37, pe_z)),
        )
    )
    nodes.append(
        _node(
            "CNV1_photoeye_indicator",
            "indicator",
            make_smooth_sphere(0.026, subdivisions=2, offset=(pe_x + 0.19, 1.37, pe_z + 0.052)),
        )
    )

    return _center_root_children(nodes, (3.64, 1.42, 1.27))


def build_chl1() -> list[NodeDef]:
    """Build CHL1 industrial chiller unit (2.43 x 2.16 x 1.59 m, 40 parts)."""
    # Cabinet shifted slightly right (+X) so left (-X) manifold pipes reach -1.215 and right cab/lugs reach +1.215!
    # Check Z depth: cabinet D=1.42 + door/handle front (+Z) + rear grille/flanges (-Z) = 1.59!
    cab_cx = 0.30
    cab_w, cab_d = 1.78, 1.42
    nodes: list[NodeDef] = []

    # 1-3: Base frame (y=0..0.24), drip tray, lifting lugs (y~0.28)
    nodes.append(
        _node(
            "CHL1_base_frame",
            "dark_base",
            make_beveled_box(cab_w + 0.04, 0.22, cab_d + 0.06, bevel=0.010, offset=(cab_cx, 0.11, 0.0)),
        )
    )
    nodes.append(
        _node(
            "CHL1_drip_tray",
            "bright_metal",
            make_beveled_box(cab_w + 0.02, 0.06, cab_d + 0.04, bevel=0.006, offset=(cab_cx, 0.25, 0.0)),
        )
    )
    lug_parts = []
    for lx in (cab_cx - cab_w / 2 - 0.01, cab_cx + cab_w / 2 + 0.01):
        for lz in (-0.52, 0.52):
            lug_parts.append(make_beveled_box(0.06, 0.06, 0.09, bevel=0.004, offset=(lx, 0.25, lz)))
    nodes.append(_node("CHL1_lifting_lugs", "bright_metal", lug_parts))

    # 4-5: Cabinet shell (y=0.28..1.98) & corner posts
    nodes.append(
        _node(
            "CHL1_cabinet_shell",
            "body_steel",
            [
                make_beveled_box(cab_w, 1.72, cab_d, bevel=0.012, offset=(cab_cx, 1.14, 0.0)),
                make_beveled_box(cab_w + 0.03, 0.08, cab_d + 0.03, bevel=0.008, offset=(cab_cx, 1.97, 0.0)),
            ],
        )
    )
    post_parts = []
    for px in (cab_cx - cab_w / 2 + 0.03, cab_cx + cab_w / 2 - 0.03):
        for pz in (-cab_d / 2 + 0.03, cab_d / 2 - 0.03):
            post_parts.append(make_beveled_box(0.09, 1.66, 0.09, bevel=0.006, offset=(px, 1.12, pz)))
    nodes.append(_node("CHL1_cabinet_corner_posts", "dark_base", post_parts))

    # 6-7: Condenser recess & condenser fins on right (+X)
    cond_x = cab_cx + cab_w / 2 + 0.002
    nodes.append(
        _node(
            "CHL1_condenser_recess",
            "dark_base",
            make_beveled_box(0.04, 1.24, 1.08, bevel=0.006, offset=(cond_x, 1.14, 0.0)),
        )
    )
    fin_parts = []
    for k in range(60):
        fz = -0.50 + k * (1.00 / 59.0)
        fin_parts.append(make_beveled_box(0.014, 1.18, 0.006, bevel=0.0015, offset=(cond_x + 0.016, 1.14, fz)))
    nodes.append(_node("CHL1_condenser_fins", "bright_metal", fin_parts))

    # 8-11: Front control door (+Z, right half), display, handle, 3 hinges
    door_x = cab_cx + 0.34
    door_z = cab_d / 2 + 0.025
    nodes.append(
        _node(
            "CHL1_control_door",
            "body_steel",
            make_beveled_box(0.76, 1.22, 0.05, bevel=0.006, offset=(door_x, 1.06, door_z)),
        )
    )
    nodes.append(
        _node(
            "CHL1_door_display",
            "glass_dark",
            make_beveled_box(0.32, 0.22, 0.025, bevel=0.003, offset=(door_x, 1.44, door_z + 0.022)),
        )
    )
    nodes.append(
        _node(
            "CHL1_door_handle",
            "bright_metal",
            [
                make_beveled_cylinder(0.015, 0.28, 16, 0.003, offset=(door_x - 0.30, 1.06, door_z + 0.045)),
                make_beveled_cylinder(0.014, 0.04, 12, 0.003, axis="z", offset=(door_x - 0.30, 1.18, door_z + 0.025)),
                make_beveled_cylinder(0.014, 0.04, 12, 0.003, axis="z", offset=(door_x - 0.30, 0.94, door_z + 0.025)),
            ],
        )
    )
    hinge_parts = [
        make_beveled_cylinder(0.022, 0.08, 14, 0.003, offset=(door_x + 0.38, hy, door_z + 0.015))
        for hy in (0.62, 1.06, 1.50)
    ]
    nodes.append(_node("CHL1_door_hinges", "bright_metal", hinge_parts))

    # 12-27: Twin roof fans (hubs spin about Y; blades 1-5 children of fan_1_hub; 6-10 of fan_2_hub)
    fan_y_hub = 2.09
    fan_y_ring = 2.05
    fan_xs = (cab_cx - 0.44, cab_cx + 0.44)
    blade_idx = 1

    for f_num, fx in enumerate(fan_xs, start=1):
        # Concentric guard rings + concentric motor ring
        nodes.append(
            _node(
                f"CHL1_fan_{f_num}_guard_ring",
                "bright_metal",
                [
                    make_beveled_ring(0.37, 0.014, 48, 16, offset=(fx, fan_y_ring, 0.0)),
                    make_beveled_ring(0.28, 0.012, 40, 14, offset=(fx, fan_y_ring, 0.0)),
                    make_beveled_ring(0.20, 0.011, 36, 12, offset=(fx, fan_y_ring, 0.0)),
                    make_beveled_ring(0.12, 0.010, 32, 12, offset=(fx, fan_y_ring, 0.0)),
                ],
            )
        )
        # 6 radial spokes per guard
        spoke_parts = []
        for s_k in range(6):
            ang = s_k * (math.pi / 3.0)
            spoke_parts.append(
                make_beveled_box(
                    0.74,
                    0.014,
                    0.016,
                    bevel=0.003,
                    offset=(fx, fan_y_ring + 0.01, 0.0),
                    rot_xyz=(0.0, ang, 0.0),
                )
            )
        nodes.append(_node(f"CHL1_fan_{f_num}_guard_spokes", "bright_metal", spoke_parts))

        # 5 pitched blades parented directly under fan_N_hub
        blade_children: list[NodeDef] = []
        for b_k in range(5):
            az = b_k * (2.0 * math.pi / 5.0)
            r_mid = 0.21
            # Local blade mesh centered at (0, 0, 0), pitched ~22 deg for industrial airfoil look
            blade_mesh = make_beveled_box(
                0.24,
                0.014,
                0.095,
                bevel=0.003,
                rot_xyz=(0.38, 0.0, 0.0),
            )
            blade_children.append(
                NodeDef(
                    name=f"CHL1_fan_blade_{blade_idx}",
                    material="dark_base",
                    parts=[blade_mesh],
                    translation=np.array(
                        [r_mid * math.cos(az), -0.055, -r_mid * math.sin(az)],
                        dtype=np.float64,
                    ),
                    rotation_xyzw=_quat_from_y_angle(az),
                )
            )
            blade_idx += 1

        # Fan hub at (fx, fan_y_hub, 0) reaches y = 2.16 m max!
        hub_mesh = make_beveled_cylinder(0.088, 0.14, 32, 0.008, offset=(0.0, 0.0, 0.0))
        nodes.append(
            NodeDef(
                name=f"CHL1_fan_{f_num}_hub",
                material="dark_base",
                parts=[hub_mesh],
                translation=np.array([fx, fan_y_hub, 0.0], dtype=np.float64),
                children=blade_children,
            )
        )

    # 28-30: Compressor housing, motor, mounts visible at rear recess (-Z) -> exact D=1.59
    comp_x, comp_z = cab_cx - 0.38, -cab_d / 2 + 0.10
    nodes.append(
        _node(
            "CHL1_compressor_housing",
            "dark_base",
            make_beveled_box(0.46, 0.86, 0.24, bevel=0.010, offset=(comp_x, 0.82, comp_z - 0.04)),
        )
    )
    nodes.append(
        _node(
            "CHL1_compressor_motor",
            "body_steel",
            make_beveled_cylinder(0.13, 0.56, 32, 0.008, offset=(comp_x, 0.82, comp_z - 0.055)),
        )
    )
    nodes.append(
        _node(
            "CHL1_compressor_mounts",
            "bright_metal",
            [
                make_beveled_box(0.08, 0.06, 0.08, bevel=0.004, offset=(comp_x - 0.16, 0.34, comp_z - 0.02)),
                make_beveled_box(0.08, 0.06, 0.08, bevel=0.004, offset=(comp_x + 0.16, 0.34, comp_z - 0.02)),
            ],
        )
    )

    # 31-35: Insulated pipes, flange couplings, service valves, valve handles, pipe stubs on LEFT (-X)
    pipe_wall_x = cab_cx - cab_w / 2
    pipe_top_pts = [
        (pipe_wall_x + 0.04, 1.30, 0.18),
        (pipe_wall_x - 0.18, 1.30, 0.18),
        (pipe_wall_x - 0.26, 1.56, 0.05),
        (pipe_wall_x - 0.50, 1.56, 0.05),
    ]
    pipe_bot_pts = [
        (pipe_wall_x + 0.04, 1.02, -0.18),
        (pipe_wall_x - 0.18, 1.02, -0.18),
        (pipe_wall_x - 0.26, 0.78, -0.05),
        (pipe_wall_x - 0.50, 0.78, -0.05),
    ]
    cross_pipe = make_smooth_tube(
        [(pipe_wall_x - 0.26, 1.56, 0.05), (pipe_wall_x - 0.26, 0.78, -0.05)],
        radius=0.055,
        radial_segments=24,
    )
    nodes.append(
        _node(
            "CHL1_pipe_insulation",
            "dark_base",
            [
                make_smooth_tube(pipe_top_pts, radius=0.068, radial_segments=28),
                make_smooth_tube(pipe_bot_pts, radius=0.068, radial_segments=28),
                cross_pipe,
            ],
        )
    )
    nodes.append(
        _node(
            "CHL1_pipe_flange_couplings",
            "bright_metal",
            [
                make_beveled_cylinder(0.115, 0.05, 32, 0.005, axis="x", offset=(pipe_wall_x - 0.02, 1.30, 0.18)),
                make_beveled_cylinder(0.115, 0.05, 32, 0.005, axis="x", offset=(pipe_wall_x - 0.02, 1.02, -0.18)),
                make_beveled_cylinder(0.105, 0.045, 32, 0.005, axis="x", offset=(pipe_wall_x - 0.42, 1.56, 0.05)),
                make_beveled_cylinder(0.105, 0.045, 32, 0.005, axis="x", offset=(pipe_wall_x - 0.42, 0.78, -0.05)),
            ],
        )
    )
    nodes.append(
        _node(
            "CHL1_service_valves",
            "dark_base",
            [
                make_beveled_cylinder(0.085, 0.12, 28, 0.005, axis="x", offset=(pipe_wall_x - 0.34, 1.56, 0.05)),
                make_beveled_cylinder(0.085, 0.12, 28, 0.005, axis="x", offset=(pipe_wall_x - 0.34, 0.78, -0.05)),
                make_beveled_cylinder(0.028, 0.14, 20, 0.003, axis="y", offset=(pipe_wall_x - 0.34, 1.66, 0.05)),
                make_beveled_cylinder(0.028, 0.14, 20, 0.003, axis="y", offset=(pipe_wall_x - 0.34, 0.88, -0.05)),
            ],
        )
    )
    nodes.append(
        _node(
            "CHL1_valve_handles",
            "bright_metal",
            [
                make_beveled_box(0.24, 0.024, 0.032, bevel=0.003, offset=(pipe_wall_x - 0.34, 1.74, 0.05)),
                make_beveled_box(0.24, 0.024, 0.032, bevel=0.003, offset=(pipe_wall_x - 0.34, 0.96, -0.05)),
            ],
        )
    )
    nodes.append(
        _node(
            "CHL1_pipe_stubs",
            "bright_metal",
            [
                make_beveled_cylinder(0.056, 0.14, 28, 0.005, axis="x", offset=(pipe_wall_x - 0.54, 1.56, 0.05)),
                make_beveled_cylinder(0.056, 0.14, 28, 0.005, axis="x", offset=(pipe_wall_x - 0.54, 0.78, -0.05)),
            ],
        )
    )

    # 36-40: Front-left service panel, display, red indicator, rear grille, amber safety stripe
    sp_x = cab_cx - 0.44
    sp_z = cab_d / 2 + 0.015
    nodes.append(
        _node(
            "CHL1_service_panel",
            "dark_base",
            make_beveled_box(0.32, 0.48, 0.04, bevel=0.005, offset=(sp_x, 1.06, sp_z)),
        )
    )
    nodes.append(
        _node(
            "CHL1_service_panel_display",
            "glass_dark",
            make_beveled_box(0.20, 0.14, 0.02, bevel=0.003, offset=(sp_x, 1.18, sp_z + 0.018)),
        )
    )
    nodes.append(
        _node(
            "CHL1_service_indicator",
            "indicator",
            make_smooth_sphere(0.028, subdivisions=2, offset=(sp_x, 0.99, sp_z + 0.026)),
        )
    )
    nodes.append(
        _node(
            "CHL1_service_safety_stripe",
            "accent_amber",
            make_beveled_box(0.24, 0.032, 0.025, bevel=0.004, offset=(sp_x, 0.86, sp_z + 0.015)),
        )
    )
    nodes.append(
        _node(
            "CHL1_rear_grille",
            "body_steel",
            [
                make_beveled_box(0.62, 0.42, 0.04, bevel=0.005, offset=(cab_cx + 0.36, 1.24, -cab_d / 2 - 0.01)),
            ]
            + [
                make_beveled_box(0.52, 0.022, 0.02, bevel=0.003, offset=(cab_cx + 0.36, 1.08 + i * 0.052, -cab_d / 2 - 0.025))
                for i in range(7)
            ],
        )
    )

    return _center_root_children(nodes, (2.43, 2.16, 1.59))


# ---------------------------------------------------------------------------
# glTF 2.0 Binary (.glb) Packer
# ---------------------------------------------------------------------------


def _pack_nodes_to_glb(root_name: str, top_children: list[NodeDef], out_path: Path) -> None:
    """Serialize NodeDef hierarchy into a strict, zero-extension GLB 2.0 file."""
    bin_chunks: list[bytes] = []
    bin_offset = 0
    buffer_views: list[dict[str, object]] = []
    accessors: list[dict[str, object]] = []
    meshes: list[dict[str, object]] = []
    nodes: list[dict[str, object]] = [{"name": root_name, "children": []}]

    def append_bytes(raw: bytes, target: int) -> int:
        nonlocal bin_offset
        pad = (4 - (bin_offset % 4)) % 4
        if pad:
            bin_chunks.append(b"\x00" * pad)
            bin_offset += pad
        bv_idx = len(buffer_views)
        buffer_views.append(
            {
                "buffer": 0,
                "byteOffset": bin_offset,
                "byteLength": len(raw),
                "target": target,
            }
        )
        bin_chunks.append(raw)
        bin_offset += len(raw)
        return bv_idx

    def add_node(nd: NodeDef) -> int:
        nonlocal bin_offset
        merged = merge_parts(nd.parts)
        pos = np.ascontiguousarray(merged.positions, dtype=np.float32)
        nrm = np.ascontiguousarray(merged.normals, dtype=np.float32)
        # Re-normalize strictly
        nlen = np.linalg.norm(nrm, axis=1, keepdims=True)
        nrm = np.where(nlen > 1e-12, nrm / np.maximum(nlen, 1e-12), np.array([0.0, 1.0, 0.0], dtype=np.float32))
        nrm = np.ascontiguousarray(nrm, dtype=np.float32)

        vcount = len(pos)
        flat_idx = merged.indices.reshape(-1)
        use_u16 = vcount <= 65535
        idx_arr = np.ascontiguousarray(flat_idx.astype(np.uint16 if use_u16 else np.uint32))

        bv_pos = append_bytes(pos.tobytes(), 34962)  # ARRAY_BUFFER
        bv_nrm = append_bytes(nrm.tobytes(), 34962)
        bv_idx = append_bytes(idx_arr.tobytes(), 34963)  # ELEMENT_ARRAY_BUFFER

        pmin = [float(v) for v in pos.min(axis=0)]
        pmax = [float(v) for v in pos.max(axis=0)]

        acc_pos = len(accessors)
        accessors.append(
            {
                "bufferView": bv_pos,
                "componentType": 5126,  # FLOAT
                "count": vcount,
                "type": "VEC3",
                "min": pmin,
                "max": pmax,
            }
        )
        acc_nrm = len(accessors)
        accessors.append(
            {
                "bufferView": bv_nrm,
                "componentType": 5126,
                "count": vcount,
                "type": "VEC3",
            }
        )
        acc_idx = len(accessors)
        accessors.append(
            {
                "bufferView": bv_idx,
                "componentType": 5123 if use_u16 else 5125,  # UNSIGNED_SHORT / UNSIGNED_INT
                "count": int(len(idx_arr)),
                "type": "SCALAR",
            }
        )

        mesh_idx = len(meshes)
        meshes.append(
            {
                "name": nd.name,
                "primitives": [
                    {
                        "attributes": {"POSITION": acc_pos, "NORMAL": acc_nrm},
                        "indices": acc_idx,
                        "material": MATERIAL_INDEX[nd.material],
                        "mode": 4,
                    }
                ],
            }
        )

        node_obj: dict[str, object] = {
            "name": nd.name,
            "mesh": mesh_idx,
            "translation": [round(float(x), 7) for x in nd.translation],
        }
        if nd.rotation_xyzw is not None:
            node_obj["rotation"] = list(nd.rotation_xyzw)

        node_idx = len(nodes)
        nodes.append(node_obj)
        if nd.children:
            child_indices = [add_node(ch) for ch in nd.children]
            node_obj["children"] = child_indices
        return node_idx

    root_children = [add_node(ch) for ch in top_children]
    nodes[0]["children"] = root_children

    bin_pad = (4 - (bin_offset % 4)) % 4
    if bin_pad:
        bin_chunks.append(b"\x00" * bin_pad)
        bin_offset += bin_pad
    bin_bytes = b"".join(bin_chunks)

    materials_gltf = [
        {
            "name": m["name"],
            "pbrMetallicRoughness": {
                "baseColorFactor": _srgb_hex_to_linear_rgba(str(m["hex"])),
                "metallicFactor": float(m["metallic"]),  # type: ignore[arg-type]
                "roughnessFactor": float(m["roughness"]),  # type: ignore[arg-type]
            },
        }
        for m in MATERIALS_SPEC
    ]

    gltf_doc: dict[str, object] = {
        "asset": {"version": "2.0", "generator": "TwinPilot generate_models.py"},
        "scene": 0,
        "scenes": [{"name": f"{root_name}_scene", "nodes": [0]}],
        "nodes": nodes,
        "meshes": meshes,
        "materials": materials_gltf,
        "buffers": [{"byteLength": len(bin_bytes)}],
        "bufferViews": buffer_views,
        "accessors": accessors,
    }

    json_bytes = json.dumps(gltf_doc, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    json_pad = (4 - (len(json_bytes) % 4)) % 4
    if json_pad:
        json_bytes += b" " * json_pad

    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_bytes)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("wb") as fh:
        fh.write(struct.pack("<III", 0x46546C67, 2, total_len))
        fh.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
        fh.write(json_bytes)
        fh.write(struct.pack("<II", len(bin_bytes), 0x004E4942))
        fh.write(bin_bytes)


def generate_all(output_dir: Path = BUILD_MODELS_DIR) -> list[Path]:
    """Generate CNC1, PRS1, CNV1, and CHL1 GLB files into output_dir."""
    builders = (
        ("CNC1", "cnc1.glb", "CNC1_root", build_cnc1),
        ("PRS1", "prs1.glb", "PRS1_root", build_prs1),
        ("CNV1", "cnv1.glb", "CNV1_root", build_cnv1),
        ("CHL1", "chl1.glb", "CHL1_root", build_chl1),
    )
    out_paths: list[Path] = []
    for asset_id, filename, root_name, fn in builders:
        children = fn()
        dest = output_dir / filename
        _pack_nodes_to_glb(root_name, children, dest)
        out_paths.append(dest)
        print(f"Generated {asset_id}: {dest} ({dest.stat().st_size:,} bytes)")
    return out_paths


def main() -> int:
    """Generate all GLBs to build/models/, validate, and copy only if PASS."""
    generate_all(BUILD_MODELS_DIR)
    # Defer import so generate_models.py works standalone or before validate_models
    from validate_models import validate_directory

    all_passed, _ = validate_directory(
        BUILD_MODELS_DIR,
        SPEC_PATH,
        report_out=BUILD_MODELS_DIR / "model_report.json",
    )
    if not all_passed:
        print("Validation FAILED; NOT copying files to frontend/public/models/.")
        return 1

    PUBLIC_MODELS_DIR.mkdir(parents=True, exist_ok=True)
    for item in BUILD_MODELS_DIR.glob("*.glb"):
        shutil.copy2(item, PUBLIC_MODELS_DIR / item.name)
    report_src = BUILD_MODELS_DIR / "model_report.json"
    if report_src.exists():
        shutil.copy2(report_src, PUBLIC_MODELS_DIR / "model_report.json")
    print(f"Copied validated models and report to {PUBLIC_MODELS_DIR}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
