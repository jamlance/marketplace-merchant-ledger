import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { mountAppCore, inkressApi, orderStatusName, isPaidStatus } from "@inkress/apps-core";
import { openPg } from "@inkress/apps-core/pgdb";
import { openMerchantTokens } from "@inkress/apps-core/merchant-tokens";
import { sendEmail, sesConfigured } from "@inkress/apps-core/ses";
import { documentPdf } from "@inkress/apps-core/pdf";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";
for (const k of ["OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET", "INKRESS_API_BASE"]) {
  if (!process.env[k]) { console.error(`[merchant-ledger] Missing env: ${k}`); process.exit(1); }
}

// SAFE BY DESIGN: this app reconstructs an activity ledger from the merchant's
// own ORDERS (credits) + PAYOUTS (debits) + wallet BALANCE — the OAuth-scoped,
// merchant-facing surfaces. It NEVER reads ledger_transactions / transaction_entries
// (those are platform-internal and not exposed to OAuth).
const db = await openPg("merchant_ledger", `
  CREATE TABLE IF NOT EXISTS ledger_settings (
    merchant_id BIGINT PRIMARY KEY, business_name TEXT, address TEXT, accent TEXT NOT NULL DEFAULT '#1f6f50',
    footer TEXT, currency TEXT NOT NULL DEFAULT 'JMD', auto_send BOOLEAN NOT NULL DEFAULT false,
    recipient_email TEXT, last_sent_period TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS statements (
    id BIGSERIAL PRIMARY KEY, merchant_id BIGINT NOT NULL, period_start DATE NOT NULL, period_end DATE NOT NULL,
    currency TEXT NOT NULL DEFAULT 'JMD', sales NUMERIC NOT NULL DEFAULT 0, refunds NUMERIC NOT NULL DEFAULT 0,
    payouts NUMERIC NOT NULL DEFAULT 0, net NUMERIC NOT NULL DEFAULT 0, orders_count INTEGER NOT NULL DEFAULT 0,
    payouts_count INTEGER NOT NULL DEFAULT 0, closing_balance NUMERIC, sent_at TIMESTAMPTZ, recipient TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_ml_stmt ON statements (merchant_id, period_start DESC);
`);

const app = express();
const core = mountAppCore(app, {
  clientId: process.env.OAUTH_CLIENT_ID, clientSecret: process.env.OAUTH_CLIENT_SECRET,
  apiBaseUrl: process.env.INKRESS_API_BASE, frameAncestors: process.env.FRAME_ANCESTORS,
  staticDir: path.join(__dirname, "dist"),
  onBootstrap: (entry) => { tokens.save(entry.merchantId, entry.refreshToken).catch(() => {}); },
});
const tokens = await openMerchantTokens("merchant_ledger", core.cfg);

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);
const curOf = (o) => o.currency?.code || o.currency_code || "JMD";
const dOf = (o) => (o.inserted_at || o.created_at || o.paid_at || null);

// ---- safe aggregate fetchers (OAuth-scoped surfaces only) ------------------
async function fetchPaidOrders(accessToken, sinceMs, maxPages = 12) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await inkressApi(core.cfg, accessToken, `orders?limit=200&page=${page}&order=id desc`);
    const entries = r?.result?.entries || [];
    out.push(...entries);
    if (!entries.length) break;
    const oldest = new Date(dOf(entries[entries.length - 1]) || 0).getTime();
    if (oldest < sinceMs) break;
  }
  return out;
}
async function fetchPayouts(accessToken) {
  // payouts:read → financial_requests (payouts are ledger_payout financial_requests).
  // Try the friendly `payouts` alias first, then `financial_requests`. Best-effort.
  for (const pathName of ["payouts?limit=100&order=id desc", "financial_requests?limit=100&order=id desc"]) {
    try {
      const r = await inkressApi(core.cfg, accessToken, pathName);
      const rows = r?.result?.entries || [];
      if (rows.length || pathName.startsWith("financial_requests")) return rows;
    } catch { /* try next */ }
  }
  return [];
}
async function fetchBalances(accessToken) {
  try {
    const r = await inkressApi(core.cfg, accessToken, "merchants/account/balances", { method: "POST", body: JSON.stringify({}) });
    const raw = r?.result || r || {};
    if (Array.isArray(raw)) return raw.map((b) => ({ currency: b.currency_code || b.currency || "JMD", available: round2(b.available), pending: round2(b.pending) }));
    if (raw.currency || raw.available != null) return [{ currency: raw.currency_code || raw.currency || "JMD", available: round2(raw.available), pending: round2(raw.pending) }];
  } catch { /* */ }
  return [];
}
const payoutAmt = (p) => round2(p.total ?? p.amount ?? 0);
const payoutCur = (p) => p.currency?.code || p.currency_code || "JMD";
const payoutPending = (p) => String(p.status || p.state || "").toLowerCase().match(/pend|process|review|await/) != null;
const payoutDate = (p) => p.inserted_at || p.created_at || p.processed_at || null;

