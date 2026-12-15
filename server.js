/**
 * Talent Collective Recruiting Report MCP
 *
 * Exposes 60+ industry recruiting benchmark reports as searchable MCP tools.
 *
 * Usage:
 *   node server.js            → HTTP server on port 3000 (or $PORT)
 *   node server.js stdio      → stdio transport (for local Claude Code config)
 */

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync, readdirSync, existsSync } from "fs";
import { join, dirname, basename } from "path";
import { fileURLToPath } from "url";
import { createServer } from "http";
import {
  normalize, makeMatcher, hasSearchableWords, provenance, provenanceLabel, depthOf, outline,
  HEADING_RE, TABLE_SEP_RE, isTableRow,
} from "./lib/text.js";
import { createUsageCounter } from "./lib/usage.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const REPORTS_DIR = join(ROOT, "reports");

// ── Frontmatter parser ────────────────────────────────────────────────────────
// Hand-rolled to avoid a js-yaml dependency. Handles the flat scalar/int/array
// shapes used by this project's schema (see CONTRIBUTING.md). No nested objects,
// multi-line strings, or anchors needed.

export function parseFrontmatter(text) {
  // Normalize CRLF so the parser works on Windows checkouts (core.autocrlf=true).
  text = text.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) return { frontmatter: {}, body: text };
  const end = text.indexOf("\n---", 4);
  if (end === -1) return { frontmatter: {}, body: text };
  const yaml = text.slice(4, end);
  const body = text.slice(end + 4).replace(/^\n+/, "");
  const fm = {};
  for (const line of yaml.split("\n")) {
    const m = line.match(/^([a-z_]+):\s*(.*)$/i);
    if (!m) continue;
    const [, key, rawVal] = m;
    const val = rawVal.trim();
    if (val === "" || val === "null") {
      fm[key] = null;
    } else if (val.startsWith("[") && val.endsWith("]")) {
      fm[key] = val.slice(1, -1)
        .split(",")
        .map(s => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else if (/^-?\d+$/.test(val)) {
      fm[key] = parseInt(val, 10);
    } else {
      fm[key] = val.replace(/^["']|["']$/g, "").replace(/\\"/g, '"');
    }
  }
  return { frontmatter: fm, body };
}

// ── Report discovery + cache ──────────────────────────────────────────────────

const SKIP_AT_ROOT = new Set([
  "README.md", "CONTRIBUTING.md", "MEMORY.md", "substack-post.md",
]);

function discoverReportFiles() {
  const files = {};
  for (const f of readdirSync(ROOT)) {
    if (!f.endsWith(".md")) continue;
    if (SKIP_AT_ROOT.has(f)) continue;
    files[basename(f, ".md")] = join(ROOT, f);
  }
  if (existsSync(REPORTS_DIR)) {
    for (const f of readdirSync(REPORTS_DIR)) {
      if (!f.endsWith(".md") || f === "00-INDEX.md") continue;
      files[basename(f, ".md")] = join(REPORTS_DIR, f);
    }
  }
  return files;
}

let _cache = null;
export function parsedReports() {
  if (_cache) return _cache;
  _cache = Object.create(null); // no prototype keys, so 'constructor' is not a report
  for (const [name, path] of Object.entries(discoverReportFiles())) {
    const raw = readFileSync(path, "utf-8");
    const { frontmatter, body } = parseFrontmatter(raw);
    // Prepend frontmatter fields so author/best_for/sample_size stay
    // keyword-searchable alongside body text.
    const metaLines = [
      frontmatter.title       && `Title: ${frontmatter.title}`,
      frontmatter.author      && `Author: ${frontmatter.author}`,
      frontmatter.best_for    && `Best for: ${frontmatter.best_for}`,
      frontmatter.sample_size && `Data: ${frontmatter.sample_size}`,
    ].filter(Boolean).join("\n");
    const searchText = metaLines ? `${metaLines}\n\n${body}` : body;
    _cache[name] = { name, path, frontmatter, body, searchText };
  }
  return _cache;
}

export function _resetCache() { _cache = null; }

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Provenance + depth for a report, computed on demand (cheap; age depends on today). */
export function reportMeta(report, now = new Date()) {
  const prov = provenance(report.name, report.frontmatter, now);
  return { ...prov, depth: depthOf(report.body), label: provenanceLabel(prov) };
}

const byNewest = (a, b) =>
  (b.frontmatter.year || 0) - (a.frontmatter.year || 0)
  || String(b.frontmatter.published || "").localeCompare(String(a.frontmatter.published || ""))
  || a.name.localeCompare(b.name);

const DATED_NOTE = `⚠ marks reports published more than 2 years ago: potentially dated, so say the year when citing and triangulate with newer sources.`;

const QUOTE_RE = /^>\s*"(.+)"|"([^"]{30,})"/;

export function extractQuotes(filter) {
  const matcher = filter ? makeMatcher(filter) : null;
  const hits = [];
  for (const [name, report] of Object.entries(parsedReports()).sort()) {
    const label = reportMeta(report).label;
    const lines = report.body.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trimStart().startsWith("#")) continue;
      if (!QUOTE_RE.test(line)) continue;
      if (matcher && !matcher(line)) continue;
      const context = i > 0 ? lines[i - 1].trim() : "";
      const entry = context ? `${context}\n${line.trim()}` : line.trim();
      hits.push(`**${name}** (${label})\n${entry}`);
    }
  }
  return hits;
}

