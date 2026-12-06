/**
 * <citeguard-badge> — Drop-in zero-dependency Web Component for the Open Agentic Web.
 *
 * Usage (HTML):
 *   <script type="module" src="https://eprogressing.github.io/citeguard/citeguard-badge.js"></script>
 *   <citeguard-badge doi="10.1016/S0140-6736(97)11096-0"></citeguard-badge>
 *   <citeguard-badge doi="10.1038/nature14539" mode="detailed" theme="dark"></citeguard-badge>
 *
 * Runs 100% client-side in the visitor's browser against public OpenAlex data (with
 * Crossref fallback) using zero API keys and zero backend tracking.
 */

const OPENALEX_BASE = "https://api.openalex.org";
const CROSSREF_BASE = "https://api.crossref.org";
const DEFAULT_MAILTO = "citeguard-badge@worldwideagenticweb.org";
const DEFAULT_TIMEOUT_MS = 10000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const REF_BATCH_SIZE = 45;
const MAX_REF_SCAN = 450;

function toNonNegCount(val) {
  if (val === null || val === undefined || val === "") return 0;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const BaseHTMLElement = typeof HTMLElement !== "undefined" ? HTMLElement : class {};

let cachesByFetch = new WeakMap();

function getCacheBucket(fetchImpl) {
  let bucket = cachesByFetch.get(fetchImpl);
  if (!bucket) {
    bucket = { results: new Map(), inflight: new Map() };
    cachesByFetch.set(fetchImpl, bucket);
  }
  return bucket;
}

/**
 * Clear in-memory cached lookup results for a specific fetch implementation or all caches.
 */
export function clearCiteGuardCache(fetchImpl) {
  if (typeof fetchImpl === "function") {
    cachesByFetch.delete(fetchImpl);
  } else {
    cachesByFetch = new WeakMap();
  }
}

function hasWrappingParens(str) {
  if (!str.startsWith("(") || !str.endsWith(")")) return false;
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "(") depth++;
    else if (str[i] === ")") depth--;
    if (depth === 0 && i < str.length - 1) {
      return false;
    }
  }
  return depth === 0;
}

/**
 * Normalize a raw DOI string or resolver URL while preserving DOI casing and balanced parentheses.
 */