async function settingsFor(mid) {
  return (await db.one(`SELECT * FROM ledger_settings WHERE merchant_id=$1`, [mid]).catch(() => null)) || { merchant_id: mid, accent: "#1f6f50", currency: "JMD", auto_send: false };
}

// Build the activity ledger for a period from orders + payouts in one currency.
function buildLedger(orders, payouts, currency, fromMs, toMs) {
  const entries = [];
  let sales = 0, refunds = 0, orderCount = 0;
  for (const o of orders) {
    if (curOf(o) !== currency) continue;
    const t = new Date(dOf(o) || 0).getTime();
    if (t < fromMs || t >= toMs) continue;
    const status = orderStatusName(o);
    if (status === "refunded") { refunds = round2(refunds + Number(o.total || 0)); continue; }
    if (!isPaidStatus(o)) continue;
    orderCount++; sales = round2(sales + Number(o.total || 0));
    const who = o.customer ? ([o.customer.first_name, o.customer.last_name].filter(Boolean).join(" ") || o.customer.email) : null;
    entries.push({ date: (dOf(o) || "").slice(0, 10), kind: "sale", label: `Sale ${o.reference_id || "#" + o.id}${who ? " · " + who : ""}`, credit: round2(Number(o.total || 0)), debit: 0, currency });
  }
  let paidOut = 0, payoutCount = 0;
  for (const p of payouts) {
    if (payoutCur(p) !== currency) continue;
    const t = new Date(payoutDate(p) || 0).getTime();
    if (t < fromMs || t >= toMs) continue;
    if (payoutPending(p)) continue;
    payoutCount++; paidOut = round2(paidOut + payoutAmt(p));
    entries.push({ date: (payoutDate(p) || "").slice(0, 10), kind: "payout", label: `Payout ${p.reference_id || "#" + p.id}`, credit: 0, debit: payoutAmt(p), currency });
  }
  entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let running = 0;
  for (const e of entries) { running = round2(running + e.credit - e.debit); e.balance = running; }
  return { entries, sales, refunds, payouts: paidOut, net: round2(sales - refunds - paidOut), orders_count: orderCount, payouts_count: payoutCount };
}
const periodMs = (from, to) => ({ fromMs: new Date(from + "T00:00:00Z").getTime(), toMs: new Date(to + "T00:00:00Z").getTime() + 864e5 - 1 });

// ---- API -------------------------------------------------------------------
app.get("/api/overview", core.requireSession, async (req, res) => {
  const mid = req.session.merchantId;
  const st = await settingsFor(mid);
  const base = (req.query.currency || st.currency || req.session.data?.merchant?.currency_code || "JMD").toUpperCase();
  const days = ({ "7d": 7, "30d": 30, "90d": 90 })[req.query.range] || 30;
  const fromMs = Date.now() - days * 864e5;
  try {
    const [orders, payouts, balances] = await Promise.all([fetchPaidOrders(req.session.accessToken, fromMs), fetchPayouts(req.session.accessToken), fetchBalances(req.session.accessToken)]);
    const led = buildLedger(orders, payouts, base, fromMs, Date.now() + 864e5);
    const currencies = [...new Set(orders.map(curOf))];
    const byDay = new Map();
    for (const e of led.entries) { const d = byDay.get(e.date) || { date: e.date, sales: 0, payouts: 0 }; d.sales = round2(d.sales + e.credit); d.payouts = round2(d.payouts + e.debit); byDay.set(e.date, d); }
    res.json({
      base, currencies: currencies.length ? currencies : [base], range: req.query.range || "30d",
      balances, balances_available: balances.length > 0,
      sales: led.sales, refunds: led.refunds, payouts: led.payouts, net: led.net, orders_count: led.orders_count, payouts_count: led.payouts_count,
      trend: [...byDay.values()], recent: led.entries.slice(-12).reverse(), ses: sesConfigured(),
    });
  } catch (err) { res.status(502).json({ error: "overview_failed", message: err?.message }); }
});

