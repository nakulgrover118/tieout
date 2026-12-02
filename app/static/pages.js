// List pages: inbox, upload, all invoices, vendors, activity and settings.
// Each takes the <main> element and a `live()` check so a slow request never
// paints over a page the viewer has already left.
import { $, api, badge, day, esc, icon, isOpen, money, plural, seconds, shortReason, skeleton, STATUS, statusOf, when } from "./ui.js";

const header = (title, sub, action = "") => `<header class="page-head">
  <div><h1>${title}</h1>${sub ? `<p>${sub}</p>` : ""}</div>${action}</header>`;

const newButton = `<a class="btn primary" href="#new">${icon("plus")}New invoice</a>`;

/* ---------- shared invoice row ---------- */
function rowHtml(r) {
  const m = statusOf(r.status);
  const number = r.invoice_number || "No number";
  return `<li><a class="row" href="#run/${esc(r.id)}">
    <span class="row-icon tone-${m.tone}">${icon(m.icon)}</span>
    <span class="row-main"><strong>${esc(r.supplier || r.filename)}</strong><span>${esc(number)} · ${esc(shortReason(r))}</span></span>
    <span class="row-amount"><strong>${money(r.total)}</strong><span>${r.due_date ? `Due ${esc(day(r.due_date))}` : `Received ${when(r.created_at)}`}</span></span>
    <span class="row-status">${badge(r.status)}</span>
  </a></li>`;
}

/* ---------- upload ---------- */
const dropHtml = `<label class="drop" id="drop">
  <input id="file" class="visually-hidden" type="file" accept=".pdf,.png,.jpg,.jpeg">
  <span class="drop-icon">${icon("upload")}</span>
  <strong>Drop an invoice here, or <u>browse</u></strong>
  <span>PDF, PNG or JPG · up to 8 MB and 6 pages</span>
  <span class="fine">Demo only. Do not upload real or confidential documents.</span>
</label>`;

const samplesHtml = samples => `<section>
  <div class="section-head"><h2>Or try a sample</h2><p>Made-up invoices, each testing a different situation.</p></div>
  <ul class="list samples">${samples.map(s => `
    <li class="sample">
      <button class="sample-run" data-sample="${esc(s.file)}">
        <span class="kind">${esc(s.kind)}</span>
        <strong>${esc(s.title)}</strong>
        <span class="story">${esc(s.story)}</span>
        ${s.processed ? '<span class="seen">Already processed: will be flagged as a duplicate</span>' : ""}
      </button>
      <a class="sample-pdf" href="/api/samples/${encodeURIComponent(s.file)}" target="_blank" rel="noopener" aria-label="View PDF: ${esc(s.title)}">${icon("external")}PDF</a>
    </li>`).join("")}</ul>
</section>`;

export async function newInvoice(main, live) {
  main.innerHTML = `<div class="page narrow">
    ${header("Check an invoice", "It is matched against approved suppliers, open purchase orders and payment history. Nothing is paid or emailed automatically.")}
    ${dropHtml}<div id="samples">${skeleton(4)}</div></div>`;
  const samples = await api("/api/samples");
  if (live()) $("#samples").innerHTML = samplesHtml(samples);
}