export function cleanDoi(raw) {
  if (raw == null) return "";
  let s = String(raw).trim();
  if (!s) return "";

  for (let pass = 0; pass < 5; pass++) {
    const before = s;

    // Strip doi: and https?://(dx.)?doi.org/ prefixes in any order.
    for (let i = 0; i < 3; i++) {
      const prev = s;
      s = s.replace(/^doi:\s*/i, "");
      s = s.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
      s = s.trim();
      if (s === prev) break;
    }

    // Strip trailing sentence punctuation.
    s = s.replace(/[\s.;,!?]+$/, "");

    // Unwrap matching outer parentheses (e.g. prose citations "(10.1038/nature14539)"
    // or "(10.1016/S0140-6736(97)11096-0)") before re-running prefix/trailing cleanup.
    if (hasWrappingParens(s)) {
      s = s.slice(1, -1).trim();
    }

    // Strip unbalanced trailing ")" (e.g. "10.1038/nature14539).")
    // while preserving valid balanced parentheses like "10.1016/S0140-6736(97)11096-0".
    while (s.endsWith(")")) {
      let openCount = 0;
      let closeCount = 0;
      for (const ch of s) {
        if (ch === "(") openCount++;
        else if (ch === ")") closeCount++;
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

function safeHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function buildDoiHref(doi) {
  const encodedPath = doi
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `https://doi.org/${encodedPath}`;
}

function createTimeoutSignal(timeoutMs) {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function" &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
  ) {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function normalizeCrossrefUpdates(entries) {
  if (!entries) return [];
  return Array.isArray(entries) ? entries : [entries];
}

function isCrossrefRetracted(msg) {
  if (!msg || typeof msg !== "object") return false;
  const updates = [
    ...normalizeCrossrefUpdates(msg["update-to"]),
    ...normalizeCrossrefUpdates(msg["updated-by"]),
  ];
  for (const item of updates) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || "");
    const label = String(item.label || "");
    if (/retract/i.test(type) || /retract/i.test(label)) {
      return true;
    }
  }
  const retractedBy = msg.relation?.["is-retracted-by"];
  if (Array.isArray(retractedBy) && retractedBy.length > 0) {
    return true;
  }
  return false;
}

function extractCrossrefYear(msg) {
  return (
    msg?.issued?.["date-parts"]?.[0]?.[0] ||
    msg?.["published-print"]?.["date-parts"]?.[0]?.[0] ||
    msg?.["published-online"]?.["date-parts"]?.[0]?.[0] ||
    ""
  );
}

/**
 * Return an honest, source-aware human-readable explanation for a verification verdict or status.
 */
export function explainVerdict(verdictOrData) {
  if (!verdictOrData) {
    return "Citation verification data unavailable.";
  }

  if (typeof verdictOrData === "string") {
    switch (verdictOrData) {
      case "RETRACTED":
        return "This work is flagged as retracted in scholarly metadata.";
      case "CONTAMINATED":
        return "This work cites one or more retracted references in its 2nd-hop bibliography.";
      case "CAUTION":
        return "Verification is incomplete: 2nd-hop reference retraction scanning could not be completed.";
      case "CLEAN_OA":
        return "No direct retraction or 2nd-hop retracted references found; Open Access copy available.";
      case "CLEAN":
        return "No direct retraction or 2nd-hop retracted references found in scanned OpenAlex references.";
      default:
        return "Citation integrity status unknown.";
    }
  }

  const {
    status,
    source = "openalex",
    retractedRefCount = null,
    scannedRefs = 0,
    totalRefs = scannedRefs,
    refsTruncated = false,
    refScanFailed = false,
  } = verdictOrData;

  switch (status) {
    case "RETRACTED":
      return source === "crossref"
        ? "Crossref update/relation metadata flags this work as retracted."
        : "OpenAlex flags this work directly as retracted.";
    case "CONTAMINATED":
      return `Found ${retractedRefCount} retracted reference(s) among ${scannedRefs} scanned OpenAlex references.`;
    case "CAUTION":
      if (source === "crossref") {
        return "Crossref found no retraction notice, but 2nd-hop reference scanning is unavailable via Crossref.";
      }
      if (refScanFailed) {
        return `OpenAlex found no direct retraction, but the 2nd-hop scan of ${scannedRefs} references failed; status unverified.`;
      }
      if (refsTruncated) {
        return `OpenAlex found no direct retraction across ${scannedRefs} of ${totalRefs} scanned references (partial scan beyond ${MAX_REF_SCAN}-reference cap).`;
      }
      return "2nd-hop reference verification could not be completed.";
    case "CLEAN_OA":
      return scannedRefs > 0
        ? `No direct retraction and 0 retracted among ${scannedRefs} scanned references; Open Access copy linked.`
        : "No direct retraction found (0 indexed references in OpenAlex); Open Access copy linked.";
    case "CLEAN":
      return scannedRefs > 0
        ? `No direct retraction and 0 retracted among ${scannedRefs} scanned references.`
        : "No direct retraction found (0 indexed references in OpenAlex).";
    default:
      return "Citation integrity status unavailable.";
  }
}

/**
 * Look up a DOI via OpenAlex (primary + 2nd-hop reference scan) with honest Crossref fallback.
 */
export async function lookupDoi(rawDoi, options = {}) {
  const doi = cleanDoi(rawDoi);
  if (!doi) {
    throw new Error("Invalid or missing DOI");
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch API unavailable");
  }

  const mailto = (options.mailto && String(options.mailto).trim()) || DEFAULT_MAILTO;
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const useCache = options.useCache !== false;

  const bucket = getCacheBucket(fetchImpl);
  const cacheKey = `${doi.toLowerCase()}|${mailto.toLowerCase()}`;

  if (useCache) {
    const cached = bucket.results.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
    if (cached) {
      bucket.results.delete(cacheKey);
    }
    if (bucket.inflight.has(cacheKey)) {
      return bucket.inflight.get(cacheKey);
    }
  }

  const promise = (async () => {
    const doFetch = (url) => {
      const signal = createTimeoutSignal(timeoutMs);
      return signal ? fetchImpl(url, { signal }) : fetchImpl(url);
    };

    let openAlexError = null;
    try {
      const fields =
        "id,doi,title,publication_year,is_retracted,cited_by_count,open_access,referenced_works";
      const workUrl = `${OPENALEX_BASE}/works/https://doi.org/${encodeURIComponent(
        doi,
      )}?select=${fields}&mailto=${encodeURIComponent(mailto)}`;
      const workRes = await doFetch(workUrl);

      if (workRes && workRes.ok) {
        const work = await workRes.json();
        if (!work || typeof work !== "object") {
          throw new Error("OpenAlex returned an empty work payload");
        }
        const allRefIds = Array.from(
          new Set(
            (work.referenced_works || [])
              .map((u) => String(u).split("/").pop())
              .filter((id) => /^W\d+$/.test(id)),
          ),
        );
        const totalRefs = allRefIds.length;
        const refIds = allRefIds.slice(0, MAX_REF_SCAN);
        const refsTruncated = totalRefs > refIds.length;

        let retractedRefCount = 0;
        let scannedRefs = 0;
        let refScanFailed = false;

        if (!work.is_retracted && refIds.length > 0) {
          for (let i = 0; i < refIds.length; i += REF_BATCH_SIZE) {
            const chunk = refIds.slice(i, i + REF_BATCH_SIZE);
            try {
              const refFilter = `openalex:${chunk.join("|")},is_retracted:true`;
              const refUrl = `${OPENALEX_BASE}/works?filter=${encodeURIComponent(
                refFilter,
              )}&select=id&per-page=${REF_BATCH_SIZE}&mailto=${encodeURIComponent(mailto)}`;
              const refRes = await doFetch(refUrl);
              if (refRes && refRes.ok) {
                const refData = await refRes.json();
                scannedRefs += chunk.length;
                const rawCount = refData?.meta?.count;
                const parsedCount =
                  rawCount !== null && rawCount !== undefined && rawCount !== ""
                    ? Number(rawCount)
                    : Number.NaN;
                retractedRefCount +=
                  Number.isFinite(parsedCount) && parsedCount >= 0
                    ? parsedCount
                    : (refData?.results || []).length;
              } else {
                refScanFailed = true;
              }
            } catch {
              refScanFailed = true;
            }
          }
          if (refScanFailed && retractedRefCount === 0) {
            retractedRefCount = null;
          }
        }

        let status = "CLEAN";
        let label = "Verified Clean";
        let riskScore = 0;

        if (work.is_retracted) {
          status = "RETRACTED";
          label = "RETRACTED";
          riskScore = 100;
        } else if (retractedRefCount !== null && retractedRefCount > 0) {
          status = "CONTAMINATED";
          label = `2nd-Hop Risk (${retractedRefCount})`;
          riskScore = Math.min(95, 60 + retractedRefCount * 10);
        } else if (refScanFailed || refsTruncated) {
          status = "CAUTION";
          label = refsTruncated && !refScanFailed
            ? `Partial 2nd-Hop (${scannedRefs}/${totalRefs})`
            : "2nd-Hop Scan Incomplete";
          riskScore = 25;
        } else if (work.open_access?.is_oa) {
          status = "CLEAN_OA";
          label = "Verified · Open Access";
          riskScore = 0;
        }

        const data = {
          doi,
          title: work.title || doi,
          year: work.publication_year || "",
          citedByCount: toNonNegCount(work.cited_by_count),
          status,
          label,
          riskScore,
          source: "openalex",
          oaUrl: safeHttpUrl(work.open_access?.oa_url || null),
          retractedRefCount,
          retractedRefs: retractedRefCount,
          scannedRefs,
          totalRefs,
          refsTruncated,
          refScanFailed,
        };
        data.explanation = explainVerdict(data);

        if (useCache) {
          if (bucket.results.size >= MAX_CACHE_ENTRIES) {
            const oldestKey = bucket.results.keys().next().value;
            if (oldestKey !== undefined) bucket.results.delete(oldestKey);
          }
          bucket.results.set(cacheKey, { data, expiresAt: Date.now() + CACHE_TTL_MS });
        }
        return data;
      }

      openAlexError = `OpenAlex HTTP ${workRes ? workRes.status : "error"}`;
    } catch (err) {
      openAlexError = err?.message || "OpenAlex lookup failed";
    }

    // Fallback to Crossref /works/{doi}
    let crossrefError = null;
    try {
      const crUrl = `${CROSSREF_BASE}/works/${encodeURIComponent(
        doi,
      )}?mailto=${encodeURIComponent(mailto)}`;
      const crRes = await doFetch(crUrl);
      if (crRes && crRes.ok) {
        const crJson = await crRes.json();
        const msg = crJson?.message || {};
        const rawTitle = Array.isArray(msg.title) ? msg.title[0] : msg.title;
        const title = String(rawTitle || doi).replace(/\s+/g, " ").trim() || doi;
        const retracted = isCrossrefRetracted(msg);

        const status = retracted ? "RETRACTED" : "CAUTION";
        const label = retracted ? "RETRACTED · Crossref" : "Crossref Only · No 2nd-Hop";
        const riskScore = retracted ? 100 : 25;

        const data = {
          doi,
          title,
          year: extractCrossrefYear(msg),
          citedByCount: toNonNegCount(msg["is-referenced-by-count"]),
          status,
          label,
          riskScore,
          source: "crossref",
          oaUrl: null,
          retractedRefCount: null,
          retractedRefs: null,
          scannedRefs: 0,
          refScanFailed: true,
        };
        data.explanation = explainVerdict(data);

        if (useCache) {
          if (bucket.results.size >= MAX_CACHE_ENTRIES) {
            const oldestKey = bucket.results.keys().next().value;
            if (oldestKey !== undefined) bucket.results.delete(oldestKey);
          }
          bucket.results.set(cacheKey, { data, expiresAt: Date.now() + CACHE_TTL_MS });
        }
        return data;
      }

      crossrefError = `Crossref HTTP ${crRes ? crRes.status : "error"}`;
    } catch (err) {
      crossrefError = err?.message || "Crossref lookup failed";
    }

    throw new Error(`${openAlexError}; ${crossrefError}`);
  })();

  if (useCache) {
    bucket.inflight.set(cacheKey, promise);
  }
  try {
    return await promise;
  } finally {
    if (useCache) {
      bucket.inflight.delete(cacheKey);
    }
  }
}

const THEMES = {
  light: {
    RETRACTED: { bg: "#fef2f2", border: "#dc2626", fg: "#991b1b", dot: "#dc2626", title: "#0f172a", meta: "#475569" },
    CONTAMINATED: { bg: "#fffbeb", border: "#d97706", fg: "#92400e", dot: "#d97706", title: "#0f172a", meta: "#475569" },
    CAUTION: { bg: "#fffbeb", border: "#eab308", fg: "#854d0e", dot: "#eab308", title: "#0f172a", meta: "#475569" },
    CLEAN_OA: { bg: "#ecfdf5", border: "#059669", fg: "#065f46", dot: "#059669", title: "#0f172a", meta: "#475569" },
    CLEAN: { bg: "#f0fdf4", border: "#16a34a", fg: "#166534", dot: "#16a34a", title: "#0f172a", meta: "#475569" },
    NEUTRAL: { bg: "#f8fafc", border: "#cbd5e1", fg: "#334155", dot: "#64748b", title: "#0f172a", meta: "#475569" },
  },
  dark: {
    RETRACTED: { bg: "#450a0a", border: "#f87171", fg: "#fecaca", dot: "#f87171", title: "#f8fafc", meta: "#cbd5e1" },
    CONTAMINATED: { bg: "#451a03", border: "#fbbf24", fg: "#fde68a", dot: "#fbbf24", title: "#f8fafc", meta: "#cbd5e1" },
    CAUTION: { bg: "#422006", border: "#facc15", fg: "#fef08a", dot: "#facc15", title: "#f8fafc", meta: "#cbd5e1" },
    CLEAN_OA: { bg: "#022c22", border: "#34d399", fg: "#a7f3d0", dot: "#34d399", title: "#f8fafc", meta: "#cbd5e1" },
    CLEAN: { bg: "#052e16", border: "#4ade80", fg: "#bbf7d0", dot: "#4ade80", title: "#f8fafc", meta: "#cbd5e1" },
    NEUTRAL: { bg: "#1e293b", border: "#475569", fg: "#e2e8f0", dot: "#94a3b8", title: "#f8fafc", meta: "#cbd5e1" },
  },
};

class CiteGuardBadge extends BaseHTMLElement {
  static observedAttributes = ["doi", "mode", "theme", "mailto", "timeout"];

  static clearCache = clearCiteGuardCache;

  constructor() {
    super();
    if (typeof this.attachShadow === "function") {
      this.attachShadow({ mode: "open" });
    }
    this._state = { loading: true, error: null, data: null };
    this._fetchImpl = null;
    this._requestSeq = 0;
  }

  setFetch(fn) {
    this._fetchImpl = typeof fn === "function" ? fn : null;
  }

  connectedCallback() {
    this.refresh();
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue === newValue || !this.isConnected) return;
    if (name === "mode" || name === "theme") {
      this.render();
      return;
    }
    this.refresh();
  }

  _emitVerified(detail) {
    if (typeof this.dispatchEvent === "function" && typeof CustomEvent === "function") {
      this.dispatchEvent(
        new CustomEvent("citeguard-verified", {
          bubbles: true,
          composed: true,
          detail,
        }),
      );
    }
  }

  async refresh() {
    const seq = ++this._requestSeq;
    const rawDoi = typeof this.getAttribute === "function" ? this.getAttribute("doi") : "";
    const doi = cleanDoi(rawDoi);

    if (!doi) {
      const error = rawDoi ? "Invalid DOI format" : "Missing doi attribute";
      this._state = { loading: false, error, data: null };
      this.render();
      this._emitVerified({
        doi: "",
        status: "ERROR",
        riskScore: null,
        retractedRefCount: null,
        title: "",
        error,
      });
      return;
    }

    this._state = { loading: true, error: null, data: null };
    this.render();

    const mailto =
      (typeof this.getAttribute === "function" ? this.getAttribute("mailto") : null) || DEFAULT_MAILTO;
    const timeoutRaw =
      typeof this.getAttribute === "function" ? this.getAttribute("timeout") : null;
    const timeoutParsed = timeoutRaw ? Number(timeoutRaw) : DEFAULT_TIMEOUT_MS;
    const timeoutMs =
      Number.isFinite(timeoutParsed) && timeoutParsed > 0 ? timeoutParsed : DEFAULT_TIMEOUT_MS;

    try {
      const data = await lookupDoi(doi, {
        fetchImpl: this._fetchImpl || globalThis.fetch,
        mailto,
        timeoutMs,
      });
      if (seq !== this._requestSeq) return;
      this._state = { loading: false, error: null, data };
      this.render();
      this._emitVerified({
        doi: data.doi,
        status: data.status,
        riskScore: data.riskScore,
        retractedRefCount: data.retractedRefCount,
        title: data.title,
      });
    } catch (err) {
      if (seq !== this._requestSeq) return;
      const error = err?.message || "Lookup failed";
      this._state = { loading: false, error, data: null };
      this.render();
      this._emitVerified({
        doi,
        status: "ERROR",
        riskScore: null,
        retractedRefCount: null,
        title: doi,
        error,
      });
    }
  }

  render() {
    if (!this.shadowRoot || typeof document === "undefined") return;

    const mode =
      (typeof this.getAttribute === "function" ? this.getAttribute("mode") : null) === "detailed"
        ? "detailed"
        : "compact";
    const themeName =
      (typeof this.getAttribute === "function" ? this.getAttribute("theme") : null) === "dark"
        ? "dark"
        : "light";
    const palette = THEMES[themeName] || THEMES.light;
    const { loading, error, data } = this._state;
    const colors = data ? palette[data.status] || palette.NEUTRAL : palette.NEUTRAL;

    const style = `
      :host { display: inline-block; font-family: system-ui, -apple-system, sans-serif; }
      .pill {
        display: inline-flex; align-items: center; gap: 6px;
        padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600;
        background: ${colors.bg}; color: ${colors.fg}; border: 1px solid ${colors.border};
        text-decoration: none; line-height: 1.3;
      }
      .dot { width: 7px; height: 7px; border-radius: 50%; background: ${colors.dot}; flex-shrink: 0; }
      .card {
        display: block; padding: 10px 12px; border-radius: 10px; max-width: 460px;
        background: ${colors.bg}; color: ${colors.fg}; border: 1px solid ${colors.border};
        font-size: 12.5px; line-height: 1.45;
      }
      .header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .header-left { display: flex; align-items: center; gap: 6px; }
      .source-pill {
        font-size: 10.5px; font-weight: 600; padding: 1px 6px; border-radius: 999px;
        border: 1px solid ${colors.border}; opacity: 0.9;
      }
      .title { font-weight: 700; margin-top: 4px; color: ${colors.title}; }
      .meta { margin-top: 4px; color: ${colors.meta}; font-size: 12px; }
      .explain { margin-top: 4px; font-size: 11.5px; opacity: 0.92; }
      a { color: inherit; }
    `;

    this.shadowRoot.textContent = "";
    if (typeof this.shadowRoot.replaceChildren === "function") {
      this.shadowRoot.replaceChildren();
    }
    const styleEl = document.createElement("style");
    styleEl.textContent = style;
    this.shadowRoot.appendChild(styleEl);

    if (loading) {
      const span = document.createElement("span");
      span.className = "pill";
      span.textContent = "CiteGuard: checking DOI…";
      this.shadowRoot.appendChild(span);
      return;
    }

    if (error || !data) {
      const span = document.createElement("span");
      span.className = "pill";
      span.textContent = `CiteGuard: ${error || "Unavailable"}`;
      this.shadowRoot.appendChild(span);
      return;
    }

    if (mode === "detailed") {
      const card = document.createElement("div");
      card.className = "card";

      const header = document.createElement("div");
      header.className = "header";
      const headerLeft = document.createElement("div");
      headerLeft.className = "header-left";
      const dot = document.createElement("span");
      dot.className = "dot";
      const lbl = document.createElement("strong");
      lbl.textContent = `CiteGuard · ${data.label}`;
      headerLeft.append(dot, lbl);

      const srcPill = document.createElement("span");
      srcPill.className = "source-pill";
      srcPill.textContent = data.source === "crossref" ? "Crossref" : "OpenAlex";
      header.append(headerLeft, srcPill);

      const title = document.createElement("div");
      title.className = "title";
      title.textContent = `${data.title}${data.year ? ` (${data.year})` : ""}`;

      const sub = document.createElement("div");
      sub.className = "meta";
      const refSummary =
        data.retractedRefCount === null
          ? "Refs scanned: not available"
          : `Refs scanned: ${data.scannedRefs}`;
      const metaText = document.createElement("span");
      metaText.textContent = `DOI: ${data.doi} · Citations: ${data.citedByCount} · ${refSummary}`;
      sub.append(metaText);

      const safeOa = safeHttpUrl(data.oaUrl);
      if (safeOa) {
        const sep = document.createElement("span");
        sep.textContent = " · ";
        const link = document.createElement("a");
        link.href = safeOa;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "Open Access PDF ↗";
        sub.append(sep, link);
      }

      const explain = document.createElement("div");
      explain.className = "explain";
      explain.textContent = data.explanation || explainVerdict(data);

      card.append(header, title, sub, explain);
      this.shadowRoot.appendChild(card);
      return;
    }

    const a = document.createElement("a");
    a.className = "pill";
    a.href = buildDoiHref(data.doi);
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = `${data.title} (${data.doi})`;
    const dot = document.createElement("span");
    dot.className = "dot";
    const textSpan = document.createElement("span");
    textSpan.textContent = `CiteGuard · ${data.label}`;
    a.append(dot, textSpan);
    this.shadowRoot.appendChild(a);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("citeguard-badge")) {
  customElements.define("citeguard-badge", CiteGuardBadge);
}

export { CiteGuardBadge };
