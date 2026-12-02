"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
// Everything read from an invoice is untrusted: escape before it touches the DOM.
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = v => (v === null || v === undefined || v === "" || isNaN(v))
  ? "–" : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(v);
const when = iso => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const STATUS = {
  APPROVED: { icon: "✓", text: "Approved", color: "var(--good)" },
  REVIEW: { icon: "?", text: "Needs review", color: "var(--warn)" },
  HOLD: { icon: "‖", text: "On hold", color: "var(--serious)" },
  REJECTED: { icon: "✕", text: "Rejected", color: "var(--critical)" },
  ERROR: { icon: "!", text: "Error", color: "#999" },
  RUNNING: { icon: "…", text: "Running", color: "#999" },
};
const chip = s => {
  const m = STATUS[s] || STATUS.RUNNING;
  return `<span class="chip s-${esc(s || "RUNNING")}"><i>${m.icon}</i>${m.text}</span>`;
};
const ICON = { pass: "✓", warn: "!", fail: "✕", info: "i" };
const REVEAL_MS = 550; // stages appear one at a time so a viewer can follow

let watching = null; // id of the run on screen
let filter = "ALL";

async function api(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(typeof body.detail === "string" ? body.detail : `Request failed (${response.status}). Check the inputs and try again.`);
  }
  return response.json();
}

function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 4500);
}

/* ---------- routing ---------- */
function route() {
  const [view, id] = (location.hash.slice(1) || "process").split("/");
  const name = ["process", "dashboard", "reference", "rules", "run"].includes(view) ? view : "process";
  const shown = name === "run" ? "process" : name;
  document.querySelectorAll(".view").forEach(s => (s.hidden = s.id !== `view-${shown}`));
  document.querySelectorAll("#nav a").forEach(a => a.classList.toggle("active", a.dataset.view === shown));
  watching = null;
  $("#picker").hidden = name === "run";
  $("#run").hidden = name !== "run";
  if (name === "run") openRun(id);
  if (name === "process") loadSamples();
  if (name === "dashboard") loadDashboard();
  if (name === "reference") loadReference();
  if (name === "rules") loadRules();
  refreshQueue();
  window.scrollTo(0, 0);
}

/* ---------- start a run ---------- */
async function startRun(body) {
  try {
    const { id } = await api("/api/runs", { method: "POST", body });
    sessionStorage.setItem("animate", id);
    location.hash = `run/${id}`;
  } catch (error) {
    toast(error.message);
  }
}

function runFile(file) {
  if (!file) return;
  const form = new FormData();
  form.append("file", file);
  startRun(form);
}

async function loadSamples() {
  const samples = await api("/api/samples");
  $("#samples").innerHTML = samples.map(s => `
    <button class="sample" data-sample="${esc(s.file)}">
      <span class="kind">${esc(s.kind)}</span>
      <strong>${esc(s.title)}</strong>
      <p>${esc(s.story)}</p>
      <span class="meta">
        <span>${s.processed ? "Already processed: will show as duplicate" : esc(s.file)}</span>
        <a href="/api/samples/${encodeURIComponent(s.file)}" target="_blank" rel="noopener" data-view-pdf>View PDF</a>
      </span>
    </button>`).join("");
}

/* ---------- run view ---------- */
async function openRun(id) {
  watching = id;
  const animate = sessionStorage.getItem("animate") === id;
  sessionStorage.removeItem("animate");
  const box = $("#run");
  box.innerHTML = `<div class="card empty">Loading run…</div>`;
  let revealed = animate ? 0 : Infinity;
  let last = "";

  while (watching === id) {
    let run;
    try {
      run = await api(`/api/runs/${encodeURIComponent(id)}`);
    } catch (error) {
      box.innerHTML = `<div class="card empty">${esc(error.message)} <a href="#process">Start again</a></div>`;
      return;
    }
    if (watching !== id) return;
    const finished = run.stages.filter(s => s.state === "done" || s.state === "skipped").length;
    const complete = run.state !== "running" && revealed >= run.stages.length;
    const key = `${run.state}|${revealed}|${finished}|${run.final_status}|${(run.audit || []).length}`;
    if (key !== last) {
      renderRun(run, revealed, complete);
      last = key;
    }
    if (complete) break;
    await new Promise(r => setTimeout(r, REVEAL_MS));
    if (revealed < finished) revealed += 1;
    else if (run.state !== "running") revealed = Infinity;
  }
  refreshQueue();
}

