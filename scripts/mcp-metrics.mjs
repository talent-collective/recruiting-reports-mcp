#!/usr/bin/env node
/**
 * Prints a short summary of the report collection, for the weekly scan email.
 * Usage: node scripts/mcp-metrics.mjs
 */
import { parsedReports, reportMeta } from "../server.js";

const reports = parsedReports();
const names = Object.keys(reports);
const bySource = {};
const byYear = {};
const byDepth = {};
let dated = 0;

for (const name of names) {
  const r = reports[name];
  const fm = r.frontmatter;
  bySource[fm.source] = (bySource[fm.source] || 0) + 1;
  byYear[fm.year] = (byYear[fm.year] || 0) + 1;
  const meta = reportMeta(r);
  byDepth[meta.depth.level] = (byDepth[meta.depth.level] || 0) + 1;
  if (meta.dated) dated++;
}

const sortDesc = (o) => Object.entries(o).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));

console.log(`Total reports: ${names.length}`);
console.log(`Sources: ${Object.keys(bySource).length}`);
console.log(`Dated (published over 2 years ago): ${dated}`);
console.log("");
console.log("Reports by source:");
for (const [k, v] of sortDesc(bySource)) console.log(`  ${k}: ${v}`);
console.log("");
console.log("Reports by edition year:");
for (const [k, v] of Object.entries(byYear).sort((a, b) => b[0] - a[0])) console.log(`  ${k}: ${v}`);
console.log("");
console.log("Depth:");
for (const [k, v] of sortDesc(byDepth)) console.log(`  ${k}: ${v}`);
