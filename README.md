# Talent Collective Recruiting Report MCP

A free, always-on knowledge base of 60+ recruiting industry benchmark reports — queryable through Claude using natural language.

Sources include Ashby, Gem, LinkedIn, SHRM, iCIMS, Korn Ferry, HireVue, Greenhouse, SmartRecruiters, Appcast, Metaview, GoodTime, Carta, Bullhorn, Mercer, Phenom, SignalFire, Criteria Corp, Employ, and Josh Bersin Company. A weekly agent adds new credible reports; its instructions live in [scan/WEEKLY-SCAN.md](scan/WEEKLY-SCAN.md).

---

## What you can ask it

- *"What's the average time-to-fill for a 500-person company?"*
- *"What are benchmarks for offer acceptance rates at Series B startups?"*
- *"Find quotes on AI in hiring from 2026 reports"*
- *"How does recruiter capacity compare across company sizes?"*
- *"What does Gem's data say about outreach reply rates?"*
- *"Show me all Ashby reports from 2024"* (uses the structured `filter_reports` tool)

## Tools

| Tool | What it does |
|---|---|
| `get_stat` | Pulls every figure for one metric (e.g. "time to fill", "offer acceptance rate") across all reports, newest first, with source and year on each. Filters: source, year range, oldest first. |
| `search_reports` | Finds a phrase across reports, newest first. Understands plurals and common acronyms (OAR, TTF, NPS, ATS, AI). |
| `read_report` | Reads one report. Pass `section` to get just one heading. Opens with source, year and a ⚠ dated flag if the data is over two years old. |
| `get_report_info` | Source, year, data period, sample size, depth and section list for one report, without the full text. |
| `search_quotes` | Finds quoted lines on a topic. |
| `filter_reports` | Lists reports by source and year. |
| `list_reports` | The full index. |

After a user's first question, Claude is asked to mention once that the MCP was built by [Talent Collective](https://www.talentcollective.io) and that feedback can go to hello@talentcollective.io. The hosted server is stateless, so this note rides on every tool result with an "only once per conversation" instruction (and in the server instructions); over stdio only the first tool result carries it.

All tools are read-only. `GET /info` on the hosted server returns the version, report count and deployed commit, so you can check which build a connector is using.

---

## How to install

### Option A — Claude.ai (easiest, no installs required)

Works with any paid Claude plan directly in your browser.

1. Go to [claude.ai](https://claude.ai) and open **Settings → Customize → Connectors**
2. Click **+** next to Connectors, then choose **Add custom connector**
3. Give it a name (e.g. `Talent Collective Recruiting Report MCP`) and paste in the URL:
   ```
   https://two026-recruiting-reports.onrender.com/mcp
   ```
4. Click **Add**

To use it in a conversation, click the **+** button in the chat input, go to **Connectors**, and toggle it on.

### Option B — Claude Code (CLI)

If you use Claude Code, add this to `~/.claude/mcp.json`:

```json
{
  "mcpServers": {
    "recruiting-reports": {
      "type": "http",
      "url": "https://two026-recruiting-reports.onrender.com/mcp"
    }
  }
}
```

Restart Claude Code — the server connects automatically.

### Start asking questions

In any session with the connector enabled, ask questions about recruiting benchmarks. Claude will pull data directly from the reports.

---

## Reports included

See [reports/00-INDEX.md](reports/00-INDEX.md) for the full list — organized by source and year, with sample sizes and a Quick Reference table of headline benchmarks.

New reports are added weekly via an automated agent. To contribute one, see [CONTRIBUTING.md](CONTRIBUTING.md).

---

## For developers

**Run locally (stdio mode):**

```bash
npm install
node server.js stdio
```

Add to `~/.claude/mcp.json`:

```json
{
  "mcpServers": {
    "recruiting-reports": {
      "command": "node",
      "args": ["/absolute/path/to/recruiting-reports-mcp/server.js", "stdio"]
    }
  }
}
```

**Run as HTTP server:**

```bash
npm install
node server.js         # starts on port 3000
PORT=8080 node server.js
```

Test: `curl http://localhost:3000/health`

**Run tests:**

```bash
npm test
```

**Add a new report:** see [CONTRIBUTING.md](CONTRIBUTING.md) for the frontmatter schema and the canonical source vocabulary.

**Usage stats:** the hosted server can keep daily counts in Supabase so month-over-month numbers outlive Render's log retention (7 to 30 days by plan). It counts tool calls per tool and connections per client app (e.g. `claude-ai`), by Pacific-time day. It never stores queries, report names, IP addresses or session ids.

1. Paste [`sql/001_mcp_usage.sql`](sql/001_mcp_usage.sql) once in the Supabase SQL Editor.
2. On Render, set `USAGE_SUPABASE_URL` (the project URL) and `USAGE_SUPABASE_KEY` (the anon or publishable key, not the service key). With either unset, counting is off.
3. Read it with `npm run usage` (same two env vars) or `select * from public.mcp_usage_monthly();` in the SQL Editor.

Counts flush every 60 seconds and on shutdown, so a crash can lose up to a minute of counts. "Connections" counts MCP initialize handshakes, which is closer to "conversations that loaded the connector" than to distinct people.

---

Questions or suggestions? Open an issue or reach out at [viet@talentcollective.io](mailto:viet@talentcollective.io).
