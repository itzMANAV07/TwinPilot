"""Guard ensuring legacy asset names do not appear anywhere in the repository."""

from __future__ import annotations

from pathlib import Path

import pytest

FORBIDDEN_ASSET_NAMES: tuple[str, ...] = ("Motor-2", "Motor2")
EXCLUDED_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        ".venv",
        "venv",
        "__pycache__",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        "node_modules",
    }
)


@pytest.mark.verification
def test_no_forbidden_legacy_asset_names() -> None:
    """Fail if legacy motor names appear anywhere in the repo (excluding this test file)."""
    repo_root = Path(__file__).resolve().parent.parent
    this_file = Path(__file__).resolve()
    hits: list[str] = []

    for path in repo_root.rglob("*"):
        if path.is_dir():
            continue
        if any(part in EXCLUDED_DIRS for part in path.parts):
            continue
        if path.resolve() == this_file:
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue

        for token in FORBIDDEN_ASSET_NAMES:
            if token in text:
                hits.append(f"{path.relative_to(repo_root)} contains {token!r}")

    assert not hits, f"Forbidden asset names found: {hits}"
