"""Runs the eight stages in order and reports progress after each one."""
import hashlib
import logging
import time
from datetime import date, timedelta

from . import checks as rules
from .common import Check, D, money
from .decide import DECISIONS, decide
from .extract import ExtractionError, date_on_page, grounding, inspect_file, read_document

log = logging.getLogger("tieout.runner")

STAGES = [
    ("intake", "Intake", "Open the file and fingerprint it"),
    ("read", "Read", "Pull the fields off the page"),
    ("validate", "Validate", "Completeness and arithmetic"),
    ("vendor", "Supplier", "Approved list and bank account"),
    ("duplicates", "Duplicates", "Have we seen this before?"),
    ("po", "PO match", "Find the purchase order"),
    ("reconcile", "Reconcile", "Quantities, prices, PO balance"),
    ("decide", "Decide", "One decision, with the next action"),
]


def new_record(filename: str) -> dict:
    return {
        "filename": filename,
        "stages": [{"id": i, "title": t, "hint": h, "state": "pending", "outcome": None,
                    "summary": "", "ms": None, "checks": []} for i, t, h in STAGES],
        "extraction": None, "meta": {}, "decision": None, "line_table": [],
        "po_number": None, "vendor_id": None, "net": None, "lines": [], "audit": [], "pages": None,
    }


def _outcome(found):
    if any(c.status == "fail" for c in found):
        return "fail"
    return "warn" if any(c.status == "warn" for c in found) else "pass"


def _stage_summary(found):
    flagged = [c for c in found if c.status in ("fail", "warn")]
    if flagged:
        return flagged[0].summary
    useful = [c for c in found if c.status == "pass"] or found
    return useful[0].summary if len(useful) == 1 else f"{len(useful)} checks passed."


def _due_date(extraction, vendor, scanned):
    """The due date on the document, or else the invoice date plus the supplier's terms on file."""
    if extraction.get("due_date"):
        # A scan has no text layer to confirm it against, so the source says so.
        return extraction["due_date"], "scan" if scanned else "printed"
    if vendor:
        try:
            issued = date.fromisoformat(extraction.get("invoice_date"))
        except (TypeError, ValueError):
            return None, None
        return (issued + timedelta(days=vendor["terms_days"])).isoformat(), "terms"
    return None, None


def run_pipeline(data: bytes, record: dict, prior_runs: list, save, today: date | None = None, reader=read_document):
    """Mutates `record`, calling save(record) as each stage starts and ends."""
    file_hash = hashlib.sha256(data).hexdigest()
    ctx = {"today": today or date.today(), "file_hash": file_hash, "prior_runs": prior_runs,
           "extraction": {}, "info": {}, "meta": {}, "ungrounded": []}
    all_checks = []
    stages = {s["id"]: s for s in record["stages"]}

    def start(stage_id):
        stages[stage_id]["state"] = "running"
        save(record)
        return time.perf_counter()

    def finish(stage_id, began, found, summary=None):
        stage = stages[stage_id]
        stage.update(state="done", outcome=_outcome(found), summary=summary or _stage_summary(found),
                     ms=max(1, int((time.perf_counter() - began) * 1000)), checks=[c.to_dict() for c in found])
        all_checks.extend(found)
        save(record)

    def stop_early(status_effect, headline, action):
        """Cannot continue: skip the middle stages and say why."""
        for stage in record["stages"]:
            if stage["state"] == "pending" and stage["id"] != "decide":
                stage.update(state="skipped", summary="Not run.")
        began = start("decide")
        status, label = DECISIONS[status_effect]
        record["decision"] = {
            "status": status, "label": label, "headline": headline, "reasons": [headline], "actions": [action],
            "decided_by": [], "tally": {"passed": 0, "flagged": 1, "total": len(all_checks)},
            "next_step": {"kind": "Manual step", "to": "AP team", "subject": record["filename"],
                          "body": f"{headline}\n\n{action}"},
        }
        finish("decide", began, [], f"{label}.")
        return record

    # 1. Intake
    began = start("intake")
    try:
        info = inspect_file(data)
    except ExtractionError as exc:
        finish("intake", began, [Check("file", "File", "fail", str(exc), "reject")])
        return stop_early("reject", str(exc), "Ask the sender for a readable PDF invoice.")
    ctx["info"] = info
    record["pages"] = info["pages"]
    kind ="scanned image, no text layer" if info["scanned"] else "digital PDF with a text layer"
    finish("intake", began, [Check("file", "File", "pass",
                                   f"{info['pages']} page(s), {kind}. Fingerprint {file_hash[:10]}.")])

    # 2. Read
    began = start("read")
    extraction, meta = reader(data, info)
    ctx["meta"] = record["meta"] = meta
    if extraction is None:
        message = f"Could not read this scanned document. {meta.get('fallback_reason') or ''}".strip()
        finish("read", began, [Check("reader", "Reader", "fail", message, "review")])
        return stop_early("review", message, "A person needs to key this invoice by hand.")
    # A model may work a due date out from "Net 30". On a digital PDF, keep it only if it is printed.
    if info["text"] and extraction.get("due_date") and not date_on_page(extraction["due_date"], info["text"]):
        extraction["due_date"] = None
    ctx["extraction"] = record["extraction"] = extraction
    ctx["ungrounded"] = grounding(extraction, info["text"]) if meta["engine"].startswith("AI") else []
    count = len(extraction.get("line_items") or [])
    found = [Check("reader", "Reader", "pass",
                   f"Read by {meta['engine']}: invoice {extraction.get('invoice_number') or '(no number)'}, "
                   f"{count} line(s), total {money(D(extraction.get('total'))) if D(extraction.get('total')) is not None else 'not found'}.")]
    if meta.get("fallback_reason"):
        found.append(Check("fallback", "Backup reader used", "info", meta["fallback_reason"] + "."))
    finish("read", began, found, found[0].summary)

    if extraction.get("document_type") == "other":
        message = "This document is not an invoice."
        return stop_early("reject", message, "Return it to the sender; nothing to pay.")

    # 3-7. Rules. A crash in a rule must never turn into an approval.
    for stage_id, rule in [("validate", rules.validate), ("vendor", rules.vendor), ("duplicates", rules.duplicates),
                           ("po", rules.match_po), ("reconcile", rules.reconcile)]:
        began = start(stage_id)
        try:
            found = rule(ctx)
        except Exception:
            log.exception("Stage %s failed", stage_id)
            found = [Check(stage_id, "Check failed to run", "fail",
                           "This check hit an unexpected error on this document.", "review",
                           "A person needs to perform this check.")]
        finish(stage_id, began, found)

    # 8. Decide
    began = start("decide")
    po, vendor = ctx.get("po"), ctx.get("vendor")
    record["vendor_id"] = vendor["id"] if vendor else None
    record["vendor_name"] = vendor["name"] if vendor else extraction.get("vendor_name")
    record["po_number"] = po["po_number"] if po else None
    record["po_source"] = ctx.get("po_source")
    record["due_date"], record["due_source"] = _due_date(extraction, vendor, info["scanned"])
    net = ctx.get("net")
    record["net"] = float(round(net, 2)) if net is not None else None
    record["lines"] = ctx.get("matched_lines", [])
    record["line_table"] = ctx.get("line_table", [])
    record["decision"] = decide(ctx, all_checks)
    finish("decide", began, [], f"{record['decision']['label']}.")
    stages["decide"]["outcome"] = {"APPROVED": "pass", "REVIEW": "warn"}.get(record["decision"]["status"], "fail")
    save(record)
    return record
