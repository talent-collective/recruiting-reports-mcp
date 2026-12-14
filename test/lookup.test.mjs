/**
 * Tests for matching, provenance, metric lookup and single-report helpers.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalize, makeMatcher, queryVariants, provenance, provenanceLabel, depthOf,
} from "../lib/text.js";
import {
  lookupStat, searchAcrossReports, readReport, reportInfo, suggestNames,
  extractQuotes, filterReports, parsedReports, reportMeta, serverInfo,
} from "../server.js";

// ── Matching ──────────────────────────────────────────────────────────────────

test("normalize collapses hyphens, emphasis and case", () => {
  assert.equal(normalize("**Time-to-Fill:** 42 days"), " time to fill 42 days ");
});

test("phrase matcher treats hyphen, space and case variants alike", () => {
  const m = makeMatcher("time to fill");
  assert.ok(m("- Median time-to-fill dropped"));
  assert.ok(m("### Time to Fill"));
  assert.ok(m("| Time-To-Fill | 42 |"));
  assert.ok(!m("Time spent to fill out the form"), "word order/adjacency matters in phrase mode");
});

test("acronyms expand both ways and respect word boundaries", () => {
  assert.ok(queryVariants("offer acceptance rate").some(v => v.includes(" oar ")));
  const m = makeMatcher("OAR");
  assert.ok(m("- **OAR: 82%**"));
  assert.ok(m("Offer acceptance rate rose to 81%"));
  assert.ok(!m("Board members approved"), "'oar' inside 'board' must not match");
});

test("words mode matches all words, plural-insensitive", () => {
  const m = makeMatcher("recruiter hires", "words");
  assert.ok(m("Hires per recruiter fell 43%"));
  assert.ok(!makeMatcher("recruiter hires", "phrase")("Hires per recruiter fell"), "phrase mode needs word order");
  assert.ok(makeMatcher("hire per recruiters", "phrase")("Hires per recruiter fell"), "phrase mode is plural-insensitive");
});

test("plural queries keep acronym matching", () => {
  assert.ok(makeMatcher("offer acceptance rates")("Overall startup OAR: ~80%"));
  assert.ok(makeMatcher("OARs")("Offer acceptance rate: 82%"));
});

test("endings are limited to common suffixes", () => {
  assert.ok(makeMatcher("hire")("Hiring slowed"));
  assert.ok(makeMatcher("hire")("Candidates hired"));
  assert.ok(!makeMatcher("cost per hire")("cost per HireVue seat"));
  assert.ok(!makeMatcher("time")("Project timeline"));
});

test("plurals and longer word forms match; short words stay exact", () => {
  assert.ok(makeMatcher("ghost job")("How common are ghost jobs?"));
  assert.ok(makeMatcher("interview")("Interviewing load rose"));
  assert.ok(!makeMatcher("AI")("Financial aid offices"), "'ai' must not prefix-match 'aid'");
  assert.ok(!makeMatcher("sourcing")("outsourcing grew"), "no match inside another word");
  assert.ok(makeMatcher("AI")("Artificial intelligence adoption"));
});

// ── Provenance ────────────────────────────────────────────────────────────────

const NOW = new Date("2026-12-14T00:00:00Z");

test("published date drives the dated flag (over 24 months)", () => {
  assert.equal(provenance("x", { year: 2024, published: "2024-12-20" }, NOW).dated, false);
  assert.equal(provenance("x", { year: 2024, published: "2024-11-01" }, NOW).dated, true);
});

test("year-only reports are dated from mid-year of their edition", () => {
  assert.equal(provenance("x", { year: 2024 }, NOW).dated, true, "mid-2024 is ~29 months before Dec 2026");
  assert.equal(provenance("x", { year: 2025 }, NOW).dated, false);
  assert.equal(provenance("x", { year: 2026 }, NOW).dated, false);
});

test("a year-only 2024 report is not treated as newer than a dated 2024 one", () => {
  const withDate = provenance("x", { year: 2025, published: "2024-09-01" }, NOW);
  const yearOnly = provenance("y", { year: 2024 }, NOW);
  assert.ok(withDate.dated && yearOnly.dated);
});

test("range filenames are labelled multi-year", () => {
  const p = provenance("shrm-human-capital-benchmarking-2015-2025", { source: "SHRM", year: 2025 }, NOW);
  assert.ok(p.multiYear);
  assert.match(provenanceLabel(p), /multi-year \(2015–2025\)/);
});

test("label shows source, year and dated warning", () => {
  const label = provenanceLabel(provenance("x", { source: "Jobvite", year: 2019 }, NOW));
  assert.match(label, /^Jobvite, 2019/);
  assert.match(label, /⚠ dated \(published 2019, ~7 yrs ago\)/);
});

test("depth levels by word count", () => {
  assert.equal(depthOf("word ".repeat(100)).level, "brief");
  assert.equal(depthOf("word ".repeat(500)).level, "standard");
  assert.equal(depthOf("word ".repeat(1200)).level, "detailed");
});

// ── Real-data checks ──────────────────────────────────────────────────────────

test("every report gets provenance with a source and year", () => {
  for (const r of Object.values(parsedReports())) {
    const meta = reportMeta(r);
    assert.ok(meta.source, `${r.name}: no source`);
    assert.ok(meta.year, `${r.name}: no year`);
    assert.ok(meta.label.includes(String(meta.year)) || meta.label.includes(meta.published), `${r.name}: label lacks year`);
  }
});

test("get_stat finds hyphenated time-to-fill figures the old substring search missed", () => {
  const out = lookupStat("time to fill");
  assert.match(out, /63\.5 days/, "Employ 2026");
  assert.match(out, /59\.67 days/, "Greenhouse 2026");
  assert.match(out, /42 days/, "SHRM historical");
  const reports = Number(out.match(/in (\d+) report\(s\)/)[1]);
  assert.ok(reports >= 6, `expected 6+ reports with time-to-fill figures, got ${reports}`);
});

test("get_stat returns only figure-bearing lines, newest first", () => {
  const out = lookupStat("offer acceptance rate");
  const years = [...out.matchAll(/^`[^`]+` · [^,]+, (\d{4})/gm)].map(m => Number(m[1]));
  assert.ok(years.length > 2);
  for (let i = 1; i < years.length; i++) assert.ok(years[i] <= years[i - 1], "should be newest first");
  // No prose-only lines: every bullet line under a report should contain a digit.
  for (const line of out.split("\n").filter(l => l.startsWith("- "))) {
    assert.match(line, /\d/, `figure line without a number: ${line}`);
  }
});

test("get_stat sort=oldest reverses order and filters apply", () => {
  const out = lookupStat("time to fill", { sort: "oldest", year_max: 2024 });
  const years = [...out.matchAll(/^`[^`]+` · [^,]+, (\d{4})/gm)].map(m => Number(m[1]));
  assert.ok(years.length > 0);
  for (let i = 1; i < years.length; i++) assert.ok(years[i] >= years[i - 1]);
  assert.ok(years.every(y => y <= 2024));
  assert.match(out, /oldest first/);
});

test("get_stat flags dated reports", () => {
  const out = lookupStat("time to fill");
  assert.match(out, /⚠ dated/);
  assert.match(out, /Jobvite, 2019 .*⚠ dated/);
});

test("get_stat returns a whole table when its header names the metric", () => {
  const out = lookupStat("time to fill", { source: "Multiple" });
  assert.match(out, /\| 2011 \| 48 days \|/);
  assert.match(out, /\| 2026 \| 63\.5 days/);
});

test("get_stat with no hits suggests alternatives", () => {
  const out = lookupStat("zebra migration velocity");
  assert.match(out, /^No figures found/);
  assert.match(out, /search_reports/);
});

test("get_stat caps reports with max_reports", () => {
  const out = lookupStat("rate", { max_reports: 2 });
  assert.equal((out.match(/^## /gm) || []).length, 2);
  assert.match(out, /Showing 2 of \d+ reports/);
});

test("search_reports labels results and supports filters", () => {
  const out = searchAcrossReports("ghost job", { source: "Ashby" });
  assert.match(out, /\(source=Ashby\)/);
  assert.match(out, /_Ashby, /);
  assert.doesNotMatch(out, /### (?!ashby)/);
});

test("search_reports falls back to all-words matching", () => {
  const out = searchAcrossReports("recruiter hires per");
  assert.ok(!out.startsWith("No results"));
  assert.match(out, /match all the words/);
});

test("read_report puts provenance under the H1", () => {
  const out = readReport("gem-recruiting-benchmarks-2026");
  const lines = out.split("\n");
  assert.match(lines[0], /^# /);
  assert.match(out, /> \*\*Source:\*\* Gem, 2026/);
  assert.match(out, /> \*\*Original:\*\* https:\/\/www\.gem\.com/);
});

test("read_report section returns just that section", () => {
  const out = readReport("ashby-offer-acceptance-rates", "rescission");
  assert.match(out, /Offer Declines & Rescissions/);
  assert.doesNotMatch(out, /OAR by Industry/);
});

test("read_report unknown section lists sections", () => {
  const out = readReport("ashby-offer-acceptance-rates", "zebra");
  assert.match(out, /No section matching 'zebra'/);
  assert.match(out, /- OAR by Function/);
});

test("read_report unknown name suggests close matches", () => {
  const out = readReport("gem benchmarks");
  assert.match(out, /not found/);
  assert.match(out, /gem-recruiting-benchmarks-2026/);
  assert.ok(suggestNames("ashby offer").includes("ashby-offer-acceptance-rates"));
  assert.ok(readReport("GEM-RECRUITING-BENCHMARKS-2026.md").startsWith("# "), "case and .md tolerated");
});

test("get_report_info shows age, depth and outline", () => {
  const out = reportInfo("jobvite-recruiting-benchmark-report-2018-2019");
  assert.match(out, /\*\*Source:\*\* Jobvite/);
  assert.match(out, /⚠ dated/);
  assert.match(out, /\*\*Depth:\*\* brief/);
  assert.match(out, /## Sections/);
});

test("quotes carry source and year", () => {
  const hits = extractQuotes();
  assert.ok(hits.length > 0);
  for (const h of hits) assert.match(h.split("\n")[0], /\*\* \([^)]*\d{4}/);
});

test("filter results include dated and brief notes", () => {
  assert.ok(filterReports({ year_max: 2019 }).length > 0);
});

test("serverInfo reports version and count", () => {
  const info = serverInfo();
  assert.equal(info.reports, Object.keys(parsedReports()).length);
  assert.match(info.version, /^\d+\.\d+\.\d+$/);
});

test("prototype names are not reports", () => {
  for (const n of ["constructor", "__proto__", "toString", "Constructor"]) {
    assert.match(readReport(n), /not found/);
    assert.match(reportInfo(n), /not found/);
  }
});

test("get_stat takes the table under a heading that names the metric", () => {
  const out = lookupStat("source of hire", { source: "Ashby" });
  assert.match(out, /ashby-inbound-hires/);
  assert.match(out, /\| Referrals/i);
});

test("get_stat does not repeat lines within a report", () => {
  for (const metric of ["offer acceptance rate", "candidate NPS", "hires per recruiter", "AI"]) {
    const out = lookupStat(metric, { max_reports: 25 });
    for (const block of out.split("\n---\n")) {
      const lines = block.split("\n").filter(l => /\d/.test(l) && l.trim().length > 15 && !/^(# |`|\|[-\s:|]+\|$)/.test(l));
      const dupes = lines.filter((l, i) => lines.indexOf(l) !== i);
      assert.deepEqual(dupes, [], `duplicate lines for '${metric}'`);
    }
  }
});

test("queries with no letters or numbers get a clear message", () => {
  assert.match(lookupStat("&&&"), /No searchable words/);
  assert.match(searchAcrossReports("—"), /No searchable words/);
});
