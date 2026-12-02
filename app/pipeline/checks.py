"""Stages 3-7: deterministic accounts-payable rules.

Each function takes the shared context, returns a list of Check records and may
add facts to the context for later stages. No AI in this file.
"""
import re
from datetime import date
from decimal import Decimal

from .common import (
    Check, D, digits, money, normalise_invoice_number, num, po_by_number, po_total,
    policy, reference, similarity,
)


def _items(ctx):
    return ctx["extraction"].get("line_items") or []


def _sum_lines(items):
    amounts = [D(i.get("amount")) for i in items]
    if not amounts or any(a is None for a in amounts):
        return None
    return sum(amounts, Decimal(0))


def net_amount(extraction):
    """Pre-tax amount: this is what purchase orders are written in."""
    total, subtotal = D(extraction.get("total")), D(extraction.get("subtotal"))
    tax, rate = D(extraction.get("tax_amount")), D(extraction.get("tax_rate"))
    shipping = D(extraction.get("shipping")) or Decimal(0)
    if extraction.get("tax_included_in_prices"):
        if total is None:
            return None
        if tax is not None:
            return total - tax - shipping
        return (total - shipping) / (1 + rate / 100) if rate is not None else total - shipping
    if subtotal is not None:
        return subtotal
    if total is not None:
        return total - (tax or Decimal(0)) - shipping
    return _sum_lines(extraction.get("line_items") or [])


# --- Stage 3: is this a complete, self-consistent invoice? -------------------

def validate(ctx):
    x, rules, out = ctx["extraction"], policy(), []
    tol = D(rules["rounding_tolerance"])

    required = [("vendor_name", "supplier name"), ("invoice_number", "invoice number"),
                ("invoice_date", "invoice date"), ("total", "invoice total")]
    missing = [label for key, label in required if x.get(key) in (None, "")]
    if missing:
        out.append(Check("required_fields", "Required fields", "fail",
                         f"Missing from the document: {', '.join(missing)}.", "hold",
                         f"Supplier to reissue the invoice with the {', '.join(missing)}."))
    else:
        out.append(Check("required_fields", "Required fields", "pass",
                         "Supplier, invoice number, date and total are all present."))

    if x.get("document_type") == "credit_note" or (D(x.get("total")) is not None and D(x["total"]) <= 0):
        out.append(Check("credit_note", "Credit note or non-positive amount", "fail",
                         "This is not a normal payable invoice.", "review",
                         "AP to apply it against the related invoice manually."))

    # Arithmetic: lines -> subtotal -> total.
    problems, items = [], _items(ctx)
    for index, item in enumerate(items, 1):
        qty, price, amount = D(item.get("quantity")), D(item.get("unit_price")), D(item.get("amount"))
        if None not in (qty, price, amount) and abs(qty * price - amount) > max(tol, Decimal("0.01") * 2):
            problems.append(f"line {index}: {num(qty)} x {price} is not {money(amount)}")
    lines_total, subtotal, total = _sum_lines(items), D(x.get("subtotal")), D(x.get("total"))
    tax = D(x.get("tax_amount")) or Decimal(0)
    shipping = D(x.get("shipping")) or Decimal(0)
    included = bool(x.get("tax_included_in_prices"))
    if lines_total is not None and subtotal is not None and not included and abs(lines_total - subtotal) > tol:
        problems.append(f"lines add to {money(lines_total)} but subtotal says {money(subtotal)}")
    base = subtotal if subtotal is not None and not included else lines_total
    if base is not None and total is not None:
        expected = base + shipping + (Decimal(0) if included else tax)
        if abs(expected - total) > tol:
            problems.append(f"parts add to {money(expected)} but the total says {money(total)}")
    if problems:
        out.append(Check("arithmetic", "Arithmetic", "fail", "The numbers do not add up: " + "; ".join(problems) + ".",
                         "hold", "Supplier to send a corrected invoice."))
    elif total is not None and base is not None:
        label = "tax included in prices" if included else f"tax {money(tax)}"
        out.append(Check("arithmetic", "Arithmetic", "pass", f"Line items and {label} reconcile to {money(total)}."))
    else:
        out.append(Check("arithmetic", "Arithmetic", "warn", "Not enough figures to cross-check the total.", "review",
                         "AP to confirm the amount against the supplier."))

    if x.get("invoice_date"):
        try:
            issued = date.fromisoformat(str(x["invoice_date"]))
            age = (ctx["today"] - issued).days
            if age < 0:
                out.append(Check("date", "Invoice date", "warn", f"Dated in the future ({issued}).", "review",
                                 "Confirm the date with the supplier."))
            elif age > rules["max_invoice_age_days"]:
                out.append(Check("date", "Invoice date", "warn", f"{age} days old ({issued}).", "review",
                                 "Confirm it was never paid before releasing."))
            else:
                out.append(Check("date", "Invoice date", "pass", f"Issued {issued}, {age} days ago."))
        except ValueError:
            out.append(Check("date", "Invoice date", "warn", f"Could not interpret '{x['invoice_date']}'.", "review",
                             "AP to key the date."))

    if x.get("bill_to") and similarity(x["bill_to"], rules["company_name"]) < 0.6:
        out.append(Check("bill_to", "Billed to us", "warn",
                         f"Addressed to '{x['bill_to']}', not {rules['company_name']}.", "review",
                         "Confirm this invoice is really ours."))

    if ctx["ungrounded"]:
        out.append(Check("grounding", "AI read verified against page text", "fail",
                         f"The AI reported a {', '.join(ctx['ungrounded'])} that is not in the PDF's text.", "review",
                         "A person must read these values from the original."))
    elif ctx["info"]["text"] and ctx["meta"]["engine"].startswith("AI"):
        out.append(Check("grounding", "AI read verified against page text", "pass",
                         "Key values the AI returned were found in the PDF's own text."))

    critical = {"total", "invoice_number", "vendor_name", "bank_account", "po_reference", "line_items"}
    unsure = sorted(critical & set(x.get("uncertain_fields") or []))
    if unsure:
        out.append(Check("legibility", "Legibility", "warn", f"Hard to read: {', '.join(unsure)}.", "review",
                         "AP to verify these against the original."))
    return out


