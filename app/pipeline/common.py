"""Shared helpers: reference data, money handling and the Check record."""
import json
import re
from dataclasses import asdict, dataclass, field
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from difflib import SequenceMatcher
from functools import lru_cache
from pathlib import Path

DATA_DIR = Path(__file__).resolve().parent.parent / "data"

# Order matters: the strongest effect across all checks becomes the decision.
EFFECTS = ["none", "review", "hold", "reject"]


@lru_cache
def reference(name: str):
    return json.loads((DATA_DIR / f"{name}.json").read_text(encoding="utf-8"))


def policy() -> dict:
    return reference("policy")


def vendor_by_id(vendor_id):
    return next((v for v in reference("vendors") if v["id"] == vendor_id), None)


def po_by_number(po_number):
    return next((p for p in reference("purchase_orders") if p["po_number"] == po_number), None)


def D(value):
    """Parse anything money-like into a Decimal, or None."""
    if value is None or value == "":
        return None
    try:
        parsed = Decimal(re.sub(r"[,$\s%]|USD", "", str(value)))
    except InvalidOperation:
        return None
    return parsed if parsed.is_finite() else None


def money(value) -> str:
    if value is None:
        return "n/a"
    amount = D(value).quantize(Decimal("0.01"), ROUND_HALF_UP)
    sign = "-" if amount < 0 else ""
    return f"{sign}${abs(amount):,.2f}"


def num(value) -> str:
    """Quantity formatting: 40 not 40.0000."""
    parsed = D(value)
    if parsed is None:
        return "n/a"
    return f"{parsed.normalize():,f}"


def po_total(po) -> Decimal:
    return sum((D(l["qty"]) * D(l["unit_price"]) for l in po["lines"]), Decimal(0))


def similarity(a: str, b: str) -> float:
    """Blend of word overlap and character similarity; tolerant of word order."""
    def words(s):
        return {w.rstrip("s") for w in re.findall(r"[a-z0-9]+", (s or "").lower())}

    wa, wb = words(a), words(b)
    if not wa or not wb:
        return 0.0
    overlap = len(wa & wb) / min(len(wa), len(wb))
    chars = SequenceMatcher(None, " ".join(sorted(wa)), " ".join(sorted(wb))).ratio()
    return round(0.6 * overlap + 0.4 * chars, 3)


def normalise_invoice_number(value) -> str:
    """'DOI-0457', 'doi 457' and 'DOI/00457' are the same invoice."""
    tokens = re.findall(r"[A-Z]+|\d+", str(value or "").upper())
    return "-".join(str(int(t)) if t.isdigit() else t for t in tokens)


def digits(value) -> str:
    return re.sub(r"\D", "", str(value or ""))


@dataclass
class Check:
    id: str
    title: str
    status: str  # pass | warn | fail | info
    summary: str
    effect: str = "none"  # none | review | hold | reject
    action: str = ""  # what would clear this
    facts: list = field(default_factory=list)  # [[label, value], ...]

    def to_dict(self):
        return asdict(self)
