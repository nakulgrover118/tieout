"""Generate the demo invoices: several vendor layouts plus one true image scan.

    python scripts/generate_samples.py
"""
import io
import json
import random
from pathlib import Path

import pypdfium2 as pdfium
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "samples"
VENDORS = {v["id"]: v for v in json.loads((ROOT / "app/data/vendors.json").read_text(encoding="utf-8"))}
BUYER = ["Harbor & Finch Manufacturing", "1180 Foundry Road", "Columbus, OH 43215"]
W, H = letter


def money(value):
    return f"${value:,.2f}"


def qty(value):
    return f"{value:,}"


def table(c, top, rows, accent, ruled):
    """Description | Qty | Unit price | Amount. Returns the y below the table."""
    columns = (54, 390, 470, 558)
    if ruled:
        c.setFillColor(accent)
        c.rect(48, top - 6, W - 96, 20, stroke=0, fill=1)
        c.setFillColor(colors.white)
    else:
        c.setFillColor(accent)
        c.setStrokeColor(accent)
        c.line(48, top - 7, W - 48, top - 7)
    c.setFont("Helvetica-Bold", 9)
    c.drawString(columns[0], top, "Description")
    c.drawRightString(columns[1], top, "Qty")
    c.drawRightString(columns[2], top, "Unit price")
    c.drawRightString(columns[3], top, "Amount")
    y = top - 24
    c.setFont("Helvetica", 9.5)
    for description, quantity, price, amount in rows:
        c.setFillColor(colors.black)
        c.drawString(columns[0], y, description)
        c.drawRightString(columns[1], y, qty(quantity))
        shown = f"${price:,.4f}" if round(price, 2) != price else money(price)
        c.drawRightString(columns[2], y, shown)
        c.drawRightString(columns[3], y, money(amount))
        c.setStrokeColor(colors.HexColor("#dddddd"))
        c.line(48, y - 7, W - 48, y - 7)
        y -= 21
    return y


def totals(c, y, pairs):
    for index, (label, value) in enumerate(pairs):
        last = index == len(pairs) - 1
        c.setFont("Helvetica-Bold" if last else "Helvetica", 11 if last else 9.5)
        c.setFillColor(colors.black)
        c.drawRightString(470, y, label)
        c.drawRightString(558, y, money(value))
        y -= 19
    return y


def lines_block(c, x, y, lines, size=9.5, leading=13):
    c.setFont("Helvetica", size)
    c.setFillColor(colors.black)
    for line in lines:
        if line:
            c.drawString(x, y, line)
            y -= leading
    return y


def invoice(path, spec):
    v = VENDORS.get(spec["vendor"]) or spec["vendor_data"]
    accent = colors.HexColor(spec["accent"])
    c = canvas.Canvas(str(path), pagesize=letter, invariant=1)
    layout = spec["layout"]

    if layout == "band":
        c.setFillColor(accent)
        c.rect(0, H - 92, W, 92, stroke=0, fill=1)
        c.setFillColor(colors.white)
        c.setFont("Helvetica-Bold", 18)
        c.drawString(48, H - 48, v["name"])
        c.setFont("Helvetica", 9)
        c.drawString(48, H - 66, f"{spec['address']}   |   EIN: {v['tax_id']}")
        c.setFont("Helvetica-Bold", 22)
        c.drawRightString(W - 48, H - 56, "INVOICE")
    elif layout == "classic":
        c.setFillColor(accent)
        c.setFont("Times-Bold", 20)
        c.drawString(48, H - 62, v["name"])
        c.setStrokeColor(accent)
        c.setLineWidth(2)
        c.line(48, H - 74, W - 48, H - 74)
        c.setLineWidth(1)
        lines_block(c, 48, H - 90, [spec["address"], f"Tax ID: {v['tax_id']}"])
        c.setFont("Times-Bold", 16)
        c.setFillColor(accent)
        c.drawRightString(W - 48, H - 62, "Tax Invoice")
    else:  # minimal
        c.setFillColor(accent)
        c.setFont("Helvetica-Bold", 26)
        c.drawString(48, H - 66, "Invoice")
        c.setFillColor(colors.black)
        c.setFont("Helvetica-Bold", 11)
        c.drawRightString(W - 48, H - 52, v["name"])
        c.setFont("Helvetica", 9)
        c.drawRightString(W - 48, H - 66, spec["address"])
        c.drawRightString(W - 48, H - 79, f"EIN: {v['tax_id']}")

    meta = [
        f"Invoice No: {spec['number']}" if spec.get("number") else None,
        f"Invoice Date: {spec['date']}",
        f"{spec['po_label']}" if spec.get("po_label") else None,
        f"Terms: Net {v.get('terms_days', 30)}",
    ]
    lines_block(c, 380, H - 130, meta, 10, 15)
    c.setFont("Helvetica-Bold", 10)
    c.drawString(48, H - 130, f"Bill To: {BUYER[0]}")
    lines_block(c, 48, H - 145, BUYER[1:])

    y = table(c, H - 228, spec["rows"], accent, ruled=layout != "minimal")
    y = totals(c, y - 14, spec["totals"])
    if spec.get("tax_note"):
        lines_block(c, 48, y - 6, [spec["tax_note"]])
        y -= 20

    account = spec.get("account") or v["account"]
    routing = spec.get("routing") or v["routing"]
    c.setFont("Helvetica-Bold", 10)
    c.setFillColor(accent)
    c.drawString(48, y - 28, "Remit payment to")
    lines_block(c, 48, y - 43, [v["name"], f"Routing: {routing}", f"Account: {account}", spec.get("bank_note")])
    lines_block(c, 48, 60, [spec.get("footer", "Thank you for your business.")], 8.5)
    c.save()


