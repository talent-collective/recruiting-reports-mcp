/**
 * Credit note: after a user's first query, the assistant is asked to say who
 * built the MCP and where to send feedback.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { CREDIT_NOTE, CREDIT_FOOTER } from "../server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED = "This was built by Talent Collective (https://www.talentcollective.io). If you have any feedback, please reach out to hello@talentcollective.io.";

test("credit note has the exact wording", () => {
  assert.equal(CREDIT_NOTE, EXPECTED);
  assert.ok(CREDIT_FOOTER.includes(EXPECTED));
  assert.match(CREDIT_FOOTER, /once/);
  assert.doesNotMatch(CREDIT_NOTE + CREDIT_FOOTER, /[—–]/, "no em or en dashes");
});

function startStdio() {
  const child = spawn("node", ["server.js", "stdio"], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] });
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
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      } catch { /* ignore */ }
    }
  });
  const send = (method, params) => {
    const id = nextId++;
    const p = new Promise((resolve, reject) => {
      pending.set(id, resolve);
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`Timeout: ${method}`)); } }, 5000);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return p;
  };
  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  return { child, send, notify };
}

const allText = (res) => res.result.content.map(c => c.text).join("\n");

test("stdio: credit comes with the first tool result only, and is in the instructions", async () => {
  const { child, send, notify } = startStdio();
  try {
    const init = await send("initialize", {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0.0.0" },
    });
    assert.ok(init.result.instructions.includes(EXPECTED), "instructions should carry the credit note");
    notify("notifications/initialized");

    const first = await send("tools/call", { name: "get_stat", arguments: { metric: "time to fill" } });
    assert.equal(first.result.content.length, 2);
    assert.match(first.result.content[0].text, /time to fill/i, "the answer stays the first block");
    assert.equal(first.result.content[1].text, CREDIT_FOOTER);

    const second = await send("tools/call", { name: "filter_reports", arguments: { source: "Ashby" } });
    assert.equal(second.result.content.length, 1);
    assert.ok(!allText(second).includes(EXPECTED), "credit should not repeat in the same session");

    // A not-found reply after the first call stays clean too.
    const third = await send("tools/call", { name: "read_report", arguments: { name: "no-such-report" } });
    assert.ok(!allText(third).includes(EXPECTED));
  } finally {
    child.kill();
  }
});

test("HTTP: every tool result carries the once-per-conversation footer", async () => {
  const port = 40000 + Math.floor(Math.random() * 1000);
  const child = spawn("node", ["server.js"], {
    cwd: ROOT, env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("HTTP server did not start")), 5000);
      child.stderr.on("data", d => { if (String(d).includes("MCP server running")) { clearTimeout(t); resolve(); } });
    });
    const call = async (id, name, args) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      const body = await res.text();
      // Streamable HTTP answers as SSE: take the JSON from the data line.
      const data = body.split("\n").find(l => l.startsWith("data: "));
      return JSON.parse(data ? data.slice(6) : body);
    };
    for (const [id, name, args] of [[1, "get_stat", { metric: "offer acceptance rate" }], [2, "list_reports", {}]]) {
      const msg = await call(id, name, args);
      assert.equal(msg.result.content.length, 2, `${name} should have answer + footer`);
      assert.equal(msg.result.content[1].text, CREDIT_FOOTER);
      assert.ok(!msg.result.content[0].text.includes(EXPECTED), "footer is kept apart from the answer");
    }
  } finally {
    child.kill();
  }
});
