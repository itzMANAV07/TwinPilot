# Changelog

## [Step 8] - 2026-12-02

### Added (Approved Frozen Contract Amendment)
- Added additive schema models `OptimizeRequest` and `OptimizeResponse` to `backend/schemas.py` and re-exported `frontend/src/schemas.json`.
- Added `POST /optimize` endpoint to `backend/api/app.py` returning three SimPy-verified finalists (`opt_max_on_time`, `opt_min_cost`, `opt_ideal`), `path_used`, `warnings`, `trust_result`, and `surrogate_rel_err`, with `"optimize"` ledger logging and `/approve` support for verified finalists.
- Added `pyarrow==26.0.1` pinned dependency to `requirements.txt` for Parquet dataset persistence (`data/surrogate_train.parquet`).

## [Step 10] - 2026-12-02

### Added (Approved Frozen Contract Amendment)
- Added additive optional fields `sections: dict[str, Any]` and `limitations: list[str]` to `ValidationResults` in `backend/schemas.py` and re-exported `frontend/src/schemas.json`.
- Updated `GET /validation/results` in `backend/api/app.py` to serve persisted measured sections from `data/validation_results.json` via `load_validation_results()` (falling back to dynamic `compute_validation_results()` if absent).