app.get("/api/ledger", core.requireSession, async (req, res) => {
  const st = await settingsFor(req.session.merchantId);
  const base = (req.query.currency || st.currency || "JMD").toUpperCase();
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : today();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const { fromMs, toMs } = periodMs(from, to);
  try {
    const [orders, payouts] = await Promise.all([fetchPaidOrders(req.session.accessToken, fromMs), fetchPayouts(req.session.accessToken)]);
    const led = buildLedger(orders, payouts, base, fromMs, toMs);
    res.json({ from, to, currency: base, ...led });
  } catch (err) { res.status(502).json({ error: "ledger_failed", message: err?.message }); }
});

app.get("/api/ledger.csv", core.requireSession, async (req, res) => {
  const st = await settingsFor(req.session.merchantId);
  const base = (req.query.currency || st.currency || "JMD").toUpperCase();
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : today();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const { fromMs, toMs } = periodMs(from, to);
  const [orders, payouts] = await Promise.all([fetchPaidOrders(req.session.accessToken, fromMs), fetchPayouts(req.session.accessToken)]);
  const led = buildLedger(orders, payouts, base, fromMs, toMs);
  const rows = ["date,type,description,credit,debit,balance,currency"];
  for (const e of led.entries) rows.push([e.date, e.kind, e.label, e.credit || "", e.debit || "", e.balance, e.currency].map(csvCell).join(","));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="ledger-${from}_${to}.csv"`);
  res.send(rows.join("\n"));
});

app.get("/api/settings", core.requireSession, async (req, res) => res.json({ settings: serializeSettings(await settingsFor(req.session.merchantId)), ses: sesConfigured() }));
app.post("/api/settings", core.requireSession, async (req, res) => {
  const b = req.body || {}; const m = req.session.data?.merchant || {};
  const accent = /^#[0-9a-fA-F]{6}$/.test(String(b.accent || "")) ? b.accent : null;
  const row = await db.one(`INSERT INTO ledger_settings (merchant_id, business_name, address, accent, footer, currency, auto_send, recipient_email, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
    ON CONFLICT (merchant_id) DO UPDATE SET business_name=$2, address=$3, accent=COALESCE($4, ledger_settings.accent), footer=$5, currency=$6, auto_send=$7, recipient_email=$8, updated_at=now() RETURNING *`,
    [req.session.merchantId, String(b.business_name || m.name || "").slice(0, 160) || null, String(b.address || "").slice(0, 400) || null, accent,
      String(b.footer || "").slice(0, 300) || null, String(b.currency || m.currency_code || "JMD").toUpperCase(), !!b.auto_send, String(b.recipient_email || "").trim().toLowerCase() || null]);
  res.json({ settings: serializeSettings(row) });
});

app.get("/api/statements", core.requireSession, async (req, res) => {
  const rows = await db.q(`SELECT * FROM statements WHERE merchant_id=$1 ORDER BY period_start DESC, id DESC LIMIT 60`, [req.session.merchantId]);
  res.json({ statements: rows.map(serializeStatement) });
});
app.post("/api/statements", core.requireSession, async (req, res) => {
  const st = await settingsFor(req.session.merchantId);
  const base = (req.body?.currency || st.currency || "JMD").toUpperCase();
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.to) ? req.body.to : today();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.from) ? req.body.from : new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const { fromMs, toMs } = periodMs(from, to);
  try {
    const [orders, payouts, balances] = await Promise.all([fetchPaidOrders(req.session.accessToken, fromMs), fetchPayouts(req.session.accessToken), fetchBalances(req.session.accessToken)]);
    const led = buildLedger(orders, payouts, base, fromMs, toMs);
    const closing = balances.find((b) => b.currency === base)?.available ?? null;
    const row = await db.one(`INSERT INTO statements (merchant_id, period_start, period_end, currency, sales, refunds, payouts, net, orders_count, payouts_count, closing_balance)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [req.session.merchantId, from, to, base, led.sales, led.refunds, led.payouts, led.net, led.orders_count, led.payouts_count, closing]);
    res.status(201).json({ statement: serializeStatement(row) });
  } catch (err) { res.status(502).json({ error: "statement_failed", message: err?.message }); }
});
app.delete("/api/statements/:id", core.requireSession, async (req, res) => {
  await db.run(`DELETE FROM statements WHERE id=$1 AND merchant_id=$2`, [req.params.id, req.session.merchantId]);
  res.json({ ok: true });
});
app.get("/api/statements/:id/pdf", core.requireSession, async (req, res) => {
  const s = await db.one(`SELECT * FROM statements WHERE id=$1 AND merchant_id=$2`, [req.params.id, req.session.merchantId]).catch(() => null);
  if (!s) return res.status(404).send("Not found");
  const st = await settingsFor(req.session.merchantId);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="statement-${s.period_start}_${s.period_end}.pdf"`);
  res.send(Buffer.from(await statementPdf(st, s, req.session.data?.merchant)));
});
app.post("/api/statements/:id/email", core.requireSession, async (req, res) => {
  if (!sesConfigured()) return res.status(503).json({ error: "email_off", message: "Email isn't configured." });
  const s = await db.one(`SELECT * FROM statements WHERE id=$1 AND merchant_id=$2`, [req.params.id, req.session.merchantId]).catch(() => null);
  if (!s) return res.status(404).json({ error: "not_found" });
  const st = await settingsFor(req.session.merchantId);
  const to = String(req.body?.email || st.recipient_email || req.session.data?.merchant?.email || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: "bad_email", message: "Enter a valid recipient email." });
  try {
    await sendEmail({ to, subject: `Statement ${s.period_start} – ${s.period_end}`, html: statementEmail(st, s, req.session.data?.merchant) });
    await db.run(`UPDATE statements SET sent_at=now(), recipient=$2 WHERE id=$1`, [s.id, to]);
    res.json({ sent: true });
  } catch (err) { res.status(502).json({ error: "send_failed", message: err?.message }); }
});

// ---- monthly auto-statement scheduler --------------------------------------
async function runAutoStatements() {
  try {
    const now = new Date();
    if (now.getUTCDate() > 3) return; // only act in the first days of a new month
    const rows = await db.q(`SELECT * FROM ledger_settings WHERE auto_send=true AND recipient_email IS NOT NULL`);
    if (!rows.length || !sesConfigured()) return;
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)); // last day of prev month
    const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
    const period = start.toISOString().slice(0, 7);
    const from = start.toISOString().slice(0, 10), to = end.toISOString().slice(0, 10);
    const { fromMs, toMs } = periodMs(from, to);
    for (const st of rows) {
      if (st.last_sent_period === period) continue;
      let accessToken; try { accessToken = await tokens.accessTokenFor(st.merchant_id); } catch { continue; }
      const base = (st.currency || "JMD").toUpperCase();
      const [orders, payouts, balances] = await Promise.all([fetchPaidOrders(accessToken, fromMs), fetchPayouts(accessToken), fetchBalances(accessToken)]);
      const led = buildLedger(orders, payouts, base, fromMs, toMs);
      const closing = balances.find((b) => b.currency === base)?.available ?? null;
      const row = await db.one(`INSERT INTO statements (merchant_id, period_start, period_end, currency, sales, refunds, payouts, net, orders_count, payouts_count, closing_balance) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [st.merchant_id, from, to, base, led.sales, led.refunds, led.payouts, led.net, led.orders_count, led.payouts_count, closing]);
      try {
        await sendEmail({ to: st.recipient_email, subject: `Monthly statement — ${period}`, html: statementEmail(st, row, null) });
        await db.run(`UPDATE statements SET sent_at=now(), recipient=$2 WHERE id=$1`, [row.id, st.recipient_email]);
        await db.run(`UPDATE ledger_settings SET last_sent_period=$2 WHERE merchant_id=$1`, [st.merchant_id, period]);
      } catch (err) { console.error(`[merchant-ledger] auto-send ${st.merchant_id}: ${err?.message}`); }
    }
  } catch (err) { console.error(`[merchant-ledger] runAutoStatements: ${err?.message}`); }
}
setInterval(() => { runAutoStatements().catch(() => {}); }, 6 * 60 * 60 * 1000);
setTimeout(() => { runAutoStatements().catch(() => {}); }, 30000);

