// The review workspace: the invoice on one side, the decision about it on the other.
import { $, api, badge, day, esc, icon, isOpen, money, plural, seconds, statusOf, toast, topic, when, errorState } from "./ui.js";

const REVEAL_MS = 550; // stages appear one at a time so a viewer can follow
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5];
const NAME_KEY = "tieout.reviewer";

// Why each kind of finding matters, in the reader's terms.
const WHY = {
  same_file: "Paying it again would pay the same document twice.",
  duplicate: "Paying it could send money twice for one delivery.",
  bank_details: "Money sent to a fraudster's account is rarely recovered.",
  balance: "Paying it would spend more than was authorised on this purchase order.",
  quantity: "You would pay for goods that were not ordered or have not arrived.",
  price: "The price on the purchase order is what the company agreed to pay.",
  po_match: "Without a confirmed purchase order, nothing shows this was ever ordered.",
  po_status: "A closed purchase order should not be billed again.",
  currency: "The amount cannot be compared with the purchase order.",
  vendor_known: "Paying an unverified company risks paying for nothing.",
  vendor_status: "The company has stopped payments to this supplier until the block is cleared.",
  vendor_identity: "The sender may not be the supplier it claims to be.",
  required_fields: "Without these it cannot be recorded or reliably checked for duplicates.",
  arithmetic: "A total that does not add up may overcharge you.",
  credit_note: "A credit reduces what you owe. It should not be paid out.",
  date: "Old or future-dated invoices are often resends or mistakes.",
  bill_to: "It may belong to another company.",
  grounding: "The figures that were read may not be what is printed on the page.",
  legibility: "A misread figure would lead to the wrong payment.",
  approval_limit: "Company policy needs a manager for amounts this large.",
  tax: "A wrong tax rate means paying too much or too little.",
  lines: "Items that were never ordered should not be paid without the buyer's agreement.",
  shipping: "This charge was not part of the order.",
  reader: "Nothing could be checked automatically.",
  file: "Nothing could be checked automatically.",
};

const VERDICT_NOTE = {
  APPROVED: "Everything needed to pay is in place.",
  REVIEW: "Your judgement is needed before this can be paid.",
  HOLD: "It cannot be paid until the problem below is cleared.",
  REJECTED: "This document must not be paid.",
};

// Where a due date came from, when it is not confirmed as printed on the page.
const DUE_NOTE = { terms: "from supplier terms", scan: "read from the scan" };

let generation = 0; // bumps on every navigation so old polling loops stop
let state = null;

export function closeRun() {
  generation += 1;
  state = null;
}

const storedName = () => { try { return localStorage.getItem(NAME_KEY) || ""; } catch { return ""; } };
const storeName = name => { try { localStorage.setItem(NAME_KEY, name); } catch { /* private window */ } };

export async function openRun(root, id, back) {
  closeRun();
  const token = generation;
  const animate = sessionStorage.getItem("animate") === id;
  sessionStorage.removeItem("animate");

  state = { root, id, back, run: null, revealed: animate ? 0 : Infinity, complete: false, tab: "overview", composer: null, queue: [], zoom: 1, page: 1 };
  root.innerHTML = shellHtml(back);
  bindViewer(root);
  loadQueue(token);

  let last = "";
  while (token === generation) {
    let run;
    try {
      run = await api(`/api/runs/${encodeURIComponent(id)}`);
    } catch (error) {
      if (token === generation) {
        root.innerHTML = `<div class="page">${errorState(error.message, '<a class="btn" href="#inbox">Back to inbox</a>')}</div>`;
      }
      return;
    }
    if (token !== generation) return;

    const finished = run.stages.filter(s => s.state === "done" || s.state === "skipped").length;
    const complete = run.state !== "running" && state.revealed >= run.stages.length;
    const key = `${run.state}|${state.revealed}|${finished}|${run.final_status}|${(run.audit || []).length}`;
    state.run = run;
    state.complete = complete;
    if (key !== last) {
      paint();
      last = key;
    }
    if (complete) break;
    await new Promise(r => setTimeout(r, REVEAL_MS));
    if (token !== generation) return;
    if (state.revealed < finished) state.revealed += 1;
    else if (run.state !== "running") state.revealed = Infinity;
  }
  loadQueue(token);
  document.dispatchEvent(new CustomEvent("tieout:queue"));
}

