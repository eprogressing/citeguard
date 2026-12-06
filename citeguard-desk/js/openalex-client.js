// Deterministic academic citation integrity engine for CiteGuard Desk.
// Calls public, CORS-enabled OpenAlex and Crossref APIs directly from the browser
// with zero API keys required. Code computes all verdicts and cryptographic receipts;
// LLMs never fabricate scholarly metadata.

const OPENALEX_BASE = "https://api.openalex.org";
const CROSSREF_BASE = "https://api.crossref.org";
const MAILTO = "citeguard@worldwideagenticweb.org";

export const REF_BATCH_SIZE = 45;
export const DEFAULT_MAX_REF_SCAN = 450;
export const DEFAULT_TIMEOUT_MS = 10000;

export const SAMPLE_CASES = [
  {
    id: "retracted-wakefield",
    label: "Retracted Landmark (Lancet 1998)",
    doi: "10.1016/S0140-6736(97)11096-0",
    note: "Directly retracted paper still cited thousands of times.",
  },
  {
    id: "second-hop-misinfo",
    label: "2nd-Hop Contamination (Soc Sci Med 2019)",
    doi: "10.1016/j.socscimed.2019.112552",
    note: "Not retracted itself, but cites a retracted paper in its references.",
  },
  {
    id: "clean-deeplearning",
    label: "Clean Benchmark (Nature 2015)",
    doi: "10.1038/nature14539",
    note: "LeCun, Bengio, Hinton — verified clean with zero retracted references.",
  },
];

export const SAMPLE_BIBTEX = `@article{wakefield1998retracted,
  title={Ileal-lymphoid-nodular hyperplasia, non-specific colitis, and pervasive developmental disorder in children},
  author={Wakefield, Andrew J and others},
  journal={The Lancet},
  year={1998},
  doi={10.1016/S0140-6736(97)11096-0}
}

@article{wang2019misinformation,
  title={Systematic Literature Review on the Spread of Health-related Misinformation on Social Media},
  author={Wang, Yuxi and McKee, Martin and Torbica, Aleksandra and Stuckler, David},
  journal={Social Science & Medicine},
  year={2019},
  doi={10.1016/j.socscimed.2019.112552}
}

@article{lecun2015deep,
  title={Deep learning},
  author={LeCun, Yann and Bengio, Yoshua and Hinton, Geoffrey},
  journal={Nature},
  year={2015},
  doi={10.1038/nature14539}
}`;

function hasWrappingParens(str) {
  if (!str.startsWith("(") || !str.endsWith(")")) return false;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "(") depth += 1;
    else if (str[i] === ")") depth -= 1;
    if (depth === 0 && i < str.length - 1) return false;
  }
  return depth === 0;
}

/**
 * Normalize a DOI string by stripping resolver URLs, prefixes, and trailing punctuation
 * while preserving valid internal balanced parentheses such as S0140-6736(97)11096-0.
 */
export function normalizeDoi(input) {
  if (typeof input !== "string") return "";
  let s = input.trim();
  if (!s) return "";
  for (let pass = 0; pass < 4; pass++) {
    const before = s;
    for (let i = 0; i < 3; i++) {
      const prev = s;
      s = s.replace(/^doi:\s*/i, "");
      s = s.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
      s = s.trim();
      if (s === prev) break;
    }
    s = s.replace(/[\s.;,!?]+$/, "");
    if (hasWrappingParens(s)) {
      s = s.slice(1, -1).trim();
    }
    while (s.endsWith(")")) {
      let openCount = 0;
      let closeCount = 0;
      for (const ch of s) {
        if (ch === "(") openCount += 1;
        else if (ch === ")") closeCount += 1;
      }
      if (closeCount > openCount) {
        s = s.slice(0, -1).replace(/[\s.;,!?]+$/, "");
      } else {
        break;
      }
    }
    if (s === before) break;
  }
  return s;
}

/**
 * Check whether a string looks like a DOI (10.xxxx/...).
 */
export function isDoiLike(input) {
  return /^10\.\d{4,9}\/\S+$/i.test(normalizeDoi(input));
}

function skipWs(str, pos) {
  while (pos < str.length && /\s/.test(str[pos])) pos += 1;
  return pos;
}

