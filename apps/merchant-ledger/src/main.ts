import "./index.css";
import {
  initBv, bvApi, makeToast, type BvToastFn,
  mountShell, statRow, dataTable, card, openModal, flash,
  fmtMoney, fmtDate, pill, emptyState, h, iconEl,
} from "./bv-init";

interface Balance { currency: string; available: number; pending: number; }
interface Entry { date: string; kind: string; label: string; credit: number; debit: number; balance: number; currency: string; }
interface Overview { base: string; currencies: string[]; range: string; balances: Balance[]; balances_available: boolean; sales: number; refunds: number; payouts: number; net: number; orders_count: number; payouts_count: number; trend: { date: string; sales: number; payouts: number }[]; recent: Entry[]; ses: boolean; }
interface Ledger { from: string; to: string; currency: string; entries: Entry[]; sales: number; refunds: number; payouts: number; net: number; orders_count: number; payouts_count: number; }
interface Settings { business_name: string | null; address: string | null; accent: string; footer: string | null; currency: string; auto_send: boolean; recipient_email: string | null; }
interface Statement { id: number; period_start: string; period_end: string; currency: string; sales: number; refunds: number; payouts: number; net: number; orders_count: number; payouts_count: number; closing_balance: number | null; sent_at: string | null; recipient: string | null; created_at: string; }

const root = document.getElementById("root")!;
let toast: BvToastFn;
let merchantName = "Merchant";
let currency = "JMD";
let range = "30d";
let ledgerCur = "";
let shell: ReturnType<typeof mountShell>;

(async () => {
  let session;
  if (import.meta.env.DEV && !new URLSearchParams(location.search).has("inkress_session")) {
    const m = await import("./dev-mock"); m.installMockFetch(); session = m.mockSession();
  } else {
    try { session = await initBv(); }
    catch (err: any) { root.innerHTML = ""; root.append(fatal(err?.message)); return; }
  }
  toast = makeToast(session.inkress);
  merchantName = session.merchant.name || session.merchant.username || "Merchant";
  currency = session.merchant.currency_code || "JMD";
  ledgerCur = currency;

  shell = mountShell({
    brandIcon: "wallet",
    brandLogo: "/logo.svg",
    title: "Merchant Ledger",
    subtitle: `${merchantName} · sales, payouts & statements`,
    poweredBy: "Marketplace",
    tabs: [
      { id: "overview", label: "Overview", icon: "chart", render: renderOverview },
      { id: "ledger", label: "Ledger", icon: "list", render: renderLedger },
      { id: "statements", label: "Statements", icon: "receipt", render: renderStatements },
      { id: "settings", label: "Settings", icon: "settings", render: renderSettings },
    ],
  });
})();

/* ------------------------------------------------------------------ Overview */
async function renderOverview(host: HTMLElement) {
  host.append(h("div", { class: "bv-muted", style: { padding: "12px 2px" } }, "Loading…"));
  let d: Overview;
  try { d = await bvApi(`/api/overview?range=${range}&currency=${encodeURIComponent(ledgerCur)}`); }
  catch (err: any) { host.innerHTML = ""; host.append(emptyState({ icon: "alert", title: "Couldn't load", text: err?.message })); return; }
  host.innerHTML = "";
  currency = d.base;

  const ranges = ["7d", "30d", "90d"];
  const toolbar = h("div", { class: "ml-toolbar" },
    h("div", { class: "ml-seg" }, ...ranges.map((r) => h("button", { class: "ml-seg-btn" + (r === d.range ? " on" : ""), onClick: () => { range = r; shell.select("overview"); } }, r))),
    d.currencies.length > 1 ? h("select", { class: "ml-cur", onChange: (e: any) => { ledgerCur = e.target.value; shell.select("overview"); } }, ...d.currencies.map((c) => h("option", { value: c, selected: c === d.base }, c))) : null);
  host.append(toolbar);

  const bal = d.balances.find((b) => b.currency === d.base);
  host.append(statRow([
    { k: "Wallet balance", v: d.balances_available && bal ? fmtMoney(bal.available, d.base) : "—", tone: "accent", icon: "wallet" },
    { k: `Sales (${d.range})`, v: fmtMoney(d.sales, d.base), tone: "ok", icon: "coins" },
    { k: "Payouts", v: fmtMoney(d.payouts, d.base), icon: "send" },
    { k: "Net activity", v: fmtMoney(d.net, d.base), tone: d.net >= 0 ? "ok" : "bad", icon: "chart" },
  ]));

  if (d.trend.length > 1) host.append(card({ title: `Daily activity · ${d.base}`, body: trendBars(d.trend, d.base) }));

  host.append(card({ title: "Recent activity", action: h("button", { class: "ghost sm", onClick: () => shell.select("ledger") }, "Full ledger →"), body: d.recent.length ? entryTable(d.recent) : emptyState({ icon: "list", title: "No activity yet", text: "Paid orders and payouts in this window will show here." }) }));

  if (!d.balances_available) host.append(h("div", { class: "ml-note bv-muted" }, iconEl("alert", 14), "Wallet balance needs the wallet:read permission — sales & payouts still work without it."));
}