// Invoices waiting on a person, for the previous / next controls.
async function loadQueue(token) {
  try {
    const runs = await api("/api/runs");
    if (token !== generation) return;
    state.queue = runs.filter(r => isOpen(r.status)).map(r => r.id);
    paintPager();
    if (state.run && state.complete) paintActions();
  } catch { /* the pager is a convenience */ }
}

function shellHtml(back) {
  return `<div class="ws" data-tab="overview">
    <header class="ws-top">
      <a class="back" href="#${esc(back.hash)}">${icon("left")}<span>${esc(back.label)}</span></a>
      <span class="ws-file" id="ws-file"></span>
      <div class="pager" id="ws-pager"></div>
    </header>
    <section class="ws-doc" aria-label="Invoice document">
      <div class="doc-bar">
        <div class="group" id="doc-pages"></div>
        <div class="group">
          <button class="icon-btn" data-zoom="out" aria-label="Zoom out" title="Zoom out (−)">${icon("minus")}</button>
          <button class="zoom-level" data-zoom="fit" id="zoom-level" title="Fit to width (0)">100%</button>
          <button class="icon-btn" data-zoom="in" aria-label="Zoom in" title="Zoom in (+)">${icon("plus")}</button>
        </div>
        <div class="group end">
          <a class="btn ghost small" id="doc-original" target="_blank" rel="noopener">${icon("external")}<span>Original</span></a>
        </div>
      </div>
      <div class="canvas" id="canvas" tabindex="0" aria-label="Document preview. Use plus and minus to zoom."></div>
    </section>
    <div class="ws-panel">
      <div class="ws-head" id="ws-head"><div class="skeleton"><span></span><span></span></div></div>
      <div class="tabs" id="ws-tabs" role="tablist" aria-label="Invoice sections"></div>
      <div class="ws-body" id="ws-body" role="tabpanel" tabindex="0"></div>
      <div class="ws-actions" id="ws-actions" hidden></div>
    </div>
  </div>`;
}

/* ---------- painting ---------- */
function paint() {
  paintDocument();
  paintHead();
  paintTabs();
  paintBody();
  paintActions();
  paintPager();
}

function paintPager() {
  const el = $("#ws-pager");
  if (!el || !state) return;
  const { queue, id } = state;
  const at = queue.indexOf(id);
  if (!queue.length || (queue.length === 1 && at === 0)) {
    el.innerHTML = "";
    return;
  }
  if (at < 0) {
    el.innerHTML = `<a class="btn ghost small" href="#run/${esc(queue[0])}">${plural(queue.length, "invoice")} waiting ${icon("right")}</a>`;
    return;
  }
  const link = (to, label, name) => to
    ? `<a class="icon-btn" href="#run/${esc(to)}" aria-label="${label}" title="${label}">${icon(name)}</a>`
    : `<span class="icon-btn disabled" aria-hidden="true">${icon(name)}</span>`;
  el.innerHTML = `<span class="pos">${at + 1} of ${queue.length} waiting</span>
    ${link(queue[at - 1], "Previous invoice (K)", "left")}${link(queue[at + 1], "Next invoice (J)", "right")}`;
}

function paintHead() {
  const { run, revealed, complete } = state;
  const x = revealed >= 2 ? run.extraction : null;
  const supplier = (complete && run.vendor_name) || x?.vendor_name;
  const status = complete ? run.final_status : "RUNNING";
  const po = complete && run.po_number
    ? esc(run.po_number) + (run.po_source === "inferred" ? ' <em class="flag">guessed</em>' : "")
    : x ? esc(x.po_reference || "None cited") : "–";
  const dueDate = (complete && run.due_date) || x?.due_date;
  // Until the checks finish, a missing date may still be worked out from terms.
  const due = !x || (!dueDate && !complete) ? "–" : !dueDate ? '<span class="none">Not stated</span>'
    : esc(day(dueDate)) + (complete && DUE_NOTE[run.due_source] ? `<small>${DUE_NOTE[run.due_source]}</small>` : "");

  $("#ws-file").textContent = run.filename;
  $("#ws-head").innerHTML = `
    <div class="title-row">
      <p class="eyebrow">${x ? (x.invoice_number ? `Invoice ${esc(x.invoice_number)}` : "No invoice number") : "New invoice"}</p>
      ${badge(status)}
    </div>
    <h1>${esc(supplier || (x ? "Supplier not shown" : run.filename))}</h1>
    <p class="amount">${x ? money(x.total) : '<span class="placeholder">Reading…</span>'}</p>
    <dl class="meta">
      <div><dt>Due date</dt><dd>${due}</dd></div>
      <div><dt>Invoice date</dt><dd>${x ? (x.invoice_date ? esc(day(x.invoice_date)) : '<span class="none">Not stated</span>') : "–"}</dd></div>
      <div><dt>Purchase order</dt><dd>${po}</dd></div>
    </dl>`;
}