# --- Stage 4: do we know and trust this supplier, and where is money going? --

def vendor(ctx):
    x, out = ctx["extraction"], []
    vendors = reference("vendors")
    tax_id, name = digits(x.get("vendor_tax_id")), x.get("vendor_name") or ""

    by_tax = next((v for v in vendors if tax_id and digits(v["tax_id"]) == tax_id), None)
    scored = sorted(((max(similarity(name, n) for n in [v["name"], *v["aliases"]]), v) for v in vendors),
                    key=lambda pair: pair[0], reverse=True)
    best_score, by_name = scored[0]
    by_name = by_name if best_score >= 0.85 else None
    found = by_tax or by_name

    if not found:
        out.append(Check("vendor_known", "Approved supplier", "fail",
                         f"'{name or 'Unknown'}' is not on the approved supplier list.", "reject",
                         "If this is a genuine supplier, onboard and verify them first."))
        return out
    ctx["vendor"] = found

    if by_tax and by_tax != by_name and name and similarity(name, by_tax["name"]) < 0.6:
        out.append(Check("vendor_identity", "Supplier identity", "fail",
                         f"Tax ID belongs to {by_tax['name']} but the invoice says '{name}'.", "hold",
                         "Verify the supplier's identity before paying."))
    elif tax_id and not by_tax:
        out.append(Check("vendor_identity", "Supplier identity", "fail",
                         f"Tax ID {x['vendor_tax_id']} does not match {found['name']}'s record ({found['tax_id']}).",
                         "hold", "Verify the supplier's identity before paying."))
    else:
        how = "tax ID and name" if by_tax and by_name else ("tax ID" if by_tax else "name")
        out.append(Check("vendor_identity", "Supplier identity", "pass", f"Matched to {found['name']} by {how}."))

    if found["status"] != "approved":
        out.append(Check("vendor_status", "Supplier status", "fail",
                         f"{found['name']} is blocked: {found.get('blocked_reason', 'no reason recorded')}.", "reject",
                         "Procurement to clear the block before any payment."))
    else:
        out.append(Check("vendor_status", "Supplier status", "pass", "Approved for payment."))

    account, routing = digits(x.get("bank_account")), digits(x.get("bank_routing"))
    changed = (account and account != found["account"]) or (routing and routing != found["routing"])
    if changed:
        out.append(Check(
            "bank_details", "Bank details", "fail",
            "The bank account on this invoice is different from the one on file. "
            "This is the classic pattern of payment redirection fraud.", "hold",
            f"Phone {found['name']} on the number already on file ({found['phone']}). Do not use any contact "
            "details printed on this invoice. Change the vendor master only after verbal confirmation.",
            [["On file", f"routing {found['routing']}, account ending {found['account'][-4:]}"],
             ["On invoice", f"routing {routing or 'not shown'}, account ending {account[-4:] or 'not shown'}"]]))
    elif account:
        out.append(Check("bank_details", "Bank details", "pass",
                         f"Account ending {account[-4:]} matches the vendor master."))
    else:
        out.append(Check("bank_details", "Bank details", "info",
                         "No bank details on the invoice; payment goes to the account on file."))
    return out


