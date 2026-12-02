"""Tamper-evident (not tamper-proof) SQLite WAL hash-chained audit ledger.

Every write passes sequentially through a single asyncio.Queue writer coroutine so
concurrent API requests never contend for SQLite write locks. Each row stores:
- entry_id (INTEGER PRIMARY KEY AUTOINCREMENT)
- timestamp (UTC ISO-8601 string)
- event_type (compile | run | shock | recalibrate | rollback | approve | ...)
- payload_json (canonical JSON string)
- prev_hash (previous entry's hash or 64-zero genesis hash)
- hash = SHA-256(payload_json + prev_hash)

Security model note: within the application threat model this hash chain is
tamper-evident (unauthorized edits to SQLite rows break chain verification),
NOT tamper-proof against an attacker with full host/OS and filesystem control.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import sqlite3
from typing import Any

from pydantic import BaseModel

from backend.config import (
    LEDGER_DB_PATH,
    LEDGER_GENESIS_HASH,
    SQLITE_BUSY_TIMEOUT_MS,
)

TAMPER_EVIDENT_NOTE: str = (
    "Tamper-evident SHA-256 hash chain within the application threat model "
    "(not tamper-proof)."
)


def utc_now_iso() -> str:
    """Return a clean UTC ISO-8601 timestamp string."""
    return datetime.now(timezone.utc).isoformat()


def canonical_payload_json(payload: Any) -> str:
    """Serialize any JSON/Pydantic payload deterministically for hashing and storage."""
    if isinstance(payload, BaseModel):
        serializable: Any = payload.model_dump(mode="json")
    else:
        serializable = payload
    return json.dumps(
        serializable,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
        default=str,
    )


def compute_entry_hash(payload_json: str, prev_hash: str) -> str:
    """Compute SHA-256(payload_json + prev_hash) hex digest."""
    raw = f"{payload_json}{prev_hash}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


@dataclass(frozen=True)
class LedgerRecord:
    """Immutable view of one hash-chained ledger row."""

    entry_id: int
    timestamp: str
    event_type: str
    payload_json: str
    payload: dict[str, Any] | list[Any] | Any
    prev_hash: str
    hash: str

    def to_api_dict(self) -> dict[str, Any]:
        """Convert to JSON-serializable API dictionary."""
        return {
            "entry_id": self.entry_id,
            "timestamp": self.timestamp,
            "event_type": self.event_type,
            "payload": self.payload,
            "prev_hash": self.prev_hash,
            "hash": self.hash,
        }


@dataclass(frozen=True)
class LedgerVerifyResult:
    """Result of recomputing and validating the entire SHA-256 ledger chain."""

    verified: bool
    valid: bool
    checked_entries: int
    total_entries: int
    first_broken_entry_id: int | None
    reason: str
    head_hash: str
    security_note: str = TAMPER_EVIDENT_NOTE

    def to_api_dict(self) -> dict[str, Any]:
        """Convert to JSON-serializable API dictionary."""
        return {
            "verified": self.verified,
            "valid": self.valid,
            "checked_entries": self.checked_entries,
            "total_entries": self.total_entries,
            "first_broken_entry_id": self.first_broken_entry_id,
            "reason": self.reason,
            "head_hash": self.head_hash,
            "security_note": self.security_note,
        }


@dataclass
class _WriteJob:
    """Internal queue item processed exclusively by the single-writer coroutine."""

    event_type: str
    payload_json: str
    timestamp: str
    future: asyncio.Future[LedgerRecord]


class LedgerStore:
    """Async WAL SQLite ledger store enforcing single-writer serialization via queue."""

    def __init__(self, db_path: str | Path = LEDGER_DB_PATH) -> None:
        self._db_path = Path(db_path)
        self._writer_conn: sqlite3.Connection | None = None
        self._queue: asyncio.Queue[_WriteJob | None] | None = None
        self._writer_task: asyncio.Task[None] | None = None
        self._started = False
        self._journal_mode = ""
        self._recreated_count = 0

    @property
    def db_path(self) -> Path:
        """Return configured SQLite database file path."""
        return self._db_path

    @property
    def journal_mode(self) -> str:
        """Return active SQLite journal_mode (expected 'wal' after start)."""
        return self._journal_mode

    @property
    def recreated_count(self) -> int:
        """Return number of times missing/reset ledger storage was recreated."""
        return self._recreated_count

    def _connect(self, *, query_only: bool = False) -> sqlite3.Connection:
        """Open a SQLite connection with busy timeout configured."""
        conn = sqlite3.connect(
            str(self._db_path),
            timeout=SQLITE_BUSY_TIMEOUT_MS / 1000.0,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        conn.execute(f"PRAGMA busy_timeout={int(SQLITE_BUSY_TIMEOUT_MS)};")
        if query_only:
            conn.execute("PRAGMA query_only=ON;")
        return conn

    def _init_writer_connection(self) -> None:
        """Open/reopen the writer SQLite WAL connection and ensure schema exists."""
        if self._writer_conn is not None:
            try:
                self._writer_conn.close()
            except sqlite3.Error:
                pass
            self._writer_conn = None
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = self._connect(query_only=False)
        mode_row = conn.execute("PRAGMA journal_mode=WAL;").fetchone()
        self._journal_mode = str(mode_row[0]).lower() if mode_row is not None else ""
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS ledger_entries (
                entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL,
                event_type TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                prev_hash TEXT NOT NULL,
                hash TEXT NOT NULL
            )
            """
        )
        conn.commit()
        self._writer_conn = conn

    async def start(self) -> None:
        """Initialize SQLite WAL database schema and start the single-writer task."""
        if self._started:
            return
        self._init_writer_connection()
        self._queue = asyncio.Queue()
        self._started = True
        self._writer_task = asyncio.create_task(self._writer_loop())

    async def stop(self) -> None:
        """Flush all pending ledger writes and close the single-writer connection."""
        if not self._started:
            return
        if self._queue is not None and self._writer_task is not None:
            await self._queue.put(None)
            await self._writer_task
        self._writer_task = None
        self._queue = None
        if self._writer_conn is not None:
            self._writer_conn.close()
            self._writer_conn = None
        self._started = False

    def _insert_sync(self, job: _WriteJob) -> LedgerRecord:
        """Execute one chained insert synchronously on the exclusive writer connection."""
        if self._writer_conn is None or not self._db_path.exists():
            self._init_writer_connection()
            self._recreated_count += 1
        assert self._writer_conn is not None
        try:
            tail = self._writer_conn.execute(
                "SELECT hash FROM ledger_entries ORDER BY entry_id DESC LIMIT 1"
            ).fetchone()
        except sqlite3.OperationalError as exc:
            if "no such table" in str(exc).lower() or "attempt to write" in str(exc).lower():
                self._init_writer_connection()
                self._recreated_count += 1
                assert self._writer_conn is not None
                tail = self._writer_conn.execute(
                    "SELECT hash FROM ledger_entries ORDER BY entry_id DESC LIMIT 1"
                ).fetchone()
            else:
                raise
        prev_hash = str(tail["hash"]) if tail is not None else LEDGER_GENESIS_HASH
        entry_hash = compute_entry_hash(job.payload_json, prev_hash)
        cursor = self._writer_conn.execute(
            """
            INSERT INTO ledger_entries (timestamp, event_type, payload_json, prev_hash, hash)
            VALUES (?, ?, ?, ?, ?)
            """,
            (job.timestamp, job.event_type, job.payload_json, prev_hash, entry_hash),
        )
        self._writer_conn.commit()
        entry_id = int(cursor.lastrowid)
        return LedgerRecord(
            entry_id=entry_id,
            timestamp=job.timestamp,
            event_type=job.event_type,
            payload_json=job.payload_json,
            payload=json.loads(job.payload_json),
            prev_hash=prev_hash,
            hash=entry_hash,
        )

    async def _writer_loop(self) -> None:
        """Single-writer consumer draining write requests sequentially."""
        assert self._queue is not None
        while True:
            job = await self._queue.get()
            if job is None:
                self._queue.task_done()
                break
            try:
                record = self._insert_sync(job)
                if not job.future.done():
                    job.future.set_result(record)
            except Exception as exc:  # pragma: no cover - defensive guard
                if not job.future.done():
                    job.future.set_exception(exc)
            finally:
                self._queue.task_done()

    async def log_event(
        self,
        event_type: str,
        payload: Any,
        *,
        timestamp: str | None = None,
    ) -> LedgerRecord:
        """Queue one ledger write on the single writer and await its persisted record."""
        if not self._started or self._queue is None:
            await self.start()
        assert self._queue is not None
        loop = asyncio.get_running_loop()
        future: asyncio.Future[LedgerRecord] = loop.create_future()
        job = _WriteJob(
            event_type=event_type,
            payload_json=canonical_payload_json(payload),
            timestamp=timestamp or utc_now_iso(),
            future=future,
        )
        await self._queue.put(job)
        return await future

    def list_entries(
        self, *, event_type: str | None = None, limit: int | None = None
    ) -> list[LedgerRecord]:
        """Read ledger entries ordered oldest-to-newest using a WAL read connection."""
        if not self._db_path.exists():
            return []
        conn = self._connect(query_only=True)
        try:
            query = (
                "SELECT entry_id, timestamp, event_type, payload_json, prev_hash, hash "
                "FROM ledger_entries"
            )
            params: list[Any] = []
            if event_type:
                query += " WHERE event_type = ?"
                params.append(event_type)
            query += " ORDER BY entry_id ASC"
            if limit is not None and limit > 0:
                base = (
                    "SELECT entry_id, timestamp, event_type, payload_json, prev_hash, hash "
                    "FROM ledger_entries"
                )
                if event_type:
                    base += " WHERE event_type = ?"
                query = (
                    f"SELECT entry_id, timestamp, event_type, payload_json, prev_hash, hash "
                    f"FROM ({base} ORDER BY entry_id DESC LIMIT ?) ORDER BY entry_id ASC"
                )
                params.append(int(limit))
            rows = conn.execute(query, params).fetchall()
        finally:
            conn.close()

        records: list[LedgerRecord] = []
        for row in rows:
            raw_json = str(row["payload_json"])
            try:
                parsed = json.loads(raw_json)
            except json.JSONDecodeError:
                parsed = {"raw_payload_json": raw_json}
            records.append(
                LedgerRecord(
                    entry_id=int(row["entry_id"]),
                    timestamp=str(row["timestamp"]),
                    event_type=str(row["event_type"]),
                    payload_json=raw_json,
                    payload=parsed,
                    prev_hash=str(row["prev_hash"]),
                    hash=str(row["hash"]),
                )
            )
        return records

    def verify_chain(self) -> LedgerVerifyResult:
        """Recompute the full SHA-256 chain from genesis and report any broken entry."""
        if not self._db_path.exists():
            return LedgerVerifyResult(
                verified=True,
                valid=True,
                checked_entries=0,
                total_entries=0,
                first_broken_entry_id=None,
                reason="Ledger database has no entries yet; empty chain is valid.",
                head_hash=LEDGER_GENESIS_HASH,
            )

        conn = self._connect(query_only=True)
        try:
            rows = conn.execute(
                "SELECT entry_id, timestamp, event_type, payload_json, prev_hash, hash "
                "FROM ledger_entries ORDER BY entry_id ASC"
            ).fetchall()
        except sqlite3.Error as exc:
            return LedgerVerifyResult(
                verified=False,
                valid=False,
                checked_entries=0,
                total_entries=0,
                first_broken_entry_id=1,
                reason=f"Ledger SQLite integrity/schema read failed: {exc}",
                head_hash=LEDGER_GENESIS_HASH,
            )
        finally:
            conn.close()

        total = len(rows)
        expected_prev = LEDGER_GENESIS_HASH
        checked = 0
        for row in rows:
            entry_id = int(row["entry_id"])
            payload_json = str(row["payload_json"])
            prev_hash = str(row["prev_hash"])
            stored_hash = str(row["hash"])
            checked += 1

            if prev_hash != expected_prev:
                return LedgerVerifyResult(
                    verified=False,
                    valid=False,
                    checked_entries=checked,
                    total_entries=total,
                    first_broken_entry_id=entry_id,
                    reason=(
                        f"Chain link broken at entry_id={entry_id}: "
                        f"prev_hash mismatch against prior entry."
                    ),
                    head_hash=stored_hash,
                )

            expected_hash = compute_entry_hash(payload_json, prev_hash)
            if stored_hash != expected_hash:
                return LedgerVerifyResult(
                    verified=False,
                    valid=False,
                    checked_entries=checked,
                    total_entries=total,
                    first_broken_entry_id=entry_id,
                    reason=(
                        f"Hash mismatch at entry_id={entry_id}: "
                        f"stored hash does not match SHA-256(payload_json + prev_hash)."
                    ),
                    head_hash=stored_hash,
                )

            expected_prev = stored_hash

        return LedgerVerifyResult(
            verified=True,
            valid=True,
            checked_entries=checked,
            total_entries=total,
            first_broken_entry_id=None,
            reason=f"All {total} ledger entries verified cleanly against SHA-256 chain.",
            head_hash=expected_prev,
        )
