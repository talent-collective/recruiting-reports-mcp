/**
 * Pure text helpers for matching, provenance and report depth.
 * No file I/O here, so everything is unit-testable in isolation.
 */

// ── Matching ──────────────────────────────────────────────────────────────────
// Reports mix "time-to-fill", "Time to Fill", "**Time-to-Fill**" and acronyms
// like "OAR". Matching runs on a normalized form: lowercase, markdown emphasis
// removed, every run of non-alphanumeric characters collapsed to one space.

export function normalize(text) {
  return ` ${String(text).toLowerCase().replace(/[^a-z0-9%]+/g, " ").trim()} `;
}

const STOPWORDS = new Set(["a", "an", "and", "the", "of", "for", "in", "on", "to", "by", "is", "are", "what", "how"]);

function stem(token) {
  if (token.length > 4 && token.endsWith("ies")) return token.slice(0, -3) + "y";
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

// Common recruiting acronyms. Each pair matches both ways, so "OAR" finds
// "offer acceptance rate" lines and vice versa.
export const ALIASES = [
  ["offer acceptance rate", "oar"],
  ["time to fill", "ttf"],
  ["time to hire", "tth"],
  ["cost per hire", "cph"],
  ["net promoter score", "nps"],
  ["applicant tracking system", "ats"],
  ["diversity equity and inclusion", "dei"],
  ["return on investment", "roi"],
  ["artificial intelligence", "ai"],
];

export function hasSearchableWords(query) {
  return normalize(query).trim().length > 0;
}

const stemPhrase = (phrase) => ` ${phrase.trim().split(" ").filter(Boolean).map(stem).join(" ")} `;
const STEMMED_ALIASES = ALIASES.map(([long, short]) => [stemPhrase(long), stemPhrase(short)]);

/**
 * Stemmed phrase variants of a query, acronyms expanded both ways.
 * Swapping on stemmed text means "offer acceptance rates" and "OARs" still
 * pick up the acronym.
 */
export function queryVariants(query) {
  const base = stemPhrase(normalize(query));
  const variants = new Set([base]);
  for (const [long, short] of STEMMED_ALIASES) {
    for (const v of [...variants]) {
      if (v.includes(long)) variants.add(v.replace(long, short));
      if (v.includes(short)) variants.add(v.replace(short, long));
    }
  }
  return [...variants].filter(v => v.trim());
}

const ENDINGS = ["ed", "er", "ing", "ly", "al"];

/** Whether a line word is the query word, or the query word plus a common ending. */
function sameWord(word, q) {
  if (word === q) return true;
  if (q.length < 3) return false;
  const bases = q.endsWith("e") ? [q, q.slice(0, -1)] : [q];
  return bases.some(b => ENDINGS.some(e => word === b + e));
}

/**
 * Build a line matcher for a query.
 *  - "phrase" mode: the line contains a variant as a whole-word phrase,
 *    so "time to fill" matches "Time-to-Fill" and "TTF".
 *  - "words" mode: phrase OR every meaningful query word appears in the line,
 *    singular/plural-insensitive. Broader; callers use it as a fallback.
 */
export function makeMatcher(query, mode = "phrase") {
  const variants = queryVariants(query);
  // Phrase match on stemmed tokens, so "ghost job" also finds "ghost jobs".
  // The last word may also take a common ending, so "interview" finds
  // "interviewing" and "hire" finds "hired", but "hire" never finds "HireVue"
  // and "AI" never finds "aid".
  const phraseTokens = variants.map(v => v.trim().split(" "));
  const phraseIn = (tokens, pt) => {
    const n = pt.length;
    const last = pt[n - 1];
    for (let i = 0; i + n <= tokens.length; i++) {
      let ok = true;
      for (let k = 0; k < n - 1 && ok; k++) ok = tokens[i + k] === pt[k];
      if (!ok) continue;
      if (sameWord(tokens[i + n - 1], last)) return true;
    }
    return false;
  };
  const tokenSets = variants.map(v =>
    v.trim().split(" ").filter(t => t && !STOPWORDS.has(t))
  ).filter(ts => ts.length > 0);

  return function matches(line) {
    const tokens = normalize(line).trim().split(" ").map(stem);
    if (phraseTokens.some(pt => phraseIn(tokens, pt))) return true;
    if (mode !== "words" || tokenSets.length === 0) return false;
    const lineTokens = new Set(tokens);
    return tokenSets.some(ts => ts.every(t => lineTokens.has(t) || tokens.some(w => sameWord(w, t))));
  };
}

// ── Provenance ────────────────────────────────────────────────────────────────

export const DATED_AFTER_MONTHS = 24;
const RANGE_RE = /\b(20\d{2})[‐–-](20\d{2})\b/;

function monthsBetween(from, to) {
  return (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth());
}

/**
 * Publication facts for a report, plus whether its data is potentially dated
 * (published more than 24 months ago). With no `published` date, the report
 * is assumed to be from the middle of its edition year.
 */
export function provenance(name, frontmatter, now = new Date()) {
  const fm = frontmatter || {};
  const year = typeof fm.year === "number" ? fm.year : null;
  let ref = null;
  if (fm.published && /^\d{4}-\d{2}-\d{2}$/.test(fm.published)) ref = new Date(`${fm.published}T00:00:00Z`);
  else if (year) ref = new Date(Date.UTC(year, 6, 1)); // mid-year when only the edition year is known
  const ageMonths = ref ? Math.max(0, monthsBetween(ref, now)) : null;
  const dated = ageMonths != null && ageMonths > DATED_AFTER_MONTHS;

  const range = String(name).match(RANGE_RE);
  let span = null;
  if (fm.data_period_start || fm.data_period_end) {
    span = `${fm.data_period_start || "?"} to ${fm.data_period_end || "?"}`;
  } else if (range) {
    span = `${range[1]}–${range[2]}`;
  }

  return { source: fm.source || null, year, published: fm.published || null, ageMonths, dated, span, multiYear: Boolean(range) };
}

/** One-line provenance label, e.g. "Gem, 2026" or "SHRM, 2023 · ⚠ dated (published 2023, ~3 yrs ago)". */
export function provenanceLabel(p) {
  const when = p.published || (p.year ?? "year unknown");
  let label = `${p.source || "Unknown source"}, ${when}`;
  if (p.multiYear && p.span) label += ` · multi-year (${p.span}): check the year on each figure`;
  else if (p.span) label += ` · data ${p.span}`;
  if (p.dated) {
    const yrs = Math.floor(p.ageMonths / 12);
    const ago = yrs > 2 ? `~${yrs} yrs ago` : "over 2 years ago";
    label += ` · ⚠ dated (published ${p.year ?? p.published}, ${ago})`;
  }
  return label;
}

// ── Depth ─────────────────────────────────────────────────────────────────────
// Many reports are short summaries of a longer (sometimes gated) original.
// Surfacing that tells the model when the full source may hold more.

export function wordCount(text) {
  return (String(text).match(/\S+/g) || []).length;
}

export function depthOf(body) {
  const words = wordCount(body);
  if (words < 300) return { words, level: "brief", note: "headline figures only; the full original may have more" };
  if (words < 900) return { words, level: "standard", note: "key findings and main tables" };
  return { words, level: "detailed", note: "detailed write-up" };
}

// ── Markdown structure ────────────────────────────────────────────────────────

export const HEADING_RE = /^(#{1,6})\s+(.*)$/;
export const TABLE_SEP_RE = /^\s*\|[\s:|-]+\|\s*$/;

export function isTableRow(line) {
  return /^\s*\|.*\|\s*$/.test(line);
}

/** Headings in a markdown body: [{ level, text, line }]. */
export function outline(body) {
  const out = [];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(HEADING_RE);
    if (m) out.push({ level: m[1].length, text: m[2].trim(), line: i });
  }
  return out;
}