function findMatchingDelimiter(str, openPos, openChar, closeChar, { allowImmediateBoundary = true } = {}) {
  let depth = 0;
  let braceDepth = 0;
  let inQuotes = false;
  let firstHeaderBoundary = -1;
  const headerRe = /^\r?\n[ \t]*@[A-Za-z]+\s*[{(]/;

  for (let i = openPos; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\" && i + 1 < str.length) {
      i += 1;
      continue;
    }

    if ((ch === "\r" || ch === "\n") && i > openPos) {
      const slice = str.slice(i, i + 256);
      if (headerRe.test(slice)) {
        if (allowImmediateBoundary && depth === 1 && braceDepth === 0 && !inQuotes) {
          return i;
        }
        if (firstHeaderBoundary === -1) {
          firstHeaderBoundary = i;
        }
      }
    }

    if (openChar !== "{") {
      if (braceDepth > 0) {
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth -= 1;
        continue;
      }
      if (inQuotes) {
        if (ch === "{") {
          braceDepth += 1;
        } else if (ch === '"') {
          inQuotes = false;
        }
        continue;
      }
      if (ch === '"') {
        inQuotes = true;
        continue;
      }
      if (ch === "{") {
        braceDepth += 1;
        continue;
      }
    }

    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return firstHeaderBoundary !== -1 ? firstHeaderBoundary : str.length;
}

function cleanBibtexValue(raw) {
  return String(raw || "")
    .replace(/\\([{}&%$#_])|[{}]/g, (_, escaped) => (escaped ? escaped : ""))
    .replace(/\s+/g, " ")
    .trim();
}

function readSingleBibtexAtom(body, start) {
  let pos = skipWs(body, start);
  if (pos >= body.length) return { value: "", next: pos };
  const ch = body[pos];
  if (ch === "{") {
    let depth = 1;
    let i = pos + 1;
    while (i < body.length && depth > 0) {
      const c = body[i];
      if (c === "\\" && i + 1 < body.length) {
        i += 2;
        continue;
      }
      if (c === "{") depth += 1;
      else if (c === "}") depth -= 1;
      i += 1;
    }
    const inner = body.slice(pos + 1, depth === 0 ? i - 1 : i);
    return { value: inner, next: i };
  }
  if (ch === '"') {
    let i = pos + 1;
    let braceDepth = 0;
    while (i < body.length) {
      const c = body[i];
      if (c === "\\" && i + 1 < body.length) {
        i += 2;
        continue;
      }
      if (c === "{") braceDepth += 1;
      else if (c === "}" && braceDepth > 0) braceDepth -= 1;
      else if (c === '"' && braceDepth === 0) {
        const inner = body.slice(pos + 1, i);
        return { value: inner, next: i + 1 };
      }
      i += 1;
    }
    return { value: body.slice(pos + 1), next: body.length };
  }
  let i = pos;
  while (i < body.length && body[i] !== "," && body[i] !== "#") {
    i += 1;
  }
  return { value: body.slice(pos, i).trim(), next: i };
}

function parseBibtexFields(body) {
  const fields = {};
  let pos = 0;
  while (pos < body.length) {
    pos = skipWs(body, pos);
    if (pos >= body.length) break;
    if (body[pos] === ",") {
      pos += 1;
      continue;
    }
    const nameStart = pos;
    while (pos < body.length && /[A-Za-z0-9_:-]/.test(body[pos])) {
      pos += 1;
    }
    const fieldName = body.slice(nameStart, pos).toLowerCase();
    pos = skipWs(body, pos);
    if (!fieldName || body[pos] !== "=") {
      while (pos < body.length && body[pos] !== ",") pos += 1;
      continue;
    }
    pos += 1;
    const parts = [];
    while (pos < body.length) {
      const atom = readSingleBibtexAtom(body, pos);
      parts.push(atom.value);
      pos = skipWs(body, atom.next);
      if (body[pos] === "#") {
        pos += 1;
        continue;
      }
      break;
    }
    fields[fieldName] = cleanBibtexValue(parts.join(""));
    while (pos < body.length && body[pos] !== ",") pos += 1;
  }
  return fields;
}

/**
 * Deterministic balanced-brace state-machine BibTeX parser.
 * Handles nested {...}, quoted fields, single-line multi-entry text,
 * and skips @comment, @string, and @preamble metadata blocks.
 */
export function parseBibtex(bibtexText) {
  if (typeof bibtexText !== "string" || !bibtexText.trim()) return [];
  const entries = [];
  const len = bibtexText.length;
  let i = 0;

  while (i < len) {
    const at = bibtexText.indexOf("@", i);
    if (at === -1) break;
    let pos = at + 1;
    const typeStart = pos;
    while (pos < len && /[A-Za-z]/.test(bibtexText[pos])) {
      pos += 1;
    }
    const type = bibtexText.slice(typeStart, pos).toLowerCase();
    pos = skipWs(bibtexText, pos);
    if (!type || pos >= len || (bibtexText[pos] !== "{" && bibtexText[pos] !== "(")) {
      i = at + 1;
      continue;
    }

    const openChar = bibtexText[pos];
    const closeChar = openChar === "{" ? "}" : ")";
    const isCommentBlock = type === "comment";
    const closePos = findMatchingDelimiter(bibtexText, pos, openChar, closeChar, {
      allowImmediateBoundary: !isCommentBlock,
    });
    const inside = bibtexText.slice(pos + 1, closePos);
    i = closePos + 1;

    if (type === "comment" || type === "string" || type === "preamble") {
      continue;
    }

    // Find top-level comma separating citekey from fields.
    let commaPos = -1;
    for (let k = 0; k < inside.length; k++) {
      if (inside[k] === ",") {
        commaPos = k;
        break;
      }
      if (inside[k] === "{" || inside[k] === "=") {
        break;
      }
    }
    if (commaPos === -1) continue;

    const citekey = inside.slice(0, commaPos).trim();
    const body = inside.slice(commaPos + 1);
    const fields = parseBibtexFields(body);
    const doi = normalizeDoi(fields.doi || "");
    const title = fields.title || "";
    const year = fields.year || "";
    const author = fields.author || "";

    if (citekey && (doi || title)) {
      entries.push({ type, citekey, doi, title, year, author });
    }
  }
  return entries;
}

/**
 * Compute normalized token overlap similarity in [0, 1] between a query and candidate title.
 */
export function computeTitleSimilarity(query, candidateTitle) {
  const tokenize = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const qTokens = Array.from(new Set(tokenize(query)));
  const cTokens = Array.from(new Set(tokenize(candidateTitle)));
  if (!qTokens.length || !cTokens.length) return 0;
  const cSet = new Set(cTokens);
  let overlap = 0;
  for (const tok of qTokens) {
    if (cSet.has(tok)) overlap += 1;
  }
  const unionSize = new Set([...qTokens, ...cTokens]).size;
  const jaccard = unionSize > 0 ? overlap / unionSize : 0;
  const containment = overlap / qTokens.length;
  return Math.round(((jaccard + containment) / 2) * 100) / 100;
}

/**
 * Deterministic risk classifier — pure code rules, never model guesswork.
 * Fail-honest: an incomplete or failed 2nd-hop reference scan NEVER yields VERIFIED_CLEAN.
 */
export function classifyPaperRisk(record) {
  const reasons = [];
  const total = Number(record.referencesTotal || 0);
  const scanned = Number(record.referencesScanned || 0);
  const retractedCount = Array.isArray(record.retractedReferences) ? record.retractedReferences.length : 0;
  const hasScanError = Boolean(record.referencesScanError);
  const scanComplete =
    record.referencesScanComplete === undefined
      ? !hasScanError && scanned >= total
      : Boolean(record.referencesScanComplete) && !hasScanError;
  const isTruncated = Boolean(record.referencesTruncated) || scanned < total;

  if (record.isRetracted || record.crossrefRetractionNotice) {
    reasons.push("Primary work is formally marked as RETRACTED in scholarly registries.");
    if (record.titleMatchWarning) reasons.push(record.titleMatchWarning);
    return {
      verdict: "RETRACTED",
      severity: "critical",
      score: 0,
      reasons,
    };
  }

  if (retractedCount > 0) {
    reasons.push(
      `2nd-hop contamination: cites ${retractedCount} retracted reference(s) among ${scanned} scanned.`,
    );
    if (!scanComplete || isTruncated) {
      reasons.push(
        `Note: 2nd-hop scan was partial (${scanned} of ${total} indexed references scanned${record.referencesScanError ? `: ${record.referencesScanError}` : ""}).`,
      );
    }
    if (record.titleMatchWarning) reasons.push(record.titleMatchWarning);
    return {
      verdict: "CONTAMINATED_2ND_HOP",
      severity: "high",
      score: 42,
      reasons,
    };
  }

  if (total === 0) {
    reasons.push("No indexed reference graph available in OpenAlex for 2nd-hop scan; verify references manually.");
    if (record.titleMatchWarning) reasons.push(record.titleMatchWarning);
    return {
      verdict: "CAUTION_UNVERIFIED_REFS",
      severity: "medium",
      score: 74,
      reasons,
    };
  }

  if (!scanComplete && scanned === 0) {
    reasons.push(
      `2nd-hop reference scan failed before completing any batch of ${total} indexed references (${record.referencesScanError || "registry unavailable"}). Cannot verify clean.`,
    );
    if (record.titleMatchWarning) reasons.push(record.titleMatchWarning);
    return {
      verdict: "REFERENCE_SCAN_INCOMPLETE",
      severity: "medium",
      score: 58,
      reasons,
    };
  }

  if (!scanComplete || isTruncated) {
    reasons.push(
      `Partial 2nd-hop scan: scanned ${scanned} of ${total} indexed references (0 retracted found in scanned subset${record.referencesScanError ? `; ${record.referencesScanError}` : ""}).`,
    );
    if (record.titleMatchWarning) reasons.push(record.titleMatchWarning);
    return {
      verdict: "PARTIAL_SCAN",
      severity: "medium",
      score: 68,
      reasons,
    };
  }

  reasons.push(
    `Not retracted; scanned ${scanned} of ${total} indexed references with 0 retracted citations.`,
  );
  if (record.openAccess?.isOa) {
    reasons.push(`Open-access copy available (${record.openAccess.status}).`);
  }
  if (record.crossrefChecked === false && record.crossrefError) {
    reasons.push(`Crossref check unavailable (${record.crossrefError}); primary and 2nd-hop verdicts come from OpenAlex.`);
  }
  if (record.titleMatchWarning) reasons.push(record.titleMatchWarning);

  return {
    verdict: "VERIFIED_CLEAN",
    severity: "low",
    score: record.openAccess?.isOa ? 98 : 92,
    reasons,
  };
}

/**
 * Compute deterministic SHA-256 hex digest using Web Crypto API.
 */
export async function computeSha256Hex(payload) {
  const canonical = typeof payload === "string" ? payload : JSON.stringify(payload);
  const bytes = new TextEncoder().encode(canonical);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function createTimeoutSignal(timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithResilience(url, fetchImpl, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = 2,
  retryDelayMs = 200,
} = {}) {
  let lastStatus = 0;
  let lastError = "";
  let rateLimited = false;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const signal = createTimeoutSignal(timeoutMs);
    try {
      const res = signal ? await fetchImpl(url, { signal }) : await fetchImpl(url);
      lastStatus = Number(res?.status || 0);
      if (lastStatus === 429) rateLimited = true;

      if ((lastStatus === 429 || lastStatus === 503) && attempt < maxRetries) {
        const ra = res.headers?.get?.("Retry-After");
        const parsedRa = Number(ra);
        const waitMs = Number.isFinite(parsedRa) && parsedRa > 0
          ? Math.min(parsedRa * 1000, 2000)
          : Math.min(retryDelayMs * (attempt + 1), 1500);
        await sleep(waitMs);
        continue;
      }

      if (!res?.ok) {
        return {
          ok: false,
          status: lastStatus,
          rateLimited,
          error: lastStatus === 429
            ? "Rate-limited by registry (HTTP 429)"
            : `Registry returned HTTP ${lastStatus || "error"}`,
        };
      }

      const data = await res.json();
      return { ok: true, status: lastStatus, rateLimited, data };
    } catch (err) {
      const name = err?.name || "";
      if (name === "TimeoutError" || name === "AbortError") {
        lastError = `Request timed out after ${timeoutMs}ms`;
      } else {
        lastError = err?.message || "Network error";
      }
      if (attempt < maxRetries && name !== "TimeoutError" && name !== "AbortError") {
        await sleep(Math.min(retryDelayMs * (attempt + 1), 1000));
        continue;
      }
      return {
        ok: false,
        status: lastStatus,
        rateLimited,
        error: lastError,
      };
    }
  }

  return {
    ok: false,
    status: lastStatus,
    rateLimited,
    error: lastError || `Registry returned HTTP ${lastStatus || "error"}`,
  };
}

/**
 * Fetch OpenAlex work + chunked 2nd-hop retracted references + Crossref cross-check.
 */
export async function auditPaperLive(queryOrDoi, {
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRefScan = DEFAULT_MAX_REF_SCAN,
  maxRetries = 2,
  retryDelayMs = 200,
} = {}) {
  const raw = typeof queryOrDoi === "string" ? queryOrDoi.trim() : "";
  if (!raw) {
    return { ok: false, reason: "Provide a DOI (for example 10.1038/nature14539) or a paper title." };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, reason: "Network fetch is unavailable in this environment." };
  }

  const netOpts = { timeoutMs, maxRetries, retryDelayMs };
  const fields = "id,doi,title,publication_year,is_retracted,cited_by_count,open_access,primary_location,authorships,referenced_works";
  let work = null;
  let normalizedDoi = "";
  let matchedBy = "doi";
  let titleMatchSimilarity = 1;
  let titleMatchWarning = null;

  if (isDoiLike(raw)) {
    normalizedDoi = normalizeDoi(raw);
    const workUrl = `${OPENALEX_BASE}/works/https://doi.org/${encodeURIComponent(normalizedDoi)}?select=${fields}&mailto=${encodeURIComponent(MAILTO)}`;
    const fetched = await fetchWithResilience(workUrl, fetchImpl, netOpts);
    if (!fetched.ok) {
      if (fetched.status === 404) {
        return { ok: false, reason: `DOI "${normalizedDoi}" was not found in OpenAlex.` };
      }
      return { ok: false, reason: `OpenAlex lookup failed for "${normalizedDoi}": ${fetched.error}.` };
    }
    work = fetched.data;
  } else {
    matchedBy = "title_search";
    const searchUrl = `${OPENALEX_BASE}/works?search=${encodeURIComponent(raw)}&per-page=3&select=${fields}&mailto=${encodeURIComponent(MAILTO)}`;
    const fetched = await fetchWithResilience(searchUrl, fetchImpl, netOpts);
    if (!fetched.ok) {
      return { ok: false, reason: `OpenAlex search failed: ${fetched.error}.` };
    }
    const candidates = Array.isArray(fetched.data?.results) ? fetched.data.results : [];
    if (!candidates.length) {
      return { ok: false, reason: `No matching scholarly work found in OpenAlex for "${raw}".` };
    }
    let best = candidates[0];
    let bestSim = computeTitleSimilarity(raw, best?.title || "");
    for (let i = 1; i < candidates.length; i++) {
      const sim = computeTitleSimilarity(raw, candidates[i]?.title || "");
      if (sim > bestSim) {
        best = candidates[i];
        bestSim = sim;
      }
    }
    work = best;
    titleMatchSimilarity = bestSim;
    if (titleMatchSimilarity < 0.6) {
      titleMatchWarning = `Low title-match confidence (${Math.round(titleMatchSimilarity * 100)}% overlap) between query and "${work?.title || "result"}"; verify this is the intended work.`;
    }
    normalizedDoi = normalizeDoi(work?.doi || "");
  }

  if (!work || typeof work !== "object") {
    return {
      ok: false,
      reason: `OpenAlex returned an empty or malformed work payload for "${normalizedDoi || raw}".`,
    };
  }

  const refIds = Array.from(
    new Set(
      (work.referenced_works || [])
        .map((url) => String(url).split("/").pop())
        .filter((id) => /^W\d+$/.test(id)),
    ),
  );
  const cap = Number.isFinite(maxRefScan) && maxRefScan >= 0 ? Math.floor(maxRefScan) : refIds.length;
  const targetIds = refIds.slice(0, cap);
  const truncatedByCap = refIds.length > targetIds.length;

  const [refScan, crossrefInfo] = await Promise.all([
    fetchRetractedReferences(targetIds, fetchImpl, netOpts),
    normalizedDoi ? fetchCrossrefCheck(normalizedDoi, fetchImpl, netOpts) : Promise.resolve(null),
  ]);

  const source = work.primary_location?.source || {};
  const authors = (work.authorships || [])
    .slice(0, 6)
    .map((a) => a.author?.display_name)
    .filter(Boolean);

  const scanComplete = refScan.referencesScanComplete && !truncatedByCap;
  const scanError = refScan.referencesScanError ||
    (truncatedByCap ? `Scan capped at ${targetIds.length} of ${refIds.length} indexed references.` : null);

  const record = {
    openalexId: String(work.id || "").split("/").pop(),
    doi: normalizedDoi || normalizeDoi(work.doi || "") || String(work.id || ""),
    doiUrl: normalizedDoi ? `https://doi.org/${normalizedDoi}` : (work.id || ""),
    title: work.title || "Untitled work",
    year: work.publication_year || null,
    authors,
    venue: source.display_name || "Unknown venue",
    issn: source.issn_l || (Array.isArray(source.issn) ? source.issn[0] : "") || "",
    citedByCount: Number(work.cited_by_count || 0),
    isRetracted: Boolean(work.is_retracted),
    crossrefChecked: Boolean(crossrefInfo?.checked),
    crossrefError: crossrefInfo?.error || null,
    crossrefRetractionNotice: Boolean(crossrefInfo?.hasRetraction),
    crossrefUpdates: crossrefInfo?.updates || [],
    matchedBy,
    titleMatchSimilarity,
    titleMatchWarning,
    openAccess: {
      isOa: Boolean(work.open_access?.is_oa),
      status: work.open_access?.oa_status || "unknown",
      url: work.open_access?.oa_url || null,
    },
    referencesTotal: refIds.length,
    referencesScanned: refScan.referencesScanned,
    referencesTruncated: truncatedByCap,
    referencesScanComplete: scanComplete,
    referencesScanError: scanError,
    retractedReferences: refScan.retractedRefs,
    sources: [
      `https://api.openalex.org/works/${String(work.id || "").split("/").pop()}`,
      ...(normalizedDoi ? [`https://api.crossref.org/works/${normalizedDoi}`] : []),
    ],
    checkedAt: new Date().toISOString(),
  };

  const risk = classifyPaperRisk(record);
  return {
    ok: true,
    paper: {
      ...record,
      ...risk,
    },
  };
}

export async function fetchRetractedReferences(targetIds, fetchImpl, opts = {}) {
  const ids = Array.isArray(targetIds) ? targetIds : [];
  if (!ids.length) {
    return {
      retractedRefs: [],
      referencesScanned: 0,
      referencesScanComplete: true,
      referencesScanError: null,
      batchesAttempted: 0,
      batchesFailed: 0,
      rateLimited: false,
    };
  }

  const batchSize = Number.isInteger(opts.batchSize) && opts.batchSize > 0 ? opts.batchSize : REF_BATCH_SIZE;
  const chunks = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    chunks.push(ids.slice(i, i + batchSize));
  }

  const retractedById = new Map();
  let referencesScanned = 0;
  let batchesFailed = 0;
  let rateLimited = false;
  const errors = [];

  for (const chunk of chunks) {
    const filter = `openalex:${chunk.join("|")},is_retracted:true`;
    const url = `${OPENALEX_BASE}/works?filter=${encodeURIComponent(filter)}&select=id,doi,title,publication_year,cited_by_count&per-page=${batchSize}&mailto=${encodeURIComponent(MAILTO)}`;
    const fetched = await fetchWithResilience(url, fetchImpl, opts);
    if (fetched.rateLimited) rateLimited = true;
    if (!fetched.ok) {
      batchesFailed += 1;
      errors.push(fetched.error || "2nd-hop batch failed");
      continue;
    }

    referencesScanned += chunk.length;
    for (const item of fetched.data?.results || []) {
      if (!item || typeof item !== "object") continue;
      const openalexId = String(item.id || "").split("/").pop();
      if (!openalexId || retractedById.has(openalexId)) continue;
      retractedById.set(openalexId, {
        openalexId,
        doi: normalizeDoi(item.doi || ""),
        title: item.title || "Retracted reference",
        year: item.publication_year || null,
        citedByCount: Number(item.cited_by_count || 0),
      });
    }
  }

  return {
    retractedRefs: Array.from(retractedById.values()),
    referencesScanned,
    referencesScanComplete: batchesFailed === 0,
    referencesScanError: errors.length ? errors.join("; ") : null,
    batchesAttempted: chunks.length,
    batchesFailed,
    rateLimited,
  };
}

async function fetchCrossrefCheck(doi, fetchImpl, opts = {}) {
  const url = `${CROSSREF_BASE}/works/${encodeURIComponent(doi)}?mailto=${encodeURIComponent(MAILTO)}`;
  const fetched = await fetchWithResilience(url, fetchImpl, opts);
  if (!fetched.ok) {
    return {
      checked: false,
      hasRetraction: false,
      updates: [],
      error: fetched.error || `Crossref HTTP ${fetched.status || "error"}`,
    };
  }
  const msg =
    fetched.data && typeof fetched.data === "object" && fetched.data.message && typeof fetched.data.message === "object"
      ? fetched.data.message
      : {};
  const updateTo = Array.isArray(msg["update-to"]) ? msg["update-to"] : msg["update-to"] ? [msg["update-to"]] : [];
  const updatedBy = Array.isArray(msg["updated-by"]) ? msg["updated-by"] : msg["updated-by"] ? [msg["updated-by"]] : [];
  const updates = updateTo.concat(updatedBy);
  const relRetracted = Array.isArray(msg.relation?.["is-retracted-by"])
    ? msg.relation["is-retracted-by"]
    : [];

  const hasRetraction =
    updates.some((u) => String(u?.type || u?.label || "").toLowerCase().includes("retract")) ||
    relRetracted.length > 0;

  return {
    checked: true,
    hasRetraction,
    updates: updates.slice(0, 5).map((u) => ({
      type: u?.type || u?.label || "update",
      doi: normalizeDoi(u?.DOI || ""),
    })),
    error: null,
  };
}

/**
 * Audit a batch of BibTeX entries (up to `limit` entries per call) with explicit truncation reporting.
 */
export async function auditBibtexBatchLive(bibtexText, {
  fetchImpl = globalThis.fetch,
  limit = 8,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRefScan = DEFAULT_MAX_REF_SCAN,
  maxRetries = 2,
  retryDelayMs = 200,
} = {}) {
  const parsed = parseBibtex(bibtexText);
  if (!parsed.length) {
    return { ok: false, reason: "No valid BibTeX entries with a DOI or title were found." };
  }
  const effectiveLimit = Number.isInteger(limit) && limit > 0 ? limit : 8;
  const subset = parsed.slice(0, effectiveLimit);
  const truncatedCount = Math.max(0, parsed.length - subset.length);
  const truncated = truncatedCount > 0;

  const results = await Promise.all(
    subset.map(async (entry) => {
      const target = entry.doi || entry.title;
      const audited = await auditPaperLive(target, {
        fetchImpl,
        timeoutMs,
        maxRefScan,
        maxRetries,
        retryDelayMs,
      });
      if (!audited.ok) {
        return {
          citekey: entry.citekey,
          query: target,
          ok: false,
          reason: audited.reason,
        };
      }
      return {
        citekey: entry.citekey,
        ok: true,
        paper: audited.paper,
      };
    }),
  );

  const papers = results.filter((r) => r.ok).map((r) => r.paper);
  const summary = {
    totalParsed: parsed.length,
    limit: effectiveLimit,
    truncated,
    truncatedCount,
    auditedAttempted: subset.length,
    auditedCount: papers.length,
    failedCount: results.length - papers.length,
    retractedCount: papers.filter((p) => p.verdict === "RETRACTED").length,
    contaminatedCount: papers.filter((p) => p.verdict === "CONTAMINATED_2ND_HOP").length,
    cleanCount: papers.filter((p) => p.verdict === "VERIFIED_CLEAN").length,
    cautionCount: papers.filter((p) =>
      p.verdict === "CAUTION_UNVERIFIED_REFS" ||
      p.verdict === "REFERENCE_SCAN_INCOMPLETE" ||
      p.verdict === "PARTIAL_SCAN",
    ).length,
    incompleteCount: papers.filter((p) =>
      p.verdict === "REFERENCE_SCAN_INCOMPLETE" || p.verdict === "PARTIAL_SCAN",
    ).length,
  };

  return {
    ok: true,
    totalParsed: parsed.length,
    limit: effectiveLimit,
    truncated,
    truncatedCount,
    summary,
    results,
  };
}

function truncateText(val, maxLen) {
  const s = String(val ?? "");
  if (maxLen <= 0) return "";
  if (maxLen === 1) return s.length > 1 ? "…" : s;
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

const COMPACT_ACTION_TIERS = [
  { refCap: 10, maxTextLen: 200, authorCap: 6, authorLen: 80, urlLen: 220, doiLen: 160, reasonCap: 6, updateCap: 5, sourceCap: 2 },
  { refCap: 5, maxTextLen: 140, authorCap: 4, authorLen: 60, urlLen: 160, doiLen: 120, reasonCap: 4, updateCap: 3, sourceCap: 2 },
  { refCap: 2, maxTextLen: 100, authorCap: 3, authorLen: 48, urlLen: 120, doiLen: 100, reasonCap: 3, updateCap: 2, sourceCap: 2 },
  { refCap: 1, maxTextLen: 80, authorCap: 2, authorLen: 40, urlLen: 96, doiLen: 80, reasonCap: 2, updateCap: 1, sourceCap: 1 },
  { refCap: 0, maxTextLen: 64, authorCap: 1, authorLen: 32, urlLen: 64, doiLen: 64, reasonCap: 1, updateCap: 0, sourceCap: 0 },
  { refCap: 0, maxTextLen: 40, authorCap: 0, authorLen: 0, urlLen: 40, doiLen: 48, reasonCap: 1, updateCap: 0, sourceCap: 0 },
];

function compactPaperForAction(paper, opts = {}) {
  if (!paper || typeof paper !== "object") return paper;
  const {
    refCap = 10,
    maxTextLen = 220,
    authorCap = 6,
    authorLen = 80,
    urlLen = 220,
    doiLen = 160,
    reasonCap = 6,
    updateCap = 5,
    sourceCap = 2,
  } = typeof opts === "number" ? { refCap: opts } : opts;

  const fullRefs = Array.isArray(paper.retractedReferences) ? paper.retractedReferences : [];
  const cappedRefs = fullRefs.slice(0, refCap).map((ref) => ({
    ...ref,
    openalexId: truncateText(ref?.openalexId, 48),
    title: truncateText(ref?.title, maxTextLen),
    doi: truncateText(ref?.doi, doiLen),
  }));
  const authors = Array.isArray(paper.authors)
    ? paper.authors.slice(0, authorCap).map((a) => truncateText(a, authorLen))
    : [];
  const reasons = Array.isArray(paper.reasons)
    ? paper.reasons.slice(0, reasonCap).map((r) => truncateText(r, maxTextLen))
    : [];
  const crossrefUpdates = Array.isArray(paper.crossrefUpdates)
    ? paper.crossrefUpdates.slice(0, updateCap).map((u) => ({
        type: truncateText(u?.type, 64),
        doi: truncateText(u?.doi, doiLen),
      }))
    : [];
  const sources = Array.isArray(paper.sources)
    ? paper.sources.slice(0, sourceCap).map((s) => truncateText(s, urlLen))
    : [];
  const openAccess = paper.openAccess && typeof paper.openAccess === "object"
    ? {
        ...paper.openAccess,
        status: truncateText(paper.openAccess.status, 48),
        url: paper.openAccess.url && urlLen > 0 ? truncateText(paper.openAccess.url, urlLen) : null,
      }
    : { isOa: false, status: "unknown", url: null };

  return {
    ...paper,
    openalexId: truncateText(paper.openalexId, 64),
    doi: truncateText(paper.doi, doiLen),
    doiUrl: truncateText(paper.doiUrl, urlLen),
    title: truncateText(paper.title, maxTextLen),
    authors,
    venue: truncateText(paper.venue, maxTextLen),
    issn: truncateText(paper.issn, 32),
    crossrefError: paper.crossrefError ? truncateText(paper.crossrefError, maxTextLen) : null,
    crossrefUpdates,
    titleMatchWarning: paper.titleMatchWarning ? truncateText(paper.titleMatchWarning, maxTextLen) : null,
    openAccess,
    referencesScanError: paper.referencesScanError ? truncateText(paper.referencesScanError, maxTextLen) : null,
    reasons,
    sources,
    retractedReferences: cappedRefs,
    totalRetractedReferences: typeof paper.totalRetractedReferences === "number" ? paper.totalRetractedReferences : fullRefs.length,
    retractedReferencesTruncated: Math.max(0, fullRefs.length - cappedRefs.length),
  };
}

function minimalPaperForAction(paper) {
  if (!paper || typeof paper !== "object") return paper;
  const fullRefs = Array.isArray(paper.retractedReferences) ? paper.retractedReferences : [];
  return {
    openalexId: truncateText(paper.openalexId, 32),
    doi: truncateText(paper.doi, 48),
    title: truncateText(paper.title, 48),
    year: paper.year ?? null,
    verdict: paper.verdict,
    severity: paper.severity,
    score: paper.score,
    isRetracted: Boolean(paper.isRetracted),
    referencesTotal: Number(paper.referencesTotal || 0),
    referencesScanned: Number(paper.referencesScanned || 0),
    referencesScanComplete: Boolean(paper.referencesScanComplete),
    retractedReferences: [],
    totalRetractedReferences: typeof paper.totalRetractedReferences === "number" ? paper.totalRetractedReferences : fullRefs.length,
    retractedReferencesTruncated: fullRefs.length,
    authors: [],
    reasons: [],
    sources: [],
    crossrefUpdates: [],
    openAccess: {
      isOa: Boolean(paper.openAccess?.isOa),
      status: truncateText(paper.openAccess?.status, 24),
      url: null,
    },
  };
}

/**
 * Bound action/bridge payloads safely below ActionRegistry.cloneData's 64 KB limit.
 */
export function compactAuditPaperForAction(auditResult, maxBytes = 56000) {
  if (!auditResult || !auditResult.ok || !auditResult.paper) return auditResult;
  if (JSON.stringify(auditResult).length <= maxBytes) return auditResult;
  for (const tier of COMPACT_ACTION_TIERS) {
    const candidate = {
      ...auditResult,
      paper: compactPaperForAction(auditResult.paper, tier),
    };
    if (JSON.stringify(candidate).length <= maxBytes) return candidate;
  }
  const minimal = {
    ...auditResult,
    paper: minimalPaperForAction(auditResult.paper),
  };
  if (JSON.stringify(minimal).length <= maxBytes) return minimal;
  return {
    ok: true,
    paper: {
      doi: truncateText(auditResult.paper.doi, 32),
      title: truncateText(auditResult.paper.title, 32),
      verdict: auditResult.paper.verdict,
      score: auditResult.paper.score,
      totalRetractedReferences: typeof auditResult.paper.totalRetractedReferences === "number"
        ? auditResult.paper.totalRetractedReferences
        : (Array.isArray(auditResult.paper.retractedReferences) ? auditResult.paper.retractedReferences.length : 0),
      payloadTruncated: true,
    },
  };
}

export function compactBibtexBatchForAction(batchResult, maxBytes = 56000) {
  if (!batchResult || !batchResult.ok || !Array.isArray(batchResult.results)) return batchResult;
  if (JSON.stringify(batchResult).length <= maxBytes) return batchResult;
  const compactItem = (item, mapper) => {
    if (!item || typeof item !== "object") return item;
    if (item.ok && item.paper) {
      return {
        ...item,
        citekey: truncateText(item.citekey, 64),
        paper: mapper(item.paper),
      };
    }
    return {
      ...item,
      citekey: truncateText(item.citekey, 64),
      query: item.query !== undefined ? truncateText(item.query, 120) : undefined,
      reason: item.reason !== undefined ? truncateText(item.reason, 200) : undefined,
    };
  };
  const buildCandidate = (mapper) => ({
    ...batchResult,
    results: batchResult.results.map((item) => compactItem(item, mapper)),
  });
  for (const tier of COMPACT_ACTION_TIERS) {
    const candidate = buildCandidate((paper) => compactPaperForAction(paper, tier));
    if (JSON.stringify(candidate).length <= maxBytes) return candidate;
  }
  const minimalCandidate = buildCandidate(minimalPaperForAction);
  if (JSON.stringify(minimalCandidate).length <= maxBytes) return minimalCandidate;
  let trimmed = [...minimalCandidate.results];
  while (trimmed.length > 0) {
    const candidate = {
      ...minimalCandidate,
      payloadTruncated: true,
      truncated: true,
      truncatedCount: Math.max(Number(minimalCandidate.truncatedCount || 0), minimalCandidate.results.length - trimmed.length),
      results: trimmed,
    };
    if (JSON.stringify(candidate).length <= maxBytes) return candidate;
    trimmed = trimmed.slice(0, -1);
  }
  return {
    ok: true,
    totalParsed: batchResult.totalParsed,
    limit: batchResult.limit,
    truncated: true,
    payloadTruncated: true,
    truncatedCount: batchResult.results.length,
    summary: batchResult.summary,
    results: [],
  };
}
