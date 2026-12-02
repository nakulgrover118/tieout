"""Every demo scenario must reach its expected decision, with or without AI."""
import hashlib
import json
import os
from datetime import date
from pathlib import Path

import pytest

from app.pipeline.common import normalise_invoice_number
from app.pipeline.extract import FIELDS, date_on_page, read_document
from app.pipeline.runner import new_record, run_pipeline

SAMPLES = Path(__file__).resolve().parent.parent / "samples"
TODAY = date(2026, 12, 2)


@pytest.fixture(autouse=True)
def no_ai(monkeypatch):
    """Tests are offline and repeatable: no model calls."""
    monkeypatch.setenv("GEMINI_API_KEY", "")


def scan_transcription(data, info):
    """What a vision model returns for the scanned Evergreen invoice."""
    extraction = {key: None for key in FIELDS}
    extraction.update({
        "document_type": "invoice", "vendor_name": "Evergreen Chemical Works", "vendor_tax_id": "59-3302871",
        "bank_routing": "063100277", "bank_account": "1100457762", "bill_to": "Harbor & Finch Manufacturing",
        "invoice_number": "EG-3391", "invoice_date": "2026-11-19", "currency": "USD",
        "subtotal": 5900, "tax_amount": 354, "tax_rate": 6, "tax_included_in_prices": False, "total": 6254,
        "uncertain_fields": [],
        "line_items": [
            {"description": "Industrial degreaser 200L drum", "quantity": 12, "unit_price": 385, "amount": 4620},
            {"description": "Acid neutralizer 25kg bag", "quantity": 20, "unit_price": 64, "amount": 1280}],
    })
    return extraction, {"engine": "AI vision model (test double)", "fallback_reason": None}


def text_edit(**changes):
    """Reader that takes the real parse of a sample and alters some fields."""
    def reader(data, info):
        extraction, meta = read_document(data, info)
        extraction.update(changes)
        return extraction, meta
    return reader


def run(name, prior=(), reader=read_document, today=TODAY):
    data = (SAMPLES / name).read_bytes()
    record = run_pipeline(data, new_record(name), list(prior), lambda r: None, today=today, reader=reader)
    record["file_hash"] = hashlib.sha256(data).hexdigest()
    return record


def test_a_due_date_the_model_worked_out_is_not_shown_as_printed():
    # The sample prints "Net 30" and no due date.
    record = run("01_apex_clean.pdf", reader=text_edit(due_date="2026-12-18"))
    assert record["extraction"]["due_date"] is None
    assert (record["due_date"], record["due_source"]) == ("2026-12-18", "terms")

    # A date that is on the page is kept. A scan has no text to check against.
    assert run("01_apex_clean.pdf", reader=text_edit(due_date="2026-11-18"))["due_source"] == "printed"

    def dated_scan(data, info):
        extraction, meta = scan_transcription(data, info)
        extraction["due_date"] = "2026-12-19"
        return extraction, meta
    assert run("05_evergreen_scanned_no_po.pdf", reader=dated_scan)["due_source"] == "scan"


@pytest.mark.parametrize("text", ["Due 2026-12-07", "Due: 7 Dec 2026", "Pay by December 7th, 2026",
                                  "Due date 12/07/2026", "07.12.2026", "07-Dec-26"])
def test_dates_are_recognised_however_they_are_written(text):
    assert date_on_page("2026-12-07", text)
    assert not date_on_page("2026-12-17", text)


def as_prior(record, run_id="r1", final_status=None):
    x = record["extraction"]
    return {"id": run_id, "file_hash": record["file_hash"], "final_status": final_status or record["decision"]["status"],
            "vendor_id": record["vendor_id"], "invoice_number": x["invoice_number"], "total": x["total"],
            "invoice_date": x["invoice_date"], "po_number": record["po_number"], "net": record["net"],
            "lines": record["lines"]}


def flagged(record):
    return {c["id"] for s in record["stages"] for c in s["checks"] if c["status"] in ("fail", "warn")}


