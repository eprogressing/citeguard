/**
 * <venueledger-badge> — Drop-in zero-dependency Web Component for journal OA & APC transparency.
 *
 * Usage (HTML):
 *   <script type="module" src="https://venueledger.pages.dev/venueledger-badge.js"></script>
 *   <venueledger-badge issn="1932-6203"></venueledger-badge>
 *   <venueledger-badge issn="1932-6203" mode="detailed" theme="dark"></venueledger-badge>
 *
 * Runs 100% client-side against public OpenAlex data (with Crossref partial fallback)
 * using zero API keys and zero backend tracking.
 */

const OPENALEX_BASE = "https://api.openalex.org";
const CROSSREF_BASE = "https://api.crossref.org";
const DEFAULT_MAILTO = "venueledger@worldwideagenticweb.org";
const DEFAULT_TIMEOUT_MS = 10000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const OPENALEX_SELECT =
  "id,display_name,issn_l,issn,is_oa,is_in_doaj,apc_usd,works_count,cited_by_count,summary_stats,host_organization_name,homepage_url,type,country_code";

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
 * Clear in-memory cached venue lookup results for a specific fetch implementation or all caches.
 */
export function clearVenueCache(fetchImpl) {
  if (typeof fetchImpl === "function") {
    cachesByFetch.delete(fetchImpl);
  } else {
    cachesByFetch = new WeakMap();
  }
}

/**
 * Normalize an ISSN string, URN, or portal URL to canonical "NNNN-NNNX" form, or "" if invalid.
 */
