"""TieOut web service: upload an invoice, watch it run, see every past run."""
import hashlib
import io
import json
import logging
import os
import secrets
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import pypdfium2
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, Response, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .db import ROOT, Store
from .pipeline.checks import billed_to_date
from .pipeline.common import D, money, po_by_number, po_total, reference
from .pipeline.runner import new_record, run_pipeline

load_dotenv(ROOT / ".env")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("tieout")

STATIC = Path(__file__).resolve().parent / "static"
SAMPLES = ROOT / "samples"
MAX_BYTES = 8 * 1024 * 1024
RATE_LIMIT, RATE_WINDOW = 40, 600

app = FastAPI(title="TieOut", docs_url=None, redoc_url=None)
store = Store()
# One worker: invoices are decided one at a time, so two runs can never both
# spend the same PO balance.
worker = ThreadPoolExecutor(max_workers=1)
ledger_lock = threading.Lock()
render_lock = threading.Lock()
recent_uploads: deque = deque()

for _stale in store.all():
    if _stale["state"] == "running":
        _stale["final_status"] = "ERROR"
        store.save(_stale["id"], _stale, "error")


@app.middleware("http")
async def revalidate_screens(request, call_next):
    """Make browsers check for a newer page, script and style after a deploy."""
    response = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


def samples():
    return json.loads((SAMPLES / "manifest.json").read_text(encoding="utf-8"))


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def process(run_id: str, data: bytes, record: dict):
    with ledger_lock:
        try:
            run_pipeline(data, record, store.prior_runs(exclude_id=run_id), lambda r: store.save(run_id, r))
            record["final_status"] = record["decision"]["status"]
            record["duration_ms"] = sum(s["ms"] or 0 for s in record["stages"])
            store.save(run_id, record, "done")
        except Exception:
            log.exception("Run %s crashed", run_id)
            record["final_status"] = "ERROR"
            store.save(run_id, record, "error")


@app.post("/api/runs")
async def create_run(file: UploadFile | None = File(None), sample: str | None = Form(None)):
    cutoff = time.time() - RATE_WINDOW
    while recent_uploads and recent_uploads[0] < cutoff:
        recent_uploads.popleft()
    if len(recent_uploads) >= RATE_LIMIT:
        raise HTTPException(429, "Too many runs in a short time. Try again in a few minutes.")

    if sample:
        if sample not in {s["file"] for s in samples()}:
            raise HTTPException(404, "Unknown sample.")
        data, filename = (SAMPLES / sample).read_bytes(), sample
    elif file:
        data = await file.read(MAX_BYTES + 1)
        filename = Path(file.filename or "upload.pdf").name[:120]
        if len(data) > MAX_BYTES:
            raise HTTPException(413, "File is larger than 8 MB.")
        if not data:
            raise HTTPException(400, "The file is empty.")
    else:
        raise HTTPException(400, "Choose a file or a sample.")

    recent_uploads.append(time.time())
    run_id = secrets.token_hex(4)
    record = new_record(filename)
    store.insert(run_id, now(), hashlib.sha256(data).hexdigest(), record, data)
    worker.submit(process, run_id, data, record)
    return {"id": run_id}


@app.get("/api/runs")
def list_runs():
    rows = []
    for run in store.all():
        extraction, decision = run.get("extraction") or {}, run.get("decision") or {}
        rows.append({
            "id": run["id"], "created_at": run["created_at"], "filename": run["filename"], "state": run["state"],
            "supplier": run.get("vendor_name") or extraction.get("vendor_name"),
            "invoice_number": extraction.get("invoice_number"), "total": extraction.get("total"),
            "po_number": run.get("po_number"), "status": run.get("final_status"),
            "auto_status": decision.get("status"), "headline": decision.get("headline"),
            "decided_by": decision.get("decided_by", []), "duration_ms": run.get("duration_ms"),
            "reviewed": bool(run.get("audit")), "audit": run.get("audit", []),
            "due_date": run.get("due_date") or extraction.get("due_date"),
        })
    return rows


def get_or_404(run_id):
    run = store.get(run_id)
    if not run:
        raise HTTPException(404, "Run not found. It may have been cleared by a demo reset.")
    return run


@app.get("/api/runs/{run_id}")
def get_run(run_id: str):
    return get_or_404(run_id)


@app.get("/api/runs/{run_id}/file")
def get_file(run_id: str):
    get_or_404(run_id)
    data = store.file(run_id)
    if data is None:
        raise HTTPException(404, "File not stored.")
    # The type comes from the bytes, never from what the uploader claimed.
    for magic, mime in ((b"%PDF-", "application/pdf"), (b"\x89PNG", "image/png"), (b"\xff\xd8\xff", "image/jpeg")):
        if data.startswith(magic):
            return Response(data, media_type=mime, headers={"Content-Disposition": "inline",
                                                            "X-Content-Type-Options": "nosniff"})
    return Response(data, media_type="application/octet-stream",
                    headers={"Content-Disposition": "attachment", "X-Content-Type-Options": "nosniff"})


