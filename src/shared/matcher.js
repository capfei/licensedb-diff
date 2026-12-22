// License matching engine. Pure functions with no browser APIs, so it can be
// tested in Node and shared by every tab the background script serves.

// Letters and digits of any script. CJK text has no spaces between words, so
// each ideograph/kana is its own token.
const TOKEN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{M}\p{N}_])+/gu;

// Most licenses are plain ASCII, where a simple pattern is several times faster.
const ASCII_TOKEN_RE = /[a-z0-9_]+/g;
const NON_ASCII_RE = /[^\x00-\x7f]/;

export function tokenize(text) {
  const lower = String(text ?? '').toLowerCase();
  return lower.match(NON_ASCII_RE.test(lower) ? TOKEN_RE : ASCII_TOKEN_RE) || [];
}

const TRIGRAM_BASE = 2 ** 17; // keeps three token ids within a safe integer
const trigramKey = (ids, i) => (ids[i] * TRIGRAM_BASE + ids[i + 1]) * TRIGRAM_BASE + ids[i + 2];

function countTokens(ids) {
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
  return counts;
}

/**
 * Build an immutable in-memory index.
 * @param {Iterable<{key: string, text: string}>} docs
 */
export function buildIndex(docs) {
  const vocab = new Map();
  const entries = new Map();
  const docFreq = [];

  for (const { key, text } of docs) {
    const tokens = tokenize(text);
    if (!tokens.length) continue;
    const ids = new Int32Array(tokens.length);
    for (let i = 0; i < tokens.length; i++) {
      let id = vocab.get(tokens[i]);
      if (id === undefined) {
        id = vocab.size;
        vocab.set(tokens[i], id);
        docFreq.push(0);
      }
      ids[i] = id;
    }
    const counts = countTokens(ids);
    const terms = Int32Array.from(counts.keys());
    const freqs = Int32Array.from(counts.values());
    for (const id of terms) docFreq[id]++;
    entries.set(key, { ids, terms, freqs, norm: 0, weight: 0 });
  }

  const idf = Float64Array.from(docFreq, (df) => Math.log(1 + entries.size / df));
  for (const doc of entries.values()) {
    let sq = 0;
    for (let i = 0; i < doc.terms.length; i++) {
      const w = doc.freqs[i] * idf[doc.terms[i]];
      sq += w * w;
      doc.weight += w;
    }
    doc.norm = Math.sqrt(sq);
  }
  return { vocab, entries, idf, unknownIdf: Math.log(1 + entries.size) };
}

/**
 * Token edit distance using Myers' bit-parallel algorithm in 32-row blocks
 * (Hyyro 2003), so long licenses compare in milliseconds.
 */
export function tokenEditDistance(a, b) {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const m = endA - start;
  const n = endB - start;
  if (!m || !n) return m + n;

  const blocks = Math.ceil(m / 32);
  const rows = new Map();
  for (let i = 0; i < m; i++) {
    const token = a[start + i];
    let row = rows.get(token);
    if (!row) rows.set(token, row = new Int32Array(blocks));
    row[i >>> 5] |= 1 << (i & 31);
  }

  const pv = new Int32Array(blocks).fill(-1);
  const mv = new Int32Array(blocks);
  const noMatch = new Int32Array(blocks);
  const lastBit = (m - 1) & 31;
  let distance = m;

  for (let j = 0; j < n; j++) {
    const row = rows.get(b[start + j]) || noMatch;
    let carry = 1;
    for (let k = 0; k < blocks; k++) {
      let eq = row[k];
      const p = pv[k];
      const q = mv[k];
      const xv = eq | q;
      if (carry < 0) eq |= 1;
      const xh = (((eq & p) + p) ^ p) | eq;
      let ph = q | ~(xh | p);
      let mh = p & xh;
      const bit = k === blocks - 1 ? lastBit : 31;
      const out = ((ph >>> bit) & 1) - ((mh >>> bit) & 1);
      ph <<= 1;
      mh <<= 1;
      if (carry < 0) mh |= 1;
      else if (carry > 0) ph |= 1;
      pv[k] = mh | ~(xv | ph);
      mv[k] = ph & xv;
      carry = out;
    }
    distance += carry;
  }
  return distance;
}

