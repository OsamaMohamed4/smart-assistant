// Potential-conflict detection across knowledge-base documents (step 3 of the KB
// management flow: "التحقق من أي تعارض محتمل مع مستندات أخرى").
//
// Deterministic and content-based: it reads each document's text and pulls out
// (project, unit code, price) triples from price-like lines, then flags any
// project+unit that carries MORE THAN ONE distinct price. That is the conflict
// the business cares about — the same unit quoted at two different prices (an old
// manual sheet left live beside the auto-pulled one, say).
//
// Project scoping matters: a unit code like "A1" repeats across many projects at
// different prices, so keying by code ALONE turns every project into a false
// conflict (and an enormous result on a big pulled site). We therefore track the
// current project header while scanning and key by project+code. Documents with
// no project header (e.g. the two test files) fall under an empty project, so a
// shared code across them still conflicts. No LLM: fast, free, bounded.

// A price: a comma-grouped number (1,499,000) or a plain 6–8 digit number
// (1499000). Smaller numbers (areas like 211, room counts) are ignored.
const PRICE_RE = /\d{1,3}(?:,\d{3}){1,3}|\b\d{6,8}\b/g;
// A unit code: a short letter+digit token (A1, A-3, TH2).
const UNIT_RE = /\b[A-Za-z]{1,3}-?\d{1,4}\b/;
// A project code/header: وكن 044 / مهير 10 / M-10. Sets the scope for the units
// listed under it.
const PROJECT_RE = /(?:وكن|مهير|ماهر)\s*\d{1,4}|\bM-?\d{1,4}\b/;
const MIN_PRICE = 50000;         // below this it is not a sale price in this domain
const MAX_LINES = 20000;         // per document, a safety bound on work
const MAX_CONFLICTS = 100;       // cap the reported list

// Pull (project, code, price) triples from one document's text. Price lines are
// short and hold a code and a number; a project header seen earlier scopes the
// units that follow it.
function pairsFromText(text) {
  const out = [];
  let project = '';
  const lines = String(text || '').split(/[\n•]/);
  const n = Math.min(lines.length, MAX_LINES);
  for (let i = 0; i < n; i++) {
    const line = lines[i].slice(0, 200); // a price line is short; ignore long prose
    const proj = (line.match(PROJECT_RE) || [])[0];
    if (proj) project = proj.replace(/\s+/g, ' ').trim();
    const code = (line.match(UNIT_RE) || [])[0];
    if (!code) continue;
    const prices = (line.match(PRICE_RE) || [])
      .map((p) => parseInt(p.replace(/,/g, ''), 10))
      .filter((v) => Number.isFinite(v) && v >= MIN_PRICE);
    const norm = code.toUpperCase();
    for (const price of prices) out.push({ project, code: norm, price });
  }
  return out;
}

// docs: [{ id, filename, text }]. Returns potential conflicts, each:
// { code, prices: number[], docCount, entries: [{ price, docId, filename }] }.
// `code` is shown project-qualified ("وكن 044 · A1") when a project is known.
function findConflicts(docs) {
  const byKey = new Map(); // "project||code" -> { label, prices: Map(price -> Map(docId -> filename)) }
  for (const d of docs || []) {
    for (const { project, code, price } of pairsFromText(d.text)) {
      const key = `${project}||${code}`;
      if (!byKey.has(key)) byKey.set(key, { label: project ? `${project} · ${code}` : code, prices: new Map() });
      const pm = byKey.get(key).prices;
      if (!pm.has(price)) pm.set(price, new Map());
      pm.get(price).set(d.id, d.filename);
    }
  }
  const conflicts = [];
  for (const { label, prices } of byKey.values()) {
    if (prices.size < 2) continue; // one price only → no conflict
    const docsInvolved = new Set();
    const entries = [];
    for (const [price, docMap] of prices) {
      for (const [docId, filename] of docMap) { docsInvolved.add(docId); entries.push({ price, docId, filename }); }
    }
    conflicts.push({
      code: label,
      prices: [...prices.keys()].sort((a, b) => a - b),
      docCount: docsInvolved.size,
      entries: entries.sort((a, b) => a.price - b.price),
    });
  }
  // Cross-document conflicts first (most likely real), then by label.
  conflicts.sort((a, b) => (b.docCount - a.docCount) || String(a.code).localeCompare(String(b.code)));
  return conflicts.slice(0, MAX_CONFLICTS);
}

module.exports = { findConflicts, pairsFromText };