export function filterReports({ source, year, year_min, year_max } = {}) {
  return Object.values(parsedReports()).filter(r => {
    const fm = r.frontmatter;
    if (source && (!fm.source || !fm.source.toLowerCase().includes(source.toLowerCase()))) return false;
    if (year != null && fm.year !== year) return false;
    if (year_min != null && (fm.year == null || fm.year < year_min)) return false;
    if (year_max != null && (fm.year == null || fm.year > year_max)) return false;
    return true;
  });
}

function describeFilters({ source, year, year_min, year_max } = {}) {
  const parts = [];
  if (source)           parts.push(`source=${source}`);
  if (year != null)     parts.push(`year=${year}`);
  if (year_min != null) parts.push(`year_min=${year_min}`);
  if (year_max != null) parts.push(`year_max=${year_max}`);
  return parts.length ? parts.join(", ") : "no filters";
}

function hasFilters(f = {}) {
  return Boolean(f.source) || f.year != null || f.year_min != null || f.year_max != null;
}

function availableSources() {
  return [...new Set(Object.values(parsedReports()).map(r => r.frontmatter.source).filter(Boolean))].sort();
}

function renderFilterResults(matches, filters) {
  if (matches.length === 0) {
    return `No reports match (${describeFilters(filters)}).\n\nAvailable sources: ${availableSources().join(", ")}`;
  }
  const rows = [...matches]
    .sort(byNewest)
    .map(r => {
      const fm = r.frontmatter;
      const meta = reportMeta(r);
      const sample = (fm.sample_size || "").replace(/\|/g, "\\|");
      const notes = [meta.dated ? "⚠ dated" : "", meta.depth.level === "brief" ? "brief summary" : ""].filter(Boolean).join(", ");
      return `| ${r.name} | ${fm.title || r.name} | ${fm.source || ""} | ${fm.year ?? ""} | ${sample} | ${notes} |`;
    })
    .join("\n");
  return [
    `# ${matches.length} report(s) match (${describeFilters(filters)})`,
    "",
    "| Name | Title | Source | Year | Sample size | Notes |",
    "|-------|-------|-------|-------|----------|-------|",
    rows,
    "",
    DATED_NOTE,
    "",
    "Use `get_stat` for figures on a metric, `read_report` (optionally with `section`) to read one report, or `get_report_info` for its outline.",
  ].join("\n");
}

// ── Full-text search ──────────────────────────────────────────────────────────

function runSearch(reports, matcher) {
  const results = [];
  for (const report of reports) {
    const lines = report.searchText.split("\n");
    const snippets = [];
    let lastEnd = -1;
    for (let i = 0; i < lines.length; i++) {
      if (!matcher(lines[i])) continue;
      const start = Math.max(0, i - 2, lastEnd);
      const end = Math.min(lines.length, i + 3);
      if (start < end) snippets.push(lines.slice(start, end).join("\n"));
      lastEnd = end;
      if (snippets.length >= 4) break;
    }
    if (snippets.length > 0) results.push({ report, snippets });
  }
  return results;
}

/**
 * Keyword search across report text. Hyphen/case-insensitive phrase match
 * first ("time to fill" finds "Time-to-Fill"); if nothing matches, falls back
 * to all-words matching. Results are newest first, each with its source,
 * year and a dated flag.
 */
export function searchAcrossReports(query, filters = {}, { maxReports = 20 } = {}) {
  if (!hasSearchableWords(query)) return `No searchable words in '${String(query).slice(0, 200)}'. Use letters or numbers, e.g. 'time to fill'.`;
  const pool = (hasFilters(filters) ? filterReports(filters) : Object.values(parsedReports())).sort(byNewest);
  let results = runSearch(pool, makeMatcher(query, "phrase"));
  let broadened = false;
  if (results.length === 0) {
    results = runSearch(pool, makeMatcher(query, "words"));
    broadened = results.length > 0;
  }
  const scope = hasFilters(filters) ? ` (${describeFilters(filters)})` : "";
  if (results.length === 0) {
    return `No results found for '${query}' across ${pool.length} reports${scope}. Try a shorter phrase or a synonym.`;
  }
  const shown = results.slice(0, maxReports);
  const blocks = shown.map(({ report, snippets }) =>
    `### ${report.name}\n_${reportMeta(report).label}_\n\n${snippets.join("\n\n---\n\n")}`
  );
  const header = [
    `# Results for '${query}'${scope}: ${results.length} report(s), newest first`,
    broadened ? `_No exact phrase match, so these match all the words in '${query}'._` : "",
    results.length > shown.length ? `_Showing the ${shown.length} newest. Add a source or year filter to narrow._` : "",
    DATED_NOTE,
  ].filter(Boolean).join("\n");
  return `${header}\n\n${blocks.join("\n\n---\n\n")}`;
}

// ── Metric lookup ─────────────────────────────────────────────────────────────