function tabList() {
  const { run, complete } = state;
  const base = [["overview", "Overview"], ["document", "Document"]];
  if (!complete) return base;
  const flagged = run.stages.flatMap(s => s.checks).filter(c => c.status === "warn" || c.status === "fail").length;
  const audit = (run.audit || []).length;
  return [...base, ["checks", "Checks", flagged], ["details", "Details"], ["history", "History", audit]];
}

function paintTabs() {
  const tabs = tabList();
  if (!tabs.some(([id]) => id === state.tab)) state.tab = "overview";
  $(".ws", state.root).dataset.tab = state.tab;
  $("#ws-tabs").innerHTML = tabs.map(([id, label, count]) => `
    <button role="tab" id="tab-${id}" data-tab-id="${id}" class="tab-${id}" aria-selected="${id === state.tab}" tabindex="${id === state.tab ? 0 : -1}" aria-controls="ws-body">
      ${label}${count ? `<span class="tab-count">${count}</span>` : ""}
    </button>`).join("");
}

function selectTab(id, focus = false) {
  state.tab = id;
  paintTabs();
  paintBody();
  $("#ws-body").scrollTop = 0;
  if (focus) $(`#tab-${id}`)?.focus();
}

function paintBody() {
  const box = $("#ws-body");
  const { run, complete, tab } = state;
  // Keep whatever the viewer opened or closed across redraws.
  const opened = Object.fromEntries([...box.querySelectorAll("details[data-key]")].map(d => [d.dataset.key, d.open]));
  box.setAttribute("aria-labelledby", `tab-${tab}`);

  if (run.state === "error") {
    box.innerHTML = `<div class="verdict tone-bad"><span class="verdict-icon">${icon("alert")}</span>
      <div><h2>This run failed</h2><p>Something broke while processing. Nothing was approved.</p></div></div>
      <a class="btn" href="#new">Run it again</a>`;
  } else if (!complete) {
    box.innerHTML = progressHtml(run, opened);
  } else if (tab === "checks") {
    box.innerHTML = `<p class="tab-intro">Eight stages, in order. Only the Read stage uses AI; every judgement is a written rule.</p>${timelineHtml(run, opened)}`;
  } else if (tab === "details") {
    box.innerHTML = detailsHtml(run);
  } else if (tab === "history") {
    box.innerHTML = historyHtml(run);
  } else {
    box.innerHTML = overviewHtml(run, opened);
  }
}

/* ---------- overview ---------- */
const allChecks = run => run.stages.flatMap(s => s.checks);

const factsHtml = facts => `<dl class="facts">${facts.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`;