/* ---------- inbox ---------- */
export async function inbox(main, live) {
  main.innerHTML = `<div class="page narrow">${header("Inbox")}${skeleton(5)}</div>`;
  const runs = await api("/api/runs");
  if (!live()) return;

  if (!runs.length) {
    main.innerHTML = `<div class="page narrow">
      ${header("Inbox", "Invoices that need your decision will appear here. Start by checking one.")}
      ${dropHtml}<div id="samples">${skeleton(4)}</div></div>`;
    const samples = await api("/api/samples");
    if (live()) $("#samples").innerHTML = samplesHtml(samples);
    return;
  }

  const waiting = runs.filter(r => isOpen(r.status));
  const rest = runs.filter(r => !isOpen(r.status)).slice(0, 5);
  const value = waiting.reduce((t, r) => t + (Number(r.total) || 0), 0);

  main.innerHTML = `<div class="page narrow">
    ${header("Inbox", waiting.length ? `${plural(waiting.length, "invoice")} worth ${money(value)} waiting for your decision.` : "Nothing is waiting for you.", newButton)}
    ${waiting.length
      ? `<ul class="list">${waiting.map(rowHtml).join("")}</ul>`
      : `<div class="empty-state"><span class="empty-icon tone-good">${icon("check")}</span><h2>You're all caught up</h2><p>Every invoice has a decision.</p><a class="btn" href="#new">Check another invoice</a></div>`}
    ${rest.length ? `<section>
      <div class="section-head"><h2>Recently decided</h2><a href="#invoices">View all invoices</a></div>
      <ul class="list">${rest.map(rowHtml).join("")}</ul></section>` : ""}
  </div>`;
}

/* ---------- all invoices (the run dashboard) ---------- */
let filter = "ALL";
let query = "";

const FILTERS = [["ALL", "All"], ["QUEUE", "Needs a person"], ["APPROVED", "Approved"], ["REVIEW", "Review"], ["HOLD", "On hold"], ["REJECTED", "Rejected"]];

const matches = (r, key) => key === "ALL" || r.status === key || (key === "QUEUE" && isOpen(r.status));

function tableHtml(runs) {
  const text = query.trim().toLowerCase();
  const shown = runs.filter(r => matches(r, filter) &&
    (!text || [r.supplier, r.invoice_number, r.po_number, r.filename].some(v => String(v || "").toLowerCase().includes(text))));
  if (!shown.length) {
    return `<div class="empty-state"><h2>${runs.length ? "No matching invoices" : "No invoices yet"}</h2>
      <p>${runs.length ? "Try another filter or search." : "Processed invoices are listed here."}</p>
      ${runs.length ? '<button class="btn" data-clear-filters>Clear filters</button>' : newButton}</div>`;
  }
  return `<div class="table">
    <div class="tr th" aria-hidden="true"><span>Supplier</span><span>PO</span><span class="num">Amount</span><span>Status</span><span>Why</span><span class="num">Received</span></div>
    <ul>${shown.map(r => `<li><a class="tr" href="#run/${esc(r.id)}">
      <span class="c-supplier"><strong>${esc(r.supplier || r.filename)}</strong><small>${esc(r.invoice_number || "No number")}</small></span>
      <span class="c-po">${esc(r.po_number || "–")}</span>
      <span class="c-amount num">${money(r.total)}</span>
      <span class="c-status">${badge(r.status)}${r.reviewed ? "<small>by reviewer</small>" : ""}</span>
      <span class="c-why" title="${esc(r.headline || "")}">${esc(shortReason(r))}</span>
      <span class="c-when num">${when(r.created_at)}<small>${r.duration_ms ? seconds(r.duration_ms) : ""}</small></span>
    </a></li>`).join("")}</ul></div>`;
}

export async function invoices(main, live) {
  main.innerHTML = `<div class="page">${header("All invoices")}${skeleton(6)}</div>`;
  const runs = await api("/api/runs");
  if (!live()) return;

  const done = runs.filter(r => r.status && r.status !== "ERROR");
  const sum = list => list.reduce((t, r) => t + (Number(r.total) || 0), 0);
  const by = s => done.filter(r => r.status === s);
  const waiting = [...by("REVIEW"), ...by("HOLD")];
  const stopped = [...waiting, ...by("REJECTED")];
  const straight = done.filter(r => r.auto_status === "APPROVED").length;
  const order = ["APPROVED", "REVIEW", "HOLD", "REJECTED"];
  const stat = (label, value, note) => `<div class="stat"><dt>${label}</dt><dd>${value}<small>${note}</small></dd></div>`;

  main.innerHTML = `<div class="page">
    ${header("All invoices", "Every run since the last reset, and why it was decided that way.", newButton)}
    <dl class="stats">
      ${stat("Processed", done.length, "invoices")}
      ${stat("Straight through", done.length ? Math.round(100 * straight / done.length) + "%" : "–", `${straight} of ${done.length} with no human touch`)}
      ${stat("Cleared to pay", money(sum(by("APPROVED"))), plural(by("APPROVED").length, "invoice"))}
      ${stat("Stopped before payment", money(sum(stopped)), plural(stopped.length, "invoice"))}
      ${stat("Waiting on a person", waiting.length, money(sum(waiting)))}
    </dl>
    ${done.length ? `<div class="mix-wrap">
      <div class="mix" role="img" aria-label="Decision mix: ${order.map(s => `${by(s).length} ${STATUS[s].text}`).join(", ")}">${order.filter(s => by(s).length).map(s => `<span class="fill-${STATUS[s].tone}" style="flex:${by(s).length}" title="${STATUS[s].text}: ${by(s).length}"></span>`).join("")}</div>
      <div class="legend">${order.map(s => `<span><i class="fill-${STATUS[s].tone}"></i>${STATUS[s].text} <b>${by(s).length}</b></span>`).join("")}</div>
    </div>` : ""}
    <div class="toolbar">
      <div class="segmented" role="group" aria-label="Filter by status">${FILTERS.map(([k, t]) => `<button data-filter="${k}" aria-pressed="${filter === k}">${t}<small>${runs.filter(r => matches(r, k)).length}</small></button>`).join("")}</div>
      <label class="search">${icon("search")}<input id="search" type="search" placeholder="Search supplier, invoice or PO" aria-label="Search invoices" value="${esc(query)}"></label>
    </div>
    <div id="results">${tableHtml(runs)}</div>
  </div>`;

  const refresh = () => {
    main.querySelectorAll("[data-filter]").forEach(b => b.setAttribute("aria-pressed", b.dataset.filter === filter));
    $("#results", main).innerHTML = tableHtml(runs);
  };
  $("#search", main).addEventListener("input", e => { query = e.target.value; refresh(); });
  $(".page", main).addEventListener("click", e => {
    const chosen = e.target.closest("[data-filter]");
    if (chosen) { filter = chosen.dataset.filter; refresh(); }
    if (e.target.closest("[data-clear-filters]")) { filter = "ALL"; query = ""; $("#search", main).value = ""; refresh(); }
  });
}

/* ---------- vendors, purchase orders, payment history ---------- */
let section = "suppliers";

function suppliersHtml(d) {
  return `<ul class="list">${d.vendors.map(v => {
    const orders = d.purchase_orders.filter(p => p.supplier === v.name);
    const approved = v.status === "approved";
    return `<li><details class="record">
      <summary>
        <span class="row-main"><strong>${esc(v.name)}</strong><span>${plural(orders.length, "purchase order")}</span></span>
        <span class="badge tone-${approved ? "good" : "bad"}">${icon(approved ? "check" : "x")}${approved ? "Approved" : "Blocked"}</span>
      </summary>
      <div class="record-body">
        ${approved ? "" : `<p class="caution">${icon("alert")}${esc(v.blocked_reason)}</p>`}
        <dl class="fields">
          <div><dt>Tax ID</dt><dd>${esc(v.tax_id)}</dd></div>
          <div><dt>Bank on file</dt><dd>Routing ${esc(v.routing)}, ending ${esc(v.account.slice(-4))}</dd></div>
          <div><dt>Phone</dt><dd>${esc(v.phone)}</dd></div>
          <div><dt>Email</dt><dd>${esc(v.email)}</dd></div>
          <div><dt>Usual tax rate</dt><dd>${esc(v.tax_rate)}%</dd></div>
          <div><dt>Payment terms</dt><dd>${esc(v.terms_days)} days</dd></div>
        </dl>
        ${orders.length ? `<p class="record-note">Orders: ${orders.map(p => esc(p.po_number)).join(", ")}</p>` : ""}
      </div>
    </details></li>`;
  }).join("")}</ul>`;
}

function ordersHtml(d) {
  return `<ul class="list">${d.purchase_orders.map(p => {
    const used = p.value ? Math.min(100, 100 * p.billed / p.value) : 0;
    const left = p.remaining < 0 ? `${money(-p.remaining)} over` : `${money(p.remaining)} left`;
    return `<li><details class="record">
      <summary>
        <span class="row-main"><strong>${esc(p.po_number)}</strong><span>${esc(p.supplier)}${p.status === "open" ? "" : ` · ${esc(p.status)}`}</span></span>
        <span class="po-balance"><span class="meter"><span style="width:${used}%"></span></span><small>${left} of ${money(p.value)}</small></span>
      </summary>
      <div class="record-body">
        ${p.remaining < 0 ? '<p class="record-note">Over the PO value, within tolerance or approved by a reviewer.</p>' : ""}
        <dl class="fields">
          <div><dt>Buyer</dt><dd>${esc(p.owner)}</dd></div>
          <div><dt>Billed so far</dt><dd>${money(p.billed)}${p.billed_by.length ? ` (${esc(p.billed_by.join(", "))})` : ""}</dd></div>
        </dl>
        <ul class="line-items">${p.lines.map(l => `<li><div class="line-top"><b>${esc(l.description)}</b><span>${money(l.unit_price)}</span></div>
          <div class="line-nums"><span><i>Ordered</i>${esc(l.qty)}</span><span><i>Received</i>${esc(l.received_qty)}</span><span><i>Billed</i>${esc(l.billed_qty)}</span></div></li>`).join("")}</ul>
      </div>
    </details></li>`;
  }).join("")}</ul>`;
}

const historyHtml = d => `<ul class="list">${d.register.map(r => `<li class="row static">
  <span class="row-icon tone-neutral">${icon("file")}</span>
  <span class="row-main"><strong>${esc(r.supplier)}</strong><span>${esc(r.invoice_number)} · ${esc(r.po_number)} · dated ${esc(day(r.invoice_date))}</span></span>
  <span class="row-amount"><strong>${money(r.total)}</strong><span>${r.paid_date ? `Paid ${esc(day(r.paid_date))}` : esc(r.status)}</span></span>
</li>`).join("")}</ul>`;

const SECTIONS = { suppliers: ["Suppliers", suppliersHtml], orders: ["Purchase orders", ordersHtml], history: ["Payment history", historyHtml] };

export async function vendors(main, live) {
  const sub = "What every invoice is checked against. This stands in for the ERP, and PO balances move as invoices are approved.";
  main.innerHTML = `<div class="page narrow">${header("Vendors", sub)}${skeleton(5)}</div>`;
  const data = await api("/api/reference");
  if (!live()) return;
  const draw = () => {
    main.innerHTML = `<div class="page narrow">
      ${header("Vendors", sub)}
      <div class="toolbar"><div class="segmented" role="group" aria-label="Choose a list">${Object.entries(SECTIONS).map(([k, [t]]) => `<button data-section="${k}" aria-pressed="${section === k}">${t}</button>`).join("")}</div></div>
      ${SECTIONS[section][1](data)}
    </div>`;
    main.querySelectorAll("[data-section]").forEach(b => b.addEventListener("click", () => {
      section = b.dataset.section;
      draw();
      $(`[data-section="${section}"]`, main).focus();
    }));
  };
  draw();
}

/* ---------- activity ---------- */
export async function activity(main, live) {
  main.innerHTML = `<div class="page narrow">${header("Activity")}${skeleton(6)}</div>`;
  const runs = await api("/api/runs");
  if (!live()) return;

  const events = runs.flatMap(r => {
    const name = `${r.supplier || r.filename}${r.invoice_number ? ` · ${r.invoice_number}` : ""}`;
    const auto = statusOf(r.auto_status || r.status);
    return [
      { at: r.created_at, run: r.id, tone: auto.tone, icon: auto.icon, name,
        title: r.auto_status ? `Checked automatically: ${auto.text.toLowerCase()}` : auto.text, detail: shortReason(r) },
      ...(r.audit || []).map(a => ({ at: a.at, run: r.id, tone: a.action === "Approved" ? "good" : "bad", icon: "user", name,
        title: `${a.reviewer} ${a.action.toLowerCase()} an invoice`, detail: `“${a.note}”`, warning: a.warning })),
    ];
  }).sort((a, b) => new Date(b.at) - new Date(a.at));

  const dayOf = iso => new Date(iso).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
  const groups = Map.groupBy ? Map.groupBy(events, e => dayOf(e.at))
    : events.reduce((map, e) => map.set(dayOf(e.at), [...(map.get(dayOf(e.at)) || []), e]), new Map());

  main.innerHTML = `<div class="page narrow">
    ${header("Activity", "Automatic checks and every decision a person made.")}
    ${events.length ? [...groups].map(([label, items]) => `<section>
      <h2 class="day">${label}</h2>
      <ol class="events boxed">${items.map(e => `<li><a href="#run/${esc(e.run)}">
        <span class="event-icon tone-${e.tone}">${icon(e.icon)}</span>
        <div><b>${esc(e.title)}</b><p>${esc(e.name)}</p><p class="muted">${esc(e.detail)}</p>
          ${e.warning ? `<p class="caution">${icon("alert")}${esc(e.warning)}</p>` : ""}</div>
        <time datetime="${esc(e.at)}">${new Date(e.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</time>
      </a></li>`).join("")}</ol></section>`).join("")
      : `<div class="empty-state"><h2>No activity yet</h2><p>Check an invoice and it will show up here.</p>${newButton}</div>`}
  </div>`;
}

/* ---------- settings ---------- */
export async function settings(main, live) {
  main.innerHTML = `<div class="page narrow">${header("Settings")}${skeleton(5)}</div>`;
  const [{ policy: p }, health] = await Promise.all([api("/api/reference"), api("/api/health")]);
  if (!live()) return;

  const setting = (name, help, value) => `<li class="setting"><div><b>${name}</b><p>${help}</p></div><span>${value}</span></li>`;
  const rule = (title, text) => `<details class="record"><summary><span class="row-main"><strong>${title}</strong></span></summary><div class="record-body"><p>${text}</p></div></details>`;

  main.innerHTML = `<div class="page narrow">
    ${header("Settings", "How invoices are read and decided.")}

    <section>
      <div class="section-head"><h2>The AI reads. Rules decide.</h2></div>
      <p class="prose">The model only copies what is printed on the page. It never sees your purchase orders or supplier list and has no say in the outcome, so the same invoice always gets the same answer and you can see why.</p>
      <ul class="list">${[["APPROVED", "Everything ties out, or differences are inside tolerance. A payment instruction is drafted."],
        ["REVIEW", "A person can accept it as it is, but it needs their judgement first."],
        ["HOLD", "Cannot be paid until something specific happens: a phone check, a PO change, a goods receipt or a corrected invoice."],
        ["REJECTED", "Must not be paid: duplicate, unknown or blocked supplier, or not an invoice."]]
        .map(([s, text]) => `<li class="setting outcome">${badge(s)}<p>${text}</p></li>`).join("")}</ul>
      <p class="record-note">When several findings apply, the strongest one wins.</p>
    </section>

    <section>
      <div class="section-head"><h2>Decision policy</h2><p>Set in <code>app/data/policy.json</code>; read only here.</p></div>
      <ul class="list">
        ${setting("Unit price tolerance", "How far above the PO price is accepted.", `${p.price_tolerance_pct}%`)}
        ${setting("PO overage allowed", "Share of the PO value, with a hard cap.", `${p.po_tolerance_pct}%, max ${money(p.po_tolerance_cap)}`)}
        ${setting("Manager approval above", "Larger totals are never approved automatically.", money(p.manager_approval_limit))}
        ${setting("Rounding tolerance", "For adding up lines, tax and total.", money(p.rounding_tolerance))}
        ${setting("Tax rate tolerance", "Difference from the supplier's usual rate.", `${p.tax_rate_tolerance_pts} points`)}
        ${setting("Possible duplicate window", "Same supplier and amount within this period.", `${p.possible_duplicate_window_days} days`)}
        ${setting("Oldest invoice accepted", "Older ones are queried.", `${p.max_invoice_age_days} days`)}
        ${setting("PO suggestion threshold", "Minimum fit to suggest a PO when none is cited.", `${p.po_inference_min_score * 100}%`)}
      </ul>
    </section>

    <section>
      <div class="section-head"><h2>The checks</h2></div>
      <div class="list">
        ${rule("Validate", "Supplier, number, date and total are present. Lines, tax and total add up. Not future dated or too old. Values the AI returned must appear in a digital PDF's own text.")}
        ${rule("Supplier", "Must be on the approved list and not blocked. Tax ID and name must agree. A bank account different from the one on file is always a hold.")}
        ${rule("Duplicates", "The same file, or the same invoice number however it is formatted, is rejected. The same amount close in time goes to review.")}
        ${rule("PO match", "The cited PO is used. With none cited, open POs are scored; a clear best fit is suggested for a person to confirm, never auto-paid.")}
        ${rule("Price and quantity", "Unit price within tolerance of the PO. Never bill more than was ordered, or before goods are received.")}
        ${rule("PO balance", "Counts everything already billed on the PO, so split billing cannot overspend it.")}
        ${rule("Safety net", "If a check crashes or the document cannot be read, it goes to a person. Failure never means approval.")}
      </div>
    </section>

    <section>
      <div class="section-head"><h2>This demo</h2></div>
      <ul class="list">
        ${setting("Invoice reader", health.ai ? "An AI vision model transcribes each page." : "No AI key: a text parser reads digital PDFs only.", health.ai ? "AI on" : "Backup reader")}
        ${setting("Run history", "Where processed invoices are stored.", health.storage === "postgres" ? "Postgres" : "SQLite")}
        <li class="setting"><div><b>Reset demo data</b><p>Delete all run history and restore purchase order balances.</p></div><button class="btn reject" data-reset>Reset demo</button></li>
      </ul>
    </section>
  </div>`;
}