core.mountSpaFallback();
app.listen(PORT, HOST, () => console.log(`[merchant-ledger] listening on ${HOST}:${PORT}`));

// ---- serializers + PDF/email -----------------------------------------------
const serializeSettings = (s) => ({ business_name: s.business_name || null, address: s.address || null, accent: s.accent || "#1f6f50", footer: s.footer || null, currency: s.currency || "JMD", auto_send: s.auto_send === true, recipient_email: s.recipient_email || null });
const serializeStatement = (s) => ({ id: s.id, period_start: s.period_start, period_end: s.period_end, currency: s.currency, sales: Number(s.sales), refunds: Number(s.refunds), payouts: Number(s.payouts), net: Number(s.net), orders_count: s.orders_count, payouts_count: s.payouts_count, closing_balance: s.closing_balance != null ? Number(s.closing_balance) : null, sent_at: s.sent_at, recipient: s.recipient, created_at: s.created_at });
function csvCell(v) { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function money(n, c) { try { return new Intl.NumberFormat("en-JM", { style: "currency", currency: c, minimumFractionDigits: 0 }).format(n); } catch { return `${c} ${round2(n)}`; } }
function bizName(st, merchant) { return st.business_name || merchant?.name || "Your business"; }
async function statementPdf(st, s, merchant) {
  const c = s.currency;
  return await documentPdf({
    brand: { name: bizName(st, merchant), accent: st.accent || "#1f6f50" },
    title: "Account statement", number: `${s.period_start} — ${s.period_end}`,
    meta: [
      { label: "Period", value: `${s.period_start} to ${s.period_end}` },
      { label: "Currency", value: c },
      st.address ? { label: "Business", value: st.address } : null,
    ].filter(Boolean),
    items: [
      { description: "Sales (paid orders)", qty: s.orders_count, amount: money(Number(s.sales), c) },
      Number(s.refunds) ? { description: "Refunds", qty: "", amount: `- ${money(Number(s.refunds), c)}` } : null,
      { description: "Payouts to your account", qty: s.payouts_count, amount: `- ${money(Number(s.payouts), c)}` },
    ].filter(Boolean),
    totals: [
      { label: "Net activity", value: money(Number(s.net), c), bold: true },
      s.closing_balance != null ? { label: "Wallet balance (at issue)", value: money(Number(s.closing_balance), c) } : null,
    ].filter(Boolean),
    note: "Reconstructed from your paid orders and payouts. Figures are an activity summary, not a tax document.",
    footer: st.footer || "Generated by Merchant Ledger · Marketplace",
  });
}
function statementEmail(st, s, merchant) {
  const c = s.currency;
  return `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:0 auto;color:#1a1a1a">
    <h2 style="margin:0 0 4px">${esc(bizName(st, merchant))}</h2>
    <p style="color:#666;margin:0 0 14px">Account statement · ${esc(s.period_start)} – ${esc(s.period_end)}</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px">
      <tr><td style="padding:6px 0;color:#555">Sales (${s.orders_count})</td><td style="text-align:right">${money(Number(s.sales), c)}</td></tr>
      ${Number(s.refunds) ? `<tr><td style="padding:6px 0;color:#555">Refunds</td><td style="text-align:right">- ${money(Number(s.refunds), c)}</td></tr>` : ""}
      <tr><td style="padding:6px 0;color:#555">Payouts (${s.payouts_count})</td><td style="text-align:right">- ${money(Number(s.payouts), c)}</td></tr>
      <tr><td style="padding:8px 0;border-top:1px solid #eee;font-weight:700">Net activity</td><td style="text-align:right;border-top:1px solid #eee;font-weight:700">${money(Number(s.net), c)}</td></tr>
    </table>
    <p style="color:#999;font-size:12px;margin-top:14px">Download the full statement PDF from your Merchant Ledger dashboard. ${esc(st.footer || "")}</p>
    <p style="color:#bbb;font-size:11px">Generated by Merchant Ledger · Marketplace</p></div>`;
}
