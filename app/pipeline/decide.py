"""Stage 8: turn the checks into one decision and the next action.

The decision is the strongest effect raised by any check. Messages are drafted
from templates and are never sent automatically.
"""
from datetime import date, timedelta

from .common import EFFECTS, money, policy

DECISIONS = {
    "none": ("APPROVED", "Approve for payment"),
    "review": ("REVIEW", "Needs a human decision"),
    "hold": ("HOLD", "Hold payment"),
    "reject": ("REJECTED", "Do not pay"),
}


def decide(ctx, checks):
    worst = max((EFFECTS.index(c.effect) for c in checks), default=0)
    effect = EFFECTS[worst]
    status, label = DECISIONS[effect]
    blocking = [c for c in checks if c.effect == effect and effect != "none"]
    blocking.sort(key=lambda c: c.id != "balance")  # money over PO is the clearest headline
    others = [c for c in checks if c.effect not in ("none", effect)]
    notes = [c for c in checks if c.effect == "none" and c.status == "warn"]

    if effect == "none":
        headline = "Everything ties out: supplier, bank account, PO, quantities and prices."
        if notes:
            headline = "Approved with a small variance inside policy tolerance."
        reasons = [c.summary for c in notes] or [headline]
        actions = []
    else:
        headline = blocking[0].summary
        reasons = [c.summary for c in blocking + others]
        actions = list(dict.fromkeys(c.action for c in blocking + others if c.action))

    passed = sum(1 for c in checks if c.status == "pass")
    return {
        "status": status,
        "label": label + (" (within tolerance)" if effect == "none" and notes else ""),
        "headline": headline,
        "reasons": reasons,
        "actions": actions,
        "decided_by": [c.id for c in blocking],
        "tally": {"passed": passed, "flagged": sum(1 for c in checks if c.status in ("warn", "fail")),
                  "total": len(checks)},
        "next_step": next_step(ctx, status, blocking, others),
    }


def next_step(ctx, status, blocking, others):
    """The message or instruction that moves this invoice forward."""
    x = ctx["extraction"]
    found, po = ctx.get("vendor"), ctx.get("po")
    company = policy()["company_name"]
    number = x.get("invoice_number") or "(no number)"
    total = money(x.get("total")) if x.get("total") is not None else "(amount unreadable)"
    supplier = found["name"] if found else (x.get("vendor_name") or "supplier")
    ids = {c.id for c in blocking}

    if status == "APPROVED":
        try:
            issued = date.fromisoformat(x["invoice_date"])
        except (KeyError, TypeError, ValueError):
            issued = ctx["today"]
        due = issued + timedelta(days=found["terms_days"] if found else 30)
        return {"kind": "Payment instruction", "to": "Payment run", "subject": f"Schedule {supplier} {number}",
                "body": f"Pay {total} to {supplier} (account ending {found['account'][-4:]}, as held on file).\n"
                        f"Invoice {number} against {po['po_number']}.\nDue {due} on {found['terms_days']}-day terms."}

    if "bank_details" in ids:
        return {"kind": "Internal alert", "to": "AP lead", "subject": f"Verify bank change before paying {supplier} {number}",
                "body": f"Invoice {number} for {total} asks us to pay an account we do not hold for {supplier}.\n\n"
                        f"1. Call {supplier} on {found['phone']} (from our vendor master).\n"
                        "2. Do not reply to the email that delivered this invoice or call numbers printed on it.\n"
                        "3. Update the vendor master only after verbal confirmation by a known contact.\n"
                        "Payment is on hold until then."}

    issues = "\n".join(f"- {c.summary}" for c in blocking + others)
    if status == "REVIEW":
        owner = po["owner"] if po else "AP reviewer"
        return {"kind": "Review request", "to": po["owner_email"] if po else "AP review queue",
                "subject": f"Please confirm: {supplier} {number} for {total}",
                "body": f"Hi {owner.split()[0]},\n\nThis invoice needs your call before it can be paid:\n{issues}\n\n"
                        "Approve or reject it from the TieOut dashboard.\n\nThanks,\nAccounts Payable"}

    if ids & {"duplicate", "same_file"}:
        return {"kind": "Supplier reply", "to": found["email"] if found else "No known contact",
                "subject": f"Invoice {number}: already received",
                "body": f"Hello,\n\nWe received invoice {number} ({total}), but our records show it already.\n{issues}\n\n"
                        "No further payment will be made. If this is a different charge, please reissue it with a new "
                        f"invoice number and its PO number.\n\nThanks,\nAccounts Payable, {company}"}

    if status == "REJECTED":
        return {"kind": "Internal alert", "to": "Procurement", "subject": f"Rejected: {supplier} {number} for {total}",
                "body": f"This invoice was rejected and will not be paid:\n{issues}\n\n"
                        "Do not contact the sender using details from the invoice until the supplier is verified."}

    if ids & {"balance", "quantity"} and po:
        return {"kind": "Buyer request", "to": po["owner_email"],
                "subject": f"{po['po_number']}: {supplier} {number} exceeds the PO",
                "body": f"Hi {po['owner'].split()[0]},\n\n{supplier} invoiced {total} against {po['po_number']}:\n{issues}\n\n"
                        "Please either raise a change order or tell us to request a credit note. "
                        "Payment is on hold until then.\n\nThanks,\nAccounts Payable"}

    return {"kind": "Supplier request", "to": found["email"] if found else "Supplier (contact unverified)",
            "subject": f"Action needed on invoice {number} ({total})",
            "body": f"Hello,\n\nWe cannot process your invoice yet:\n{issues}\n\n"
                    f"Please send a corrected invoice quoting our PO number.\n\nThanks,\nAccounts Payable, {company}"}