function trendBars(trend: { date: string; sales: number; payouts: number }[], cur: string) {
  const max = Math.max(1, ...trend.map((t) => Math.max(t.sales, t.payouts)));
  const wrap = h("div", { class: "ml-chart" });
  for (const t of trend.slice(-30)) {
    wrap.append(h("div", { class: "ml-bar-col", title: `${t.date} · sales ${fmtMoney(t.sales, cur)} · payouts ${fmtMoney(t.payouts, cur)}` },
      h("div", { class: "ml-bars" },
        h("div", { class: "ml-bar ml-bar-sales", style: { height: `${Math.round((t.sales / max) * 100)}%` } }),
        h("div", { class: "ml-bar ml-bar-payout", style: { height: `${Math.round((t.payouts / max) * 100)}%` } }))));
  }
  return h("div", null, wrap, h("div", { class: "ml-legend bv-muted" }, h("span", null, h("i", { class: "ml-dot ml-dot-sales" }), " Sales"), h("span", null, h("i", { class: "ml-dot ml-dot-payout" }), " Payouts")));
}
function entryTable(entries: Entry[]) {
  return dataTable<Entry>({
    columns: [
      { head: "Date", cell: (e) => h("span", { class: "bv-muted" }, fmtDate(e.date)) },
      { head: "Description", cell: (e) => h("div", null, h("span", null, e.label), " ", e.kind === "payout" ? pill("payout") : pill("sale", "ok")) },
      { head: "Credit", num: true, cell: (e) => e.credit ? h("span", { class: "ml-credit" }, fmtMoney(e.credit, e.currency)) : h("span", { class: "bv-muted" }, "—") },
      { head: "Debit", num: true, cell: (e) => e.debit ? h("span", { class: "ml-debit" }, fmtMoney(e.debit, e.currency)) : h("span", { class: "bv-muted" }, "—") },
      { head: "Balance", num: true, cell: (e) => fmtMoney(e.balance, e.currency) },
    ], rows: entries,
  });
}

