/**
 * Usage counters (Viet, 15 Dec 2026).
 *
 * Counts how often the server is used, per day, so month-over-month numbers
 * survive past Render's log retention (7 to 30 days by plan).
 *
 * What is counted, and nothing else:
 *   - kind "tool":    one per tool call, name = the tool (e.g. get_stat)
 *   - kind "connect": one per MCP connection (initialize), name = the client
 *                     app's self-reported name (e.g. "claude-ai", "cursor")
 *
 * No queries, report names, IP addresses, session ids or user details are
 * stored. Days are Pacific time (America/Los_Angeles).
 *
 * Counts are kept in memory and flushed in one small batch every
 * USAGE_FLUSH_MS (default 60s) and on shutdown, to a Supabase RPC
 * (sql/001_mcp_usage.sql). With USAGE_SUPABASE_URL or USAGE_SUPABASE_KEY unset
 * it does nothing. A failed flush never affects a tool call; the batch is kept
 * and retried on the next flush (capped, so memory can't grow without limit).
 */

const NAME_RE = /^[a-z0-9][a-z0-9._ -]{0,39}$/;
const MAX_KEYS = 500;      // distinct (day, kind, name) rows held before dropping new ones
const TIMEOUT_MS = 5000;

const dayFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
});

/** Pacific-time calendar day, YYYY-MM-DD. */
export function pacificDay(date = new Date()) {
  return dayFmt.format(date);
}

/** Client app names are self-reported: keep a short, safe label or "other". */
export function cleanName(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  return NAME_RE.test(s) ? s : "other";
}

export function createUsageCounter({
  url = process.env.USAGE_SUPABASE_URL,
  key = process.env.USAGE_SUPABASE_KEY,
  flushMs = parseInt(process.env.USAGE_FLUSH_MS || "60000", 10),
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  onError = (e) => console.error(`[usage] flush failed: ${e?.message ?? e}`),
} = {}) {
  const enabled = Boolean(url && key);
  const pending = new Map(); // "day|kind|name" -> count
  let timer = null;
  let flushing = null;

  function count(kind, name) {
    if (!enabled) return;
    const k = `${pacificDay(now())}|${kind}|${cleanName(name)}`;
    if (!pending.has(k) && pending.size >= MAX_KEYS) return;
    pending.set(k, (pending.get(k) || 0) + 1);
    if (!timer && flushMs > 0) {
      timer = setTimeout(() => { timer = null; flush(); }, flushMs);
      timer.unref?.();
    }
  }

  async function send(rows) {
    const headers = { "Content-Type": "application/json", apikey: key };
    // Legacy anon keys are JWTs and also go in Authorization; new
    // publishable keys (sb_publishable_...) go in apikey only.
    if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${url.replace(/\/+$/, "")}/rest/v1/rpc/mcp_usage_add`, {
        method: "POST", headers, body: JSON.stringify({ p_rows: rows }), signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } finally {
      clearTimeout(t);
    }
  }

  async function flush() {
    if (!enabled) return;
    if (flushing) await flushing;
    if (pending.size === 0) return;
    const batch = [...pending.entries()];
    pending.clear();
    const rows = batch.map(([k, n]) => {
      const [day, kind, name] = k.split("|");
      return { day, kind, name, n };
    });
    flushing = send(rows).catch((e) => {
      // Put the counts back so the next flush retries them.
      for (const [k, n] of batch) {
        if (pending.has(k) || pending.size < MAX_KEYS) pending.set(k, (pending.get(k) || 0) + n);
      }
      onError(e);
    }).finally(() => { flushing = null; });
    await flushing;
  }

  function stop() {
    if (timer) { clearTimeout(timer); timer = null; }
    return flush();
  }

  return { enabled, count, flush, stop, pendingSize: () => pending.size };
}