# --- Stage 5: have we seen this before? --------------------------------------

def duplicates(ctx):
    x, found, out = ctx["extraction"], ctx.get("vendor"), []
    number = normalise_invoice_number(x.get("invoice_number"))
    total = D(x.get("total"))

    for prior in ctx["prior_runs"]:
        if prior["file_hash"] == ctx["file_hash"]:
            out.append(Check("same_file", "Identical file", "fail",
                             f"This exact file was already processed (run {prior['id']}, "
                             f"{prior['final_status'].lower()}).", "reject", "No action: it is already in the system."))
            return out

    if not found:
        return [Check("duplicate", "Duplicate detection", "info", "Skipped: supplier not identified.")]

    history = [
        {"number": r["invoice_number"], "total": r["total"], "date": r["invoice_date"],
         "where": f"already paid on {r['paid_date']}" if r["status"] == "paid" else r["status"]}
        for r in reference("invoice_register") if r["vendor_id"] == found["id"]
    ] + [
        {"number": r["invoice_number"], "total": r["total"], "date": r["invoice_date"],
         "where": f"run {r['id']}, {r['final_status'].lower()}"}
        for r in ctx["prior_runs"] if r["vendor_id"] == found["id"]
    ]

    same_number = next((h for h in history if number and normalise_invoice_number(h["number"]) == number), None)
    if same_number:
        written = x.get("invoice_number")
        disguised = " It is written differently here, but it is the same number." \
            if str(written) != str(same_number["number"]) else ""
        out.append(Check(
            "duplicate", "Duplicate detection", "fail",
            f"Invoice {written} matches {same_number['number']} from {found['name']}, "
            f"{same_number['where']}.{disguised}", "reject",
            "Do not pay again. Tell the supplier when the original was settled.",
            [["Earlier invoice", f"{same_number['number']} for {money(same_number['total'])}"],
             ["This invoice", f"{written} for {money(total)}"]]))
        return out

    window = policy()["possible_duplicate_window_days"]
    for h in history:
        if total is None or h["total"] is None or abs(D(h["total"]) - total) > Decimal("0.01"):
            continue
        try:
            gap = abs((date.fromisoformat(x["invoice_date"]) - date.fromisoformat(h["date"])).days)
        except (TypeError, ValueError, KeyError):
            gap = 0
        if gap <= window:
            out.append(Check("duplicate", "Duplicate detection", "warn",
                             f"Same supplier and amount as {h['number'] or 'an unnumbered invoice'} ({h['where']}), "
                             f"{gap} days apart.", "review", "Confirm these are two separate deliveries."))
            return out
    return [Check("duplicate", "Duplicate detection", "pass",
                  f"No match against {len(history)} earlier invoice(s) from this supplier.")]


# --- Stage 6: which purchase order is this? ----------------------------------