def scan(source: Path, target: Path):
    """Turn a PDF into a skewed, noisy, image-only PDF: no text layer at all."""
    page = pdfium.PdfDocument(str(source))[0]
    image = page.render(scale=2.1).to_pil().convert("L")
    rng = random.Random(7)
    draw = ImageDraw.Draw(image)
    for _ in range(2600):
        x, y = rng.randrange(image.width), rng.randrange(image.height)
        draw.point((x, y), fill=rng.randrange(60, 170))
    image = image.rotate(1.1, resample=Image.BICUBIC, expand=True, fillcolor=236)
    image = ImageEnhance.Contrast(image).enhance(0.88).filter(ImageFilter.GaussianBlur(0.6))
    image = Image.eval(image, lambda p: int(p * 0.95))
    buffer = io.BytesIO()
    image.save(buffer, "JPEG", quality=62)
    buffer.seek(0)
    c = canvas.Canvas(str(target), pagesize=letter, invariant=1)
    from reportlab.lib.utils import ImageReader
    c.drawImage(ImageReader(buffer), 0, 0, W, H)
    c.save()


APEX_ADDR = "2200 Kinzie Ave, Chicago, IL 60612"
BRIGHT_ADDR = "415 Corrugate Lane, Aurora, IL 60505"

SAMPLES = [
    {
        "file": "01_apex_clean.pdf", "kind": "Happy path", "expected": "APPROVED",
        "title": "Clean invoice", "story": "Supplier, bank account, PO, quantities, prices and tax all tie out.",
        "spec": {
            "vendor": "V001", "layout": "band", "accent": "#1f4e79", "address": APEX_ADDR,
            "number": "APX-2026-1042", "date": "November 18, 2026", "po_label": "PO Number: PO-4501",
            "rows": [("Hex bolts M8, box of 100", 40, 18.50, 740.00),
                     ("Safety gloves nitrile, pair", 200, 3.20, 640.00),
                     ("Cutting discs 4.5 inch", 150, 2.40, 360.00)],
            "totals": [("Subtotal", 1740.00), ("Sales Tax (8%)", 139.20), ("Total Due", 1879.20)],
        },
    },
    {
        "file": "02_brightline_bank_change.pdf", "kind": "Edge case 1", "expected": "HOLD",
        "title": "Changed bank account", "story": "Ties out perfectly to the PO, but asks to be paid somewhere new.",
        "spec": {
            "vendor": "V002", "layout": "classic", "accent": "#7a3b12", "address": BRIGHT_ADDR,
            "number": "BL-77310", "date": "20 Nov 2026", "po_label": "P.O. #4502",
            "rows": [("Corrugated cartons 12x10x8", 5000, 0.84, 4200.00),
                     ("Pallet wrap rolls 500mm", 120, 11.00, 1320.00)],
            "totals": [("Subtotal", 5520.00), ("Sales Tax (8%)", 441.60), ("Amount Due", 5961.60)],
            "routing": "026009593", "account": "8834 1200 5567",
            "bank_note": "Please note: our banking details have recently changed.",
        },
    },
    {
        "file": "03_delta_resubmitted.pdf", "kind": "Edge case 2", "expected": "REJECTED",
        "title": "Paid invoice, resubmitted", "story": "Already paid as DOI-0457. Comes back dated later, written as 'DOI 457'.",
        "spec": {
            "vendor": "V004", "layout": "minimal", "accent": "#35524a", "address": "88 Mercer St, Newark, NJ 07102",
            "number": "DOI 457", "date": "2026-11-24", "po_label": "Your Order 4504",
            "rows": [("Ergonomic task chair", 20, 245.00, 4900.00)],
            "totals": [("Subtotal", 4900.00), ("Tax (8%)", 392.00), ("Total", 5292.00)],
        },
    },
    {
        "file": "04_cobalt_split_po.pdf", "kind": "Edge case 3", "expected": "HOLD",
        "title": "Split PO overrun", "story": "5 loads at the agreed rate looks fine, but 7 of the 10 were already billed.",
        "spec": {
            "vendor": "V003", "layout": "band", "accent": "#23395d", "address": "900 Dock Street, Dallas, TX 75207",
            "number": "CL-8847", "date": "Nov 25, 2026", "po_label": "PO Number: PO-4503",
            "rows": [("Full truckload freight Chicago to Dallas, per load", 5, 1200.00, 6000.00)],
            "totals": [("Subtotal", 6000.00), ("Total Due", 6000.00)],
        },
    },
    {
        "file": "05_evergreen_scanned_no_po.pdf", "kind": "Edge case 4", "expected": "REVIEW", "scanned": True,
        "title": "Scanned, no PO number", "story": "A photographed-quality image with no PO reference. Needs vision and inference.",
        "spec": {
            "vendor": "V005", "layout": "classic", "accent": "#1d5c3a", "address": "17 Harborview Rd, Tampa, FL 33605",
            "number": "EG-3391", "date": "19 Nov 2026",
            "rows": [("Industrial degreaser 200L drum", 12, 385.00, 4620.00),
                     ("Acid neutralizer 25kg bag", 20, 64.00, 1280.00)],
            "totals": [("Subtotal", 5900.00), ("Sales Tax (6%)", 354.00), ("Total Due", 6254.00)],
        },
    },
    {
        "file": "06_brightline_tax_inclusive.pdf", "kind": "Variation", "expected": "APPROVED",
        "title": "Tax inside prices, small variance", "story": "Prices include tax and one is 1.2% high: inside tolerance.",
        "spec": {
            "vendor": "V002", "layout": "classic", "accent": "#7a3b12", "address": BRIGHT_ADDR,
            "number": "BL-77342", "date": "23 Nov 2026", "po_label": "Purchase Order: PO-4508",
            "rows": [("Kraft paper tape 48mm roll", 400, 2.7324, 1092.96),
                     ("Biodegradable void fill, bag", 40, 19.44, 777.60)],
            "totals": [("Total Due", 1870.56)],
            "tax_note": "Prices include 8% sales tax (Tax: $138.56).",
        },
    },
    {
        "file": "07_apex_no_invoice_number.pdf", "kind": "Variation", "expected": "HOLD",
        "title": "No invoice number", "story": "Critical information missing. Drafts the supplier email.",
        "spec": {
            "vendor": "V001", "layout": "band", "accent": "#1f4e79", "address": APEX_ADDR,
            "number": None, "date": "November 26, 2026", "po_label": "PO Number: PO-4507",
            "rows": [("Respirator cartridges", 60, 7.75, 465.00), ("Foam ear plugs, box of 200", 25, 14.00, 350.00)],
            "totals": [("Subtotal", 815.00), ("Sales Tax (8%)", 65.20), ("Total Due", 880.20)],
        },
    },
    {
        "file": "08_unknown_supplier.pdf", "kind": "Variation", "expected": "REJECTED",
        "title": "Unknown supplier", "story": "A polished invoice from a company that was never onboarded.",
        "spec": {
            "vendor": None, "layout": "minimal", "accent": "#4b2e83", "address": "500 Market St, Wilmington, DE 19801",
            "vendor_data": {"name": "Summit Peak Advisory Group", "tax_id": "88-4410952", "routing": "031100209",
                            "account": "5500983321", "terms_days": 7},
            "number": "SP-0099", "date": "2026-11-27",
            "rows": [("Strategic advisory retainer, November", 1, 4800.00, 4800.00)],
            "totals": [("Total Due", 4800.00)],
        },
    },
]


def main():
    OUT.mkdir(exist_ok=True)
    for sample in SAMPLES:
        path = OUT / sample["file"]
        if sample.get("scanned"):
            source = OUT / "_scan_source.pdf"
            invoice(source, sample["spec"])
            scan(source, path)
            source.unlink()
        else:
            invoice(path, sample["spec"])
        print("wrote", path.name)
    manifest = [{k: s[k] for k in ("file", "kind", "expected", "title", "story")} for s in SAMPLES]
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
