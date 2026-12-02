# TieOut: invoice decisions you can audit

ASA case study, **PS-1: invoice processing, from PDF to decision**.

Upload a vendor invoice. TieOut reads it, checks it against the supplier list, purchase orders and payment history, and returns **Approve**, **Review**, **Hold** or **Reject**, with every check visible, the reason in plain English and a drafted next step. Nothing is paid or emailed automatically.

## Design in one line

**The AI reads; rules decide.** The model only transcribes the page. It never sees the purchase orders or the policy, so an invoice cannot talk it into an approval, the same input always gets the same outcome, and every outcome traces to a rule.

See [docs/PROCESS_MAP.md](docs/PROCESS_MAP.md) for the flow and every decision point.

## Screens

| Screen | What it is for |
|---|---|
| **Inbox** | Invoices waiting on a person, with the reason for each |
| **Review** (open any invoice) | The document beside the decision: what was found, why it matters, what to do, then Approve or Reject. Stages, extracted fields and history are one tab away |
| **All invoices** | The dashboard of past runs: totals, decision mix, filters and search |
| **Vendors** | Suppliers, purchase order balances and payment history |
| **Activity** | Automatic checks and every reviewer decision |
| **Settings** | How decisions are made, the policy values and the demo reset |

The due date shown is the one on the document or, failing that, the invoice date plus the supplier's terms on file (labelled "from supplier terms"). On a digital PDF a date the AI returns is kept only if it appears in the file's text; on a scan it cannot be checked and is labelled "read from the scan".

## Edge cases

| # | Scenario | Why it is hard | Outcome |
|---|----------|----------------|---------|
| 1 | Bank account changed on an otherwise perfect invoice | Every amount matches. This is payment redirection fraud. | **Hold**, verify by phone on the number on file |
| 2 | Paid invoice resubmitted as `DOI 457` instead of `DOI-0457`, with a new date | Exact matching misses it | **Reject**, quoting when it was paid |
| 3 | Split PO overrun | The invoice is correct on its own; it fails only once earlier billing is counted | **Hold**, PO change order or credit note |
| 4 | Scanned image with no PO number | Needs vision to read and judgement to find the PO | **Review**, with the inferred PO and fit scores |

Also included: tax embedded in prices with a small in-tolerance variance (approve), missing invoice number (hold), unknown supplier (reject). The code also handles billing before goods receipt, wrong or foreign PO numbers, totals that do not add up, blocked suppliers, non-invoices, unreadable files and amounts above the approval limit.

## Run it locally

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
Copy-Item .env.example .env   # then paste a free key from https://aistudio.google.com/apikey
.\.venv\Scripts\python.exe -m uvicorn app.main:app --port 8000
```

Open http://localhost:8000.

Without a key the app still runs: a backup text parser reads digital PDFs, and scans are sent to a person.

```powershell
.\.venv\Scripts\python.exe -m pytest -q            # offline tests
.\.venv\Scripts\python.exe scripts\check_ai.py     # all samples through the real model
.\.venv\Scripts\python.exe scripts\generate_samples.py
```

## Deploy (Render, free)

1. Push this folder to a GitHub repository.
2. On https://dashboard.render.com choose **New > Blueprint** and pick the repository. `render.yaml` creates the web service and a Postgres database.
3. Paste the Gemini key when asked for `GEMINI_API_KEY`.

Free tier limits: the service sleeps after 15 idle minutes (about a minute to wake), and Render's free Postgres expires 30 days after creation.

## Layout

```
app/main.py              HTTP API, background runs, reviewer actions
app/db.py                run history (SQLite locally, Postgres hosted)
app/pipeline/extract.py  file intake, AI reader, backup parser, grounding check
app/pipeline/checks.py   all accounts-payable rules (no AI)
app/pipeline/decide.py   decision and drafted next step
app/pipeline/runner.py   the eight stages
app/data/*.json          suppliers, purchase orders, paid invoices, policy
app/static/app.js        navigation and starting a run (plain JavaScript modules, no build step)
app/static/review.js     review workspace: document viewer, findings, approve and reject
app/static/pages.js      inbox, all invoices, vendors, activity, settings
app/static/ui.js         formatting, status language, icons, API client
app/static/styles.css    design tokens, components and responsive layout
```

## Assumptions

- Buyer is a fictional US company; currency is USD. All suppliers, invoices and bank numbers are made up.
- PO amounts are pre-tax, so comparisons use the pre-tax invoice amount.
- JSON files stand in for the ERP. Goods receipts are a received quantity per PO line (three-way match).
- Tolerances: unit price +2%; PO overage the lower of 2% and $100; manager sign-off above $10,000. All in `app/data/policy.json`.
- An inferred PO is never auto-approved.
- Only approved invoices consume PO balance; pending ones still count for duplicate detection.

## Known limits, and what I would build next

- **No sign-in.** Anyone with the link can upload, approve or reset. Production needs roles, and approver must differ from uploader.
- **Intake is manual.** Next: watch the AP mailbox and split multi-invoice PDFs.
- **ERP is static.** Next: read the live vendor master and PO ledger, and write the payment instruction back.
- **Samples are single page**, and the backup parser handles simple tables only.
- **Grounding check covers digital PDFs.** Scans rely on the arithmetic cross-check and on rules that route doubt to a person.
- **Credit notes** go to a person rather than being netted automatically.
- **Free AI tier** may use submitted content to improve the provider's products, so only synthetic invoices belong here.