function overviewHtml(run, opened) {
  const d = run.decision;
  if (!d) return "";
  const m = statusOf(d.status);
  const latest = (run.audit || []).at(-1);
  const checks = allChecks(run);
  // In the decision's own order, so the first card matches its headline.
  const decisive = [...new Set(d.decided_by)].map(id => checks.find(c => c.id === id && c.effect !== "none")).filter(Boolean);
  const secondary = checks.filter(c => c.effect !== "none" && !decisive.includes(c));
  const notes = d.status === "APPROVED" ? checks.filter(c => c.status === "warn" && c.effect === "none") : [];

  const finding = c => `<article class="finding ${d.status === "REVIEW" ? "tone-warn" : "tone-bad"}">
    <h3>${icon("alert")}${esc(topic(c.id, d.status))}</h3>
    <p>${esc(c.summary)}</p>
    ${c.facts.length ? factsHtml(c.facts) : ""}
    ${WHY[c.id] ? `<p class="why"><b>Why it matters</b>${esc(WHY[c.id])}</p>` : ""}
  </article>`;

  const findings = d.status === "APPROVED" ? ""
    : decisive.length ? decisive.map(finding).join("")
    : `<article class="finding tone-bad"><h3>${icon("alert")}What was found</h3><p>${esc(d.headline)}</p></article>`;

  const next = d.actions.length && !latest ? `<section class="next">
      <h3>What to do next</h3>
      <ol>${d.actions.map(a => `<li>${esc(a)}</li>`).join("")}</ol>
    </section>` : "";

  const more = secondary.length ? `<details class="disclosure" data-key="more" ${opened.more ? "open" : ""}>
      <summary>${plural(secondary.length, "other finding")}</summary>
      <ul class="plain">${secondary.map(c => `<li><b>${esc(topic(c.id))}.</b> ${esc(c.summary)}</li>`).join("")}</ul>
    </details>` : "";

  const approved = d.status === "APPROVED" ? `
    ${notes.length ? `<section class="next"><h3>Noted, within tolerance</h3><ul>${notes.map(c => `<li>${esc(c.summary)}</li>`).join("")}</ul></section>` : ""}` : "";

  const passed = checks.filter(c => c.status === "pass").length;
  const flagged = checks.filter(c => c.status === "warn" || c.status === "fail").length;
  const message = d.next_step;

  return `
    ${latest ? resolutionHtml(latest) : ""}
    ${latest ? '<p class="section-label">What the automatic checks found</p>' : ""}
    <div class="verdict tone-${m.tone}">
      <span class="verdict-icon">${icon(m.icon)}</span>
      <div>
        <h2>${esc(d.label)}</h2>
        <p>${esc(d.status === "APPROVED" ? d.headline : VERDICT_NOTE[d.status])}</p>
      </div>
    </div>
    ${findings}
    ${approved}
    ${next}
    ${more}
    <details class="disclosure" data-key="draft" ${opened.draft ? "open" : ""}>
      <summary>Draft ${esc(message.kind.toLowerCase())}<span class="sub">to ${esc(message.to)} · not sent</span></summary>
      <div class="draft">
        <p class="subject"><span>Subject</span>${esc(message.subject)}</p>
        <pre id="draft-text">${esc(message.body)}</pre>
        <button class="btn small" data-copy>${icon("copy")}Copy</button>
      </div>
    </details>
    <button class="checks-link" data-go="checks">
      <span><b>${plural(passed, "check")} passed</b>${flagged ? ` · ${flagged} flagged` : ""}${run.duration_ms ? ` · ${seconds(run.duration_ms)}` : ""}</span>
      <span class="go">See every check ${icon("right")}</span>
    </button>`;
}

const resolutionHtml = a => `<div class="resolution tone-${a.action === "Approved" ? "good" : "bad"}">
  <span class="verdict-icon">${icon(a.action === "Approved" ? "check" : "x")}</span>
  <div>
    <h2>${esc(a.action)} by ${esc(a.reviewer)}</h2>
    <p>“${esc(a.note)}”</p>
    <small>${when(a.at)}</small>
    ${a.warning ? `<p class="caution">${icon("alert")}${esc(a.warning)}</p>` : ""}
  </div>
</div>`;

/* ---------- stages ---------- */
// Which stages used AI. Everything else is fixed rules.
function stageTag(stage, run) {
  if (stage.id !== "read") return '<span class="tag">Rules</span>';
  const meta = run.meta || {};
  const backup = meta.fallback_reason && !(meta.engine || "").startsWith("AI");
  return backup ? '<span class="tag">Backup reader</span>' : '<span class="tag ai">AI</span>';
}

const MARK = { pass: "check", warn: "alert", fail: "x", info: "" };