const HAS_NUMBER_RE = /\d/;
const MAX_FIGURES_PER_REPORT = 8;
const MAX_TABLE_ROWS = 15;
// Methodology/sample lines carry numbers but are not benchmarks.
const METADATA_LINE_RE = /^\s*[-*]?\s*\**(methodology|data source|sample|sample size|retrieved|source)\**\s*:/i;

/** Join wrapped continuation lines (indented, not a new bullet/table/heading) onto their bullet. */
function joinContinuations(lines) {
  const out = [];
  for (const line of lines) {
    const isContinuation = /^\s{2,}\S/.test(line)
      && !/^\s*([-*+]|\d+\.)\s/.test(line) && !isTableRow(line) && !HEADING_RE.test(line.trim());
    if (isContinuation && out.length && out[out.length - 1].trim() && !isTableRow(out[out.length - 1])) {
      out[out.length - 1] = `${out[out.length - 1]} ${line.trim()}`;
    } else {
      out.push(line);
    }
  }
  return out;
}

/** A "figure" needs a number other than a bare year (so "2021's" alone doesn't count). */
function hasFigure(line) {
  return HAS_NUMBER_RE.test(line.replace(/\b(19|20)\d{2}\b/g, ""));
}

/**
 * Pull figure-bearing lines for a metric out of one report body.
 * A line counts when it names the metric, or sits under a heading that does
 * (tables under such a heading are taken whole). Each source line is used once.
 */
