"""Manual live-LLM provider verification script (skipped cleanly when no API key is set)."""

from __future__ import annotations

from pathlib import Path
import sys

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from backend.llm.compiler import compile_scenario  # noqa: E402
from backend.llm.providers import get_llm_provider, load_dotenv_map  # noqa: E402


def main() -> int:
    env = load_dotenv_map()
    provider_name = env.get("LLM_PROVIDER", "MOCK").strip().upper()
    if provider_name == "MOCK":
        print("SKIPPED: LLM_PROVIDER=MOCK (set LLM_PROVIDER and API key in .env for manual live test).")
        return 0

    try:
        provider = get_llm_provider()
    except ValueError as exc:
        print(f"SKIPPED: live provider credentials not configured ({exc}).")
        return 0

    res = compile_scenario(
        "Delay press maintenance 12 hours and run 10% faster",
        provider=provider,
    )
    print(f"Live provider ({provider_name}) compile_path={res.compile_path}, valid={res.valid}, scenario={res.scenario}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