function stageHtml(stage, index, run, opened) {
  const running = run.state === "running" || state.revealed < run.stages.length;
  let status = stage.state;
  if (index >= state.revealed && status !== "pending") status = index === state.revealed && running ? "running" : "pending";
  const done = status === "done";
  const cls = done ? stage.outcome : status;
  const mark = done ? icon(MARK[stage.outcome]) : status === "running" ? "" : index + 1;
  const title = `<span class="stage-title"><b>${esc(stage.title)}</b>${stageTag(stage, run)}${done ? `<small>${seconds(stage.ms)}</small>` : ""}</span>`;
  const text = done ? stage.summary : status === "skipped" ? "Not run" : stage.hint + (status === "running" ? "…" : "");

  let body = `<div class="stage-head">${title}<span class="hint">${esc(text)}</span></div>`;
  if (done && state.complete && stage.checks.length) {
    const open = opened[stage.id] ?? stage.outcome !== "pass";
    body = `<details data-key="${esc(stage.id)}" ${open ? "open" : ""}>
      <summary class="stage-head">${title}<span class="hint">${esc(stage.hint)}</span></summary>
      <ul class="checks">${stage.checks.map(c => `
        <li class="check ${esc(c.status)}"><span class="check-mark">${icon(MARK[c.status]) || "·"}</span>
          <div><b>${esc(c.title)}</b><p>${esc(c.summary)}</p>${c.facts.length ? factsHtml(c.facts) : ""}</div>
        </li>`).join("")}</ul>
    </details>`;
  }
  return `<li class="stage ${esc(cls)}"><span class="dot" aria-hidden="true">${mark}</span><div class="stage-body">${body}</div></li>`;
}

const timelineHtml = (run, opened) => `<ol class="timeline">${run.stages.map((s, i) => stageHtml(s, i, run, opened)).join("")}</ol>`;

// While the invoice is being checked, the stages are the page.
function progressHtml(run, opened) {
  const active = run.stages.findIndex(s => s.state === "running" || s.state === "pending");
  const index = Math.min(state.revealed, active < 0 ? Infinity : active, run.stages.length - 1);
  return `<div class="progress" role="status">
      <h2>Checking this invoice</h2>
      <p>Step ${index + 1} of ${run.stages.length}: ${esc(run.stages[index].title)}</p>
      <div class="progress-bar">${run.stages.map((s, i) => `<span class="${i < index ? esc(s.outcome || "skipped") : i === index ? "now" : ""}"></span>`).join("")}</div>
    </div>
    ${timelineHtml(run, opened)}`;
}