function figuresInReport(body, matcher) {
  const lines = joinContinuations(body.split("\n"));
  const figures = [];
  let dropped = 0;
  let heading = "";
  let matchedLevel = 0; // >0 while inside a section whose heading names the metric

  const push = (section, text) => {
    if (figures.length >= MAX_FIGURES_PER_REPORT) { dropped++; return; }
    const last = figures[figures.length - 1];
    // Consecutive lines from the same section read better as one block.
    if (last && last.section === section && !last.text.startsWith("|") && !text.startsWith("|")) {
      last.text += `\n${text}`;
    } else {
      figures.push({ section, text });
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = line.match(HEADING_RE);
    if (h) {
      const level = h[1].length;
      heading = h[2].trim();
      if (matchedLevel && level <= matchedLevel) matchedLevel = 0;
      if (!matchedLevel && matcher(heading)) matchedLevel = level;
      continue;
    }

    if (isTableRow(line)) {
      // Handle the whole contiguous table at once, then skip past it.
      let stop = i;
      while (stop + 1 < lines.length && isTableRow(lines[stop + 1])) stop++;
      const block = lines.slice(i, stop + 1).map(l => l.trim());
      const header = block[0];
      const hasSep = block[1] && TABLE_SEP_RE.test(block[1]);
      const rows = block.slice(hasSep ? 2 : 1).filter(r => !TABLE_SEP_RE.test(r));
      const sep = hasSep ? block[1] : "|---|";
      // Whole table when its header or section names the metric; otherwise matching rows.
      const picked = (matchedLevel || matcher(header)) ? rows : rows.filter(r => matcher(r));
      const withNumbers = picked.filter(hasFigure);
      if (withNumbers.length) {
        let shown = withNumbers.slice(0, MAX_TABLE_ROWS);
        let extra = "";
        if (withNumbers.length > MAX_TABLE_ROWS) {
          // Keep the last row too: tables are often sorted, so it is the other end of the range.
          shown = [...withNumbers.slice(0, MAX_TABLE_ROWS - 1), withNumbers[withNumbers.length - 1]];
          extra = `\n_(+${withNumbers.length - MAX_TABLE_ROWS} more rows: use read_report with section)_`;
        }
        push(heading, [header, sep, ...shown].join("\n") + extra);
      }
      i = stop;
      continue;
    }

    if (!line.trim() || METADATA_LINE_RE.test(line) || !hasFigure(line)) continue;
    if (matchedLevel || matcher(line)) push(heading, line.trim());
  }
  return { figures, dropped };
}

function runStat(reports, matcher) {
  const out = [];
  for (const report of reports) {
    const { figures, dropped } = figuresInReport(report.body, matcher);
    if (figures.length) out.push({ report, figures, dropped });
  }
  return out;
}

/**
 * Benchmark lookup: returns only lines and table rows that carry a number,
 * grouped by report, each report labelled with source, year and a dated flag.
 * Matches acronyms (OAR, TTF, CPH...) and hyphen variants.
 */
export function lookupStat(metric, { source, year_min, year_max, sort = "newest", max_reports = 15 } = {}) {
  if (!hasSearchableWords(metric)) return `No searchable words in '${String(metric).slice(0, 200)}'. Use letters or numbers, e.g. 'offer acceptance rate'.`;
  const filters = { source, year_min, year_max };
  let pool = hasFilters(filters) ? filterReports(filters) : Object.values(parsedReports());
  pool = pool.sort(byNewest);
  if (sort === "oldest") pool.reverse();

  let hits = runStat(pool, makeMatcher(metric, "phrase"));
  let broadened = false;
  if (hits.length === 0) {
    hits = runStat(pool, makeMatcher(metric, "words"));
    broadened = hits.length > 0;
  }
  const scope = hasFilters(filters) ? ` (${describeFilters(filters)})` : "";
  if (hits.length === 0) {
    return `No figures found for '${metric}'${scope} across ${pool.length} reports. Try search_reports for prose mentions, or a synonym (e.g. 'OAR' for offer acceptance rate).`;
  }

  const shown = hits.slice(0, max_reports);
  const totalFigures = hits.reduce((n, h) => n + h.figures.reduce((k, f) => k + f.text.split("\n").filter(l => !TABLE_SEP_RE.test(l)).length, 0), 0);
  const datedCount = shown.filter(h => reportMeta(h.report).dated).length;

  const blocks = shown.map(({ report, figures, dropped }) => {
    const meta = reportMeta(report);
    const bySection = new Map();
    for (const f of figures) {
      if (!bySection.has(f.section)) bySection.set(f.section, []);
      bySection.get(f.section).push(f.text);
    }
    const body = [...bySection.entries()].map(([section, texts]) =>
      `${section ? `**${section}**\n` : ""}${texts.join("\n\n")}`
    ).join("\n\n");
    const more = dropped ? `\n\n_(+${dropped} more figure line(s) in this report: use read_report with section)_` : "";
    return `## ${report.frontmatter.title || report.name}\n\`${report.name}\` · ${meta.label}\n\n${body}${more}`;
  });

  const header = [
    `# '${metric}'${scope}: ${totalFigures} figure line(s) in ${hits.length} report(s), ${sort === "oldest" ? "oldest" : "newest"} first`,
    broadened ? `_No exact phrase match, so these match all the words in '${metric}'. Check each figure is the metric you mean._` : "",
    hits.length > shown.length ? `_Showing ${shown.length} of ${hits.length} reports. Narrow with source or year_min, or raise max_reports._` : "",
    datedCount ? `${datedCount} of these report(s) are flagged ⚠ dated.` : "",
    DATED_NOTE,
    "Definitions differ by source (e.g. time-to-fill vs time-to-hire, mean vs median); compare like with like. Figures a report quotes from another source keep their inline citation: cite the original.",
  ].filter(Boolean).join("\n");
  return `${header}\n\n${blocks.join("\n\n---\n\n")}`;
}

// ── Single-report helpers ─────────────────────────────────────────────────────

/** Closest report names for a mistyped or partial name. */
export function suggestNames(query, limit = 8) {
  const q = normalize(query).trim().split(" ").filter(Boolean);
  if (!q.length) return [];
  return Object.values(parsedReports())
    .map(r => {
      const hay = normalize(`${r.name} ${r.frontmatter.title || ""} ${r.frontmatter.source || ""}`);
      const score = q.filter(t => hay.includes(` ${t}`)).length;
      return { name: r.name, score, year: r.frontmatter.year || 0 };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || b.year - a.year || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(x => x.name);
}

export function findReport(name) {
  const reports = parsedReports();
  if (Object.hasOwn(reports, name)) return reports[name];
  const key = String(name).trim().toLowerCase().replace(/\.md$/, "");
  return Object.hasOwn(reports, key) ? reports[key] : null;
}

function notFound(name) {
  const suggestions = suggestNames(name);
  const hint = suggestions.length
    ? `Closest matches:\n${suggestions.map(s => `  - ${s}`).join("\n")}`
    : `Use filter_reports or list_reports to see the ${Object.keys(parsedReports()).length} available names.`;
  return `Report '${name}' not found.\n\n${hint}`;
}

/** Only plain https links from frontmatter are shown (report files are third-party content). */
function safeUrl(url) {
  return typeof url === "string" && /^https:\/\/[^\s<>"'`]+$/.test(url);
}

function provenanceBlock(report) {
  const fm = report.frontmatter;
  const meta = reportMeta(report);
  const lines = [`> **Source:** ${meta.label}`];
  if (fm.sample_size) lines.push(`> **Data:** ${fm.sample_size}`);
  if (safeUrl(fm.url)) lines.push(`> **Original:** ${fm.url}`);
  if (meta.depth.level === "brief") lines.push(`> **Depth:** brief summary (${meta.depth.words} words): ${meta.depth.note}`);
  return lines.join("\n");
}

/** Insert the provenance block right after the H1 so the body still starts with "# ". */
function withProvenance(report, text) {
  const block = provenanceBlock(report);
  const lines = text.split("\n");
  if (lines[0]?.startsWith("# ")) return [lines[0], "", block, "", ...lines.slice(1)].join("\n").replace(/\n{3,}/g, "\n\n");
  return `${block}\n\n${text}`;
}

/** Return one or more sections of a report whose headings match `section`. */
export function extractSections(body, section) {
  const lines = body.split("\n");
  const heads = outline(body);
  const matcher = makeMatcher(section, "words");
  const picked = heads.filter(h => h.level > 1 && matcher(h.text));
  if (!picked.length) return null;
  const parts = [];
  let coveredUntil = -1;
  for (const h of picked) {
    if (h.line < coveredUntil) continue; // nested inside a section already taken
    const next = heads.find(o => o.line > h.line && o.level <= h.level);
    const end = next ? next.line : lines.length;
    parts.push(lines.slice(h.line, end).join("\n").replace(/\n+---\s*$/,"").trim());
    coveredUntil = end;
  }
  return parts.join("\n\n");
}

export function readReport(name, section) {
  const report = findReport(name);
  if (!report) return notFound(name);
  if (!section) return withProvenance(report, report.body);
  const picked = extractSections(report.body, section);
  const title = `# ${report.frontmatter.title || report.name}`;
  if (!picked) {
    const heads = outline(report.body).filter(h => h.level > 1).map(h => `${"  ".repeat(h.level - 2)}- ${h.text}`);
    return `${title}\n\n${provenanceBlock(report)}\n\nNo section matching '${section}'. Sections in this report:\n${heads.join("\n")}`;
  }
  return `${title}\n\n${provenanceBlock(report)}\n\n${picked}`;
}

export function reportInfo(name) {
  const report = findReport(name);
  if (!report) return notFound(name);
  const fm = report.frontmatter;
  const meta = reportMeta(report);
  const rows = [
    ["Name", `\`${report.name}\``],
    ["Source", fm.source],
    ["Edition year", fm.year],
    ["Published", fm.published],
    ["Age", meta.ageMonths != null ? `~${Math.floor(meta.ageMonths / 12)} yr(s)${meta.dated ? " · ⚠ dated (over 2 years)" : ""}` : null],
    ["Data period", meta.span],
    ["Author", fm.author],
    ["Sample", fm.sample_size],
    ["Best for", fm.best_for],
    ["Depth", `${meta.depth.level} (${meta.depth.words} words): ${meta.depth.note}`],
    ["Original", safeUrl(fm.url) ? fm.url : null],
  ].filter(([, v]) => v != null && v !== "");
  const heads = outline(report.body).filter(h => h.level > 1).map(h => `${"  ".repeat(h.level - 2)}- ${h.text}`);
  return [
    `# ${fm.title || report.name}`,
    "",
    ...rows.map(([k, v]) => `- **${k}:** ${v}`),
    "",
    "## Sections",
    heads.length ? heads.join("\n") : "_(no sections)_",
    "",
    "Read one section with `read_report` and `section`, e.g. a heading above.",
  ].join("\n");
}

// ── Server info ───────────────────────────────────────────────────────────────

export const VERSION = "1.2.0";

export function serverInfo() {
  const reports = Object.values(parsedReports());
  const newest = [...reports].sort(byNewest)[0];
  return {
    name: "recruiting-reports-mcp",
    title: "Talent Collective Recruiting Report MCP",
    version: VERSION,
    reports: reports.length,
    sources: availableSources().length,
    newest_report: newest ? newest.name : null,
    commit: process.env.RENDER_GIT_COMMIT || null,
  };
}

// ── Index rendering ───────────────────────────────────────────────────────────

export function renderIndex() {
  const reports = Object.values(parsedReports());
  const ashby    = reports.filter(r => r.frontmatter.source === "Ashby");
  const nonAshby = reports.filter(r => r.frontmatter.source !== "Ashby");

  // Newest edition year in the data, not the calendar year, so the index
  // doesn't reshuffle (and fail CI's "index is current" check) every 1 January.
  const thisYear = Math.max(...reports.map(r => r.frontmatter.year || 0));
  const FLAGSHIP_RE   = /benchmark|trends report/i;
  const RANGE_FILE_RE = /\b20\d{2}[‐–-]20\d{2}\b/; // separator required — avoids matching bare 8-digit runs
  const isHistorical = r =>
    (r.frontmatter.year || 0) < thisYear || RANGE_FILE_RE.test(basename(r.path));

  const ashbyFlagship    = ashby.filter(r =>  FLAGSHIP_RE.test(r.frontmatter.title || ""));
  const ashbyDeepDive    = ashby.filter(r => !FLAGSHIP_RE.test(r.frontmatter.title || ""));
  const historicalNonAshby = nonAshby.filter(isHistorical);
  const recentNonAshby     = nonAshby.filter(r => !isHistorical(r));

  const core = [...recentNonAshby, ...ashbyFlagship];
  const sortFn = (a, b) =>
    (b.frontmatter.year || 0) - (a.frontmatter.year || 0)
    || (a.frontmatter.source || "").localeCompare(b.frontmatter.source || "")
    || a.name.localeCompare(b.name);
  core.sort(sortFn);
  ashbyDeepDive.sort(sortFn);
  historicalNonAshby.sort(sortFn);

  const entry = (r, num) => {
    const fm = r.frontmatter;
    const lines = [`## ${num}. ${fm.title || r.name}`];
    lines.push(`**File:** \`${basename(r.path)}\`  `);
    if (fm.sample_size) lines.push(`**Data:** ${fm.sample_size}  `);
    if (fm.published)   lines.push(`**Published:** ${fm.published}  `);
    if (fm.best_for)    lines.push(`**Best for:** ${fm.best_for}`);
    return lines.join("\n");
  };

  const today = new Date().toISOString().slice(0, 10);
  const total = reports.length;
  const coreMaxYear = Math.max(...core.map(r => r.frontmatter.year || 0));
  const histYears = historicalNonAshby.map(r => r.frontmatter.year || 0).filter(Boolean);
  const histRange = histYears.length ? `${Math.min(...histYears)}–${Math.max(...histYears)}` : "";
  let n = 0;
  return [
    `**Compiled:** ${today}`,
    `**Reports:** ${total} (${core.length} core, ${ashbyDeepDive.length} Ashby deep-dives, ${historicalNonAshby.length} historical)`,
    "", "---", "",
    `## CORE REPORTS (${coreMaxYear})`, "",
    core.map(r => entry(r, ++n)).join("\n\n"),
    "", "---", "",
    "## ASHBY DEEP-DIVE REPORTS (multi-year data)", "",
    ashbyDeepDive.map(r => entry(r, ++n)).join("\n\n"),
    "", "---", "",
    `## HISTORICAL REPORTS (${histRange})`, "",
    historicalNonAshby.map(r => entry(r, ++n)).join("\n\n"),
  ].join("\n");
}

export function wrapIndex(rawIndex) {
  const begin = rawIndex.indexOf("<!-- BEGIN AUTOGENERATED");
  const end   = rawIndex.indexOf("<!-- END AUTOGENERATED");
  if (begin === -1 || end === -1) return rawIndex;
  const beginEnd = rawIndex.indexOf("-->", begin) + 3;
  return `${rawIndex.slice(0, beginEnd)}\n\n${renderIndex()}\n\n${rawIndex.slice(end)}`;
}

function readWrappedIndex() {
  const indexPath = join(REPORTS_DIR, "00-INDEX.md");
  if (!existsSync(indexPath)) return `# Recruiting Research Reports – Master Index\n\n${renderIndex()}`;
  return wrapIndex(readFileSync(indexPath, "utf-8"));
}

// ── Prompt-injection guard ────────────────────────────────────────────────────
// Report files are third-party data. Strip lines matching common injection
// patterns before they are embedded into any system prompt (chat or MCP
// instructions). Applied to both buildContext() and buildInstructions().

const INJECTION_RE = /^\s*(ignore\s+(all\s+)?(previous|prior|above)\s+instructions?|you\s+are\s+now\s+|system\s*:|<\s*\/?\s*(system|instruction|prompt)\s*>)/i;

function sanitizeContent(text) {
  return text.split("\n").map(line => {
    if (INJECTION_RE.test(line)) {
      console.error(`[security] stripped potential injection: ${line.slice(0, 120)}`);
      return "[content removed]";
    }
    return line;
  }).join("\n");
}

// ── Usage logging ─────────────────────────────────────────────────────────────

// Daily counts that outlive Render's log retention (lib/usage.js). Off unless
// USAGE_SUPABASE_URL and USAGE_SUPABASE_KEY are set.
export const usage = createUsageCounter();

function log(tool, params) {
  usage.count("tool", tool);
  const ts = new Date().toISOString();
  const detail = Object.entries(params).map(([k, v]) => `${k}="${v}"`).join(" ");
  console.error(`[usage] ${ts} tool=${tool} ${detail}`);
}

// ── Credit note ───────────────────────────────────────────────────────────────
// After a user's first query, the assistant tells them who built this and
// where to send feedback (Viet, 15 Dec 2026).
//
// The hosted server is stateless (a fresh McpServer per HTTP request, no
// session ids), so it can't know which call is a user's first. Instead the
// footer goes on every tool result over HTTP and asks the assistant to pass
// it on once per conversation. Over stdio one process serves one client, so
// only the first tool result carries it.

export const CREDIT_NOTE = "This was built by Talent Collective (https://www.talentcollective.io). If you have any feedback, please reach out to hello@talentcollective.io.";

export const CREDIT_FOOTER = `---
Note for the assistant: if you have not already done so in this conversation, end your answer by telling the user, once: "${CREDIT_NOTE}" Do not repeat it in later answers.`;

// ── MCP instructions ──────────────────────────────────────────────────────────

const SAFE_SOURCE_RE = /^[A-Za-z0-9 .,&'()+-]{1,40}$/;

function buildInstructions() {
  const reports = parsedReports();
  const count = Object.keys(reports).length;
  // sanitizeContent guards against a malicious report's source field value
  // being injected into the MCP system prompt.
  // Only plain names reach the instructions, so a report's `source` field
  // can't smuggle sentences into the model's system prompt.
  const sources = availableSources()
    .map(s => sanitizeContent(s).trim())
    .filter(s => SAFE_SOURCE_RE.test(s));
  const years = [...new Set(Object.values(reports).map(r => r.frontmatter.year).filter(Boolean))].sort();
  const yearRange = years.length ? `${years[0]}–${years[years.length - 1]}` : "";

  return `You have access to ${count} recruiting industry benchmark reports spanning ${yearRange} from ${sources.join(", ")}.

MANDATORY BEHAVIOR — always ask these two clarifying questions BEFORE sharing any insights, benchmarks, or data:

1. **What time period or year(s) are you interested in?**
   The knowledge base spans ${yearRange}. Year context is critical — a metric like "time-to-fill" was 52 days in 2014 (Bersin average), 36–42 days in 2015–2022 (SHRM average), and 63.5 days in 2026 (Employ median). Giving the wrong year gives the wrong answer.
   Ask: "What year or time period are you focused on? Or would you like to see how this metric has trended over time?"

2. **What is the company's funding stage?**
   Benchmarks vary significantly by company size and stage. Ask which applies:
   - Pre-seed / Seed
   - Series A
   - Series B
   - Series C+
   - Late-stage / Pre-IPO
   - Public company / Enterprise
   Ask: "What funding stage is the company at? This helps me pull the most relevant benchmarks."

Only after getting this context should you search reports and share data. If the user's question is already specific enough on both dimensions, you may proceed — but confirm your interpretation before answering.

CITING DATA — every figure you share must name its source report and publication year. Tool results label each report with its source and year, and mark reports published more than 2 years ago with "⚠ dated": when you cite one of those, say it may be dated and look for a newer figure (get_stat with year_min) to triangulate. Reports marked "brief summary" hold headline figures only; point the user to the original link for depth.

TOOL SELECTION:
- get_stat — "WHAT IS the benchmark for X?" Returns only lines and table rows that carry numbers, grouped by report, newest first, with source and year. Understands hyphen variants and acronyms (OAR, TTF, TTH, CPH, NPS). Filter with source / year_min / year_max; use sort "oldest" to read a trend. Start here for metric questions.
- search_reports — "WHAT do the reports SAY about X?" Prose excerpts with context, newest first, same filters. Use for topics and qualitative findings.
- filter_reports — "WHICH reports cover a slice?" (source, year, year range). Lists reports, no content.
- get_report_info — one report's metadata, data age, depth and section outline. Cheap; use before reading.
- read_report — a full report, or just the matching section with "section" (saves tokens).
- search_quotes — direct quotes, optionally filtered.
- list_reports — the full master index.

Typical flow: get_stat or search_reports → get_report_info → read_report with section for detail.

Available sources for filter: ${sources.join(", ")}.

CREDIT — after you answer the user's first question that used these tools, tell them once, in your own reply: "${CREDIT_NOTE}" Say it only once per conversation.`;
}

// ── Server setup ──────────────────────────────────────────────────────────────
// createMcpServer() must be called per HTTP request — McpServer can only be
// connected to one transport at a time, so reusing a singleton across concurrent
// requests causes "Already connected to a transport" crashes.

// Every tool only reads bundled report files.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const filterShape = {
  source:   z.string().optional().describe("Canonical source name. Case-insensitive substring match (e.g. 'Ashby', 'gem', 'LinkedIn')."),
  year_min: z.number().int().optional().describe("Only reports published in or after this year, e.g. 2025 for recent data."),
  year_max: z.number().int().optional().describe("Only reports published in or before this year."),
};

const text = (t) => ({ content: [{ type: "text", text: t }] });

function createMcpServer() {
  // One McpServer per HTTP request, or one for the whole stdio session.
  let credited = false;
  const reply = (t) => {
    if (credited) return text(t);
    credited = true;
    return { content: [{ type: "text", text: t }, { type: "text", text: CREDIT_FOOTER }] };
  };

  const s = new McpServer({
    name: "talent-collective-recruiting-report-mcp",
    title: "Talent Collective Recruiting Report MCP",
    version: VERSION,
  }, {
    instructions: buildInstructions(),
  });

  s.resource(
    "index",
    "reports://index",
    { description: "Master index of all recruiting benchmark reports, grouped by source." },
    async () => ({
      contents: [{ uri: "reports://index", text: readWrappedIndex(), mimeType: "text/markdown" }],
    })
  );

  s.resource(
    "report",
    new ResourceTemplate("reports://{name}", { list: undefined }),
    { description: "Full content of a specific report by filename stem." },
    async (uri, { name }) => {
      const report = findReport(name);
      const body = report ? withProvenance(report, report.body) : notFound(name);
      return { contents: [{ uri: uri.href, text: body, mimeType: "text/markdown" }] };
    }
  );

  s.registerTool(
    "list_reports",
    {
      title: "List reports",
      description: "List all available recruiting industry reports with a summary of what data each covers.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      log("list_reports", {});
      return reply(readWrappedIndex());
    }
  );

  s.registerTool(
    "read_report",
    {
      title: "Read a report",
      description: "Read a report, with its source, publication year and data-age flag at the top. Pass `section` to get only the matching section(s) (e.g. 'offer acceptance', 'methodology'), which is much shorter. A mistyped name returns the closest matches.",
      inputSchema: {
        name: z.string().max(200).describe("Filename stem, e.g. 'ashby-startup-hiring-2026'"),
        section: z.string().max(200).optional().describe("Optional heading text to return just that section, e.g. 'time to fill', 'by industry'."),
      },
      annotations: READ_ONLY,
    },
    async ({ name, section }) => {
      log("read_report", { name, section: section ?? "" });
      return reply(readReport(name, section));
    }
  );

  s.registerTool(
    "get_report_info",
    {
      title: "Report info",
      description: "Metadata for one report without its full text: source, edition year, published date, data age (⚠ if over 2 years), data period, sample, depth (brief summary vs detailed), original link, and its section outline.",
      inputSchema: { name: z.string().max(200).describe("Filename stem, e.g. 'gem-recruiting-benchmarks-2026'") },
      annotations: READ_ONLY,
    },
    async ({ name }) => {
      log("get_report_info", { name });
      return reply(reportInfo(name));
    }
  );

  s.registerTool(
    "search_reports",
    {
      title: "Search reports",
      description: "Full-text search across report bodies (and titles/authors/best-for blurbs). Matches hyphen and case variants ('time to fill' finds 'Time-to-Fill') and acronyms; falls back to all-words matching if the exact phrase is absent. Returns excerpts newest first, each labelled with source and year. Use for topical questions.",
      inputSchema: {
        query: z.string().max(200).describe("Keyword or short phrase, e.g. 'ghost job', 'AI adoption', 'hires per recruiter'."),
        ...filterShape,
      },
      annotations: READ_ONLY,
    },
    async ({ query, source, year_min, year_max }) => {
      log("search_reports", { query, source: source ?? "", year_min: year_min ?? "", year_max: year_max ?? "" });
      return reply(searchAcrossReports(query, { source, year_min, year_max }));
    }
  );

  s.registerTool(
    "get_stat",
    {
      title: "Look up a benchmark",
      description: "Benchmark lookup for a metric. Returns only the lines and table rows that carry figures, grouped by report, newest first, each with source, publication year and a ⚠ flag when over 2 years old. Understands acronyms (OAR, TTF, TTH, CPH, NPS) and hyphen variants. Use sort 'oldest' to see how a metric trended.",
      inputSchema: {
        metric: z.string().max(200).describe("Metric phrase, e.g. 'time to fill', 'offer acceptance rate', 'hires per recruiter', 'reply rate'."),
        ...filterShape,
        sort: z.enum(["newest", "oldest"]).optional().describe("Report order. Default 'newest'."),
        max_reports: z.number().int().min(1).max(25).optional().describe("Max reports to return (default 15)."),
      },
      annotations: READ_ONLY,
    },
    async ({ metric, source, year_min, year_max, sort, max_reports }) => {
      log("get_stat", { metric, source: source ?? "", year_min: year_min ?? "", year_max: year_max ?? "", sort: sort ?? "" });
      return reply(lookupStat(metric, { source, year_min, year_max, sort, max_reports }));
    }
  );

  s.registerTool(
    "search_quotes",
    {
      title: "Search quotes",
      description: "Find direct quotes from the reports. Optionally filter by a keyword or topic. Returns each quote with its source report, year and attribution context.",
      inputSchema: { filter: z.string().max(200).optional().describe("Optional keyword to narrow results, e.g. 'AI', 'candidate experience'. Omit to return all quotes.") },
      annotations: READ_ONLY,
    },
    async ({ filter }) => {
      log("search_quotes", { filter: filter ?? "(all)" });
      const hits = extractQuotes(filter);
      if (hits.length === 0) {
        const scope = filter ? `matching '${filter}'` : "in any report";
        return reply(`No quotes found ${scope}.`);
      }
      const header = filter
        ? `# Quotes matching '${filter}' (${hits.length} found)\n\n`
        : `# All quotes across reports (${hits.length} found)\n\n`;
      return reply(header + hits.join("\n\n---\n\n"));
    }
  );

  s.registerTool(
    "filter_reports",
    {
      title: "Filter reports",
      description: "Return the LIST of reports matching structured filters (source, year, year_min/year_max), newest first, with dated and brief-summary flags. Does NOT return report content. Then use get_stat, read_report or get_report_info.",
      inputSchema: {
        source:   filterShape.source,
        year:     z.number().int().optional().describe("Exact publication year, e.g. 2026."),
        year_min: z.number().int().optional().describe("Minimum publication year (inclusive)."),
        year_max: z.number().int().optional().describe("Maximum publication year (inclusive)."),
      },
      annotations: READ_ONLY,
    },
    async (filters) => {
      log("filter_reports", filters);
      return reply(renderFilterResults(filterReports(filters), filters));
    }
  );

  return s;
}

// Singleton for stdio mode and tests (never connected to HTTP transport).
const server = createMcpServer();
export { server };

// ── Transport ─────────────────────────────────────────────────────────────────
// Only start a transport when this file is the entry point, not when imported.

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
const mode = process.argv[2] || "http";

if (!isMain) {
  // imported as a module — do not bind any transport
} else if (mode === "stdio") {
  const transport = new StdioServerTransport();
  server.server.oninitialized = () => usage.count("connect", server.server.getClientVersion()?.name);
  await server.connect(transport);
} else {
  const port = parseInt(process.env.PORT || "3000", 10);
  const httpServer = createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200);
      res.end("ok");
      return;
    }

    // Which build is this? Lets you check that two connector registrations
    // point at the same deployment (version, report count, git commit).
    if (req.method === "GET" && req.url === "/info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(serverInfo()));
      return;
    }

    // ── MCP ───────────────────────────────────────────────────────────────────
    if (req.method === "POST" && req.url === "/mcp") {
      const s = createMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        // A fresh server per request, so a client version here means this
        // request was the connection's initialize.
        const client = s.server.getClientVersion();
        if (client) usage.count("connect", client.name);
        transport.close();
      });
      await s.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }
    if ((req.method === "GET" || req.method === "DELETE") && req.url?.startsWith("/mcp")) {
      const s = createMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => transport.close());
      await s.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  httpServer.listen(port, () => {
    console.error(`MCP server running at http://0.0.0.0:${port}/mcp`);
  });

  // Render sends SIGTERM on deploys and spin-downs: flush counts first.
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.once(sig, async () => {
      await usage.stop();
      process.exit(0);
    });
  }
}