/* -------------------------------------------------------------------- Ledger */
async function renderLedger(host: HTMLElement) {
  host.append(h("div", { class: "bv-muted", style: { padding: "12px 2px" } }, "Loading…"));
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const fromI = h("input", { type: "date", value: from }) as HTMLInputElement;
  const toI = h("input", { type: "date", value: to }) as HTMLInputElement;
  let d: Ledger;
  try { d = await bvApi(`/api/ledger?from=${from}&to=${to}&currency=${encodeURIComponent(ledgerCur)}`); }
  catch (err: any) { host.innerHTML = ""; host.append(emptyState({ icon: "alert", title: "Couldn't load", text: err?.message })); return; }
  host.innerHTML = "";

  const body = h("div");
  const renderInto = (r: Ledger) => {
    body.innerHTML = "";
    body.append(statRow([
      { k: "Sales", v: fmtMoney(r.sales, r.currency), tone: "ok", icon: "coins" },
      { k: "Payouts", v: fmtMoney(r.payouts, r.currency), icon: "send" },
      { k: "Net", v: fmtMoney(r.net, r.currency), tone: r.net >= 0 ? "ok" : "bad", icon: "chart" },
    ]));
    body.append(r.entries.length ? entryTable(r.entries) : emptyState({ icon: "list", title: "No entries", text: "No paid orders or payouts in this range." }));
  };
  const reload = async () => {
    body.innerHTML = ""; body.append(h("div", { class: "bv-muted" }, "Loading…"));
    try { renderInto(await bvApi<Ledger>(`/api/ledger?from=${fromI.value}&to=${toI.value}&currency=${encodeURIComponent(ledgerCur)}`)); }
    catch (err: any) { body.innerHTML = ""; body.append(emptyState({ icon: "alert", title: "Couldn't load", text: err?.message })); }
  };
  const csv = () => { window.open(`/api/ledger.csv?from=${fromI.value}&to=${toI.value}&currency=${encodeURIComponent(ledgerCur)}`, "_blank"); };
  const toolbar = h("div", { class: "ml-toolbar" },
    field("From", fromI), field("To", toI),
    h("button", { class: "primary", style: { alignSelf: "flex-end" }, onClick: () => { void reload(); } }, "Apply"),
    h("button", { class: "ghost", style: { alignSelf: "flex-end" }, onClick: csv }, iconEl("download", 14), "CSV"));
  host.append(card({ title: "Account ledger", action: toolbar, body }));
  renderInto(d);
}

/* ---------------------------------------------------------------- Statements */
async function renderStatements(host: HTMLElement) {
  host.append(h("div", { class: "bv-muted", style: { padding: "12px 2px" } }, "Loading…"));
  let list: { statements: Statement[] };
  try { list = await bvApi("/api/statements"); }
  catch (err: any) { host.innerHTML = ""; host.append(emptyState({ icon: "alert", title: "Couldn't load", text: err?.message })); return; }
  host.innerHTML = "";

  const gen = h("button", { class: "primary", onClick: () => openGenerate() }, iconEl("plus", 15), "Generate statement");
  if (!list.statements.length) { host.append(card({ title: "Statements", action: gen, body: emptyState({ icon: "receipt", title: "No statements yet", text: "Generate a statement for any period — download the PDF or email it. Turn on auto-monthly in Settings." }) })); return; }

  host.append(card({ title: "Statements", action: gen, body: dataTable<Statement>({
    columns: [
      { head: "Period", cell: (s) => h("div", null, h("strong", null, `${fmtDate(s.period_start)} – ${fmtDate(s.period_end)}`), s.sent_at ? h("div", { class: "bv-muted" }, `emailed ${fmtDate(s.sent_at)}`) : null) },
      { head: "Sales", num: true, cell: (s) => fmtMoney(s.sales, s.currency) },
      { head: "Payouts", num: true, cell: (s) => fmtMoney(s.payouts, s.currency) },
      { head: "Net", num: true, cell: (s) => h("strong", null, fmtMoney(s.net, s.currency)) },
    ], rows: list.statements,
    rowActions: (s) => h("div", { class: "ml-row-actions" },
      h("a", { class: "ghost sm", href: `/api/statements/${s.id}/pdf`, target: "_blank", rel: "noopener" }, iconEl("download", 13), "PDF"),
      h("button", { class: "ghost sm", onClick: () => emailStatement(s) }, iconEl("send", 13)),
      h("button", { class: "ghost sm", onClick: async () => { if (!confirm("Delete this statement record?")) return; await bvApi(`/api/statements/${s.id}`, { method: "DELETE" }); shell.select("statements"); } }, iconEl("trash", 13))),
  }) }));
}
function openGenerate() {
  const to = new Date().toISOString().slice(0, 10);
  const lastMonthStart = new Date(); lastMonthStart.setDate(1); lastMonthStart.setMonth(lastMonthStart.getMonth() - 1);
  const from = h("input", { type: "date", value: lastMonthStart.toISOString().slice(0, 10) }) as HTMLInputElement;
  const toI = h("input", { type: "date", value: to }) as HTMLInputElement;
  const cur = h("input", { value: ledgerCur, placeholder: "JMD" }) as HTMLInputElement;
  openModal({ title: "Generate statement", body: h("div", { class: "ml-form" }, h("div", { class: "ml-form-grid" }, field("From", from), field("To", toI)), field("Currency", cur)), actions: [{ label: "Generate", primary: true, onClick: () => { void (async () => {
    try { await bvApi("/api/statements", { method: "POST", body: JSON.stringify({ from: from.value, to: toI.value, currency: cur.value }) }); document.querySelector(".bv-scrim")?.remove(); flash("Statement generated", "success"); shell.select("statements"); }
    catch (err: any) { toast(err?.message || "error", "error"); }
  })(); } }] });
}
function emailStatement(s: Statement) {
  const email = h("input", { type: "email", placeholder: "you@business.com" }) as HTMLInputElement;
  openModal({ title: "Email statement", body: h("div", { class: "ml-form" }, h("p", { class: "bv-muted" }, "Send a summary of this statement. The PDF stays available here to download."), field("Recipient", email)), actions: [{ label: "Send", primary: true, onClick: () => { void (async () => {
    try { await bvApi(`/api/statements/${s.id}/email`, { method: "POST", body: JSON.stringify({ email: email.value }) }); document.querySelector(".bv-scrim")?.remove(); flash("Statement emailed", "success"); shell.select("statements"); }
    catch (err: any) { toast(err?.message || "error", "error"); }
  })(); } }] });
}