function encodeQuery(index, text) {
  const ids = [];
  const unknown = new Map();
  for (const token of tokenize(text)) {
    let id = index.vocab.get(token);
    if (id === undefined) {
      id = unknown.get(token);
      if (id === undefined) unknown.set(token, id = index.vocab.size + unknown.size);
    }
    ids.push(id);
  }
  const counts = countTokens(ids);
  let sq = 0;
  let weight = 0;
  for (const [id, tf] of counts) {
    const w = tf * (index.idf[id] ?? index.unknownIdf);
    sq += w * w;
    weight += w;
  }
  const trigrams = new Map();
  for (let i = 0; i + 2 < ids.length; i++) {
    const key = trigramKey(ids, i);
    trigrams.set(key, (trigrams.get(key) || 0) + 1);
  }
  return { ids, counts, norm: Math.sqrt(sq), weight, trigrams };
}

function sharedTrigrams(query, doc) {
  const used = new Map();
  let shared = 0;
  for (let i = 0; i + 2 < doc.ids.length; i++) {
    const key = trigramKey(doc.ids, i);
    const available = query.trigrams.get(key);
    if (!available) continue;
    const n = used.get(key) || 0;
    if (n < available) {
      used.set(key, n + 1);
      shared++;
    }
  }
  return shared;
}

/**
 * Rank index entries against a selection.
 *
 * score is the better of two views of the pair:
 *  - whole:   40% shared vocabulary, 35% TF-IDF cosine, 25% token edit distance
 *  - partial: share of three-word phrases of the smaller text found in the
 *             other, for excerpts and for licenses inside a longer page. Capped
 *             at 90 so that a full match always ranks above a partial one.
 *
 * @param {ReturnType<typeof buildIndex>} index
 * @param {string} text
 * @param {string[]} keys entries to consider
 * @param {number} limit
 */
export function rankMatches(index, text, keys, limit) {
  const query = encodeQuery(index, text);
  if (!query.ids.length) return [];

  const coarse = [];
  for (const key of keys) {
    const doc = index.entries.get(key);
    if (!doc) continue;
    let dot = 0;
    let common = 0;
    let sharedTerms = 0;
    for (let i = 0; i < doc.terms.length; i++) {
      const tf = query.counts.get(doc.terms[i]);
      if (!tf) continue;
      const w = index.idf[doc.terms[i]];
      sharedTerms++;
      dot += tf * w * doc.freqs[i] * w;
      common += Math.min(tf, doc.freqs[i]) * w;
    }
    if (!sharedTerms) continue;
    coarse.push({
      key,
      doc,
      cosine: dot / (query.norm * doc.norm || 1),
      containment: sharedTerms / Math.min(query.counts.size, doc.terms.length),
      partial: Math.max(common / doc.weight, common / query.weight)
    });
  }

  // Keep the best of each view: cosine favours whole texts, partial favours
  // excerpts and embedded licenses.
  const pool = new Set();
  const poolSize = Math.max(150, limit * 3);
  for (const view of ['cosine', 'partial']) {
    coarse.sort((a, b) => b[view] - a[view]);
    for (const c of coarse.slice(0, poolSize)) pool.add(c);
  }

  const selectionTrigrams = Math.max(1, query.ids.length - 2);
  const scored = [...pool].map((c) => {
    const shared = sharedTrigrams(query, c.doc);
    const coverage = shared / Math.max(1, c.doc.ids.length - 2);
    const share = Math.max(coverage, shared / selectionTrigrams);
    // Short overlaps are weak evidence, so they earn less than the full 90.
    const evidence = 0.6 + 0.4 * Math.min(1, shared / 100);
    return { ...c, phrase: 90 * share * evidence };
  });

  // Edit distance can add at most 25 points; refine only what could still place.
  const upper = (c) => Math.max(c.phrase, 40 * c.containment + 35 * c.cosine + 25);
  scored.sort((a, b) => upper(b) - upper(a));
  const results = [];
  let cutoff = -Infinity;
  for (const c of scored) {
    if (results.length >= limit && upper(c) < cutoff) break;
    const longest = Math.max(query.ids.length, c.doc.ids.length);
    const edit = 1 - tokenEditDistance(query.ids, c.doc.ids) / longest;
    const whole = 40 * c.containment + 35 * c.cosine + 25 * edit;
    results.push({
      key: c.key,
      score: Math.max(whole, c.phrase),
      whole,
      containment: c.containment * 100,
      cosine: c.cosine * 100,
      tokenLevenshtein: edit * 100
    });
    if (results.length >= limit) {
      cutoff = results.map((r) => r.score).sort((a, b) => b - a)[limit - 1];
    }
  }
  results.sort((a, b) => b.score - a.score || b.whole - a.whole);
  return results.slice(0, limit);
}

