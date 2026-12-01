# TwinPilot

Decision-first digital twin cockpit for a synthetic manufacturing cell (`CNC1 -> PRS1 -> CNV1`, cooled by `CHL1`).

## Project Structure

- `SPEC.md`: Master specification and rules (v3 + v4 patches).
- `backend/`: Configuration, Pydantic v2 schemas, twin/simulator, trust, planner, ML, LLM, and FastAPI layers.
- `tests/`: Automated `verification` and `calibration` test suites.
- `scripts/`: Schema export, validation, and benchmark utilities.
- `frontend/`: React + Vite cockpit (`frontend/src/schemas.json` generated from `backend/schemas.py`).
- `data/`: Golden scenarios and cached offline responses.

## Setup

1. Create and activate a Python virtual environment (target Python 3.11):
   ```powershell
   python -m venv .venv
   .\.venv\Scripts\Activate.ps1
   pip install -r requirements.txt
   ```
2. Copy `.env.example` to `.env` and fill in your local provider settings (never commit `.env`):
   ```powershell
   Copy-Item .env.example .env
   ```

## Export Schemas

```powershell
python scripts/export_schemas.py
```

This writes `frontend/src/schemas.json` from `backend/schemas.py`.

## Running Tests

Run the full test suite:
```powershell
pytest
```

Run only analytical/structural verification tests:
```powershell
pytest -m verification
```

Run only calibration constraint tests:
```powershell
pytest -m calibration
```
