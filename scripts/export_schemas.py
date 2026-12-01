"""Export all Pydantic v2 schemas from backend.schemas to frontend/src/schemas.json."""

from __future__ import annotations

import inspect
import json
from enum import Enum
from pathlib import Path
import sys

from pydantic import BaseModel

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend import schemas  # noqa: E402


def collect_schema_bundle() -> dict[str, object]:
    """Collect JSON schemas for all Pydantic models and enums in backend.schemas."""
    models: dict[str, dict[str, object]] = {}
    enums: dict[str, list[str]] = {}

    for name, obj in inspect.getmembers(schemas, inspect.isclass):
        if obj.__module__ != schemas.__name__:
            continue
        if issubclass(obj, Enum):
            enums[name] = [str(member.value) for member in obj]
        elif issubclass(obj, BaseModel) and obj is not BaseModel:
            models[name] = obj.model_json_schema()

    return {
        "title": "TwinPilotSchemas",
        "models": models,
        "enums": enums,
    }


def export_schemas(output_path: Path | None = None) -> Path:
    """Write the JSON schema bundle to frontend/src/schemas.json and return its path."""
    target = output_path or (PROJECT_ROOT / "frontend" / "src" / "schemas.json")
    target.parent.mkdir(parents=True, exist_ok=True)
    bundle = collect_schema_bundle()
    target.write_text(json.dumps(bundle, indent=2) + "\n", encoding="utf-8")
    return target


def main() -> None:
    """CLI entrypoint for exporting schemas."""
    written_path = export_schemas()
    print(f"Exported schemas to {written_path}")


if __name__ == "__main__":
    main()