@app.get("/api/runs/{run_id}/preview")
def get_preview(run_id: str, page: int = 1):
    """One page as an image, so the document shows in any browser."""
    get_or_404(run_id)
    data = store.file(run_id) or b""
    for magic, mime in ((b"\x89PNG", "image/png"), (b"\xff\xd8\xff", "image/jpeg")):
        if data.startswith(magic):
            if page != 1:
                raise HTTPException(404, "No such page.")
            return Response(data, media_type=mime)
    if not data.startswith(b"%PDF-"):
        raise HTTPException(404, "No preview for this file type.")
    try:
        with render_lock:  # pdfium is not thread safe
            document = pypdfium2.PdfDocument(data)
            if not 1 <= page <= len(document):
                raise HTTPException(404, "No such page.")
            sheet = document[page - 1]
            width = sheet.get_size()[0]
            image = sheet.render(scale=min(2.0, 1300 / max(width, 1))).to_pil()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(404, "This PDF could not be previewed.") from exc
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return Response(buffer.getvalue(), media_type="image/png", headers={"Cache-Control": "max-age=3600"})


class Review(BaseModel):
    action: str = Field(pattern="^(approve|reject)$")
    note: str = Field(min_length=5, max_length=500)
    reviewer: str = Field(min_length=2, max_length=60)


@app.post("/api/runs/{run_id}/review")
def review_run(run_id: str, review: Review):
    with ledger_lock:
        run = get_or_404(run_id)
        if run.get("final_status") not in ("REVIEW", "HOLD"):
            raise HTTPException(409, "Only invoices waiting for review or on hold can be actioned.")
        approving = review.action == "approve"
        warning = None
        if approving:
            if not run.get("vendor_id") or D((run.get("extraction") or {}).get("total")) is None:
                raise HTTPException(409, "This invoice has no verified supplier and amount, so it cannot be approved. "
                                         "Reject it and ask for a corrected copy.")
            po = po_by_number(run.get("po_number"))
            if po and run.get("net") is not None:
                billed, _, _ = billed_to_date(po["po_number"], store.prior_runs(exclude_id=run_id))
                over = D(run["net"]) - (po_total(po) - billed)
                if over > D("0.005"):
                    warning = f"Approved although it exceeds the remaining balance of {po['po_number']} by {money(over)}."
        run.setdefault("audit", []).append({
            "at": now(), "reviewer": review.reviewer.strip(), "action": "Approved" if approving else "Rejected",
            "note": review.note.strip(), "was": run["final_status"], "warning": warning,
        })
        run["final_status"] = "APPROVED" if approving else "REJECTED"
        store.save(run_id, run, "done")
        return run


@app.get("/api/samples")
def list_samples():
    hashes = {r["file_hash"] for r in store.prior_runs()}
    return [{**s, "processed": hashlib.sha256((SAMPLES / s["file"]).read_bytes()).hexdigest() in hashes}
            for s in samples()]


@app.get("/api/samples/{name}")
def sample_file(name: str):
    if name not in {s["file"] for s in samples()}:
        raise HTTPException(404, "Unknown sample.")
    return FileResponse(SAMPLES / name, media_type="application/pdf", filename=name,
                        content_disposition_type="inline")


@app.get("/api/reference")
def reference_data():
    prior = store.prior_runs()
    vendors = {v["id"]: v for v in reference("vendors")}
    orders = []
    for po in reference("purchase_orders"):
        billed, quantities, entries = billed_to_date(po["po_number"], prior)
        value = po_total(po)
        orders.append({
            "po_number": po["po_number"], "supplier": vendors[po["vendor_id"]]["name"], "owner": po["owner"],
            "status": po["status"], "value": float(value), "billed": float(billed),
            "remaining": float(value - billed),
            "billed_by": [e["invoice_number"] or "(no number)" for e in entries],
            "lines": [{**line, "billed_qty": float(quantities.get(line["line"], 0))} for line in po["lines"]],
        })
    return {
        "vendors": list(vendors.values()),
        "purchase_orders": orders,
        "register": [{**r, "supplier": vendors[r["vendor_id"]]["name"]} for r in reference("invoice_register")],
        "policy": reference("policy"),
    }


@app.post("/api/reset")
def reset():
    with ledger_lock:
        store.reset()
        recent_uploads.clear()
    return {"ok": True}


@app.get("/api/health")
def health():
    return {"ok": True, "ai": bool(os.getenv("GEMINI_API_KEY", "").strip()),
            "storage": "postgres" if store.postgres else "sqlite"}


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")
