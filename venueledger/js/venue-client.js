// Deterministic journal and scholarly venue transparency engine for VenueLedger.
// Queries OpenAlex Sources API (with Crossref /journals/{issn} fallback) directly in the browser
// and shares exact grading & normalization logic with <venueledger-badge>.
import { computeCanonicalSha256 } from "./verifier.js";
import { normalizeIssn, gradeVenueTransparency } from "../venueledger-badge.js";

const OPENALEX_BASE = "https://api.openalex.org";
const CROSSREF_BASE = "https://api.crossref.org";
const MAILTO = "venueledger@worldwideagenticweb.org";
const DEFAULT_TIMEOUT_MS = 10000;

export { normalizeIssn, gradeVenueTransparency };

export const SAMPLE_VENUES = [
  { label: "PLOS ONE (DOAJ Open Access)", query: "1932-6203" },
  { label: "The Lancet (Subscription)", query: "0099-5355" },
  { label: "Nature (Hybrid)", query: "0028-0836" },
  { label: "Nature Communications (DOAJ OA)", query: "2041-1723" },
];

export function safeHttpUrl(rawUrl) {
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

export function createTimeoutSignal(timeoutMs = DEFAULT_TIMEOUT_MS) {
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
 * Compute canonical sorted-key SHA-256 hex digest using Web Crypto API.
 */
export async function computeSha256Hex(payload) {
  return computeCanonicalSha256(payload);
}

/**
 * Map a raw OpenAlex Source object to VenueLedger's graded venue model.
 */
export function mapOpenAlexSource(src, fallbackIssn = "") {
  const s = src || {};
  const openalexId = String(s.id || "").split("/").pop() || "";
  const issn =
    normalizeIssn(s.issn_l || "") ||
    (Array.isArray(s.issn) ? s.issn.map(normalizeIssn).find(Boolean) : "") ||
    fallbackIssn ||
    "";
  const isOa = typeof s.is_oa === "boolean" ? s.is_oa : null;
  const isInDoaj = typeof s.is_in_doaj === "boolean" ? s.is_in_doaj : null;
  const apcUsd =
    typeof s.apc_usd === "number" && Number.isFinite(s.apc_usd) && s.apc_usd >= 0
      ? s.apc_usd
      : null;
  const rawCitedness = s.summary_stats?.["2yr_mean_citedness"];
  const twoYearMeanCitedness =
    typeof rawCitedness === "number" && Number.isFinite(rawCitedness)
      ? Number(rawCitedness.toFixed(2))
      : null;
  const rawHIndex = s.summary_stats?.h_index;
  const hIndex =
    typeof rawHIndex === "number" && Number.isFinite(rawHIndex) && rawHIndex >= 0
      ? rawHIndex
      : 0;
  const worksCount =
    typeof s.works_count === "number" && Number.isFinite(s.works_count) && s.works_count >= 0
      ? s.works_count
      : 0;
  const citedByCount =
    typeof s.cited_by_count === "number" && Number.isFinite(s.cited_by_count) && s.cited_by_count >= 0
      ? s.cited_by_count
      : 0;

  const base = {
    openalexId,
    name: s.display_name || (issn ? `ISSN ${issn}` : "Unknown venue"),
    issn,
    type: s.type || "journal",
    publisher: s.host_organization_name || "Independent / unlisted publisher",
    country: s.country_code || "",
    homepageUrl: safeHttpUrl(s.homepage_url) || "",
    isOa,
    isInDoaj,
    apcUsd,
    worksCount,
    citedByCount,
    twoYearMeanCitedness,
    hIndex,
    source: "openalex",
    sourceFallback: null,
    sourceApiUrl: openalexId ? `${OPENALEX_BASE}/sources/${encodeURIComponent(openalexId)}` : null,
    sourceUrl: openalexId
      ? `https://openalex.org/sources/${encodeURIComponent(openalexId)}`
      : issn
        ? `https://portal.issn.org/resource/ISSN/${encodeURIComponent(issn)}`
        : "",
    checkedAt: new Date().toISOString(),
  };

  return {
    ...base,
    ...gradeVenueTransparency(base),
  };
}

function formatFetchError(err, label) {
  if (err?.name === "TimeoutError" || err?.name === "AbortError") {
    return `${label} request timed out`;
  }
  return `${label} network error: ${err?.message || "request failed"}`;
}

/**
 * Look up a journal/venue by ISSN or title via OpenAlex Sources API (with Crossref fallback).
 */
export async function lookupVenueLive(
  query,
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, mailto = MAILTO } = {},
) {
  const raw = typeof query === "string" ? query.trim() : "";
  if (!raw) {
    return { ok: false, reason: "Provide an ISSN (for example 1932-6203) or a journal name." };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, reason: "Network fetch is unavailable in this environment." };
  }

  const doFetch = (url) => {
    const signal = createTimeoutSignal(timeoutMs);
    return signal ? fetchImpl(url, { signal }) : fetchImpl(url);
  };

  const select =
    "id,display_name,issn_l,issn,is_oa,is_in_doaj,apc_usd,works_count,cited_by_count,summary_stats,host_organization_name,homepage_url,type,country_code";
  const issn = normalizeIssn(raw);

  if (issn) {
    const oaUrl = `${OPENALEX_BASE}/sources/issn:${encodeURIComponent(issn)}?select=${select}&mailto=${encodeURIComponent(mailto)}`;
    let openAlexStatus = null;
    let openAlexFailure = "";

    try {
      const res = await doFetch(oaUrl);
      if (res && res.ok) {
        const src = await res.json();
        if (src && typeof src === "object") {
          const venue = mapOpenAlexSource(src, issn);

          // Best-effort Crossref enrichment when OpenAlex lacks a publisher name (never fails or overwrites OA/DOAJ/APC)
          if (!src?.host_organization_name) {
            try {
              const crUrl = `${CROSSREF_BASE}/journals/${encodeURIComponent(issn)}?mailto=${encodeURIComponent(mailto)}`;
              const crRes = await doFetch(crUrl);
              if (crRes && crRes.ok) {
                const crData = await crRes.json();
                const msg = crData?.message;
                if (msg?.publisher) {
                  venue.publisher = String(msg.publisher).trim();
                }
                if (typeof msg?.counts?.["total-dois"] === "number" && Number.isFinite(msg.counts["total-dois"]) && msg.counts["total-dois"] >= 0) {
                  venue.crossrefTotalDois = msg.counts["total-dois"];
                }
              }
            } catch {
              // Optional enrichment is strictly best-effort.
            }
          }

          return {
            ok: true,
            matchType: "issn",
            venue,
            candidates: [venue],
          };
        }
        openAlexStatus = res.status;
        openAlexFailure = "OpenAlex Sources returned an empty payload";
      } else {
        openAlexStatus = res ? res.status : null;
        openAlexFailure =
          openAlexStatus === 404
            ? `ISSN "${issn}" was not found in OpenAlex Sources`
            : `OpenAlex Sources returned HTTP ${openAlexStatus ?? "error"}`;
      }
    } catch (err) {
      openAlexFailure = formatFetchError(err, "OpenAlex Sources");
    }

    // Fallback to Crossref /journals/{issn} for partial metadata
    const crUrl = `${CROSSREF_BASE}/journals/${encodeURIComponent(issn)}?mailto=${encodeURIComponent(mailto)}`;
    let crossrefFailure = "";
    try {
      const crRes = await doFetch(crUrl);
      if (crRes && crRes.ok) {
        const crData = await crRes.json();
        const msg = crData?.message;
        if (msg && msg.title) {
          const base = {
            openalexId: null,
            name: String(msg.title).replace(/\s+/g, " ").trim(),
            issn,
            type: "journal",
            publisher: msg.publisher || "Unknown publisher",
            country: "",
            homepageUrl: "",
            isOa: null,
            isInDoaj: null,
            apcUsd: null,
            worksCount: toNonNegCount(msg.counts?.["total-dois"]),
            citedByCount: null,
            twoYearMeanCitedness: null,
            hIndex: 0,
            source: "crossref",
            sourceFallback: "crossref",
            sourceApiUrl: crUrl,
            sourceUrl: `https://portal.issn.org/resource/ISSN/${encodeURIComponent(issn)}`,
            checkedAt: new Date().toISOString(),
          };
          const venue = {
            ...base,
            ...gradeVenueTransparency(base),
          };
          return {
            ok: true,
            matchType: "issn",
            venue,
            candidates: [venue],
          };
        }
        crossrefFailure = "Crossref returned incomplete journal metadata";
      } else {
        crossrefFailure =
          crRes?.status === 404
            ? "not found in Crossref"
            : `Crossref returned HTTP ${crRes?.status ?? "error"}`;
      }
    } catch (err) {
      crossrefFailure = formatFetchError(err, "Crossref");
    }

    return {
      ok: false,
      reason:
        openAlexStatus === 404
          ? `ISSN "${issn}" was not found in OpenAlex Sources or Crossref.`
          : `${openAlexFailure}; ${crossrefFailure}.`,
    };
  }

  // Name search path (per-page=5 for multi-candidate disambiguation)
  const searchUrl = `${OPENALEX_BASE}/sources?search=${encodeURIComponent(raw)}&per-page=5&select=${select}&mailto=${encodeURIComponent(mailto)}`;
  try {
    const res = await doFetch(searchUrl);
    if (!res || !res.ok) {
      return {
        ok: false,
        reason: `OpenAlex Sources search returned HTTP ${res?.status ?? "error"}.`,
      };
    }
    const payload = await res.json();
    const results = Array.isArray(payload?.results) ? payload.results : [];
    if (results.length === 0) {
      return { ok: false, reason: `No scholarly venue matched "${raw}" in OpenAlex.` };
    }
    const candidates = results.map((item) => mapOpenAlexSource(item, ""));
    const exactIdx = candidates.findIndex(
      (c) => c.name.trim().toLowerCase() === raw.toLowerCase(),
    );
    if (exactIdx > 0) {
      const [exact] = candidates.splice(exactIdx, 1);
      candidates.unshift(exact);
    }
    return {
      ok: true,
      matchType: "search",
      venue: candidates[0],
      candidates,
    };
  } catch (err) {
    return {
      ok: false,
      reason: formatFetchError(err, "OpenAlex Sources search"),
    };
  }
}
