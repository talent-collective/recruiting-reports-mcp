/**
 * End-to-end smoke test: spawn `node server.js stdio` as a subprocess, drive
 * it with JSON-RPC over its stdin/stdout, and assert each tool round-trips.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function startServer() {
  const child = spawn("node", ["server.js", "stdio"], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  const pending = new Map();
  let nextId = 1;

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch { /* ignore non-JSON */ }
    }
  });

  function send(method, params) {
    const id = nextId++;
    const promise = new Promise((resolve, reject) => {
      pending.set(id, { resolve });
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`Timeout waiting for ${method}`));
        }
      }, 5000);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return promise;
  }

  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  return { child, send, notify };
}

test("server starts and exposes all 7 tools, all read-only", async () => {
  const { child, send, notify } = startServer();
  try {
    const init = await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.0" },
    });
    assert.ok(init.result, "initialize returned no result");
    // Instructions must be top-level (clients ignore them inside serverInfo).
    assert.match(init.result.instructions || "", /CITING DATA/);
    assert.equal(init.result.serverInfo.instructions, undefined);
    assert.equal(init.result.serverInfo.title, "Talent Collective Recruiting Report MCP");
    notify("notifications/initialized");

    const tools = await send("tools/list");
    const names = tools.result.tools.map(t => t.name).sort();
    assert.deepEqual(names, [
      "filter_reports", "get_report_info", "get_stat", "list_reports",
      "read_report", "search_quotes", "search_reports",
    ].sort());
    for (const t of tools.result.tools) {
      assert.equal(t.annotations?.readOnlyHint, true, `${t.name} should be marked read-only`);
    }
  } finally {
    child.kill();
  }
});

test("filter_reports returns Ashby 2026 reports", async () => {
  const { child, send, notify } = startServer();
  try {
    await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.0" },
    });
    notify("notifications/initialized");

    const res = await send("tools/call", {
      name: "filter_reports",
      arguments: { source: "Ashby", year: 2026 },
    });
    const text = res.result.content[0].text;
    assert.match(text, /Ashby/);
    assert.match(text, /ashby-startup-hiring-2026|ashby-recruiting-ops-benchmarks-2026/);
  } finally {
    child.kill();
  }
});

test("search_reports still returns hits after cache refactor", async () => {
  const { child, send, notify } = startServer();
  try {
    await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.0" },
    });
    notify("notifications/initialized");

    const res = await send("tools/call", {
      name: "search_reports",
      arguments: { query: "time-to-fill" },
    });
    const text = res.result.content[0].text;
    assert.ok(!text.startsWith("No results"), "search returned no results — cache or body-stripping likely broke search");
  } finally {
    child.kill();
  }
});

test("read_report returns body without frontmatter", async () => {
  const { child, send, notify } = startServer();
  try {
    await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.0" },
    });
    notify("notifications/initialized");

    const res = await send("tools/call", {
      name: "read_report",
      arguments: { name: "ashby-startup-hiring-2026" },
    });
    const text = res.result.content[0].text;
    assert.ok(!text.startsWith("---"), "read_report leaked frontmatter into body");
    assert.match(text, /^# /, "body should start with the H1 title");
  } finally {
    child.kill();
  }
});

async function startedServer() {
  const srv = startServer();
  await srv.send("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "0.0.0" },
  });
  srv.notify("notifications/initialized");
  return srv;
}

test("get_stat over stdio returns figures with source and year", async () => {
  const { child, send } = await startedServer();
  try {
    const res = await send("tools/call", {
      name: "get_stat",
      arguments: { metric: "time to fill", year_min: 2026 },
    });
    const text = res.result.content[0].text;
    assert.match(text, /63\.5 days/, "Employ 2026 time-to-fill should be found (hyphenated in source)");
    assert.match(text, /Employ, 2026/);
    assert.doesNotMatch(text, /Jobvite/, "year_min should drop 2019 reports");
  } finally {
    child.kill();
  }
});

test("read_report with section and get_report_info over stdio", async () => {
  const { child, send } = await startedServer();
  try {
    const sec = await send("tools/call", {
      name: "read_report",
      arguments: { name: "ashby-offer-acceptance-rates", section: "by industry" },
    });
    const secText = sec.result.content[0].text;
    assert.match(secText, /OAR by Industry/);
    assert.doesNotMatch(secText, /Time in Offer Stage/, "only the matching section should come back");

    const info = await send("tools/call", {
      name: "get_report_info",
      arguments: { name: "ashby-offer-acceptance-rates" },
    });
    const infoText = info.result.content[0].text;
    assert.match(infoText, /\*\*Edition year:\*\* 2024/);
    assert.match(infoText, /## Sections/);
  } finally {
    child.kill();
  }
});

test("HTTP mode serves /health, /info and MCP tools/list", async () => {
  const port = 39000 + Math.floor(Math.random() * 1000);
  const child = spawn("node", ["server.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("HTTP server did not start")), 5000);
      child.stderr.on("data", d => { if (String(d).includes("MCP server running")) { clearTimeout(t); resolve(); } });
    });
    const base = `http://127.0.0.1:${port}`;
    assert.equal(await (await fetch(`${base}/health`)).text(), "ok");

    const info = await (await fetch(`${base}/info`)).json();
    assert.equal(info.name, "recruiting-reports-mcp");
    assert.equal(info.title, "Talent Collective Recruiting Report MCP");
    assert.ok(info.reports >= 30);

    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.match(body, /get_report_info/);
  } finally {
    child.kill();
  }
});