MANIFEST = json.loads((SAMPLES / "manifest.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("sample", MANIFEST, ids=[s["file"] for s in MANIFEST])
def test_each_sample_reaches_expected_decision(sample):
    scanned = sample["file"].startswith("05_")
    record = run(sample["file"], reader=scan_transcription if scanned else read_document)
    assert record["decision"]["status"] == sample["expected"], record["decision"]
    assert all(s["state"] == "done" for s in record["stages"])


def test_each_edge_case_fails_for_the_right_reason():
    assert run("02_brightline_bank_change.pdf")["decision"]["decided_by"] == ["bank_details"]
    assert run("03_delta_resubmitted.pdf")["decision"]["decided_by"] == ["duplicate"]
    assert set(run("04_cobalt_split_po.pdf")["decision"]["decided_by"]) == {"quantity", "balance"}
    scanned = run("05_evergreen_scanned_no_po.pdf", reader=scan_transcription)
    assert scanned["po_number"] == "PO-4505" and scanned["po_source"] == "inferred"
    assert scanned["decision"]["decided_by"] == ["po_match"]
    assert run("07_apex_no_invoice_number.pdf")["decision"]["decided_by"] == ["required_fields"]


def test_happy_path_is_completely_clean():
    assert flagged(run("01_apex_clean.pdf")) == set()


def test_small_variance_is_approved_but_disclosed():
    record = run("06_brightline_tax_inclusive.pdf")
    assert "within tolerance" in record["decision"]["label"]
    assert "price" in flagged(record)
    assert record["net"] == 1732.00


def test_same_file_twice_is_rejected():
    first = run("01_apex_clean.pdf")
    second = run("01_apex_clean.pdf", prior=[as_prior(first)])
    assert second["decision"]["status"] == "REJECTED"
    assert second["decision"]["decided_by"] == ["same_file"]


def test_approved_invoices_consume_the_po_balance():
    """Run 3 loads first (fits), then the same PO is full for anything further."""
    three = text_edit(invoice_number="CL-8840", total=3600.0, subtotal=3600.0, line_items=[
        {"description": "Full truckload freight Chicago to Dallas, per load", "quantity": 3,
         "unit_price": 1200, "amount": 3600}])
    first = run("04_cobalt_split_po.pdf", reader=three)
    assert first["decision"]["status"] == "APPROVED", first["decision"]
    later = text_edit(invoice_number="CL-8899", total=1200.0, subtotal=1200.0, line_items=[
        {"description": "Full truckload freight Chicago to Dallas, per load", "quantity": 1,
         "unit_price": 1200, "amount": 1200}])
    prior = as_prior(first)
    prior["file_hash"] = "different-file"
    assert run("04_cobalt_split_po.pdf", prior=[prior], reader=later)["decision"]["status"] == "HOLD"
    # A pending (not approved) invoice must not consume the balance.
    prior["final_status"] = "HOLD"
    assert run("04_cobalt_split_po.pdf", prior=[prior], reader=later)["decision"]["status"] == "APPROVED"


def test_billing_before_goods_arrive_is_held(monkeypatch):
    from app.pipeline import common
    po = common.po_by_number("PO-4501")
    monkeypatch.setitem(po["lines"][0], "received_qty", 10)
    record = run("01_apex_clean.pdf")
    assert record["decision"]["status"] == "HOLD"
    assert record["decision"]["decided_by"] == ["quantity"]


@pytest.mark.parametrize("changes,status,check", [
    ({"po_reference": "PO-9999"}, "HOLD", "po_match"),
    ({"po_reference": "PO-4502"}, "HOLD", "po_match"),
    ({"total": 1979.20}, "HOLD", "arithmetic"),
    ({"vendor_name": "Fulton Electrical Services", "vendor_tax_id": "31-9087712",
      "bank_account": None, "bank_routing": None}, "REJECTED", "vendor_status"),
    ({"bill_to": "Some Other Company LLC"}, "REVIEW", "bill_to"),
    ({"uncertain_fields": ["total"]}, "REVIEW", "legibility"),
])
def test_single_defect_changes_the_decision(changes, status, check):
    record = run("01_apex_clean.pdf", reader=text_edit(**changes))
    assert record["decision"]["status"] == status, record["decision"]
    assert check in record["decision"]["decided_by"]


def test_price_above_tolerance_needs_review():
    items = [{"description": "Hex bolts M8, box of 100", "quantity": 40, "unit_price": 20.00, "amount": 800.00},
             {"description": "Safety gloves nitrile, pair", "quantity": 200, "unit_price": 3.20, "amount": 640.00},
             {"description": "Cutting discs 4.5 inch", "quantity": 150, "unit_price": 2.40, "amount": 360.00}]
    record = run("01_apex_clean.pdf", reader=text_edit(line_items=items, subtotal=1800.0, tax_amount=144.0, total=1944.0))
    assert "price" in flagged(record)
    assert record["decision"]["status"] in ("REVIEW", "HOLD")


def test_ai_value_not_on_the_page_is_caught():
    def hallucinating(data, info):
        extraction, _ = read_document(data, info)
        extraction["total"] = 1879.99
        return extraction, {"engine": "AI vision model (test double)", "fallback_reason": None}
    assert "grounding" in flagged(run("01_apex_clean.pdf", reader=hallucinating))


def test_scan_without_ai_goes_to_a_person_not_a_guess():
    record = run("05_evergreen_scanned_no_po.pdf")
    assert record["decision"]["status"] == "REVIEW"
    assert record["extraction"] is None


def test_non_invoice_and_junk_are_rejected():
    assert run("01_apex_clean.pdf", reader=text_edit(document_type="other"))["decision"]["status"] == "REJECTED"
    record = run_pipeline(b"not a pdf at all", new_record("x.txt"), [], lambda r: None, today=TODAY)
    assert record["decision"]["status"] == "REJECTED"


def test_invoice_number_normalisation():
    assert normalise_invoice_number("DOI-0457") == normalise_invoice_number("doi 457") == "DOI-457"
    assert normalise_invoice_number("CL-8847") != normalise_invoice_number("CL-8812")