/* ------------------------------------------------------------------ Settings */
async function renderSettings(host: HTMLElement) {
  host.append(h("div", { class: "bv-muted", style: { padding: "12px 2px" } }, "Loading…"));
  let d: { settings: Settings; ses: boolean };
  try { d = await bvApi("/api/settings"); }
  catch (err: any) { host.innerHTML = ""; host.append(emptyState({ icon: "alert", title: "Couldn't load", text: err?.message })); return; }
  host.innerHTML = "";
  const s = d.settings;

  const name = h("input", { value: s.business_name || "", placeholder: merchantName }) as HTMLInputElement;
  const address = h("textarea", { rows: "2", placeholder: "Business address (shown on statements)" }) as HTMLTextAreaElement;
  address.value = s.address || "";
  const accent = h("input", { type: "color", value: s.accent || "#1f6f50" }) as HTMLInputElement;
  const cur = h("input", { value: s.currency || currency, placeholder: "JMD" }) as HTMLInputElement;
  const footer = h("input", { value: s.footer || "", placeholder: "Statement footer (optional)" }) as HTMLInputElement;
  const auto = h("input", { type: "checkbox", checked: s.auto_send }) as HTMLInputElement;
  const recipient = h("input", { type: "email", value: s.recipient_email || "", placeholder: "where to send monthly statements" }) as HTMLInputElement;

  const save = async () => {
    try { await bvApi("/api/settings", { method: "POST", body: JSON.stringify({ business_name: name.value || null, address: address.value || null, accent: accent.value, currency: cur.value, footer: footer.value || null, auto_send: auto.checked, recipient_email: recipient.value || null }) }); flash("Settings saved", "success"); shell.select("settings"); }
    catch (err: any) { toast(err?.message || "error", "error"); }
  };

  host.append(card({ title: "Statement details", action: h("button", { class: "primary", onClick: () => { void save(); } }, "Save settings"), body: h("div", { class: "ml-form" },
    h("div", { class: "ml-form-grid" }, field("Business name", name), field("Default currency", cur)),
    field("Business address", address),
    h("div", { class: "ml-form-grid" }, field("Accent", accent), field("Footer", footer))) }));

  host.append(card({ title: "Auto-monthly statements", body: h("div", { class: "ml-form" },
    h("label", { class: "ml-check ml-toggle" }, auto, " Email me a statement at the start of each month"),
    field("Send to", recipient),
    h("p", { class: "bv-muted ml-hint" }, d.ses ? "Runs automatically on the 1st–3rd of each month for the previous month." : "Email isn't configured yet — statements are still generated and downloadable here.")) }));
}

function field(label: string, el: HTMLElement) { return h("label", { class: "ml-field" }, h("span", { class: "bv-label" }, label), el); }
function fatal(msg?: string) { return h("div", { class: "bv-empty", style: { margin: "40px auto" } }, h("h3", null, "Merchant Ledger couldn't load"), h("p", null, msg || "Open this app from the Inkress dashboard.")); }
