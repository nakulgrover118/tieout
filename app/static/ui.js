// Shared helpers: escaping, formatting, the API client, status language and icons.

export const $ = (sel, root = document) => root.querySelector(sel);

// Everything read from an invoice is untrusted: escape before it touches the DOM.
export const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const money = v => (v === null || v === undefined || v === "" || isNaN(v))
  ? "–" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(v);

// Invoice dates are plain calendar days; parsing them as UTC would shift them.
export function day(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || "");
  if (!match) return value || "";
  return new Date(+match[1], match[2] - 1, +match[3]).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export const when = iso => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export const seconds = ms => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export async function api(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error("Cannot reach TieOut. Check your connection and try again.");
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body.detail === "string" ? body.detail : `Request failed (${response.status}). Check the inputs and try again.`);
  }
  return response.json();
}

export function toast(message, tone = "info") {
  const el = $("#toast");
  el.textContent = message;
  el.className = tone;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 4500);
}

const PATHS = {
  check: '<path d="M5 13l4 4L19 7"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  left: '<path d="m15 18-6-6 6-6"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a1 1 0 0 1 1-1h9"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
};

export const icon = name => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${PATHS[name] || ""}</svg>`;

// Status always ships as icon + word, never colour alone.
export const STATUS = {
  APPROVED: { text: "Approved", icon: "check", tone: "good" },
  REVIEW: { text: "Needs review", icon: "eye", tone: "warn" },
  HOLD: { text: "On hold", icon: "pause", tone: "hold" },
  REJECTED: { text: "Rejected", icon: "x", tone: "bad" },
  ERROR: { text: "Failed", icon: "alert", tone: "neutral" },
  RUNNING: { text: "Processing", icon: "clock", tone: "neutral" },
};

export const statusOf = s => STATUS[s] || STATUS.RUNNING;

export const badge = s => {
  const m = statusOf(s);
  return `<span class="badge tone-${m.tone}">${icon(m.icon)}${m.text}</span>`;
};

export const isOpen = status => status === "REVIEW" || status === "HOLD";

// A few words naming what each check found.
export const TOPIC = {
  same_file: "Same file already processed", duplicate: "Duplicate invoice", bank_details: "Bank account changed",
  balance: "Over PO balance", quantity: "Quantity or receipt problem", price: "Price above PO",
  po_match: "No valid purchase order", po_status: "Purchase order not open", currency: "Wrong currency",
  vendor_known: "Unknown supplier", vendor_status: "Blocked supplier", vendor_identity: "Supplier identity mismatch",
  required_fields: "Required field missing", arithmetic: "Numbers do not add up", credit_note: "Credit note",
  date: "Invoice date query", bill_to: "Not addressed to us", grounding: "AI read not verified",
  legibility: "Hard to read", approval_limit: "Above approval limit", tax: "Unusual tax rate",
  lines: "Lines not on the PO", shipping: "Shipping not on the PO", reader: "Could not read the document",
  file: "File could not be opened", reconcile: "Could not reconcile",
};

const REVIEW_TOPIC = { duplicate: "Possible duplicate", po_match: "Purchase order guessed" };

export const topic = (id, status) => (status === "REVIEW" && REVIEW_TOPIC[id]) || TOPIC[id] || "Needs a person";

// One line for a list row; the full sentence lives on the invoice page.
export function shortReason(run) {
  if (run.status === "ERROR") return "Processing failed";
  if (!run.auto_status) return "Processing";
  const ids = [...new Set(run.decided_by)];
  if (!ids.length) {
    if (run.auto_status !== "APPROVED") return run.headline || "";
    return (run.headline || "").startsWith("Approved with") ? "Small variance, within tolerance" : "All checks passed";
  }
  const first = topic(ids[0], run.auto_status);
  return ids.length > 1 ? `${first} +${ids.length - 1} more` : first;
}

export const errorState = (message, action = '<button class="btn" data-retry>Try again</button>') =>
  `<div class="empty-state" role="alert"><span class="empty-icon tone-bad">${icon("alert")}</span>
    <h2>Something went wrong</h2><p>${esc(message)}</p>${action}</div>`;

export const skeleton = (rows = 4) =>
  `<div class="skeleton" role="status" aria-label="Loading">${"<span></span>".repeat(rows)}</div>`;
