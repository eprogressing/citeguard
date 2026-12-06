import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  CiteGuardBadge,
  cleanDoi,
  explainVerdict,
  lookupDoi,
  clearCiteGuardCache,
} from "../citeguard-badge.js";
import {
  VenueLedgerBadge,
  normalizeIssn,
  gradeVenueTransparency,
  fetchVenueMetadata,
  clearVenueCache,
} from "../venueledger-badge.js";

class StubNode {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.style = {};
    this._textContent = "";
    this.className = "";
    this.href = "";
    this.target = "";
    this.rel = "";
    this.title = "";
  }
  get textContent() {
    return this._textContent;
  }
  set textContent(val) {
    this._textContent = String(val ?? "");
    this.children = [];
  }
  replaceChildren(...nodes) {
    this.children = [...nodes];
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  appendChild(node) {
    this.children.push(node);
    return node;
  }
  findAll(predicate, acc = []) {
    if (predicate(this)) acc.push(this);
    for (const c of this.children) {
      if (c instanceof StubNode) c.findAll(predicate, acc);
    }
    return acc;
  }
  collectText() {
    let out = this.textContent || "";
    for (const c of this.children) {
      out += c instanceof StubNode ? c.collectText() : String(c);
    }
    return out;
  }
}

function withDomStubs(fn) {
  const prevDoc = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;
  globalThis.document = {
    createElement: (tag) => new StubNode(tag),
  };
  if (typeof globalThis.CustomEvent !== "function") {
    globalThis.CustomEvent = class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init.bubbles);
        this.composed = Boolean(init.composed);
        this.detail = init.detail;
      }
    };
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.document = prevDoc;
      globalThis.CustomEvent = prevCustomEvent;
    });
}

function attachBadgeStub(el, attrs = {}) {
  el._attrs = { ...attrs };
  el.isConnected = true;
  el.shadowRoot = new StubNode("shadow-root");
  el._events = [];
  el.getAttribute = (k) => (Object.hasOwn(el._attrs, k) ? el._attrs[k] : null);
  el.setAttribute = (k, v) => {
    const oldVal = el.getAttribute(k);
    el._attrs[k] = String(v);
    el.attributeChangedCallback(k, oldVal, String(v));
  };
  el.dispatchEvent = (ev) => {
    el._events.push(ev);
    return true;
  };
  return el;
}

describe("Node-safe module evaluation", () => {
  it("imports both badges in bare Node without HTMLElement or customElements", () => {
    assert.equal(typeof CiteGuardBadge, "function");
    assert.equal(typeof VenueLedgerBadge, "function");
    assert.equal(typeof cleanDoi, "function");
    assert.equal(typeof normalizeIssn, "function");
  });
});