// SPDX template matching -----------------------------------------------------
// Templates are matched by stepping a set of positions through the text, never
// by backtracking, so time stays proportional to the text for any input.

const ANYTHING_RE = /^\.(?:[+*]|\{\d+,\d*\})\??$/;
// Differences the SPDX matching guidelines say to ignore: letter case, layout,
// quote and dash style, separator rules, and http versus https.
const normalizeTemplateText = (text) => String(text ?? '')
  .toLowerCase()
  .replace(/[\u2010-\u2015]/g, '-')
  .replace(/[\u201C\u201D\u00AB\u00BB\u201E\u2018\u2019\u201A\u201B'`]/g, '"')
  .replace(/""/g, '"')
  .replace(/https:\/\//g, 'http://')
  .replace(/[-*=_#]{3,}/g, '')
  .replace(/\s+/g, '');

/** @param {Array<{type: string, value?: string, match?: string}>} segments */
export function compileTemplate(segments) {
  const nodes = []; // { ch } | { any } | { re } | { skip } ; skip = optional block end
  const open = [];
  for (const seg of segments || []) {
    if (seg.type === 'text') {
      for (const ch of normalizeTemplateText(seg.value)) nodes.push({ ch });
    } else if (seg.type === 'var') {
      const pattern = String(seg.match || '.+').trim();
      let re = null;
      if (!ANYTHING_RE.test(pattern)) {
        // The text has no whitespace left, so drop it from the pattern as well.
        const compact = pattern
          .replace(/ /g, '')
          .replace(/(?:\\s|\[\\t\\r\\n\\f\])(?:[+*]|\{\d+,\d+\})/g, '');
        try { re = new RegExp(`(?:${compact})`, 'iyu'); } catch { /* treat as free text */ }
      }
      const range = pattern.match(/^\.\{\d+,(\d+)\}/);
      nodes.push(re ? { re } : { any: true, max: range ? Number(range[1]) : Infinity });
    } else if (seg.type === 'beginOptional') {
      open.push(nodes.length);
      nodes.push({ skip: 0 });
    } else if (seg.type === 'endOptional' && open.length) {
      nodes[open.pop()].skip = nodes.length;
    }
  }
  if (open.length || !nodes.some((n) => n.ch)) return null;
  return nodes;
}

export function matchTemplate(nodes, text) {
  if (!nodes) return false;
  const input = Array.from(normalizeTemplateText(text));
  const flat = input.join('');
  const end = nodes.length;
  // For bounded free text, remember the latest position it was entered at.
  const entered = new Float64Array(end).fill(-Infinity);
  const seen = new Int32Array(end + 1).fill(-1);
  const jumps = new Map(); // position -> nodes resumed after a pattern field
  let offset = 0;
  let current = [];
  let next = [];

  const add = (list, start, pos) => {
    const stack = [start];
    while (stack.length) {
      const i = stack.pop();
      if (i < end && nodes[i].any) entered[i] = pos;
      if (seen[i] === pos) continue;
      seen[i] = pos;
      list.push(i);
      if (i === end) continue;
      const node = nodes[i];
      if (node.skip !== undefined) stack.push(node.skip, i + 1);
      else if (node.any) stack.push(i + 1);
      else if (node.re) {
        node.re.lastIndex = 0;
        const m = node.re.exec(flat.slice(offset, offset + 200));
        const length = m ? Array.from(m[0]).length : 0;
        if (!length) { if (m) stack.push(i + 1); }
        else {
          if (!jumps.has(pos + length)) jumps.set(pos + length, []);
          jumps.get(pos + length).push(i + 1);
        }
      }
    }
  };

  add(current, 0, 0);
  for (let pos = 0; pos < input.length; pos++) {
    const ch = input[pos];
    offset += ch.length;
    next = [];
    for (const i of current) {
      if (i === end) continue;
      const node = nodes[i];
      if (node.ch === ch) add(next, i + 1, pos + 1);
      else if (node.any && pos + 1 - entered[i] <= node.max) {
        // Stay in the field without resetting where it was entered.
        const since = entered[i];
        add(next, i, pos + 1);
        entered[i] = since;
      }
    }
    for (const i of jumps.get(pos + 1) || []) add(next, i, pos + 1);
    jumps.delete(pos + 1);
    if (!next.length && !jumps.size) return false;
    current = next;
  }
  return current.includes(end);
}