export function normalizeIssn(raw) {
  if (typeof raw !== "string") return "";
  let cleaned = raw.trim();
  if (!cleaned) return "";
  cleaned = cleaned
    .replace(
      /^(?:https?:\/\/portal\.issn\.org\/resource\/issn\/|urn:issn:|e-?issn[:\s]*|issn[:\s]*)/i,
      "",
    )
    .trim();
  cleaned = cleaned.replace(/[\s.,;/]+$/, "");
  cleaned = cleaned.replace(/[\u2010-\u2015]/g, "-").replace(/\s*-\s*/g, "-").toUpperCase();
  const match = cleaned.match(/^(\d{4})-?(\d{3}[\dX])$/);
  return match ? `${match[1]}-${match[2]}` : "";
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

function toNonNegCount(val) {
  if (val === null || val === undefined || val === "") return 0;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Deterministic 6-tier OA & APC transparency rubric.
 * Explicitly separates verified $0 Diamond OA (apcUsd === 0) from unreported APC (apcUsd === null),
 * and caps subscription/hybrid venues (!isOa) below verified Open Access tiers.
 */
export function gradeVenueTransparency(venue) {
  const v = venue || {};
  const isOa = v.isOa;
  const isInDoaj = v.isInDoaj;
  const apcUsd =
    typeof v.apcUsd === "number" && Number.isFinite(v.apcUsd) && v.apcUsd >= 0
      ? v.apcUsd
      : null;
  const worksCount = toNonNegCount(v.worksCount);
  const twoYearMeanCitedness =
    typeof v.twoYearMeanCitedness === "number" && Number.isFinite(v.twoYearMeanCitedness)
      ? v.twoYearMeanCitedness
      : null;

  const signals = [];
  let grade = "U";
  let category = "UNKNOWN_OA_STATUS";
  let apcStatus = "UNKNOWN";
  let apcLabel = "APC unknown";
  let explanation = "";

  const isCrossref = v.sourceFallback === "crossref" || v.source === "crossref";
  if (isCrossref || typeof isOa !== "boolean") {
    grade = "U";
    category = isCrossref ? "CROSSREF_PARTIAL_METADATA" : "UNKNOWN_OA_STATUS";
    apcStatus = "UNKNOWN";
    apcLabel = isCrossref ? "APC unknown (Crossref only)" : "APC unknown";
    explanation = isCrossref
      ? "Identity confirmed via Crossref only; OpenAlex OA, DOAJ, and APC metadata are unavailable."
      : "Open Access status is unknown; OpenAlex OA, DOAJ, and APC metadata are unavailable.";
    signals.push(explanation);
  } else if (isOa && isInDoaj && apcUsd === 0) {
    grade = "A+";
    category = "DIAMOND_OA";
    apcStatus = "NO_APC_VERIFIED";
    apcLabel = "$0 APC (Verified)";
    explanation = "Verified Diamond OA in DOAJ with confirmed $0 APC.";
    signals.push(explanation);
  } else if (isOa && isInDoaj && apcUsd !== null && apcUsd > 0) {
    grade = "A";
    category = "VERIFIED_DOAJ_OA";
    apcStatus = "PUBLISHED";
    apcLabel = `$${apcUsd.toLocaleString("en-US")} APC`;
    explanation = `Verified DOAJ OA with published APC ($${apcUsd.toLocaleString("en-US")} USD).`;
    signals.push(explanation);
  } else if (isOa && isInDoaj && apcUsd === null) {
    grade = "A-";
    category = "DOAJ_OA_APC_UNREPORTED";
    apcStatus = "UNREPORTED";
    apcLabel = "APC unreported";
    explanation =
      "Listed in DOAJ as Open Access, but APC is unreported in OpenAlex — verify fee policy directly.";
    signals.push(explanation);
  } else if (isOa && !isInDoaj) {
    grade =
      apcUsd !== null
        ? "B"
        : twoYearMeanCitedness !== null && twoYearMeanCitedness >= 1.5 && worksCount >= 200
          ? "B-"
          : "C";
    category = "OA_NOT_IN_DOAJ";
    apcStatus =
      apcUsd === 0 ? "NO_APC_VERIFIED" : apcUsd !== null ? "PUBLISHED" : "UNREPORTED";
    apcLabel =
      apcUsd === 0
        ? "$0 APC (Verified)"
        : apcUsd !== null
          ? `$${apcUsd.toLocaleString("en-US")} APC`
          : "APC unreported";
    explanation = `Marked Open Access in OpenAlex, but NOT currently listed in DOAJ (${apcLabel}) — verify editorial board & fee policy.`;
    signals.push(explanation);
  } else {
    grade = "C";
    category = "SUBSCRIPTION_OR_HYBRID";
    apcStatus = apcUsd !== null && apcUsd > 0 ? "HYBRID_OR_PUBLISHED" : "UNREPORTED";
    apcLabel =
      apcUsd !== null && apcUsd > 0
        ? `$${apcUsd.toLocaleString("en-US")} APC (Hybrid/Option)`
        : "Subscription / Hybrid";
    explanation =
      "Subscription or hybrid venue (not full Open Access / DOAJ). Check institutional access or green OA options.";
    signals.push(explanation);
  }

  if (apcUsd !== null && apcUsd > 4000) {
    signals.push(`High reported APC ($${apcUsd.toLocaleString("en-US")} USD exceeds $4,000 threshold).`);
  }
  if (twoYearMeanCitedness !== null) {
    signals.push(`2-year mean citedness: ${twoYearMeanCitedness.toFixed(2)}.`);
  }

  return {
    grade,
    category,
    apcStatus,
    apcLabel,
    explanation,
    signals,
  };
}

/**
 * Fetch and grade venue metadata for an ISSN via OpenAlex with Crossref /journals/{issn} fallback.
 */
export async function fetchVenueMetadata(rawIssn, options = {}) {
  const issn = normalizeIssn(rawIssn);
  if (!issn) {
    return { ok: false, error: "Invalid or missing ISSN", issn: "" };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "Fetch API unavailable", issn };
  }

  const mailto = (options.mailto && String(options.mailto).trim()) || DEFAULT_MAILTO;
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const useCache = options.useCache !== false;

  const bucket = getCacheBucket(fetchImpl);
  const cacheKey = `${issn}|${mailto.toLowerCase()}`;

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

    let openAlexFailure = "";
    let openAlexStatus = null;

    try {
      const oaUrl = `${OPENALEX_BASE}/sources/issn:${encodeURIComponent(
        issn,
      )}?select=${OPENALEX_SELECT}&mailto=${encodeURIComponent(mailto)}`;
      const res = await doFetch(oaUrl);
      if (res && res.ok) {
        const src = await res.json();
        if (src && typeof src === "object") {
          const openalexId = String(src.id || "").split("/").pop() || "";
          const rawCitedness = src.summary_stats?.["2yr_mean_citedness"];
          const twoYearMeanCitedness =
            typeof rawCitedness === "number" && Number.isFinite(rawCitedness) ? rawCitedness : null;
          const rawHIndex = src.summary_stats?.h_index;
          const hIndex =
            typeof rawHIndex === "number" && Number.isFinite(rawHIndex) && rawHIndex >= 0
              ? rawHIndex
              : 0;

          const baseVenue = {
            openalexId,
            name: src.display_name || `ISSN ${issn}`,
            issn: normalizeIssn(src.issn_l || "") || issn,
            publisher: src.host_organization_name || "Unknown publisher",
            homepageUrl: safeHttpUrl(src.homepage_url || null),
            isOa: typeof src.is_oa === "boolean" ? src.is_oa : null,
            isInDoaj: typeof src.is_in_doaj === "boolean" ? src.is_in_doaj : null,
            apcUsd:
              typeof src.apc_usd === "number" && Number.isFinite(src.apc_usd) && src.apc_usd >= 0
                ? src.apc_usd
                : null,
            twoYearMeanCitedness,
            hIndex,
            worksCount: toNonNegCount(src.works_count),
            citedByCount: toNonNegCount(src.cited_by_count),
            countryCode: src.country_code || null,
            type: src.type || "journal",
            source: "openalex",
            sourceFallback: null,
            sourceUrl: openalexId
              ? `https://openalex.org/sources/${encodeURIComponent(openalexId)}`
              : `https://portal.issn.org/resource/ISSN/${encodeURIComponent(issn)}`,
          };
          const grading = gradeVenueTransparency(baseVenue);
          const result = { ok: true, data: { ...baseVenue, ...grading } };

          if (useCache) {
            if (bucket.results.size >= MAX_CACHE_ENTRIES) {
              const oldestKey = bucket.results.keys().next().value;
              if (oldestKey !== undefined) bucket.results.delete(oldestKey);
            }
            bucket.results.set(cacheKey, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
          }
          return result;
        }
        openAlexStatus = res.status;
        openAlexFailure = "empty OpenAlex payload";
      } else {
        openAlexStatus = res ? res.status : null;
        openAlexFailure = `HTTP ${openAlexStatus || "error"}`;
      }
    } catch (err) {
      openAlexFailure = err?.message || "network error";
    }

    // Fallback to Crossref /journals/{issn} for partial identity metadata
    let crossrefFailure = "";
    try {
      const crUrl = `${CROSSREF_BASE}/journals/${encodeURIComponent(
        issn,
      )}?mailto=${encodeURIComponent(mailto)}`;
      const crRes = await doFetch(crUrl);
      if (crRes && crRes.ok) {
        const crData = await crRes.json();
        const msg = crData?.message;
        if (msg && msg.title) {
          const baseVenue = {
            openalexId: null,
            name: String(msg.title).replace(/\s+/g, " ").trim(),
            issn,
            publisher: msg.publisher || "Unknown publisher",
            homepageUrl: null,
            isOa: null,
            isInDoaj: null,
            apcUsd: null,
            twoYearMeanCitedness: null,
            hIndex: 0,
            worksCount: toNonNegCount(msg.counts?.["total-dois"]),
            citedByCount: null,
            countryCode: null,
            type: "journal",
            source: "crossref",
            sourceFallback: "crossref",
            sourceUrl: `https://portal.issn.org/resource/ISSN/${encodeURIComponent(issn)}`,
          };
          const grading = gradeVenueTransparency(baseVenue);
          const result = { ok: true, data: { ...baseVenue, ...grading } };

          if (useCache) {
            if (bucket.results.size >= MAX_CACHE_ENTRIES) {
              const oldestKey = bucket.results.keys().next().value;
              if (oldestKey !== undefined) bucket.results.delete(oldestKey);
            }
            bucket.results.set(cacheKey, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
          }
          return result;
        }
        crossrefFailure = "missing journal title";
      } else {
        crossrefFailure = `HTTP ${crRes ? crRes.status : "error"}`;
      }
    } catch (err) {
      crossrefFailure = err?.message || "network error";
    }

    return {
      ok: false,
      issn,
      error:
        openAlexStatus === 404
          ? `ISSN ${issn} not found in OpenAlex or Crossref`
          : `Registry lookup failed (OpenAlex: ${openAlexFailure}; Crossref: ${crossrefFailure})`,
    };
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
    "A+": { bg: "#ecfdf5", border: "#047857", fg: "#065f46", dot: "#047857", title: "#0f172a", meta: "#334155" },
    A: { bg: "#eff6ff", border: "#1e3a8a", fg: "#1e3a8a", dot: "#0284c7", title: "#0f172a", meta: "#334155" },
    "A-": { bg: "#fffbeb", border: "#0284c7", fg: "#1e3a8a", dot: "#d97706", title: "#0f172a", meta: "#334155" },
    B: { bg: "#fffbeb", border: "#b45309", fg: "#92400e", dot: "#d97706", title: "#0f172a", meta: "#334155" },
    "B-": { bg: "#fffbeb", border: "#d97706", fg: "#92400e", dot: "#d97706", title: "#0f172a", meta: "#334155" },
    C: { bg: "#f1f5f9", border: "#64748b", fg: "#334155", dot: "#64748b", title: "#0f172a", meta: "#475569" },
    U: { bg: "#f8fafc", border: "#94a3b8", fg: "#334155", dot: "#64748b", title: "#0f172a", meta: "#475569" },
    NEUTRAL: { bg: "#f8fafc", border: "#cbd5e1", fg: "#334155", dot: "#64748b", title: "#0f172a", meta: "#475569" },
  },
  dark: {
    "A+": { bg: "#022c22", border: "#34d399", fg: "#a7f3d0", dot: "#34d399", title: "#f8fafc", meta: "#cbd5e1" },
    A: { bg: "#172554", border: "#60a5fa", fg: "#bfdbfe", dot: "#38bdf8", title: "#f8fafc", meta: "#cbd5e1" },
    "A-": { bg: "#1e293b", border: "#fbbf24", fg: "#bae6fd", dot: "#fbbf24", title: "#f8fafc", meta: "#cbd5e1" },
    B: { bg: "#451a03", border: "#fbbf24", fg: "#fde68a", dot: "#fbbf24", title: "#f8fafc", meta: "#cbd5e1" },
    "B-": { bg: "#451a03", border: "#f59e0b", fg: "#fde68a", dot: "#f59e0b", title: "#f8fafc", meta: "#cbd5e1" },
    C: { bg: "#1e293b", border: "#94a3b8", fg: "#cbd5e1", dot: "#94a3b8", title: "#f8fafc", meta: "#cbd5e1" },
    U: { bg: "#0f172a", border: "#64748b", fg: "#cbd5e1", dot: "#94a3b8", title: "#f8fafc", meta: "#cbd5e1" },
    NEUTRAL: { bg: "#1e293b", border: "#475569", fg: "#e2e8f0", dot: "#94a3b8", title: "#f8fafc", meta: "#cbd5e1" },
  },
};

function compactSummaryLabel(data) {
  switch (data.category) {
    case "DIAMOND_OA":
      return "Diamond OA ($0)";
    case "VERIFIED_DOAJ_OA":
      return `DOAJ OA ($${data.apcUsd.toLocaleString("en-US")})`;
    case "DOAJ_OA_APC_UNREPORTED":
      return "DOAJ OA (APC unreported)";
    case "OA_NOT_IN_DOAJ":
      return "OA (Not in DOAJ)";
    case "SUBSCRIPTION_OR_HYBRID":
      return "Subscription/Hybrid";
    case "CROSSREF_PARTIAL_METADATA":
      return "Crossref Partial";
    default:
      return data.apcLabel || "Unknown";
  }
}

function detailedCategoryLabel(data) {
  switch (data.category) {
    case "DIAMOND_OA":
      return "Diamond OA ($0 Verified)";
    case "VERIFIED_DOAJ_OA":
      return "Verified DOAJ OA";
    case "DOAJ_OA_APC_UNREPORTED":
      return "DOAJ OA · APC Unreported";
    case "OA_NOT_IN_DOAJ":
      return "OA · Not in DOAJ";
    case "SUBSCRIPTION_OR_HYBRID":
      return "Subscription / Hybrid";
    case "CROSSREF_PARTIAL_METADATA":
      return "Crossref Partial Metadata";
    default:
      return "Unknown Status";
  }
}

class VenueLedgerBadge extends BaseHTMLElement {
  static observedAttributes = ["issn", "mode", "theme", "mailto", "timeout"];

  static clearCache = clearVenueCache;

  constructor() {
    super();
    if (typeof this.attachShadow === "function") {
      this.attachShadow({ mode: "open" });
    }
    this._state = { loading: false, error: null, data: null };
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
        new CustomEvent("venueledger-verified", {
          bubbles: true,
          composed: true,
          detail,
        }),
      );
    }
  }

  async refresh() {
    const seq = ++this._requestSeq;
    const rawIssn = typeof this.getAttribute === "function" ? this.getAttribute("issn") : "";
    const issn = normalizeIssn(rawIssn);

    if (!issn) {
      const error = rawIssn ? "Invalid ISSN format" : "Missing issn attribute";
      this._state = { loading: false, error, data: null };
      this.render();
      this._emitVerified({
        issn: "",
        name: null,
        grade: null,
        category: null,
        isOa: null,
        isInDoaj: null,
        apcUsd: null,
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

    const result = await fetchVenueMetadata(issn, {
      mailto,
      timeoutMs,
      fetchImpl: this._fetchImpl || globalThis.fetch,
    });

    if (seq !== this._requestSeq) return;

    if (result.ok) {
      const data = result.data;
      this._state = { loading: false, error: null, data };
      this.render();
      this._emitVerified({
        issn: data.issn,
        name: data.name,
        grade: data.grade,
        category: data.category,
        isOa: data.isOa,
        isInDoaj: data.isInDoaj,
        apcUsd: data.apcUsd,
      });
    } else {
      this._state = { loading: false, error: result.error, data: null };
      this.render();
      this._emitVerified({
        issn,
        name: null,
        grade: null,
        category: null,
        isOa: null,
        isInDoaj: null,
        apcUsd: null,
        error: result.error,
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
    const colors = data ? palette[data.grade] || palette.NEUTRAL : palette.NEUTRAL;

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
      .links { margin-top: 6px; display: flex; gap: 10px; font-size: 12px; }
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
      span.textContent = "VenueLedger: checking ISSN…";
      this.shadowRoot.appendChild(span);
      return;
    }

    if (error || !data) {
      const span = document.createElement("span");
      span.className = "pill";
      span.textContent = `VenueLedger: ${error || "Unavailable"}`;
      this.shadowRoot.appendChild(span);
      return;
    }

    const safeSourceUrl =
      safeHttpUrl(data.sourceUrl) ||
      `https://portal.issn.org/resource/ISSN/${encodeURIComponent(data.issn)}`;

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
      lbl.textContent = `VenueLedger · Grade ${data.grade} · ${detailedCategoryLabel(data)}`;
      headerLeft.append(dot, lbl);

      const srcPill = document.createElement("span");
      srcPill.className = "source-pill";
      srcPill.textContent = data.source === "crossref" ? "Crossref Partial" : "OpenAlex";
      header.append(headerLeft, srcPill);

      const title = document.createElement("div");
      title.className = "title";
      title.textContent = `${data.name} (ISSN ${data.issn})`;

      const meta = document.createElement("div");
      meta.className = "meta";
      const oaLabel = data.isOa === null ? "Unknown" : data.isOa ? "Yes" : "No";
      const doajLabel = data.isInDoaj === null ? "Unknown" : data.isInDoaj ? "Yes" : "No";
      const citedStr =
        data.twoYearMeanCitedness !== null
          ? ` · Citedness: ${data.twoYearMeanCitedness.toFixed(2)}`
          : "";
      meta.textContent = `OA: ${oaLabel} · DOAJ: ${doajLabel} · APC: ${data.apcLabel}${citedStr}`;

      const explain = document.createElement("div");
      explain.className = "explain";
      explain.textContent = data.explanation;

      const links = document.createElement("div");
      links.className = "links";
      const sourceLink = document.createElement("a");
      sourceLink.href = safeSourceUrl;
      sourceLink.target = "_blank";
      sourceLink.rel = "noopener noreferrer";
      sourceLink.textContent = data.source === "crossref" ? "ISSN Portal ↗" : "OpenAlex Source ↗";
      links.appendChild(sourceLink);

      const safeHome = safeHttpUrl(data.homepageUrl);
      if (safeHome) {
        const homeLink = document.createElement("a");
        homeLink.href = safeHome;
        homeLink.target = "_blank";
        homeLink.rel = "noopener noreferrer";
        homeLink.textContent = "Journal Home ↗";
        links.appendChild(homeLink);
      }

      card.append(header, title, meta, explain, links);
      this.shadowRoot.appendChild(card);
      return;
    }

    const a = document.createElement("a");
    a.className = "pill";
    a.href = safeSourceUrl;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = `${data.name} (ISSN ${data.issn}) — ${data.explanation}`;
    const dot = document.createElement("span");
    dot.className = "dot";
    const textSpan = document.createElement("span");
    textSpan.textContent = `VenueLedger · Grade ${data.grade} · ${compactSummaryLabel(data)}`;
    a.append(dot, textSpan);
    this.shadowRoot.appendChild(a);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("venueledger-badge")) {
  customElements.define("venueledger-badge", VenueLedgerBadge);
}

export { VenueLedgerBadge };