describe("F1: cleanDoi & <citeguard-badge>", () => {
  beforeEach(() => clearCiteGuardCache());
  afterEach(() => clearCiteGuardCache());

  it("strips prefixes in any order, whitespace, and trailing punctuation while preserving balanced parens and casing", () => {
    assert.equal(
      cleanDoi("10.1016/S0140-6736(97)11096-0"),
      "10.1016/S0140-6736(97)11096-0",
    );
    assert.equal(
      cleanDoi("  doi: https://dx.doi.org/10.1016/S0140-6736(97)11096-0.; "),
      "10.1016/S0140-6736(97)11096-0",
    );
    assert.equal(
      cleanDoi("https://doi.org/doi:10.1038/nature14539,"),
      "10.1038/nature14539",
    );
    assert.equal(
      cleanDoi("10.1016/S0140-6736(97)11096-0)."),
      "10.1016/S0140-6736(97)11096-0",
    );
    assert.equal(cleanDoi("(10.1038/nature14539)"), "10.1038/nature14539");
    assert.equal(cleanDoi("(10.1038/nature14539)."), "10.1038/nature14539");
    assert.equal(
      cleanDoi("(10.1016/S0140-6736(97)11096-0)"),
      "10.1016/S0140-6736(97)11096-0",
    );
    assert.equal(
      cleanDoi("(doi: https://doi.org/10.1038/nature14539).;"),
      "10.1038/nature14539",
    );
    assert.equal(cleanDoi("10.1038/nature14539)."), "10.1038/nature14539");
    assert.equal(cleanDoi(null), "");
    assert.equal(cleanDoi("   "), "");
  });

  it("queries OpenAlex with mailto= & AbortSignal, performs 2nd-hop check, and handles 2nd-hop failure honestly", async () => {
    const seenUrls = [];
    const seenSignals = [];
    const mockFetch = async (url, init) => {
      seenUrls.push(url);
      seenSignals.push(init?.signal);
      if (url.includes("/works/https://doi.org/")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: "https://openalex.org/W1",
            title: "Clean Paper",
            publication_year: 2024,
            is_retracted: false,
            cited_by_count: 12,
            open_access: { is_oa: true, oa_url: "https://example.org/paper.pdf" },
            referenced_works: ["https://openalex.org/W100", "https://openalex.org/W101"],
          }),
        };
      }
      // Simulate 2nd-hop failure
      return { ok: false, status: 500 };
    };

    const res = await lookupDoi("10.1038/nature14539", {
      fetchImpl: mockFetch,
      mailto: "custom@lab.org",
      timeoutMs: 5000,
    });
    assert.equal(res.status, "CAUTION");
    assert.equal(res.retractedRefCount, null);
    assert.equal(res.riskScore, 25);
    assert.match(seenUrls[0], /mailto=custom%40lab\.org/);
    assert.ok(seenSignals[0] instanceof AbortSignal);
    assert.match(explainVerdict(res), /2nd-hop scan.*failed/i);
  });

  it("falls back to Crossref /works/{doi} on OpenAlex 404/error and handles retracted & non-retracted honestly", async () => {
    const mockFetchRetracted = async (url) => {
      if (url.includes("api.openalex.org")) {
        return { ok: false, status: 404 };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          message: {
            title: ["Retracted via Crossref"],
            issued: { "date-parts": [[2020]] },
            "is-referenced-by-count": 44,
            relation: { "is-retracted-by": [{ id: "10.1000/retract" }] },
          },
        }),
      };
    };

    const ret = await lookupDoi("10.1000/retract-test", { fetchImpl: mockFetchRetracted });
    assert.equal(ret.source, "crossref");
    assert.equal(ret.status, "RETRACTED");
    assert.equal(ret.riskScore, 100);
    assert.equal(ret.citedByCount, 44);
    assert.equal(ret.retractedRefCount, null);

    const mockFetchCleanCr = async (url) => {
      if (url.includes("api.openalex.org")) {
        throw new Error("Network down");
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          message: {
            title: ["Crossref Only Paper"],
            issued: { "date-parts": [[2021]] },
            "is-referenced-by-count": 7,
          },
        }),
      };
    };

    const caution = await lookupDoi("10.1000/cr-only", { fetchImpl: mockFetchCleanCr });
    assert.equal(caution.source, "crossref");
    assert.equal(caution.status, "CAUTION");
    assert.equal(caution.retractedRefCount, null);
    assert.equal(caution.riskScore, 25);
    assert.match(explainVerdict(caution), /Crossref/i);

    // Crossref update-to retraction
    const mockFetchUpdateTo = async (url) => {
      if (url.includes("api.openalex.org")) return { ok: false, status: 503 };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          message: {
            title: ["Updated Retraction"],
            "update-to": [{ type: "retraction", label: "Retraction" }],
          },
        }),
      };
    };
    const crUpdateRet = await lookupDoi("10.1000/cr-update", { fetchImpl: mockFetchUpdateTo });
    assert.equal(crUpdateRet.status, "RETRACTED");
    assert.equal(crUpdateRet.riskScore, 100);
  });

  it("detects OpenAlex RETRACTED, CONTAMINATED 2nd-hop, and surfaces timeout errors cleanly", async () => {
    const retractedRes = await lookupDoi("10.1000/oa-ret", {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          title: "Retracted Work",
          publication_year: 2018,
          is_retracted: true,
          open_access: { is_oa: false },
          referenced_works: [],
        }),
      }),
    });
    assert.equal(retractedRes.status, "RETRACTED");
    assert.equal(retractedRes.riskScore, 100);

    const contaminatedRes = await lookupDoi("10.1000/oa-contam", {
      fetchImpl: async (url) => {
        if (url.includes("/works/https://doi.org/")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: "Cites Retracted",
              publication_year: 2022,
              is_retracted: false,
              open_access: { is_oa: false },
              referenced_works: ["https://openalex.org/W999"],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ meta: { count: 2 }, results: [{ id: "W999" }, { id: "W998" }] }),
        };
      },
    });
    assert.equal(contaminatedRes.status, "CONTAMINATED");
    assert.equal(contaminatedRes.retractedRefCount, 2);
    assert.equal(contaminatedRes.riskScore, 80);

    // Non-numeric / null meta.count falls back safely to results.length via Number.isFinite guard
    const malformedCountRes = await lookupDoi("10.1000/oa-bad-count", {
      fetchImpl: async (url) => {
        if (url.includes("/works/https://doi.org/")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: "Cites Retracted Bad Count",
              publication_year: 2022,
              is_retracted: false,
              open_access: { is_oa: false },
              referenced_works: ["https://openalex.org/W999"],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ meta: { count: "not-a-number" }, results: [{ id: "W999" }] }),
        };
      },
    });
    assert.equal(malformedCountRes.status, "CONTAMINATED");
    assert.equal(malformedCountRes.retractedRefCount, 1);

    const nullCountRes = await lookupDoi("10.1000/oa-null-count", {
      fetchImpl: async (url) => {
        if (url.includes("/works/https://doi.org/")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: "Cites Retracted Null Count",
              publication_year: 2022,
              is_retracted: false,
              open_access: { is_oa: false },
              referenced_works: ["https://openalex.org/W999"],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ meta: { count: null }, results: [{ id: "W999" }] }),
        };
      },
    });
    assert.equal(nullCountRes.status, "CONTAMINATED");
    assert.equal(nullCountRes.retractedRefCount, 1);

    await assert.rejects(
      () =>
        lookupDoi("10.1000/timeout", {
          fetchImpl: async (_url, init) => {
            assert.ok(init?.signal instanceof AbortSignal);
            const err = new Error("The operation timed out.");
            err.name = "TimeoutError";
            throw err;
          },
        }),
      /timed out/i,
    );
  });

  it("deduplicates concurrent requests and caches by fetchImpl", async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          title: "Cached Paper",
          publication_year: 2023,
          is_retracted: false,
          cited_by_count: 3,
          open_access: { is_oa: false, oa_url: null },
          referenced_works: [],
        }),
      };
    };

    const [a, b] = await Promise.all([
      lookupDoi("10.1000/CacheTest", { fetchImpl: mockFetch }),
      lookupDoi("10.1000/cachetest", { fetchImpl: mockFetch }),
    ]);
    assert.equal(calls, 1);
    assert.equal(a.title, "Cached Paper");
    assert.equal(b.title, "Cached Paper");

    const c = await lookupDoi("10.1000/cachetest", { fetchImpl: mockFetch });
    assert.equal(calls, 1);
    assert.equal(c.status, "CLEAN");
  });

  it("renders light/dark themes, blocks unsafe javascript: oaUrl, avoids re-fetch on mode/theme change, and emits citeguard-verified", async () => {
    await withDomStubs(async () => {
      let fetchCalls = 0;
      const badge = attachBadgeStub(new CiteGuardBadge(), {
        doi: "10.1038/nature14539",
        mode: "detailed",
        theme: "dark",
      });
      badge.setFetch(async () => {
        fetchCalls++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            title: "Deep Learning",
            publication_year: 2015,
            is_retracted: false,
            cited_by_count: 50000,
            open_access: { is_oa: true, oa_url: "javascript:alert(1)" },
            referenced_works: [],
          }),
        };
      });

      await badge.refresh();
      assert.equal(fetchCalls, 1);

      const links = badge.shadowRoot.findAll((n) => n.tag === "a");
      assert.equal(links.length, 0); // javascript: URL blocked!
      const styleText = badge.shadowRoot.findAll((n) => n.tag === "style")[0].textContent;
      assert.match(styleText, /#022c22/); // dark theme CLEAN_OA bg

      // Changing theme/mode must NOT re-fetch
      badge.setAttribute("theme", "light");
      badge.setAttribute("mode", "compact");
      assert.equal(fetchCalls, 1);

      assert.equal(badge._events.length, 1);
      const ev = badge._events[0];
      assert.equal(ev.type, "citeguard-verified");
      assert.equal(ev.bubbles, true);
      assert.equal(ev.composed, true);
      assert.deepEqual(ev.detail, {
        doi: "10.1038/nature14539",
        status: "CLEAN_OA",
        riskScore: 0,
        retractedRefCount: 0,
        title: "Deep Learning",
      });
    });
  });
});