def billed_to_date(po_number, prior_runs):
    """Money and quantities already committed against a PO."""
    net, quantities = Decimal(0), {}
    entries = [r for r in reference("invoice_register") if r["po_number"] == po_number]
    entries += [r for r in prior_runs if r["po_number"] == po_number and r["final_status"] == "APPROVED"]
    for entry in entries:
        net += D(entry["net"]) or Decimal(0)
        for line in entry.get("lines") or []:
            quantities[line["po_line"]] = quantities.get(line["po_line"], Decimal(0)) + D(line["qty"])
    return net, quantities, entries


def score_po(ctx, po):
    """How well does an invoice without a PO reference fit this PO? 0..1."""
    items = _items(ctx)
    net = net_amount(ctx["extraction"])
    billed, _, _ = billed_to_date(po["po_number"], ctx["prior_runs"])
    remaining = po_total(po) - billed
    item_score, price_score = 0.0, 0.0
    if items:
        for item in items:
            sim, line = max(((similarity(item.get("description"), l["description"]), l) for l in po["lines"]),
                            key=lambda pair: pair[0])
            item_score += sim
            price = D(item.get("unit_price"))
            if price is not None and sim >= 0.5:
                price_score += 1.0 if abs(price - D(line["unit_price"])) <= D(line["unit_price"]) * Decimal("0.02") else 0.0
        item_score /= len(items)
        price_score /= len(items)
    amount_score = 0.0
    if net is not None and remaining > 0 and net <= remaining * Decimal("1.02"):
        amount_score = float(max(Decimal(0), 1 - abs(remaining - net) / remaining))
    return round(0.5 * item_score + 0.3 * price_score + 0.2 * amount_score, 2)


def match_po(ctx):
    x, found, rules = ctx["extraction"], ctx.get("vendor"), policy()
    if not found:
        return [Check("po_match", "Purchase order", "info", "Skipped: supplier not identified.")]

    reference_text = x.get("po_reference")
    if reference_text:
        found_number = re.search(r"\d{3,}", str(reference_text))
        number = "PO-" + (found_number.group() if found_number else "?")
        po = po_by_number(number)
        if not po:
            return [Check("po_match", "Purchase order", "fail",
                          f"Invoice cites '{reference_text}' but no such purchase order exists.", "hold",
                          "Ask the supplier or buyer for the correct PO number.")]
        if po["vendor_id"] != found["id"]:
            return [Check("po_match", "Purchase order", "fail", f"{number} was raised for a different supplier.",
                          "hold", "Ask the supplier for the correct PO number.")]
        ctx["po"] = po
        ctx["po_source"] = "referenced"
        out = [Check("po_match", "Purchase order", "pass",
                     f"Invoice cites {number}, raised to {found['name']} by {po['owner']}.")]
    else:
        candidates = sorted(((score_po(ctx, p), p) for p in reference("purchase_orders")
                             if p["vendor_id"] == found["id"] and p["status"] == "open"),
                            key=lambda pair: pair[0], reverse=True)
        facts = [[p["po_number"], f"{int(s * 100)}% fit, PO value {money(po_total(p))}"] for s, p in candidates]
        if candidates:
            best, po = candidates[0]
            runner_up = candidates[1][0] if len(candidates) > 1 else 0
        else:
            best, po, runner_up = 0, None, 0
        if po and best >= rules["po_inference_min_score"] and best - runner_up >= rules["po_inference_min_margin"]:
            ctx["po"] = po
            ctx["po_source"] = "inferred"
            out = [Check("po_match", "Purchase order", "warn",
                         f"No PO reference on the invoice. Best fit is {po['po_number']} ({int(best * 100)}% on items, "
                         "prices and open amount). An inferred match is never paid automatically.", "review",
                         f"{po['owner']} to confirm this invoice belongs to {po['po_number']}.", facts)]
        else:
            return [Check("po_match", "Purchase order", "fail",
                          "No PO reference on the invoice and no open PO is a confident fit.", "hold",
                          "Ask the supplier for the PO number or the name of whoever ordered.", facts)]

    if po["status"] != "open":
        out.append(Check("po_status", "PO status", "fail", f"{po['po_number']} is {po['status']}.", "hold",
                         f"{po['owner']} to reopen the PO or raise a new one."))
    currency = (x.get("currency") or po["currency"]).strip().upper()
    currency = {"$": "USD", "US$": "USD", "US DOLLARS": "USD"}.get(currency, currency)
    if currency != po["currency"]:
        out.append(Check("currency", "Currency", "fail", f"Invoice is in {currency}, PO is in {po['currency']}.",
                         "hold", "Supplier to invoice in the PO currency."))
    return out