/* ---------- details and history ---------- */
function detailsHtml(run) {
  const x = run.extraction;
  if (!x) return '<p class="tab-intro">Nothing could be read from this document.</p>';
  const account = String(x.bank_account || "").replace(/\D/g, "");
  const optional = v => (v === null || v === undefined || v === "" ? null : money(v));
  const groups = [
    ["Supplier", [["Name on invoice", x.vendor_name], ["Tax ID", x.vendor_tax_id], ["Billed to", x.bill_to],
      ["Bank account", account ? "ending " + account.slice(-4) : null], ["Routing number", x.bank_routing]]],
    ["Invoice", [["Invoice number", x.invoice_number], ["Invoice date", day(x.invoice_date)], ["Due date", day(x.due_date)],
      ["PO as written", x.po_reference], ["Matched PO", run.po_number ? run.po_number + (run.po_source === "inferred" ? " (inferred)" : "") : null],
      ["Currency", x.currency]]],
    ["Amounts", [["Pre-tax", optional(run.net)], ["Tax", optional(x.tax_amount)], ["Shipping", optional(x.shipping)], ["Total", optional(x.total)]]],
  ];
  return `<p class="tab-intro">Read by ${esc(run.meta.engine)}.</p>
    ${groups.map(([title, rows]) => `<section class="block"><h3>${title}</h3>
      <dl class="fields">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd class="${v ? "" : "none"}">${v ? esc(v) : "Not found"}</dd></div>`).join("")}</dl></section>`).join("")}
    ${linesHtml(run)}`;
}

function linesHtml(run) {
  const good = ["match", "within tolerance"];
  const pairs = list => list.map(([k, v]) => `<span><i>${k}</i>${v}</span>`).join("");
  if (run.line_table?.length) {
    return `<section class="block"><h3>Line by line against ${esc(run.po_number)}</h3><ul class="line-items">${run.line_table.map(r => `
      <li>
        <div class="line-top"><b>${esc(r.item)}</b><span class="result ${good.includes(r.result) ? "ok" : "bad"}">${icon(good.includes(r.result) ? "check" : "x")}${esc(r.result)}</span></div>
        <div class="line-nums">${pairs([["Billed now", esc(r.qty ?? "–")], ["Billed before", esc(r.billed_before ?? "–")], ["Ordered", esc(r.ordered ?? "–")],
          ["Received", esc(r.received ?? "–")], ["Price", r.price === undefined ? "–" : money(r.price)], ["PO price", r.po_price === undefined ? "–" : money(r.po_price)]])}</div>
      </li>`).join("")}</ul></section>`;
  }
  const items = run.extraction.line_items || [];
  if (!items.length) return "";
  return `<section class="block"><h3>Lines on the invoice</h3><ul class="line-items">${items.map(l => `
    <li><div class="line-top"><b>${esc(l.description || "Unnamed item")}</b><span>${money(l.amount)}</span></div>
      <div class="line-nums">${pairs([["Quantity", esc(l.quantity ?? "–")], ["Unit price", money(l.unit_price)]])}</div></li>`).join("")}</ul></section>`;
}

function historyHtml(run) {
  const entries = [...(run.audit || [])].reverse().map(a => `<li>
    <span class="event-icon tone-${a.action === "Approved" ? "good" : "bad"}">${icon("user")}</span>
    <div><b>${esc(a.action)} by ${esc(a.reviewer)}</b><p>“${esc(a.note)}”</p>
      <small>${when(a.at)} · was ${esc(statusOf(a.was).text.toLowerCase())}</small>
      ${a.warning ? `<p class="caution">${icon("alert")}${esc(a.warning)}</p>` : ""}</div></li>`).join("");
  const auto = run.decision ? statusOf(run.decision.status) : null;
  return `<ol class="events">
      ${entries}
      ${auto ? `<li><span class="event-icon tone-${auto.tone}">${icon(auto.icon)}</span><div><b>Automatic decision: ${esc(auto.text)}</b><p>${esc(run.decision.headline)}</p><small>${run.duration_ms ? `Took ${seconds(run.duration_ms)}` : ""}</small></div></li>` : ""}
      <li><span class="event-icon tone-neutral">${icon("upload")}</span><div><b>Invoice received</b><p>${esc(run.filename)}</p><small>${when(run.created_at)}</small></div></li>
    </ol>
    <dl class="fields tech">
      <div><dt>Run</dt><dd>${esc(run.id)}</dd></div>
      <div><dt>File fingerprint</dt><dd>${esc(String(run.file_hash).slice(0, 16))}</dd></div>
      ${run.meta?.engine ? `<div><dt>Reader</dt><dd>${esc(run.meta.engine)}</dd></div>` : ""}
      ${run.meta?.fallback_reason ? `<div><dt>Fallback</dt><dd>${esc(run.meta.fallback_reason)}</dd></div>` : ""}
    </dl>`;
}

/* ---------- approve / reject ---------- */
const canApprove = run => Boolean(run.vendor_id && run.extraction && run.extraction.total !== null && run.extraction.total !== undefined);

function paintActions() {
  const box = $("#ws-actions");
  const { run, complete, composer, queue, id } = state;
  if (!complete || run.state === "error") {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  if (isOpen(run.final_status)) {
    if (composer) {
      if (!$("#review-form", box)) box.innerHTML = composerHtml(run, composer);
      return;
    }
    box.innerHTML = `
      ${canApprove(run) ? "" : '<p class="action-note">Approval is off: there is no verified supplier and amount to pay. Reject it and ask for a corrected copy.</p>'}
      <div class="action-row">
        <button class="btn reject large" data-decide="reject">${icon("x")}Reject</button>
        <button class="btn approve large" data-decide="approve" ${canApprove(run) ? "" : "disabled"}>${icon("check")}Approve</button>
      </div>`;
    return;
  }
  const next = queue.find(q => q !== id);
  const human = (run.audit || []).length;
  box.innerHTML = `<div class="action-done">
    <p>${icon(statusOf(run.final_status).icon)}<span>${human ? "Decision recorded in the audit trail." : "Decided automatically. Nothing for you to do."}</span></p>
    ${next ? `<a class="btn primary" href="#run/${esc(next)}">Next in inbox ${icon("right")}</a>` : '<a class="btn" href="#new">Check another</a>'}
  </div>`;
}

function composerHtml(run, action) {
  const approving = action === "approve";
  const name = storedName();
  const amount = money(run.extraction?.total);
  // Only the first sentence of the next step: the full wording is just above.
  const caution = approving && run.final_status === "HOLD" ? run.decision.actions[0]?.split(/(?<=\.)\s+(?=[A-Z])/)[0] : null;
  return `<form id="review-form" class="composer" data-action="${action}" novalidate>
    <h3 id="composer-title">${approving ? `Approve ${amount} for payment?` : "Reject this invoice?"}</h3>
    ${caution ? `<p class="caution">${icon("alert")}<span><b>Approve only once this is done.</b> ${esc(caution)}</span></p>` : ""}
    <label for="note">Reason <span>saved to the audit trail</span></label>
    <textarea id="note" name="note" rows="2" maxlength="500" placeholder="${approving ? "What did you check?" : "Why should this not be paid?"}"></textarea>
    ${name
      ? `<p class="signed" id="signed">Signing as <b>${esc(name)}</b> <button type="button" class="link" data-change-name>Change</button></p>
         <div id="name-field" hidden>`
      : '<div id="name-field">'}
      <label for="reviewer">Your name</label>
      <input id="reviewer" name="reviewer" type="text" maxlength="60" value="${esc(name)}" autocomplete="name">
    </div>
    <p class="form-error" id="form-error" role="alert" hidden></p>
    <div class="action-row">
      <button type="button" class="btn" data-cancel>Cancel</button>
      <button type="submit" class="btn ${approving ? "approve" : "reject-solid"}">${approving ? "Confirm approval" : "Confirm rejection"}</button>
    </div>
  </form>`;
}

function openComposer(action) {
  state.composer = action;
  $("#ws-actions").innerHTML = "";
  paintActions();
  $("#note").focus();
}

function closeComposer() {
  const action = state.composer;
  state.composer = null;
  paintActions();
  $(`[data-decide="${action}"]`)?.focus();
}

async function submitReview(form) {
  const note = form.note.value.trim();
  const reviewer = form.reviewer.value.trim();
  const fail = (message, field) => {
    const el = $("#form-error");
    el.textContent = message;
    el.hidden = false;
    if (field) {
      $("#name-field").hidden = false;
      field.focus();
    }
  };
  if (note.length < 5) return fail("Give a short reason (at least 5 characters).", form.note);
  if (reviewer.length < 2) return fail("Enter your name.", form.reviewer);

  const token = generation;
  const action = form.dataset.action;
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  submit.textContent = "Saving…";
  try {
    const run = await api(`/api/runs/${encodeURIComponent(state.id)}/review`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, note, reviewer }),
    });
    storeName(reviewer);
    if (token !== generation) return;
    state.run = run;
    state.composer = null;
    state.queue = state.queue.filter(q => q !== state.id);
    state.tab = "overview";
    paint();
    $("#ws-body").scrollTop = 0;
    toast(action === "approve" ? "Invoice approved." : "Invoice rejected.", "good");
    document.dispatchEvent(new CustomEvent("tieout:queue"));
  } catch (error) {
    submit.disabled = false;
    submit.textContent = action === "approve" ? "Confirm approval" : "Confirm rejection";
    fail(error.message);
  }
}

/* ---------- document viewer ---------- */
function paintDocument() {
  const { run, page } = state;
  const canvas = $("#canvas");
  const base = `/api/runs/${encodeURIComponent(run.id)}`;
  $("#doc-original").href = `${base}/file`;
  const pages = run.pages || 1;
  $("#doc-pages").innerHTML = pages > 1 ? `
    <button class="icon-btn" data-page="-1" aria-label="Previous page" ${page <= 1 ? "disabled" : ""}>${icon("left")}</button>
    <span class="pos">Page ${page} of ${pages}</span>
    <button class="icon-btn" data-page="1" aria-label="Next page" ${page >= pages ? "disabled" : ""}>${icon("right")}</button>`
    : '<span class="pos">1 page</span>';

  const src = `${base}/preview${page > 1 ? `?page=${page}` : ""}`;
  // Keep the image element between redraws so it does not flicker.
  if (canvas.dataset.src === src) return;
  canvas.dataset.src = src;
  canvas.classList.add("loading");
  const image = new Image();
  image.alt = `Page ${page} of the uploaded invoice ${run.filename}`;
  image.draggable = false;
  image.onload = () => canvas.classList.remove("loading");
  image.onerror = () => {
    canvas.classList.remove("loading");
    canvas.innerHTML = `<div class="no-preview">${icon("file")}<p>No preview available.</p><a href="${base}/file" target="_blank" rel="noopener">Open the original file</a></div>`;
  };
  image.src = src;
  const sheet = document.createElement("div");
  sheet.className = "sheet";
  sheet.append(image);
  canvas.replaceChildren(sheet);
}

function setZoom(value) {
  state.zoom = value;
  $(".ws-doc", state.root).style.setProperty("--zoom", value);
  $("#zoom-level").textContent = `${Math.round(value * 100)}%`;
}

function stepZoom(direction) {
  const next = direction > 0 ? ZOOMS.find(z => z > state.zoom) : [...ZOOMS].reverse().find(z => z < state.zoom);
  if (next) setZoom(next);
}

// Drag to pan once the page is larger than the pane.
function bindViewer(root) {
  const canvas = $("#canvas", root);
  let from = null;
  canvas.addEventListener("pointerdown", e => {
    if (e.pointerType !== "mouse" || e.button !== 0 || e.target.closest("a")) return;
    from = { x: e.clientX, y: e.clientY, left: canvas.scrollLeft, top: canvas.scrollTop };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add("dragging");
  });
  canvas.addEventListener("pointermove", e => {
    if (!from) return;
    canvas.scrollLeft = from.left - (e.clientX - from.x);
    canvas.scrollTop = from.top - (e.clientY - from.y);
  });
  const end = () => { from = null; canvas.classList.remove("dragging"); };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("dblclick", () => setZoom(state.zoom > 1 ? 1 : 2));
}

/* ---------- events ---------- */
document.addEventListener("click", event => {
  if (!state?.run) return;
  const t = event.target;
  const tab = t.closest("[data-tab-id]");
  if (tab) return selectTab(tab.dataset.tabId);
  const go = t.closest("[data-go]");
  if (go) return selectTab(go.dataset.go, true);
  const zoom = t.closest("[data-zoom]");
  if (zoom) return zoom.dataset.zoom === "fit" ? setZoom(1) : stepZoom(zoom.dataset.zoom === "in" ? 1 : -1);
  const turn = t.closest("[data-page]");
  if (turn) {
    state.page = Math.min(Math.max(state.page + Number(turn.dataset.page), 1), state.run.pages || 1);
    return paintDocument();
  }
  const decide = t.closest("[data-decide]");
  if (decide) return openComposer(decide.dataset.decide);
  if (t.closest("[data-cancel]")) return closeComposer();
  if (t.closest("[data-change-name]")) {
    $("#name-field").hidden = false;
    $("#signed").hidden = true;
    $("#reviewer").focus();
    return;
  }
  if (t.closest("[data-copy]")) {
    navigator.clipboard.writeText($("#draft-text").textContent).then(() => toast("Draft copied.", "good"), () => toast("Could not copy.", "bad"));
  }
});

document.addEventListener("submit", event => {
  if (event.target.id !== "review-form") return;
  event.preventDefault();
  submitReview(event.target);
});

document.addEventListener("keydown", event => {
  if (!state?.run || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === "Escape" && state.composer) return closeComposer();
  const tab = event.target.closest?.('[role="tab"]');
  if (tab && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
    const shown = [...tab.parentElement.querySelectorAll('[role="tab"]')].filter(b => b.offsetParent);
    const next = shown[(shown.indexOf(tab) + (event.key === "ArrowRight" ? 1 : shown.length - 1)) % shown.length];
    event.preventDefault();
    return selectTab(next.dataset.tabId, true);
  }
  if (event.target.matches("input, textarea")) return;
  if (event.key === "+" || event.key === "=") stepZoom(1);
  else if (event.key === "-") stepZoom(-1);
  else if (event.key === "0") setZoom(1);
  else if ((event.key === "j" || event.key === "k") && !state.composer) {
    const at = state.queue.indexOf(state.id);
    const to = state.queue[at < 0 ? 0 : at + (event.key === "j" ? 1 : -1)];
    if (to) location.hash = `run/${to}`;
  }
});