describe("F2: normalizeIssn, gradeVenueTransparency & <venueledger-badge>", () => {
  beforeEach(() => clearVenueCache());
  afterEach(() => clearVenueCache());

  it("normalizes ISSNs accurately and rejects malformed inputs", () => {
    assert.equal(normalizeIssn("1932-6203"), "1932-6203");
    assert.equal(normalizeIssn("issn:19326203"), "1932-6203");
    assert.equal(normalizeIssn("eISSN: 1932-6203"), "1932-6203");
    assert.equal(normalizeIssn("e-issn 19326203"), "1932-6203");
    assert.equal(normalizeIssn("https://portal.issn.org/resource/issn/0028-083x"), "0028-083X");
    assert.equal(normalizeIssn("https://portal.issn.org/resource/issn/1932-6203/"), "1932-6203");
    assert.equal(normalizeIssn("urn:issn:1234567x"), "1234-567X");
    assert.equal(normalizeIssn("urn:issn: 0028-083x"), "0028-083X");
    assert.equal(normalizeIssn("invalid"), "");
    assert.equal(normalizeIssn(null), "");
  });

  it("grades $0 Diamond OA (A+) distinctly from null unreported APC (A-) and caps !isOa (C)", () => {
    const diamond = gradeVenueTransparency({
      isOa: true,
      isInDoaj: true,
      apcUsd: 0,
    });
    assert.equal(diamond.grade, "A+");
    assert.equal(diamond.category, "DIAMOND_OA");
    assert.equal(diamond.apcStatus, "NO_APC_VERIFIED");

    const unreported = gradeVenueTransparency({
      isOa: true,
      isInDoaj: true,
      apcUsd: null,
    });
    assert.equal(unreported.grade, "A-");
    assert.equal(unreported.category, "DOAJ_OA_APC_UNREPORTED");
    assert.equal(unreported.apcStatus, "UNREPORTED");
    assert.equal(unreported.explanation.includes("$0"), false);
    assert.equal(/no APC/i.test(unreported.explanation), false);

    const paidDoaj = gradeVenueTransparency({
      isOa: true,
      isInDoaj: true,
      apcUsd: 2382,
    });
    assert.equal(paidDoaj.grade, "A");
    assert.equal(paidDoaj.category, "VERIFIED_DOAJ_OA");

    const subscription = gradeVenueTransparency({
      isOa: false,
      isInDoaj: false,
      apcUsd: 4500,
      worksCount: 50000,
      twoYearMeanCitedness: 15.0,
    });
    assert.equal(subscription.grade, "C");
    assert.equal(subscription.category, "SUBSCRIPTION_OR_HYBRID");

    // Negative or non-finite apcUsd normalizes to null (UNREPORTED -> A- for DOAJ OA)
    const negativeApcDoaj = gradeVenueTransparency({
      isOa: true,
      isInDoaj: true,
      apcUsd: -100,
    });
    assert.equal(negativeApcDoaj.grade, "A-");
    assert.equal(negativeApcDoaj.category, "DOAJ_OA_APC_UNREPORTED");
    assert.equal(negativeApcDoaj.apcStatus, "UNREPORTED");

    // Both null and undefined isOa yield U / UNKNOWN_OA_STATUS
    const undefinedOa = gradeVenueTransparency({});
    assert.equal(undefinedOa.grade, "U");
    assert.equal(undefinedOa.category, "UNKNOWN_OA_STATUS");

    const nullOa = gradeVenueTransparency({ isOa: null });
    assert.equal(nullOa.grade, "U");
    assert.equal(nullOa.category, "UNKNOWN_OA_STATUS");
  });

  it("normalizes negative OpenAlex apc_usd to null in fetchVenueMetadata", async () => {
    const negFetchRes = await fetchVenueMetadata("2049-9648", {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          id: "https://openalex.org/S999",
          display_name: "Negative APC Venue",
          issn_l: "2049-9648",
          is_oa: true,
          is_in_doaj: true,
          apc_usd: -50,
          works_count: 100,
        }),
      }),
    });
    assert.equal(negFetchRes.ok, true);
    assert.equal(negFetchRes.data.apcUsd, null);
    assert.equal(negFetchRes.data.grade, "A-");
  });

  it("fetches OpenAlex with mailto & AbortSignal, deduplicates, and falls back honestly to Crossref", async () => {
    let oaCalls = 0;
    const mockOpenAlex = async (url, init) => {
      oaCalls++;
      assert.match(url, /\/sources\/issn:1932-6203/);
      assert.match(url, /mailto=venueledger%40worldwideagenticweb\.org/);
      assert.ok(init?.signal instanceof AbortSignal);
      await new Promise((r) => setTimeout(r, 10));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "https://openalex.org/S202381698",
          display_name: "PLOS ONE",
          issn_l: "1932-6203",
          is_oa: true,
          is_in_doaj: true,
          apc_usd: 2382,
          works_count: 300000,
          summary_stats: { "2yr_mean_citedness": 3.4, h_index: 400 },
        }),
      };
    };

    const [r1, r2] = await Promise.all([
      fetchVenueMetadata("1932-6203", { fetchImpl: mockOpenAlex }),
      fetchVenueMetadata("issn:19326203", { fetchImpl: mockOpenAlex }),
    ]);
    assert.equal(oaCalls, 1);
    assert.equal(r1.ok, true);
    assert.equal(r2.data.grade, "A");

    // Crossref partial fallback
    const mockFallback = async (url) => {
      if (url.includes("api.openalex.org")) {
        return { ok: false, status: 404 };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          message: {
            title: "Crossref Fallback Journal",
            publisher: "Academic Press",
            counts: { "total-dois": 1200 },
          },
        }),
      };
    };
    const cr = await fetchVenueMetadata("2041-1723", { fetchImpl: mockFallback });
    assert.equal(cr.ok, true);
    assert.equal(cr.data.grade, "U");
    assert.equal(cr.data.category, "CROSSREF_PARTIAL_METADATA");
    assert.equal(cr.data.isOa, null);
    assert.equal(cr.data.isInDoaj, null);
    assert.equal(cr.data.apcUsd, null);
  });

  it("renders <venueledger-badge> in compact/detailed & dark/light and emits venueledger-verified", async () => {
    await withDomStubs(async () => {
      let fetchCalls = 0;
      const badge = attachBadgeStub(new VenueLedgerBadge(), {
        issn: "2049-9647",
        mode: "detailed",
        theme: "dark",
      });
      badge.setFetch(async () => {
        fetchCalls++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: "https://openalex.org/S1",
            display_name: "Diamond Journal",
            issn_l: "2049-9647",
            is_oa: true,
            is_in_doaj: true,
            apc_usd: 0,
            works_count: 500,
            homepage_url: "javascript:bad()",
            summary_stats: { "2yr_mean_citedness": 2.5 },
          }),
        };
      });

      await badge.refresh();
      assert.equal(fetchCalls, 1);
      const renderedText = badge.shadowRoot.collectText();
      assert.match(renderedText, /Grade A\+/);
      assert.match(renderedText, /\$0 APC \(Verified\)/);

      // Unsafe homepage_url must be filtered out; only OpenAlex Source link remains
      const links = badge.shadowRoot.findAll((n) => n.tag === "a");
      assert.equal(links.length, 1);
      assert.match(links[0].href, /^https:\/\/openalex\.org\/sources\//);

      badge.setAttribute("theme", "light");
      assert.equal(fetchCalls, 1);

      assert.equal(badge._events.length, 1);
      const ev = badge._events[0];
      assert.equal(ev.type, "venueledger-verified");
      assert.equal(ev.bubbles, true);
      assert.equal(ev.composed, true);
      assert.deepEqual(ev.detail, {
        issn: "2049-9647",
        name: "Diamond Journal",
        grade: "A+",
        category: "DIAMOND_OA",
        isOa: true,
        isInDoaj: true,
        apcUsd: 0,
      });

      // Invalid ISSN emits error venueledger-verified event without throwing
      const badBadge = attachBadgeStub(new VenueLedgerBadge(), { issn: "bad-issn" });
      await badBadge.refresh();
      assert.equal(badBadge._events.length, 1);
      assert.equal(badBadge._events[0].detail.grade, null);
      assert.match(badBadge._events[0].detail.error, /Invalid ISSN/i);
    });
  });

  it("preserves null is_oa / is_in_doaj as Grade U and normalizes non-numeric counts to 0 across both badges", async () => {
    const venuePartial = await fetchVenueMetadata("1111-2222", {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          id: "https://openalex.org/S12345",
          display_name: "Partial OpenAlex Source",
          issn_l: "1111-2222",
          is_oa: null,
          is_in_doaj: null,
          apc_usd: null,
          works_count: "not-a-number",
          cited_by_count: "bad",
        }),
      }),
    });
    assert.equal(venuePartial.ok, true);
    assert.equal(venuePartial.data.isOa, null);
    assert.equal(venuePartial.data.isInDoaj, null);
    assert.equal(venuePartial.data.grade, "U");
    assert.equal(venuePartial.data.category, "UNKNOWN_OA_STATUS");
    assert.equal(venuePartial.data.worksCount, 0);
    assert.equal(venuePartial.data.citedByCount, 0);

    const crVenue = await fetchVenueMetadata("3333-4444", {
      fetchImpl: async (url) => {
        if (String(url).includes("api.openalex.org")) return { ok: false, status: 404 };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            message: {
              title: "Crossref Bad Count Journal",
              counts: { "total-dois": "not-a-number" },
            },
          }),
        };
      },
    });
    assert.equal(crVenue.ok, true);
    assert.equal(crVenue.data.worksCount, 0);

    const citePartial = await lookupDoi("10.1000/bad-cited-count", {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          title: "Bad Count Paper",
          publication_year: 2024,
          is_retracted: false,
          cited_by_count: "bad",
          open_access: { is_oa: false },
          referenced_works: [],
        }),
      }),
    });
    assert.equal(citePartial.citedByCount, 0);
  });

  it("scans >45 references in 45-ID chunks in lookupDoi and surfaces CAUTION when >450 references exist", async () => {
    const refs95 = Array.from({ length: 94 }, (_, i) => `https://openalex.org/W900${i + 1}`);
    refs95.splice(79, 0, "https://openalex.org/W2117847125");
    const chunkCalls = [];
    const res95 = await lookupDoi("10.9999/badge-95-contam", {
      fetchImpl: async (url) => {
        if (String(url).includes("/works/https://doi.org/")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: "95 Ref Contaminated Paper",
              publication_year: 2023,
              is_retracted: false,
              open_access: { is_oa: true },
              referenced_works: refs95,
            }),
          };
        }
        chunkCalls.push(String(url));
        const hasTarget = String(url).includes("W2117847125");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            meta: { count: hasTarget ? 1 : 0 },
            results: hasTarget ? [{ id: "https://openalex.org/W2117847125" }] : [],
          }),
        };
      },
    });
    assert.equal(chunkCalls.length, 3);
    assert.equal(res95.status, "CONTAMINATED");
    assert.equal(res95.retractedRefCount, 1);
    assert.equal(res95.scannedRefs, 95);

    const refs500 = Array.from({ length: 500 }, (_, i) => `https://openalex.org/W700${i + 1}`);
    const res500 = await lookupDoi("10.9999/badge-500-clean", {
      fetchImpl: async (url) => {
        if (String(url).includes("/works/https://doi.org/")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              title: "500 Ref Paper",
              publication_year: 2024,
              is_retracted: false,
              open_access: { is_oa: true },
              referenced_works: refs500,
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ meta: { count: 0 }, results: [] }),
        };
      },
    });
    assert.equal(res500.status, "CAUTION");
    assert.notEqual(res500.status, "CLEAN_OA");
    assert.equal(res500.scannedRefs, 450);
    assert.equal(res500.refsTruncated, true);
  });
});
