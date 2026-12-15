/**
 * Usage counters (lib/usage.js): unit tests plus an end-to-end run of the
 * HTTP server against a fake Supabase that records what it is sent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createUsageCounter, cleanName, pacificDay } from "../lib/usage.js";
import { summarise } from "../scripts/usage-report.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function fakeFetch(status = 200) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: status < 300, status };
  };
  fn.calls = calls;
  return fn;
}

test("pacificDay uses Pacific time, not UTC", () => {
  // 03:00 UTC on 1 Jan is still 31 Dec in California.
  assert.equal(pacificDay(new Date("2027-01-01T03:00:00Z")), "2026-12-31");
  assert.equal(pacificDay(new Date("2027-01-01T09:00:00Z")), "2027-01-01");
});

test("cleanName keeps short safe client names and buckets the rest as other", () => {
  assert.equal(cleanName("claude-ai"), "claude-ai");
  assert.equal(cleanName("Cursor"), "cursor");
  assert.equal(cleanName(""), "other");
  assert.equal(cleanName(undefined), "other");
  assert.equal(cleanName("x".repeat(300)), "other");
  assert.equal(cleanName("evil|name"), "other");
  assert.equal(cleanName("<script>"), "other");
});

test("does nothing when the Supabase settings are missing", async () => {
  const fetchImpl = fakeFetch();
  const u = createUsageCounter({ url: "", key: "", fetchImpl, flushMs: 0 });
  assert.equal(u.enabled, false);
  u.count("tool", "get_stat");
  await u.flush();
  assert.equal(fetchImpl.calls.length, 0);
});

test("batches counts per day, kind and name into one request", async () => {
  const fetchImpl = fakeFetch();
  const u = createUsageCounter({
    url: "https://example.supabase.co/", key: "sb_publishable_test", fetchImpl, flushMs: 0,
    now: () => new Date("2026-12-15T18:00:00Z"),
  });
  u.count("tool", "get_stat");
  u.count("tool", "get_stat");
  u.count("tool", "read_report");
  u.count("connect", "claude-ai");
  await u.flush();
  assert.equal(fetchImpl.calls.length, 1);
  const { url, headers, body } = fetchImpl.calls[0];
  assert.equal(url, "https://example.supabase.co/rest/v1/rpc/mcp_usage_add");
  assert.equal(headers.apikey, "sb_publishable_test");
  assert.equal(headers.Authorization, undefined, "publishable keys go in apikey only");
  assert.deepEqual(body.p_rows.sort((a, b) => a.name.localeCompare(b.name)), [
    { day: "2026-12-15", kind: "connect", name: "claude-ai", n: 1 },
    { day: "2026-12-15", kind: "tool", name: "get_stat", n: 2 },
    { day: "2026-12-15", kind: "tool", name: "read_report", n: 1 },
  ]);
  assert.equal(u.pendingSize(), 0);
  await u.flush();
  assert.equal(fetchImpl.calls.length, 1, "nothing new, nothing sent");
});

test("legacy JWT anon keys also go in Authorization", async () => {
  const fetchImpl = fakeFetch();
  const u = createUsageCounter({ url: "https://x.supabase.co", key: "eyJabc", fetchImpl, flushMs: 0 });
  u.count("tool", "list_reports");
  await u.flush();
  assert.equal(fetchImpl.calls[0].headers.Authorization, "Bearer eyJabc");
});

test("a failed flush keeps the counts for the next try and never throws", async () => {
  const errors = [];
  let fail = true;
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return fail ? { ok: false, status: 500 } : { ok: true, status: 200 };
  };
  const u = createUsageCounter({
    url: "https://x.supabase.co", key: "k", fetchImpl, flushMs: 0, onError: (e) => errors.push(e),
    now: () => new Date("2026-12-15T18:00:00Z"),
  });
  u.count("tool", "get_stat");
  await u.flush();
  assert.equal(errors.length, 1);
  assert.equal(u.pendingSize(), 1);
  u.count("tool", "get_stat");
  fail = false;
  await u.flush();
  assert.deepEqual(calls.at(-1).p_rows, [{ day: "2026-12-15", kind: "tool", name: "get_stat", n: 2 }]);
  assert.equal(u.pendingSize(), 0);
});

test("a network error (rejected fetch) is caught too", async () => {
  const errors = [];
  const u = createUsageCounter({
    url: "https://x.supabase.co", key: "k", flushMs: 0, onError: (e) => errors.push(e),
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  u.count("tool", "get_stat");
  await u.flush();
  assert.equal(errors.length, 1);
  assert.equal(u.pendingSize(), 1);
});

test("memory is capped at 500 distinct rows", () => {
  const u = createUsageCounter({ url: "https://x.supabase.co", key: "k", fetchImpl: fakeFetch(), flushMs: 0 });
  for (let i = 0; i < 700; i++) u.count("connect", `client${i}`);
  assert.equal(u.pendingSize(), 500);
});

test("summarise gives month-over-month totals", () => {
  const out = summarise([
    { month: "2026-12", kind: "tool", name: "get_stat", n: 30 },
    { month: "2026-12", kind: "connect", name: "claude-ai", n: 12 },
    { month: "2027-01", kind: "tool", name: "get_stat", n: 45 },
    { month: "2027-01", kind: "tool", name: "read_report", n: 15 },
    { month: "2027-01", kind: "connect", name: "claude-ai", n: 18 },
  ]);
  assert.match(out, /2026-12\s+30\s+12/);
  assert.match(out, /2027-01\s+60\s+\+100%\s+18\s+\+50%/);
  assert.match(out, /Tools:\s+get_stat 45, read_report 15/);
});

test("end to end: the HTTP server counts connections and tool calls and flushes them", async () => {
  const received = [];
  const fake = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ url: req.url, apikey: req.headers.apikey, body: JSON.parse(body) });
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const fakeUrl = `http://127.0.0.1:${fake.address().port}`;
  const port = 20000 + Math.floor(Math.random() * 20000);

  const child = spawn("node", ["server.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), USAGE_SUPABASE_URL: fakeUrl, USAGE_SUPABASE_KEY: "test-key", USAGE_FLUSH_MS: "200" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("server did not start")), 15000);
      child.stderr.on("data", (d) => { if (String(d).includes("MCP server running")) { clearTimeout(t); resolve(); } });
    });

    const client = new Client({ name: "usage-test-client", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    await client.callTool({ name: "get_stat", arguments: { metric: "time to fill" } });
    await client.callTool({ name: "get_stat", arguments: { metric: "offer acceptance" } });
    await client.callTool({ name: "list_reports", arguments: {} });
    await client.close();

    const deadline = Date.now() + 5000;
    const totals = () => {
      const t = {};
      for (const r of received) for (const row of r.body.p_rows) t[`${row.kind}:${row.name}`] = (t[`${row.kind}:${row.name}`] || 0) + row.n;
      return t;
    };
    while (Date.now() < deadline && (totals()["tool:list_reports"] !== 1 || !totals()["connect:usage-test-client"])) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const t = totals();
    assert.equal(t["connect:usage-test-client"], 1);
    assert.equal(t["tool:get_stat"], 2);
    assert.equal(t["tool:list_reports"], 1);
    assert.ok(received.every((r) => r.url === "/rest/v1/rpc/mcp_usage_add" && r.apikey === "test-key"));
    const sent = JSON.stringify(received);
    assert.ok(!sent.includes("time to fill") && !sent.includes("offer acceptance"), "queries are never sent");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => child.once("exit", r));
    fake.close();
  }
});

test("SIGTERM flushes counts that are still waiting", async () => {
  const received = [];
  const fake = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => { received.push(JSON.parse(body)); res.writeHead(204); res.end(); });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn("node", ["server.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), USAGE_SUPABASE_URL: `http://127.0.0.1:${fake.address().port}`, USAGE_SUPABASE_KEY: "k", USAGE_FLUSH_MS: "600000" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    await new Promise((resolve) => child.stderr.on("data", (d) => { if (String(d).includes("MCP server running")) resolve(); }));
    const client = new Client({ name: "sigterm-client", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    await client.callTool({ name: "list_reports", arguments: {} });
    await client.close();
    assert.equal(received.length, 0, "long flush interval: nothing sent yet");
    child.kill("SIGTERM");
    const code = await new Promise((r) => child.once("exit", r));
    assert.equal(code, 0);
    const rows = received.flatMap((b) => b.p_rows);
    assert.ok(rows.some((r) => r.kind === "tool" && r.name === "list_reports" && r.n === 1));
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    fake.close();
  }
});
