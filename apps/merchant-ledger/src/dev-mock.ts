/** DEV-ONLY preview harness — tree-shaken from prod. */
import type { BvSession } from "./bv-init";

const day = (n: number) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const SALES = [4200, 0, 8800, 3100, 0, 12500, 5400, 2200, 0, 7600, 9900, 0, 3300, 6100];
const PAYOUTS: Record<string, number> = { [day(9)]: 18000, [day(2)]: 12000 };

function buildEntries(from: string, to: string) {
  const entries: any[] = [];
  let sales = 0, payouts = 0, orders = 0, payoutCount = 0;
  for (let i = 0; i < SALES.length; i++) {
    const d = day(i);
    if (d < from || d > to) continue;
    const v = SALES[i] ?? 0;
    if (v > 0) { entries.push({ date: d, kind: "sale", label: `Sale #ORD-${1200 + i}`, credit: v, debit: 0, currency: "JMD" }); sales += v; orders++; }
  }
  for (const [d, amt] of Object.entries(PAYOUTS)) { if (d >= from && d <= to) { entries.push({ date: d, kind: "payout", label: `Payout #PO-${d.slice(8)}`, credit: 0, debit: amt, currency: "JMD" }); payouts += amt; payoutCount++; } }
  entries.sort((a, b) => (a.date < b.date ? -1 : 1));
  let running = 0; for (const e of entries) { running += e.credit - e.debit; e.balance = running; }
  return { entries, sales, refunds: 0, payouts, net: sales - payouts, orders_count: orders, payouts_count: payoutCount };
}

let SETTINGS: any = { business_name: "Island Goods Ltd", address: "12 Harbour St, Kingston", accent: "#1f6f50", footer: "Thank you for your business.", currency: "JMD", auto_send: true, recipient_email: "owner@islandgoods.com" };
let STMTS: any[] = [
  { id: 2, period_start: day(60), period_end: day(31), currency: "JMD", sales: 142000, refunds: 3000, payouts: 120000, net: 19000, orders_count: 38, payouts_count: 2, closing_balance: 41200, sent_at: day(30), recipient: "owner@islandgoods.com", created_at: day(30) },
  { id: 1, period_start: day(91), period_end: day(61), currency: "JMD", sales: 98000, refunds: 0, payouts: 90000, net: 8000, orders_count: 24, payouts_count: 1, closing_balance: 22000, sent_at: null, recipient: null, created_at: day(60) },
];
let SID = 2;

export function installMockFetch() {
  window.fetch = async (input: any, init: any = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init.method || "GET").toUpperCase();
    const u = new URL(url, location.origin);
    const body = init.body ? JSON.parse(init.body) : {};
    const json = (d: any, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
    await new Promise((r) => setTimeout(r, 80));
    const sm = u.pathname.match(/\/api\/statements\/(\d+)(\/pdf|\/email)?/);

    if (u.pathname === "/api/overview") {
      const days = ({ "7d": 7, "30d": 30, "90d": 90 } as any)[u.searchParams.get("range") || ""] || 30;
      const led = buildEntries(day(days), day(0));
      const byDay = new Map<string, any>();
      for (const e of led.entries) { const d = byDay.get(e.date) || { date: e.date, sales: 0, payouts: 0 }; d.sales += e.credit; d.payouts += e.debit; byDay.set(e.date, d); }
      return json({ base: "JMD", currencies: ["JMD", "USD"], range: u.searchParams.get("range") || "30d", balances: [{ currency: "JMD", available: 41200, pending: 5400 }], balances_available: true, ...led, trend: [...byDay.values()], recent: led.entries.slice(-12).reverse(), ses: true });
    }
    if (u.pathname === "/api/ledger") { const from = u.searchParams.get("from") || day(30), to = u.searchParams.get("to") || day(0); return json({ from, to, currency: "JMD", ...buildEntries(from, to) }); }
    if (u.pathname === "/api/ledger.csv") return new Response("date,type,description,credit,debit,balance,currency\n" + day(5) + ",sale,Sale #ORD-1205,12500,,12500,JMD", { status: 200, headers: { "Content-Type": "text/csv" } });
    if (u.pathname === "/api/settings" && method === "GET") return json({ settings: SETTINGS, ses: true });
    if (u.pathname === "/api/settings" && method === "POST") { SETTINGS = { ...SETTINGS, ...body }; return json({ settings: SETTINGS }); }
    if (u.pathname === "/api/statements" && method === "GET") return json({ statements: STMTS });
    if (u.pathname === "/api/statements" && method === "POST") { const led = buildEntries(body.from, body.to); const st = { id: ++SID, period_start: body.from, period_end: body.to, currency: body.currency || "JMD", sales: led.sales, refunds: 0, payouts: led.payouts, net: led.net, orders_count: led.orders_count, payouts_count: led.payouts_count, closing_balance: 41200, sent_at: null, recipient: null, created_at: day(0) }; STMTS.unshift(st); return json({ statement: st }, 201); }
    if (sm && sm[2] === "/email") { const st = STMTS.find((x) => x.id === Number(sm[1])); if (st) { st.sent_at = day(0); st.recipient = body.email; } return json({ sent: true }); }
    if (sm && method === "DELETE") { STMTS = STMTS.filter((x) => x.id !== Number(sm[1])); return json({ ok: true }); }
    return new Response("{}", { status: 404 });
  };
}

export function mockSession(): BvSession {
  return {
    inkress: { notify: ({ message }: any) => console.log("[toast]", message) } as any,
    merchant: { id: 183, username: "island-goods", name: "Island Goods Ltd", currency_code: "JMD", email: "owner@islandgoods.com", logo: null },
    user: { id: 90, name: "Owner", email: "owner@islandgoods.com" },
    scopes: ["orders:read", "payouts:read", "wallet:read", "merchant_profile:read", "offline_access"],
  };
}
