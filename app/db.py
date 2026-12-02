"""Run history. Postgres when DATABASE_URL is set (hosted), SQLite otherwise."""
import json
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class Store:
    def __init__(self, url: str | None = None, path: Path | None = None):
        self.url = url if url is not None else os.getenv("DATABASE_URL", "")
        self.postgres = self.url.startswith(("postgres://", "postgresql://"))
        self.path = path or Path(os.getenv("TIEOUT_DB", ROOT / "data" / "tieout.db"))
        if not self.postgres:
            self.path.parent.mkdir(parents=True, exist_ok=True)
        blob = "BYTEA" if self.postgres else "BLOB"
        self._execute(f"""CREATE TABLE IF NOT EXISTS runs (
            id TEXT PRIMARY KEY, created_at TEXT NOT NULL, file_hash TEXT NOT NULL,
            state TEXT NOT NULL, record TEXT NOT NULL, pdf {blob})""")

    @contextmanager
    def _connect(self):
        if self.postgres:
            import psycopg
            connection = psycopg.connect(self.url)
        else:
            connection = sqlite3.connect(self.path, timeout=15)
        try:
            yield connection
            connection.commit()
        finally:
            connection.close()

    def _execute(self, sql, params=(), fetch=False):
        if self.postgres:
            sql = sql.replace("?", "%s")
        with self._connect() as connection:
            cursor = connection.cursor()
            cursor.execute(sql, params)
            return cursor.fetchall() if fetch else None

    def insert(self, run_id, created_at, file_hash, record, pdf: bytes):
        self._execute("INSERT INTO runs (id, created_at, file_hash, state, record, pdf) VALUES (?,?,?,?,?,?)",
                      (run_id, created_at, file_hash, "running", json.dumps(record), pdf))

    def save(self, run_id, record, state="running"):
        self._execute("UPDATE runs SET record = ?, state = ? WHERE id = ?", (json.dumps(record), state, run_id))

    @staticmethod
    def _row(row):
        run_id, created_at, file_hash, state, record = row
        return {**json.loads(record), "id": run_id, "created_at": created_at, "file_hash": file_hash, "state": state}

    def get(self, run_id):
        rows = self._execute("SELECT id, created_at, file_hash, state, record FROM runs WHERE id = ?",
                             (run_id,), fetch=True)
        return self._row(rows[0]) if rows else None

    def all(self):
        rows = self._execute("SELECT id, created_at, file_hash, state, record FROM runs ORDER BY created_at DESC",
                             fetch=True)
        return [self._row(r) for r in rows]

    def file(self, run_id):
        rows = self._execute("SELECT pdf FROM runs WHERE id = ?", (run_id,), fetch=True)
        return bytes(rows[0][0]) if rows and rows[0][0] is not None else None

    def reset(self):
        self._execute("DELETE FROM runs")

    def prior_runs(self, exclude_id=None):
        """Earlier invoices that still count: paid-for or still pending."""
        out = []
        for run in reversed(self.all()):
            extraction = run.get("extraction") or {}
            if run["id"] == exclude_id or run["state"] != "done":
                continue
            if run.get("final_status") not in ("APPROVED", "REVIEW", "HOLD"):
                continue
            if not (run.get("vendor_id") or extraction.get("invoice_number")):
                continue  # never got read: re-uploading it must be allowed
            out.append({
                "id": run["id"], "file_hash": run["file_hash"], "final_status": run["final_status"],
                "vendor_id": run.get("vendor_id"), "invoice_number": extraction.get("invoice_number"),
                "total": extraction.get("total"), "invoice_date": extraction.get("invoice_date"),
                "po_number": run.get("po_number"), "net": run.get("net"), "lines": run.get("lines") or [],
            })
        return out