# --- Stage 7: do quantities, prices and balances line up? --------------------

def reconcile(ctx):
    x, po, found, rules = ctx["extraction"], ctx.get("po"), ctx.get("vendor"), policy()
    out = []
    total, net = D(x.get("total")), net_amount(x)
    ctx["net"] = net

    if total is not None and total > D(rules["manager_approval_limit"]):
        out.append(Check("approval_limit", "Approval limit", "warn",
                         f"{money(total)} is above the {money(rules['manager_approval_limit'])} automatic limit.",
                         "review", "Finance manager sign-off."))

    tax = D(x.get("tax_amount"))
    if found and tax is not None and net is not None and net > 0:
        actual = tax / net * 100
        expected = D(found["tax_rate"])
        if abs(actual - expected) > D(rules["tax_rate_tolerance_pts"]):
            out.append(Check("tax", "Tax rate", "warn",
                             f"Tax works out to {actual:.1f}%; {found['name']} normally charges {num(expected)}%.",
                             "review", "AP to confirm the tax treatment."))
        else:
            out.append(Check("tax", "Tax rate", "pass", f"Tax is {actual:.1f}%, as expected for this supplier."))

    if not po:
        out.append(Check("reconcile", "PO reconciliation", "info", "Skipped: no purchase order to compare against."))
        return out
    if net is None:
        out.append(Check("reconcile", "PO reconciliation", "fail", "Cannot work out the pre-tax amount.", "hold",
                         "Supplier to show amounts clearly."))
        return out

    billed, billed_qty, entries = billed_to_date(po["po_number"], ctx["prior_runs"])
    value = po_total(po)
    remaining = value - billed
    rate = D(x.get("tax_rate"))
    divisor = (1 + rate / 100) if x.get("tax_included_in_prices") and rate is not None else Decimal(1)

    price_problems, price_notes, over_ordered, not_received, unmatched, matched = [], [], [], [], [], []
    rows = []
    this_qty = {}
    for item in _items(ctx):
        sku = (item.get("sku") or "").upper()
        exact = next((l for l in po["lines"] if sku and l["sku"].upper() == sku), None)
        score, line = (1.0, exact) if exact else max(
            ((similarity(item.get("description"), l["description"]), l) for l in po["lines"]),
            key=lambda pair: pair[0])
        description = item.get("description") or "unnamed item"
        if score < rules["line_match_min_similarity"]:
            unmatched.append(description)
            rows.append({"item": description, "po_item": None, "result": "not on PO"})
            continue
        qty, price, amount = D(item.get("quantity")), D(item.get("unit_price")), D(item.get("amount"))
        if qty is None or price is None:
            unmatched.append(description)
            rows.append({"item": description, "po_item": line["description"], "result": "quantity or price missing"})
            continue
        net_price = price / divisor
        po_price = D(line["unit_price"])
        variance = (net_price - po_price) / po_price * 100
        this_qty[line["line"]] = this_qty.get(line["line"], Decimal(0)) + qty
        cumulative = billed_qty.get(line["line"], Decimal(0)) + this_qty[line["line"]]
        result = "match"
        if variance > D(rules["price_tolerance_pct"]):
            price_problems.append(f"{line['description']}: {money(net_price)} vs {money(po_price)} (+{variance:.1f}%)")
            result = "price over"
        elif abs(variance) >= Decimal("0.05"):
            price_notes.append(f"{line['description']} {variance:+.1f}%")
            result = "within tolerance"
        if cumulative > D(line["qty"]):
            over_ordered.append(f"{line['description']}: {num(cumulative)} billed in total, {num(line['qty'])} ordered")
            result = "over ordered qty"
        elif cumulative > D(line["received_qty"]):
            not_received.append(f"{line['description']}: {num(cumulative)} billed, {num(line['received_qty'])} received")
            result = "not yet received"
        matched.append({"po_line": line["line"], "qty": float(qty),
                        "amount": float(amount / divisor if amount is not None else qty * net_price)})
        rows.append({"item": description, "po_item": line["description"], "qty": float(qty),
                     "ordered": line["qty"], "billed_before": float(billed_qty.get(line["line"], 0)),
                     "received": line["received_qty"], "price": float(round(net_price, 4)),
                     "po_price": line["unit_price"], "variance_pct": float(round(variance, 2)), "result": result})
    ctx["matched_lines"] = matched
    ctx["line_table"] = rows

    if unmatched:
        out.append(Check("lines", "Line items", "warn",
                         f"Cannot tie these to a PO line: {', '.join(unmatched)}. Only the amount can be checked.",
                         "review", f"{po['owner']} to confirm what is being billed."))
    elif not _items(ctx):
        out.append(Check("lines", "Line items", "warn", "No itemised lines; only the amount can be checked.",
                         "review", f"{po['owner']} to confirm what is being billed."))
    else:
        out.append(Check("lines", "Line items", "pass", f"All {len(matched)} line(s) tie to {po['po_number']}."))

    if price_problems:
        out.append(Check("price", "Unit prices", "fail",
                         f"Above the {num(rules['price_tolerance_pct'])}% price tolerance: " + "; ".join(price_problems) + ".",
                         "review", f"{po['owner']} to accept the new price or ask for a corrected invoice."))
    elif price_notes:
        out.append(Check("price", "Unit prices", "warn",
                         f"Small differences, inside the {num(rules['price_tolerance_pct'])}% tolerance: "
                         + "; ".join(price_notes) + "."))
    elif matched:
        out.append(Check("price", "Unit prices", "pass", "Unit prices agree with the PO."))

    if over_ordered:
        out.append(Check("quantity", "Quantities", "fail", "More than was ordered. " + "; ".join(over_ordered) + ".",
                         "hold", f"{po['owner']} to amend the PO, or supplier to issue a corrected invoice."))
    elif not_received:
        out.append(Check("quantity", "Goods received", "fail",
                         "Billed before delivery. " + "; ".join(not_received) + ".", "hold",
                         "Wait for the goods receipt, then release it from the dashboard."))
    elif matched:
        out.append(Check("quantity", "Quantities and receipt", "pass",
                         "Billed quantities are within what was ordered and received."))

    tolerance = min(value * D(rules["po_tolerance_pct"]) / 100, D(rules["po_tolerance_cap"]))
    over = net - remaining
    shipping = D(x.get("shipping")) or Decimal(0)
    facts = [["PO value", money(value)],
             ["Already billed", money(billed) + (f" ({', '.join(e['invoice_number'] or '-' for e in entries)})" if entries else "")],
             ["Remaining", money(remaining)], ["This invoice (pre-tax)", money(net)],
             ["Allowed overage", money(tolerance)]]
    if over > tolerance:
        out.append(Check("balance", "PO balance", "fail",
                         f"Exceeds what is left on {po['po_number']} by {money(over)}. "
                         + ("On its own this invoice looks normal; it only fails once earlier billing is counted."
                            if billed else ""),
                         "hold", f"{po['owner']} to raise a PO change order, or supplier to credit the excess.", facts))
    elif over > Decimal("0.005"):
        out.append(Check("balance", "PO balance", "warn",
                         f"{money(over)} over the remaining PO value, inside the {money(tolerance)} tolerance.",
                         facts=facts))
    else:
        left = remaining - net
        message = f"Fits the PO; {money(left)} will remain." if left > 0 else f"Fully bills {po['po_number']}."
        if billed:
            message = "Part of a split-billed PO. " + message
        out.append(Check("balance", "PO balance", "pass", message, facts=facts))

    if shipping > D(rules["po_tolerance_cap"]):
        out.append(Check("shipping", "Charges not on PO", "warn", f"Shipping of {money(shipping)} is not on the PO.",
                         "review", f"{po['owner']} to approve the extra charge."))
    return out
