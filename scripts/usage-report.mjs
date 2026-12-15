#!/usr/bin/env node
/**
 * Month-over-month usage of the hosted MCP, from the counters in lib/usage.js.
 * Usage: USAGE_SUPABASE_URL=... USAGE_SUPABASE_KEY=... npm run usage
 * (or run `select * from public.mcp_usage_monthly();` in the Supabase SQL Editor)
 */

export function summarise(rows) {
  const months = {};
  for (const { month, kind, name, n } of rows) {
    const m = (months[month] ||= { tool: 0, connect: 0, tools: {}, clients: {} });
    const count = Number(n);
    if (kind === "tool") { m.tool += count; m.tools[name] = (m.tools[name] || 0) + count; }
    if (kind === "connect") { m.connect += count; m.clients[name] = (m.clients[name] || 0) + count; }
  }
  const order = Object.keys(months).sort();
  const pct = (a, b) => (b ? `${a >= b ? "+" : ""}${Math.round(((a - b) / b) * 100)}%` : "n/a");
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
  const lines = ["Month     Tool calls  MoM     Connections  MoM"];
  order.forEach((month, i) => {
    const m = months[month];
    const prev = i > 0 ? months[order[i - 1]] : null;
    lines.push(
      `${month}   ${String(m.tool).padStart(10)}  ${(prev ? pct(m.tool, prev.tool) : "").padEnd(6)}  ${String(m.connect).padStart(11)}  ${prev ? pct(m.connect, prev.connect) : ""}`,
    );
  });
  for (const month of [...order].reverse()) {
    const m = months[month];
    lines.push("", `${month}`, `  Tools:   ${top(m.tools) || "none"}`, `  Clients: ${top(m.clients) || "none"}`);
  }
  return lines.join("\n");
}

async function main() {
  const url = process.env.USAGE_SUPABASE_URL;
  const key = process.env.USAGE_SUPABASE_KEY;
  if (!url || !key) {
    console.error("Set USAGE_SUPABASE_URL and USAGE_SUPABASE_KEY.");
    process.exit(1);
  }
  const headers = { "Content-Type": "application/json", apikey: key };
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${url.replace(/\/+$/, "")}/rest/v1/rpc/mcp_usage_monthly`, {
    method: "POST", headers, body: "{}",
  });
  if (!res.ok) {
    console.error(`Supabase returned HTTP ${res.status}: ${await res.text()}`);
    process.exit(1);
  }
  const rows = await res.json();
  console.log(rows.length ? summarise(rows) : "No usage recorded yet.");
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
