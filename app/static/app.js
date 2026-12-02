// Entry point: navigation, starting a run and app-wide events.
import { $, api, errorState, isOpen, toast } from "./ui.js";
import * as pages from "./pages.js";
import { closeRun, openRun } from "./review.js";

const VIEWS = {
  inbox: [pages.inbox, "Inbox"],
  new: [pages.newInvoice, "New invoice"],
  invoices: [pages.invoices, "All invoices"],
  vendors: [pages.vendors, "Vendors"],
  activity: [pages.activity, "Activity"],
  settings: [pages.settings, "Settings"],
};
// Links from the earlier version of the app keep working.
const ALIASES = { process: "new", dashboard: "invoices", reference: "vendors", rules: "settings" };

const main = $("#main");
let visit = 0;
let cameFrom = { hash: "inbox", label: "Inbox" };
let uploading = false;

function route() {
  const [raw, id] = (location.hash.slice(1) || "inbox").split("/");
  const view = ALIASES[raw] || raw;
  const name = view === "run" && id ? "run" : VIEWS[view] ? view : "inbox";
  const token = ++visit;
  const live = () => token === visit;

  closeRun();
  main.className = name === "run" ? "full" : "";
  const current = name === "run" ? cameFrom.hash : name;
  document.querySelectorAll(".sidebar nav a").forEach(a => {
    if (a.dataset.nav === current) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  window.scrollTo(0, 0);
  // After the first load, move keyboard focus to the new page.
  if (token > 1) main.focus({ preventScroll: true });
  refreshQueue();

  if (name === "run") {
    document.title = "Review invoice · TieOut";
    openRun(main, id, cameFrom);
    return;
  }
  const [render, title] = VIEWS[name];
  document.title = `${title} · TieOut`;
  if (name === "inbox" || name === "invoices" || name === "activity") cameFrom = { hash: name, label: title };
  render(main, live).catch(error => {
    if (live()) main.innerHTML = `<div class="page narrow">${errorState(error.message)}</div>`;
  });
}

async function startRun(body, control) {
  if (uploading) return;
  uploading = true;
  control?.classList.add("busy");
  try {
    const { id } = await api("/api/runs", { method: "POST", body });
    sessionStorage.setItem("animate", id);
    location.hash = `run/${id}`;
  } catch (error) {
    toast(error.message, "bad");
    control?.classList.remove("busy");
  } finally {
    uploading = false;
  }
}

function runFile(file) {
  if (!file) return;
  const form = new FormData();
  form.append("file", file);
  startRun(form, $("#drop"));
}

async function refreshQueue() {
  try {
    const runs = await api("/api/runs");
    const n = runs.filter(r => isOpen(r.status)).length;
    const el = $("#queue-count");
    el.textContent = n;
    el.hidden = !n;
    el.setAttribute("aria-label", `${n} waiting`);
  } catch { /* the count is a nicety */ }
}

/* ---------- app-wide events ---------- */
document.addEventListener("click", event => {
  const t = event.target;
  const sample = t.closest("[data-sample]");
  if (sample) {
    const form = new FormData();
    form.append("sample", sample.dataset.sample);
    startRun(form, sample);
  }
  if (t.closest("[data-retry]")) route();
  if (t.closest("[data-reset]")) $("#reset-dialog").showModal();
  if (t.closest("[data-skip]")) {
    event.preventDefault();
    main.focus();
  }
});

document.addEventListener("change", event => {
  if (event.target.id !== "file") return;
  runFile(event.target.files[0]);
  event.target.value = "";
});

// Dropping a file anywhere other than the drop zone must not navigate away.
const carriesFiles = e => e.dataTransfer?.types.includes("Files");
["dragenter", "dragover"].forEach(type => document.addEventListener(type, e => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  $("#drop")?.classList.add("over");
}));
document.addEventListener("dragleave", e => { if (!e.relatedTarget) $("#drop")?.classList.remove("over"); });
document.addEventListener("drop", e => {
  if (!carriesFiles(e)) return;
  e.preventDefault();
  if ($("#drop")) runFile(e.dataTransfer.files[0]);
  $("#drop")?.classList.remove("over");
});

$("#reset-dialog").addEventListener("close", async event => {
  const dialog = event.target;
  if (dialog.returnValue !== "reset") return;
  dialog.returnValue = "";
  try {
    await api("/api/reset", { method: "POST" });
    toast("Demo data reset.", "good");
    if (location.hash === "#inbox") route();
    else location.hash = "inbox";
  } catch (error) {
    toast(error.message, "bad");
  }
});

document.addEventListener("tieout:queue", refreshQueue);

api("/api/health").then(h => {
  const el = $("#reader-badge");
  el.textContent = h.ai ? "AI reader on" : "Backup reader (no AI key)";
  el.className = `reader ${h.ai ? "on" : "off"}`;
}).catch(() => { $("#reader-badge").textContent = "Offline"; });

window.addEventListener("hashchange", route);
route();
