# Process map

## Today (manual)

Email arrives → AP opens the PDF → hunts for the PO in a spreadsheet → compares by eye → decides → no record of why.

## With TieOut

```mermaid
flowchart TD
    A[Invoice PDF or image] --> B[1 Intake: valid file? text or scan? fingerprint]
    B -- unreadable --> X([Reject])
    B --> C[2 Read: AI transcribes; backup parser if AI is down]
    C -- not an invoice --> X
    C -- cannot read --> R([Review: key by hand])
    C --> D[3 Validate: required fields, arithmetic, dates, AI values really on the page]
    D --> E[4 Supplier: approved? identity consistent? bank account unchanged?]
    E --> F[5 Duplicates: same file, same number, same amount]
    F --> G[6 PO match: cited PO, or score open POs]
    G --> H[7 Reconcile: price, quantity, goods received, PO balance, tax, limit]
    H --> I{8 Strongest finding wins}
    I -- none --> J([Approve: payment instruction])
    I -- review --> K([Review: question to the buyer])
    I -- hold --> L([Hold: what must happen first])
    I -- reject --> M([Reject: reply or alert])
    K --> N[Reviewer approves or rejects, with a reason]
    L --> N
    N --> O[(Audit trail and PO ledger)]
    J --> O
```

A failed check does not stop the run: all remaining checks still execute, so a reviewer sees every problem at once.

## Decision points

| Finding | Outcome |
|---|---|
| Unsupported or corrupt file, not an invoice | Reject |
| Supplier not on approved list, or blocked | Reject |
| Same file, or same invoice number in any format | Reject |
| Bank account differs from the one on file | Hold |
| Tax ID and supplier name disagree | Hold |
| Missing supplier, number, date or total | Hold |
| Lines, tax and total do not add up | Hold |
| PO not found, wrong supplier, closed, or currency mismatch | Hold |
| No PO cited and no confident match | Hold |
| Billed more than ordered, or before goods received | Hold |
| Exceeds remaining PO balance beyond tolerance | Hold |
| No PO cited but one clearly fits | Review |
| Unit price above tolerance, or item not on the PO | Review |
| Same amount as a recent invoice | Review |
| Above approval limit, unusual tax, extra shipping | Review |
| Addressed to someone else, future or very old date | Review |
| AI value not found on the page, or hard to read | Review |
| A check crashes | Review |
| Differences inside tolerance | Approve, and disclose them |

**Review vs Hold.** *Review*: a person could accept the invoice as it stands. *Hold*: something outside AP must happen first.

## Where AI is used, and where it is not

| Step | Tool | Reason |
|---|---|---|
| Reading layouts and scans | Gemini vision with a fixed output schema | Every supplier formats differently |
| Checking what the AI read | Plain code: values must appear in the PDF text | Catches invented numbers |
| All matching and decisions | Plain code and a policy file | Repeatable, testable, auditable |
| Drafting messages | Templates | The wording must state exactly what failed |