// Which stages used AI. Everything else is fixed rules.
function stageTag(stage, run) {
  if (stage.id !== "read") return `<span class="tag">Rules</span>`;
  const meta = run.meta || {};
  const backup = meta.fallback_reason && !(meta.engine || "").startsWith("AI");
  return backup ? `<span class="tag">Backup reader</span>` : `<span class="tag ai">AI</span>`;
}

const factsHtml = facts => `<dl class="facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;

// Passed stages fold to one line; warnings and failures start open.
function stageHtml(stage, index, revealed, running, run, opened) {
  let state = stage.state;
  if (index >= revealed && state !== "pending") state = index === revealed && running ? "running" : "pending";
  const done = state === "done";
  const cls = done ? stage.outcome : state;
  const icon = done ? ICON[stage.outcome] : state === "running" ? "" : index + 1;
  const time = done ? `<small>${stage.ms < 1000 ? stage.ms + " ms" : (stage.ms / 1000).toFixed(1) + " s"}</small>` : "";
  const title = `<h3><span>${esc(stage.title)}</span>${stageTag(stage, run)}${time}</h3>`;
  let body;
  if (done && stage.checks.length) {
    const open = opened[stage.id] ?? stage.outcome !== "pass";
    body = `<details data-key="${esc(stage.id)}" ${open ? "open" : ""}>
      <summary>${title}<div class="hint brief">${esc(stage.summary)}</div><div class="hint what">${esc(stage.hint)}</div></summary>
      <ul class="checks">${stage.checks.map(c => `
        <li class="check ${esc(c.status)}"><i>${ICON[c.status] || "·"}</i><div><b>${esc(c.title)}.</b>${esc(c.summary)}
          ${c.facts.length ? factsHtml(c.facts) : ""}
        </div></li>`).join("")}</ul>
      ${stage.id === "reconcile" ? linesHtml(run) : ""}
    </details>`;
  } else {
    const text = done ? stage.summary : state === "skipped" ? "Not run" : stage.hint + (state === "running" ? "…" : "");
    body = `${title}<div class="hint">${esc(text)}</div>`;
  }
  return `<li class="stage ${esc(cls)}"><div class="dot">${icon}</div><div class="body">${body}</div></li>`;
}

// Holds the verdict's place while the stages run, so the page does not leap.
function pendingHtml(run, revealed) {
  const active = run.stages.findIndex(s => s.state === "running" || s.state === "pending");
  const index = Math.min(revealed, active < 0 ? Infinity : active, run.stages.length - 1);
  const stage = run.stages[index];
  return `<div class="verdict pending" role="status">
    <div class="label">Checking this invoice…</div>
    <p class="headline">Step ${index + 1} of ${run.stages.length}: ${esc(stage.title)}. ${esc(stage.hint)}.</p>
    <div class="progress">${run.stages.map((s, i) => `<span class="${i < index ? esc(s.outcome || "skipped") : i === index ? "now" : ""}"></span>`).join("")}</div>
    <p class="wait">The decision and the evidence for it will appear here.</p>
  </div>`;
}

function verdictHtml(run, opened) {
  const d = run.decision, m = d.next_step;
  const latest = (run.audit || []).at(-1);
  // The figures behind the decision, taken from the checks that decided it.
  const evidence = run.stages.flatMap(s => s.checks).filter(c => d.decided_by.includes(c.id) && c.effect !== "none" && c.facts.length);
  const others = d.reasons.filter(r => r !== d.headline);
  return `<div class="verdict ${esc(d.status)}">
    ${latest ? `<div class="sub"><b>Automatic decision shown below.</b> ${esc(latest.reviewer)} has since ${esc(latest.action.toLowerCase())} this invoice.</div>` : ""}
    <div class="label">${STATUS[d.status].icon} ${esc(d.label)}</div>
    <p class="headline">${esc(d.headline)}</p>
    ${evidence.map(c => `<dl class="evidence" aria-label="${esc(c.title)}">${c.facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`).join("")}
    ${d.status === "APPROVED"
      ? `<p class="verified">${d.tally.passed} checks passed${d.tally.flagged ? `, ${d.tally.flagged} noted inside tolerance` : ""}. Open any stage below for the detail.</p>`
      : `<h3>What happens next</h3><ul>${d.actions.map(a => `<li>${esc(a)}</li>`).join("")}</ul>
         ${others.length ? `<h3>Also found</h3><ul>${others.map(r => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}`}
    <details class="message" data-key="draft" ${opened.draft ? "open" : ""}>
      <summary><b>View draft: ${esc(m.kind.toLowerCase())}</b> <span class="to">to ${esc(m.to)}, not sent</span></summary>
      <header>
        <div class="to">Subject: ${esc(m.subject)}</div>
        <button class="ghost" data-copy>Copy</button>
      </header>
      <pre id="draft">${esc(m.body)}</pre>
    </details>
  </div>`;
}

function reviewHtml(run) {
  const audit = (run.audit || []).map(a => `<li>
      <b>${esc(a.action)}</b> by ${esc(a.reviewer)} · ${when(a.at)} · was ${esc(STATUS[a.was]?.text || a.was)}<br>
      “${esc(a.note)}”${a.warning ? `<div class="warning">${esc(a.warning)}</div>` : ""}</li>`).join("");
  const open = run.final_status === "REVIEW" || run.final_status === "HOLD";
  if (!open && !audit) return "";
  const canApprove = run.vendor_id && run.extraction && run.extraction.total !== null;
  return `<div class="card review">
    <h3>${open ? "Your call: a person releases or rejects this" : "Audit trail"}</h3>
    ${open ? `<form id="review-form" data-id="${esc(run.id)}">
      <input type="text" name="reviewer" placeholder="Your name" required minlength="2" maxlength="60" aria-label="Your name">
      <input type="text" name="note" placeholder="Why? (recorded in the audit trail)" required minlength="5" maxlength="500" aria-label="Reason">
      <button name="action" value="approve" ${canApprove ? "" : "disabled title='Nothing verified to pay'"}>Approve</button>
      <button name="action" value="reject" class="danger">Reject</button>
    </form>` : ""}
    ${audit ? `<ul class="audit">${audit}</ul>` : ""}
  </div>`;
}

function extractionHtml(run) {
  const x = run.extraction;
  if (!x) return "";
  const account = String(x.bank_account || "").replace(/\D/g, "");
  const fields = [
    ["Supplier", x.vendor_name], ["Tax ID", x.vendor_tax_id], ["Invoice number", x.invoice_number],
    ["Invoice date", x.invoice_date], ["PO as written", x.po_reference],
    ["Matched PO", run.po_number ? run.po_number + (run.po_source === "inferred" ? " (inferred)" : "") : null],
    ["Pre-tax amount", run.net === null ? null : money(run.net)], ["Tax", x.tax_amount === null ? null : money(x.tax_amount)],
    ["Total", x.total === null ? null : money(x.total)], ["Bank account", account ? "ending " + account.slice(-4) : null],
  ];
  return `<div class="card">
    <h3>What was read</h3>
    <p class="hint" style="font-size:12px;color:var(--muted)">By ${esc(run.meta.engine)}</p>
    <dl class="fields">${fields.map(([k, v]) => `<div><dt>${k}</dt><dd class="${v ? "" : "none"}">${v ? esc(v) : "not found"}</dd></div>`).join("")}</dl>
  </div>`;
}

function linesHtml(run) {
  if (!run.line_table || !run.line_table.length) return "";
  const good = ["match", "within tolerance"];
  return `<div class="lines"><h4>Line by line against ${esc(run.po_number)}</h4><div class="scroll"><table>
    <thead><tr><th>Invoice line</th><th class="n">Now</th><th class="n">Before</th><th class="n">Ordered</th><th class="n">Received</th><th class="n">Price</th><th class="n">PO price</th><th>Result</th></tr></thead>
    <tbody>${run.line_table.map(r => `<tr>
      <td>${esc(r.item)}</td><td class="n">${r.qty ?? "–"}</td><td class="n">${r.billed_before ?? "–"}</td><td class="n">${r.ordered ?? "–"}</td>
      <td class="n">${r.received ?? "–"}</td><td class="n">${r.price === undefined ? "–" : money(r.price)}</td><td class="n">${r.po_price === undefined ? "–" : money(r.po_price)}</td>
      <td class="${good.includes(r.result) ? "" : "bad"}">${good.includes(r.result) ? "✓" : "✕"} ${esc(r.result)}</td></tr>`).join("")}
    </tbody></table></div></div>`;
}

function renderRun(run, revealed, complete) {
  const box = $("#run");
  const running = run.state === "running" || revealed < run.stages.length;
  const status = complete ? run.final_status : "RUNNING";
  // Keep the preview image element between redraws so it does not flicker.
  const oldImage = box.querySelector(`img[data-run="${CSS.escape(run.id)}"]`);
  // Keep whatever the viewer opened or closed.
  const opened = Object.fromEntries([...box.querySelectorAll("details[data-key]")].map(d => [d.dataset.key, d.open]));
  const outcome = run.state === "error"
    ? `<div class="verdict REJECTED"><div class="label">This run failed</div><p class="headline">Something broke while processing. Nothing was approved. Please run it again.</p></div>`
    : complete && run.decision ? verdictHtml(run, opened) + reviewHtml(run) : pendingHtml(run, revealed);
  box.innerHTML = `
    <div class="run-head">
      <button class="ghost" onclick="location.hash='process'">← New invoice</button>
      <div><h1>${esc(run.filename)}</h1><div class="sub">Run ${esc(run.id)} · ${when(run.created_at)}</div></div>
      ${chip(status)}
    </div>
    ${outcome}
    <div class="columns">
      <div class="card"><ol class="timeline">${run.stages.map((s, i) => stageHtml(s, i, revealed, running, run, opened)).join("")}</ol></div>
      <div class="side">
        <div class="card doc">
          <h3>The document <a href="/api/runs/${esc(run.id)}/file" target="_blank" rel="noopener" style="font-weight:400;float:right">Open original</a></h3>
          <img data-run="${esc(run.id)}" src="/api/runs/${esc(run.id)}/preview" alt="First page of the uploaded invoice" onerror="this.replaceWith('No preview available.')">
        </div>
        ${revealed >= 2 ? extractionHtml(run) : ""}
      </div>
    </div>`;
  if (oldImage) box.querySelector("img[data-run]")?.replaceWith(oldImage);
}

/* ---------- dashboard ---------- */
// A few words for the check that decided it; the full sentence is on the run page.
const SHORT = {
  same_file: "Same file already processed", duplicate: "Duplicate invoice", bank_details: "Bank account changed",
  balance: "Over PO balance", quantity: "Quantity or receipt problem", price: "Price above PO",
  po_match: "No valid PO", po_status: "PO not open", currency: "Wrong currency", vendor_known: "Unknown supplier",
  vendor_status: "Blocked supplier", vendor_identity: "Supplier identity mismatch",
  required_fields: "Required field missing", arithmetic: "Numbers do not add up", credit_note: "Credit note",
  date: "Invoice date query", bill_to: "Not addressed to us", grounding: "AI read not verified",
  legibility: "Hard to read", approval_limit: "Above approval limit", tax: "Unusual tax rate",
  lines: "Lines not on the PO", shipping: "Shipping not on the PO",
};
const SHORT_REVIEW = { duplicate: "Possible duplicate", po_match: "PO guessed, needs confirming" };

function shortReason(r) {
  if (r.status === "ERROR") return "Run failed";
  if (!r.auto_status) return "Processing";
  const ids = [...new Set(r.decided_by)];
  if (!ids.length) {
    if (r.auto_status !== "APPROVED") return r.headline || "";
    return (r.headline || "").startsWith("Approved with") ? "Small variance, in tolerance" : "All checks passed";
  }
  const first = (r.auto_status === "REVIEW" && SHORT_REVIEW[ids[0]]) || SHORT[ids[0]] || "A check needs a person";
  return ids.length > 1 ? `${first} +${ids.length - 1} more` : first;
}

async function loadDashboard() {
  const box = $("#view-dashboard");
  const runs = await api("/api/runs");
  const done = runs.filter(r => r.status && r.status !== "ERROR");
  const sum = list => list.reduce((t, r) => t + (Number(r.total) || 0), 0);
  const by = s => done.filter(r => r.status === s);
  const waiting = [...by("REVIEW"), ...by("HOLD")];
  const stopped = [...waiting, ...by("REJECTED")];
  const straight = done.filter(r => r.auto_status === "APPROVED").length;
  const tile = (label, value, note) => `<div class="card tile"><div class="label">${label}</div><div class="value">${value}</div><div class="note">${note}</div></div>`;
  const order = ["APPROVED", "REVIEW", "HOLD", "REJECTED"];
  const shown = runs.filter(r => filter === "ALL" || r.status === filter || (filter === "QUEUE" && ["REVIEW", "HOLD"].includes(r.status)));

  box.innerHTML = `
    <h1>Dashboard</h1>
    <div class="tiles">
      ${tile("Invoices processed", done.length, "since the last reset")}
      ${tile("Approved with no human touch", done.length ? Math.round(100 * straight / done.length) + "%" : "–", `${straight} of ${done.length}`)}
      ${tile("Cleared to pay", money(sum(by("APPROVED"))), `${by("APPROVED").length} invoice(s)`)}
      ${tile("Stopped before payment", money(sum(stopped)), `${stopped.length} invoice(s) held, queried or rejected`)}
      ${tile("Waiting on a person", waiting.length, money(sum(waiting)))}
    </div>
    ${done.length ? `<div class="card"><h3>Decision mix</h3>
      <div class="mix">${order.filter(s => by(s).length).map(s => `<span style="flex:${by(s).length};background:${STATUS[s].color}" title="${STATUS[s].text}: ${by(s).length}"></span>`).join("")}</div>
      <div class="legend">${order.map(s => `<span><i style="background:${STATUS[s].color}"></i>${STATUS[s].icon} ${STATUS[s].text}: <b>${by(s).length}</b></span>`).join("")}</div>
    </div>` : ""}
    <div class="filters">${[["ALL", "All runs"], ["QUEUE", "Needs a person"], ["APPROVED", "Approved"], ["REVIEW", "Review"], ["HOLD", "Hold"], ["REJECTED", "Rejected"]]
      .map(([k, t]) => `<button data-filter="${k}" class="${filter === k ? "active" : ""}">${t}</button>`).join("")}</div>
    <div class="card scroll">
      ${shown.length ? `<table>
        <thead><tr><th>When</th><th>Supplier</th><th>Invoice</th><th>PO</th><th class="n">Amount</th><th>Status</th><th>Why</th><th class="n">Time</th></tr></thead>
        <tbody>${shown.map(r => `<tr class="click" data-open="${esc(r.id)}" tabindex="0">
          <td style="white-space:nowrap">${when(r.created_at)}</td>
          <td>${esc(r.supplier || r.filename)}</td><td>${esc(r.invoice_number || "–")}</td><td style="white-space:nowrap">${esc(r.po_number || "–")}</td>
          <td class="n">${money(r.total)}</td>
          <td>${chip(r.status)}${r.reviewed ? `<div style="font-size:11px;color:var(--muted)">by reviewer</div>` : ""}</td>
          <td class="why" title="${esc(r.headline || "")}">${esc(shortReason(r))}</td>
          <td class="n">${r.duration_ms ? (r.duration_ms / 1000).toFixed(1) + " s" : "–"}</td></tr>`).join("")}
        </tbody></table>`
      : `<div class="empty">${runs.length ? "No runs match this filter." : 'No runs yet. <a href="#process">Process an invoice</a>.'}</div>`}
    </div>`;
}

async function refreshQueue() {
  try {
    const runs = await api("/api/runs");
    const n = runs.filter(r => ["REVIEW", "HOLD"].includes(r.status)).length;
    const el = $("#queue-count");
    el.textContent = n;
    el.hidden = !n;
  } catch { /* the badge is a nicety */ }
}

/* ---------- reference and rules ---------- */
async function loadReference() {
  const d = await api("/api/reference");
  $("#view-reference").innerHTML = `
    <h1>What invoices are checked against</h1>
    <p style="color:var(--ink-2)">Stands in for the ERP. PO balances move as invoices are approved.</p>
    <h2>Purchase orders</h2>
    <div class="card scroll"><table>
      <thead><tr><th>PO</th><th>Supplier</th><th>Buyer</th><th>Lines (ordered · billed · price)</th><th class="n">Value</th><th>Billed</th><th class="n">Remaining</th></tr></thead>
      <tbody>${d.purchase_orders.map(p => `<tr>
        <td style="white-space:nowrap"><b>${esc(p.po_number)}</b></td><td>${esc(p.supplier)}</td><td>${esc(p.owner)}</td>
        <td>${p.lines.map(l => `<div>${esc(l.description)} <span style="color:var(--muted)">(${l.qty} · ${l.billed_qty} · ${money(l.unit_price)})</span></div>`).join("")}</td>
        <td class="n">${money(p.value)}</td>
        <td><div class="meter" title="${money(p.billed)} billed"><span style="width:${Math.min(100, 100 * p.billed / p.value)}%"></span></div>
            <div style="font-size:12px;color:var(--muted)">${money(p.billed)} ${p.billed_by.length ? "· " + esc(p.billed_by.join(", ")) : ""}</div></td>
        <td class="n">${p.remaining < 0 ? `${money(0)}<div style="font-size:12px;color:var(--muted)">${money(-p.remaining)} over, within tolerance or approved by a reviewer</div>` : money(p.remaining)}</td></tr>`).join("")}</tbody></table></div>
    <h2>Approved supplier list</h2>
    <div class="card scroll"><table>
      <thead><tr><th>Supplier</th><th>Tax ID</th><th>Bank (on file)</th><th>Phone</th><th class="n">Tax rate</th><th>Status</th></tr></thead>
      <tbody>${d.vendors.map(v => `<tr><td><b>${esc(v.name)}</b></td><td>${esc(v.tax_id)}</td>
        <td>routing ${esc(v.routing)}, ending ${esc(v.account.slice(-4))}</td><td>${esc(v.phone)}</td><td class="n">${v.tax_rate}%</td>
        <td>${v.status === "approved" ? "✓ Approved" : `<span class="bad">✕ Blocked</span><div style="font-size:12px">${esc(v.blocked_reason)}</div>`}</td></tr>`).join("")}</tbody></table></div>
    <h2>Invoices already in the books</h2>
    <div class="card scroll"><table>
      <thead><tr><th>Invoice</th><th>Supplier</th><th>PO</th><th>Dated</th><th class="n">Total</th><th>Paid</th></tr></thead>
      <tbody>${d.register.map(r => `<tr><td>${esc(r.invoice_number)}</td><td>${esc(r.supplier)}</td><td>${esc(r.po_number)}</td>
        <td>${esc(r.invoice_date)}</td><td class="n">${money(r.total)}</td><td>${esc(r.paid_date)}</td></tr>`).join("")}</tbody></table></div>`;
}

async function loadRules() {
  const { policy: p } = await api("/api/reference");
  const step = (title, text) => `<div class="card"><h3>${title}</h3><p>${text}</p></div>`;
  $("#view-rules").innerHTML = `
    <h1>The AI reads. Rules decide.</h1>
    <p style="max-width:800px;color:var(--ink-2)">The model only copies what is printed on the page. It never sees your purchase orders or supplier list and has no say in the outcome.
      Every decision comes from the written rules below, so the same invoice always gets the same answer, and you can see why.</p>
    <h2>The four outcomes (the strongest finding wins)</h2>
    <div class="steps">
      ${step(chip("APPROVED"), "Everything ties out, or differences are inside tolerance. A payment instruction is drafted.")}
      ${step(chip("REVIEW"), "A person can accept it as it is, but it needs their judgement first.")}
      ${step(chip("HOLD"), "Cannot be paid until something specific happens: a phone check, a PO change, a goods receipt, a corrected invoice.")}
      ${step(chip("REJECTED"), "This document must not be paid: duplicate, unknown or blocked supplier, or not an invoice.")}
    </div>
    <h2>The checks</h2>
    <div class="steps">
      ${step("Validate", `Supplier, number, date and total present. Lines, tax and total add up (±${money(p.rounding_tolerance)}). Not future dated or older than ${p.max_invoice_age_days} days. AI values must appear in the PDF's own text.`)}
      ${step("Supplier", "Must be on the approved list and not blocked. Tax ID and name must agree. A bank account different from the one on file is always a hold.")}
      ${step("Duplicates", `Same file, or same invoice number however it is formatted: reject. Same amount within ${p.possible_duplicate_window_days} days: review.`)}
      ${step("PO match", `Use the cited PO. With none cited, score open POs; a match of ${p.po_inference_min_score * 100}%+ with a clear lead is suggested for a person to confirm, never auto-paid.`)}
      ${step("Price and quantity", `Unit price may exceed the PO by ${p.price_tolerance_pct}%. Never bill more than ordered, or before goods are received.`)}
      ${step("PO balance", `Counts everything already billed on the PO. Overage allowed: ${p.po_tolerance_pct}% of the PO, capped at ${money(p.po_tolerance_cap)}.`)}
      ${step("Authority", `Totals above ${money(p.manager_approval_limit)} need a manager. Tax that differs from the supplier's usual rate by more than ${p.tax_rate_tolerance_pts} points is queried.`)}
      ${step("Safety net", "If a check crashes or the document cannot be read, it goes to a person. Failure never means approval.")}
    </div>`;
}

/* ---------- events ---------- */
document.addEventListener("click", async event => {
  const t = event.target;
  if (t.closest("[data-view-pdf]")) return; // let the link open without starting a run
  const sample = t.closest("[data-sample]");
  if (sample) {
    sample.disabled = true;
    const form = new FormData();
    form.append("sample", sample.dataset.sample);
    await startRun(form);
    sample.disabled = false;
  }
  const open = t.closest("[data-open]");
  if (open) location.hash = `run/${open.dataset.open}`;
  const f = t.closest("[data-filter]");
  if (f) { filter = f.dataset.filter; loadDashboard(); }
  if (t.closest("[data-copy]")) {
    navigator.clipboard.writeText($("#draft").textContent).then(() => toast("Draft copied."), () => toast("Could not copy."));
  }
});

document.addEventListener("keydown", e => {
  if (e.key === "Enter" && e.target.matches("[data-open]")) location.hash = `run/${e.target.dataset.open}`;
});

document.addEventListener("submit", async event => {
  if (event.target.id !== "review-form") return;
  event.preventDefault();
  const form = event.target, data = new FormData(form);
  try {
    await api(`/api/runs/${form.dataset.id}/review`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: event.submitter.value, note: data.get("note"), reviewer: data.get("reviewer") }),
    });
    toast("Recorded in the audit trail.");
    openRun(form.dataset.id);
  } catch (error) {
    toast(error.message);
  }
});

$("#file").addEventListener("change", e => { runFile(e.target.files[0]); e.target.value = ""; });
const drop = $("#drop");
["dragover", "dragenter"].forEach(n => drop.addEventListener(n, e => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach(n => drop.addEventListener(n, () => drop.classList.remove("over")));
drop.addEventListener("drop", e => { e.preventDefault(); runFile(e.dataTransfer.files[0]); });

$("#reset").addEventListener("click", async () => {
  if (!confirm("Delete all run history and restore the demo data?")) return;
  await api("/api/reset", { method: "POST" });
  toast("Demo data reset.");
  if (location.hash === "#process" || !location.hash) route(); else location.hash = "process";
});

api("/api/health").then(h => {
  const el = $("#reader-badge");
  el.textContent = h.ai ? "AI reader on" : "Backup reader (no AI key)";
  el.className = `badge ${h.ai ? "on" : "off"}`;
});

window.addEventListener("hashchange", route);
route();
