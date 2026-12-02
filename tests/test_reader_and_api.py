"""The AI reader's failure handling (no real calls) and the HTTP API."""
import json
import time
from pathlib import Path

import httpx
import pytest

from app.pipeline import extract

SAMPLES = Path(__file__).resolve().parent.parent / "samples"
CLEAN = (SAMPLES / "01_apex_clean.pdf").read_bytes()


def fake_gemini(monkeypatch, handler):
    real = httpx.Client
    monkeypatch.setattr(extract.httpx, "Client",
                        lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    monkeypatch.setattr(extract.time, "sleep", lambda s: None)
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    monkeypatch.setenv("GEMINI_MODEL", "")


def reply(payload):
    return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": json.dumps(payload)}]}}]})


def test_retired_model_falls_through_to_the_next(monkeypatch):
    calls = []

    def handler(request):
        calls.append(request.url.path)
        if len(calls) == 1:
            return httpx.Response(404, json={})
        return reply({"document_type": "invoice", "total": "$1,879.20", "tax_rate": 0.08,
                      "invoice_date": "18 Nov 2026", "line_items": [{"quantity": "40"}]})

    fake_gemini(monkeypatch, handler)
    extraction, meta = extract.read_document(CLEAN, extract.inspect_file(CLEAN))
    assert len(calls) == 2 and meta["engine"].startswith("AI")
    assert extraction["total"] == 1879.20 and extraction["tax_rate"] == 8
    assert extraction["invoice_date"] == "2026-11-18"
    assert extraction["line_items"][0]["quantity"] == 40


@pytest.mark.parametrize("status", [401, 429, 500])
def test_api_failure_uses_the_backup_reader(monkeypatch, status):
    fake_gemini(monkeypatch, lambda request: httpx.Response(status, json={}))
    extraction, meta = extract.read_document(CLEAN, extract.inspect_file(CLEAN))
    assert meta["engine"] == "Backup text parser"
    assert "unavailable" in meta["fallback_reason"]
    assert "test-key" not in meta["fallback_reason"]
    assert extraction["invoice_number"] == "APX-2026-1042"


def test_busy_fast_model_is_retried_before_the_slow_spare(monkeypatch):
    calls = []

    def handler(request):
        model = request.url.path.rsplit("/", 1)[-1].split(":")[0]
        calls.append(model)
        if len(calls) <= 2:
            return httpx.Response(503, json={})
        return reply({"document_type": "invoice", "line_items": []})

    fake_gemini(monkeypatch, handler)
    _, meta = extract.read_document(CLEAN, extract.inspect_file(CLEAN))
    assert calls == extract.FAST_MODELS + extract.FAST_MODELS[:1]
    assert meta["engine"].startswith("AI")


def test_garbage_reply_uses_the_backup_reader(monkeypatch):
    fake_gemini(monkeypatch, lambda request: httpx.Response(200, text="<html>nope</html>"))
    _, meta = extract.read_document(CLEAN, extract.inspect_file(CLEAN))
    assert meta["engine"] == "Backup text parser"


@pytest.fixture
def client(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from app import main
    from app.db import Store
    monkeypatch.setenv("GEMINI_API_KEY", "")
    monkeypatch.setattr(main, "store", Store(url="", path=tmp_path / "test.db"))
    main.recent_uploads.clear()
    return TestClient(main.app)


def finished(client, **kwargs):
    run_id = client.post("/api/runs", **kwargs).json()["id"]
    for _ in range(200):
        run = client.get(f"/api/runs/{run_id}").json()
        if run["state"] != "running":
            return run
        time.sleep(0.05)
    raise AssertionError("run did not finish")


def test_upload_run_review_and_reset(client):
    run = finished(client, files={"file": ("mine.pdf", (SAMPLES / "02_brightline_bank_change.pdf").read_bytes())})
    assert run["state"] == "done" and run["final_status"] == "HOLD"
    assert client.get(f"/api/runs/{run['id']}/preview").headers["content-type"] == "image/png"

    url = f"/api/runs/{run['id']}/review"
    assert client.post(url, json={"action": "approve", "note": "x", "reviewer": "AB"}).status_code == 422
    body = {"action": "approve", "note": "Verified by phone", "reviewer": "AB"}
    approved = client.post(url, json=body).json()
    assert approved["final_status"] == "APPROVED" and approved["audit"][0]["was"] == "HOLD"
    assert client.post(url, json=body).status_code == 409

    po = next(p for p in client.get("/api/reference").json()["purchase_orders"] if p["po_number"] == "PO-4502")
    assert po["remaining"] == 0
    client.post("/api/reset")
    assert client.get("/api/runs").json() == []


def test_data_the_screens_rely_on(client):
    run = finished(client, data={"sample": "02_brightline_bank_change.pdf"})
    assert run["pages"] == 1
    preview = f"/api/runs/{run['id']}/preview"
    assert client.get(preview + "?page=1").status_code == 200
    assert client.get(preview + "?page=2").status_code == 404
    assert client.get(preview + "?page=0").status_code == 404

    # No due date is printed on the sample, so it comes from the supplier's terms.
    assert run["due_source"] == "terms"
    row = client.get("/api/runs").json()[0]
    assert row["due_date"] == run["due_date"] and row["audit"] == []
    client.post(f"/api/runs/{run['id']}/review",
                json={"action": "reject", "note": "Account not confirmed", "reviewer": "AB"})
    assert client.get("/api/runs").json()[0]["audit"][0]["reviewer"] == "AB"


def test_processing_the_same_sample_twice_is_a_duplicate(client):
    assert finished(client, data={"sample": "01_apex_clean.pdf"})["final_status"] == "APPROVED"
    assert next(s for s in client.get("/api/samples").json() if s["file"] == "01_apex_clean.pdf")["processed"]
    assert finished(client, data={"sample": "01_apex_clean.pdf"})["final_status"] == "REJECTED"


def test_bad_requests(client):
    assert client.post("/api/runs").status_code == 400
    assert client.post("/api/runs", data={"sample": "../.env"}).status_code == 404
    assert client.get("/api/samples/..%2F.env").status_code == 404
    run = finished(client, files={"file": ("evil.pdf", b"<script>alert(1)</script>")})
    assert run["final_status"] == "REJECTED"
    served = client.get(f"/api/runs/{run['id']}/file")
    assert served.headers["content-type"] == "application/octet-stream"
    assert "attachment" in served.headers["content-disposition"]
