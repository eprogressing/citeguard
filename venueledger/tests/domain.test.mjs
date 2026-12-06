// VenueLedger domain, grading, Crossref fallback, crypto dossier, egress guard, and bridge tests.
// Run: node --test "venueledger/tests/*.test.mjs"
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { StubDocument } from "./stub_document.mjs";
import { StubElement } from "./stub_element.mjs";
import { StubOption } from "./stub_option.mjs";

const BASE = "http://localhost:8081";

globalThis.document = StubDocument.fromHtml(
  await readFile(new URL("../index.html", import.meta.url), "utf8"),
  `${BASE}/`,
);
globalThis.Option = StubOption;

const {
  normalizeIssn,
  gradeVenueTransparency,
  lookupVenueLive,
  computeSha256Hex,
} = await import("../js/venue-client.js");
const { App } = await import("../js/venue-app.js");
const { AssistantMount } = await import("../site.js");
const { registerActions: registerBridgeActions } = await import("../bridge/bridge-actions.js");
const { verifyArtifactChain } = await import("../js/verifier.js");

test("F11 normalizeIssn handles prefixes, URLs, Unicode dashes, and rejects invalid inputs", () => {
  assert.equal(normalizeIssn("1932-6203"), "1932-6203");
  assert.equal(normalizeIssn("19326203"), "1932-6203");
  assert.equal(normalizeIssn("issn:19326203"), "1932-6203");
  assert.equal(normalizeIssn("eISSN: 2041-1723"), "2041-1723");
  assert.equal(normalizeIssn("urn:issn:0028-0836"), "0028-0836");
  assert.equal(normalizeIssn("https://portal.issn.org/resource/issn/0099-5355"), "0099-5355");
  assert.equal(normalizeIssn("1932\u20136203;"), "1932-6203");
  assert.equal(normalizeIssn("1932 - 620x"), "1932-620X");
  assert.equal(normalizeIssn("not-an-issn"), "");
  assert.equal(normalizeIssn(""), "");
});

test("F11 grading separates $0 Diamond OA (A+) from null unreported APC (A-) and caps subscription at C", () => {
  const diamond = gradeVenueTransparency({
    isOa: true,
    isInDoaj: true,
    apcUsd: 0,
    worksCount: 300,
    twoYearMeanCitedness: 1.8,
  });
  assert.equal(diamond.grade, "A+");
  assert.equal(diamond.category, "DIAMOND_OA");
  assert.equal(diamond.apcStatus, "NO_APC_VERIFIED");

  const paidDoaj = gradeVenueTransparency({
    isOa: true,
    isInDoaj: true,
    apcUsd: 2382,
    worksCount: 1000,
    twoYearMeanCitedness: 4.4,
  });
  assert.equal(paidDoaj.grade, "A");
  assert.equal(paidDoaj.category, "VERIFIED_DOAJ_OA");
  assert.equal(paidDoaj.apcStatus, "PUBLISHED");

  const unreportedDoaj = gradeVenueTransparency({
    isOa: true,
    isInDoaj: true,
    apcUsd: null,
    worksCount: 1000,
    twoYearMeanCitedness: 3.1,
  });
  assert.equal(unreportedDoaj.grade, "A-");
  assert.equal(unreportedDoaj.category, "DOAJ_OA_APC_UNREPORTED");
  assert.equal(unreportedDoaj.apcStatus, "UNREPORTED");

  const oaNotDoaj = gradeVenueTransparency({
    isOa: true,
    isInDoaj: false,
    apcUsd: null,
    worksCount: 500,
    twoYearMeanCitedness: 2.1,
  });
  assert.equal(oaNotDoaj.grade, "B-");
  assert.equal(oaNotDoaj.category, "OA_NOT_IN_DOAJ");

  const subscription = gradeVenueTransparency({
    isOa: false,
    isInDoaj: false,
    apcUsd: null,
    worksCount: 120000,
    twoYearMeanCitedness: 18.5,
  });
  assert.equal(subscription.grade, "C");
  assert.equal(subscription.category, "SUBSCRIPTION_OR_HYBRID");

  const crossrefPartial = gradeVenueTransparency({
    isOa: null,
    isInDoaj: null,
    apcUsd: null,
    source: "crossref",
    sourceFallback: "crossref",
  });
  assert.equal(crossrefPartial.grade, "U");
  assert.equal(crossrefPartial.category, "CROSSREF_PARTIAL_METADATA");
  assert.equal(crossrefPartial.apcStatus, "UNKNOWN");
});

test("F11 lookupVenueLive supports Crossref fallback, multi-candidate search, sanitization, and timeout handling", async () => {
  // 1. Crossref fallback when OpenAlex returns 404
  const crossrefRes = await lookupVenueLive("1234-5678", {
    fetchImpl: async (url) => {
      if (String(url).includes("api.openalex.org")) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (String(url).includes("api.crossref.org/journals/1234-5678")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            message: {
              title: "Journal of Open Verification",
              publisher: "Open Society Press",
              counts: { "total-dois": 420 },
            },
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });
  assert.equal(crossrefRes.ok, true);
  assert.equal(crossrefRes.venue.grade, "U");
  assert.equal(crossrefRes.venue.source, "crossref");
  assert.equal(crossrefRes.venue.sourceFallback, "crossref");
  assert.equal(crossrefRes.venue.publisher, "Open Society Press");
  assert.equal(crossrefRes.venue.worksCount, 420);

  // 2. Multi-candidate search (per-page=5) promotes exact title match and rejects unsafe URLs / negative APC
  let capturedUrl = "";
  const searchRes = await lookupVenueLive("Diamond Journal", {
    fetchImpl: async (url) => {
      capturedUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              id: "https://openalex.org/S1",
              display_name: "Diamond Journal Supplement",
              issn_l: "1111-2222",
              is_oa: true,
              is_in_doaj: true,
              apc_usd: -50,
              homepage_url: "javascript:alert(1)",
            },
            {
              id: "https://openalex.org/S2",
              display_name: "Diamond Journal",
              issn_l: "3333-4444",
              is_oa: true,
              is_in_doaj: true,
              apc_usd: 0,
              homepage_url: "https://diamond.example.org/",
            },
          ],
        }),
      };
    },
  });
  assert.ok(capturedUrl.includes("per-page=5"));
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.candidates.length, 2);
  assert.equal(searchRes.venue.name, "Diamond Journal");
  assert.equal(searchRes.venue.grade, "A+");
  assert.equal(searchRes.candidates[1].apcUsd, null);
  assert.equal(searchRes.candidates[1].homepageUrl, "");

  // 3. Timeout / AbortError handling
  const timeoutRes = await lookupVenueLive("1932-6203", {
    timeoutMs: 25,
    fetchImpl: async () => {
      const err = new Error("Aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    },
  });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.reason, /timed out/i);

  // 4. Canonical SHA-256 key-order invariance
  const h1 = await computeSha256Hex({ b: 2, a: 1 });
  const h2 = await computeSha256Hex({ a: 1, b: 2 });
  assert.equal(h1, h2);
});

test("F12 dossier sealing produces hash-chained ECDSA P-256 bundles and catches 1-byte tampering", async () => {
  App.page.clearWatchlist();
  App.page.clearLocalVault();
  App.page.setFetch(async (url) => {
    const s = String(url);
    if (s.includes("1932-6203")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "https://openalex.org/S202381698",
          display_name: "PLoS ONE",
          issn_l: "1932-6203",
          is_oa: true,
          is_in_doaj: true,
          apc_usd: 0,
          works_count: 1000,
          summary_stats: { "2yr_mean_citedness": 3.2, h_index: 100 },
          host_organization_name: "PLOS",
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });

  // Configure local vault to verify secrets never enter sealed dossiers or getState()
  const capEl = document.getElementById("grant-cap-usd");
  capEl.value = "2500";
  capEl.dispatch("input");
  const notesEl = document.getElementById("private-notes");
  notesEl.value = "Confidential NIH R01 target budget for 2027";
  notesEl.dispatch("input");

  await App.page.addVenueByQuery("1932-6203");
  const st1 = App.page.getState();
  assert.equal(st1.privacyBoundary.grantCapConfigured, true);
  assert.equal(st1.privacyBoundary.privateNotesConfigured, true);
  assert.equal(st1.privacyBoundary.sharedWithAgentsOrPeers, false);
  assert.equal("grantCapUsd" in st1, false);
  assert.equal("privateNotes" in st1, false);
  assert.equal(st1.summary.diamondCount, 1);

  const seal1 = await App.page.exportVenueDossier({
    shortlistLabel: "Diamond Targets Wave 1",
    expectedVersion: st1.version,
  });
  assert.equal(seal1.ok, true);
  assert.equal(seal1.dossier.prevSha256, null);
  assert.equal(seal1.dossier.algorithm, "ECDSA-P256-SHA256");
  assert.equal(seal1.dossier.signed, true);
  assert.equal(seal1.dossier.payload.schema, "venueledger-dossier/v2");
  assert.ok(!JSON.stringify(seal1.dossier.payload).includes("Confidential NIH"));
  assert.ok(!JSON.stringify(seal1.dossier.payload).includes("2500"));

  const seal2 = await App.page.exportVenueDossier({
    shortlistLabel: "Diamond Targets Wave 2",
    expectedVersion: App.page.getState().version,
  });
  assert.equal(seal2.ok, true);
  assert.equal(seal2.dossier.prevSha256, seal1.dossier.sha256);

  // Verify chronological chain passes
  const chain = App.page.getChronologicalChainBundles();
  const chainVerify = await verifyArtifactChain(chain);
  assert.equal(chainVerify.ok, true);
  assert.equal(chainVerify.allSigned, true);
  assert.equal(chainVerify.signatureStatus, "all_signed");

  const actionVerify = await App.page.verifyDossierJson(JSON.stringify(chain));
  assert.equal(actionVerify.ok, true);
  assert.equal(actionVerify.mode, "chain");

  // 1-byte tamper detection via simulateOneByteTamper()
  const verifyInput = document.getElementById("dossier-verify-input");
  verifyInput.value = JSON.stringify(chain, null, 2);
  const tamperRes = await App.page.simulateOneByteTamper();
  assert.equal(tamperRes.ok, false);
  assert.equal(tamperRes.brokenAtIndex, 0);
  assert.match(document.getElementById("dossier-verify-result").textContent, /FAIL/);
});

test("F13 Active Egress Guard blocks emails, API keys, and private note leaks before fetch or partner consent", async () => {
  let fetchCalled = 0;
  App.page.setFetch(async () => {
    fetchCalled += 1;
    return { ok: false, status: 500, json: async () => ({}) };
  });

  const notesEl = document.getElementById("private-notes");
  notesEl.value = "Secret unpublished grant hypothesis alpha-99";
  notesEl.dispatch("input");

  const emailBlock = await App.page.addVenueByQuery("Check journal for researcher@lab.edu");
  assert.equal(emailBlock.ok, false);
  assert.equal(emailBlock.blockedByEgressGuard, true);

  const keyBlock = await App.page.readLookupVenue("Lookup sk-proj-abcdef123456");
  assert.equal(keyBlock.ok, false);
  assert.equal(keyBlock.blockedByEgressGuard, true);

  const noteBlock = await App.page.addVenueByQuery("unpublished grant hypothesis alpha-99");
  assert.equal(noteBlock.ok, false);
  assert.equal(noteBlock.blockedByEgressGuard, true);

  assert.equal(fetchCalled, 0, "Egress guard must block before calling fetchImpl.");

  const dossierBlock = await App.page.exportVenueDossier({
    shortlistLabel: "Draft for lead@uni.edu",
    expectedVersion: App.page.getState().version,
  });
  assert.equal(dossierBlock.ok, false);
  assert.equal(dossierBlock.blockedByEgressGuard, true);

  document.provide("#ns-input", [new StubElement("textarea")]);
  const consentDecision = await AssistantMount.consent({
    kind: "network",
    peerLabel: "CiteGuard Desk",
    peerOrigin: "127.0.0.1:8080",
    requestText: "Please check paper with otk_secret_token_987654",
  });
  assert.equal(consentDecision, "decline");
  assert.ok(App.page.getState().privacyBoundary.egressChecks.blocked >= 4);
});

test("F14 bridge/bridge-actions.js executes get_ledger_state, lookup_venue, and verify_venue_dossier live", async () => {
  const registered = new Map();
  registerBridgeActions({
    register: (def) => registered.set(def.name, def),
  });

  assert.deepEqual(Array.from(registered.keys()), [
    "get_ledger_state",
    "lookup_venue",
    "verify_venue_dossier",
  ]);
  for (const def of registered.values()) {
    assert.equal(def.effect, "read");
    assert.equal(def.availability, "bridge");
    assert.deepEqual(def.callerOrigins, ["*"]);
  }

  // 1. Live get_ledger_state handler (never leaks visitor watchlist or local vault)
  const publicState = await registered.get("get_ledger_state").execute({});
  assert.equal(publicState.site, "VenueLedger");
  assert.ok(Array.isArray(publicState.sampleVenues) && publicState.sampleVenues.length >= 4);
  assert.equal("watchlist" in publicState, false);
  assert.equal("grantCapUsd" in publicState, false);
  assert.equal("privateNotes" in publicState, false);

  // 2. Live lookup_venue handler
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("1932-6203")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "https://openalex.org/S202381698",
          display_name: "PLoS ONE",
          issn_l: "1932-6203",
          is_oa: true,
          is_in_doaj: true,
          apc_usd: 2382,
          works_count: 345670,
          summary_stats: { "2yr_mean_citedness": 4.43, h_index: 661 },
          host_organization_name: "Public Library of Science",
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  try {
    const lookup = await registered.get("lookup_venue").execute({ query: "1932-6203" });
    assert.equal(lookup.ok, true);
    assert.equal(lookup.venue.grade, "A");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. Live verify_venue_dossier handler (valid, tampered, invalid JSON)
  const validBundle = App.page.dossiers[0]?.bundle;
  assert.ok(validBundle);
  const validVerify = await registered.get("verify_venue_dossier").execute({
    dossierJson: JSON.stringify(validBundle),
  });
  assert.equal(validVerify.ok, true);
  assert.equal(validVerify.sha256Match, true);

  const tampered = structuredClone(validBundle);
  tampered.payload.shortlistLabel = `${tampered.payload.shortlistLabel}!`;
  const tamperedVerify = await registered.get("verify_venue_dossier").execute({
    dossierJson: JSON.stringify(tampered),
  });
  assert.equal(tamperedVerify.ok, false);
  assert.equal(tamperedVerify.sha256Match, false);

  const badJsonVerify = await registered.get("verify_venue_dossier").execute({
    dossierJson: "{not valid json",
  });
  assert.equal(badJsonVerify.ok, false);
  assert.match(badJsonVerify.reason, /Invalid dossier JSON/);
});

test("Hardening regression: overlapping lookup busy counter, clear-epoch anti-resurrection, Crossref count sanitization, and punctuation egress parity", async () => {
  App.page.clearWatchlist();
  App.page.clearLocalVault();

  let resolveSlow;
  App.page.setFetch(async (url) => {
    const s = String(url);
    if (s.includes("api.openalex.org") && s.includes("1111-1111")) {
      return new Promise((resolve) => {
        resolveSlow = () => resolve({
          ok: true,
          status: 200,
          json: async () => ({
            id: "https://openalex.org/S111",
            display_name: "Slow Journal",
            issn_l: "1111-1111",
            is_oa: true,
            is_in_doaj: true,
            apc_usd: 0,
            works_count: 100,
            host_organization_name: "Slow Commons",
          }),
        });
      });
    }
    if (s.includes("api.openalex.org") && s.includes("2222-2222")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "https://openalex.org/S222",
          display_name: "Fast Journal",
          issn_l: "2222-2222",
          is_oa: true,
          is_in_doaj: true,
          apc_usd: 500,
          works_count: 200,
          host_organization_name: "Fast Commons",
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });

  const btn = document.getElementById("lookup-venue-btn");
  const pSlow = App.page.addVenueByQuery("1111-1111");
  const pFast = App.page.addVenueByQuery("2222-2222");
  await pFast;
  assert.equal(btn.disabled, true, "Button must stay disabled while slow lookup is still inflight");
  resolveSlow();
  await pSlow;
  assert.equal(btn.disabled, false);

  // clearWatchlist while lookup is inflight prevents resurrection
  let releaseClearRace;
  App.page.setFetch(async (url) => {
    if (!String(url).includes("api.openalex.org")) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return new Promise((resolve) => {
      releaseClearRace = () => resolve({
        ok: true,
        status: 200,
        json: async () => ({
          id: "https://openalex.org/S333",
          display_name: "Race Journal",
          issn_l: "3333-3333",
          is_oa: true,
          is_in_doaj: true,
          apc_usd: 0,
          host_organization_name: "Race Commons",
        }),
      });
    });
  });
  const pRace = App.page.addVenueByQuery("3333-3333");
  await new Promise((r) => setTimeout(r, 5));
  App.page.clearWatchlist();
  releaseClearRace();
  const raceRes = await pRace;
  assert.equal(raceRes.ok, false);
  assert.equal(App.page.venues.length, 0);

  // Non-numeric Crossref total-dois normalizes to 0
  const crBadCount = await lookupVenueLive("4444-4444", {
    fetchImpl: async (url) => {
      if (String(url).includes("api.openalex.org")) return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          message: { title: "Bad Count Journal", counts: { "total-dois": "not-a-number" } },
        }),
      };
    },
  });
  assert.equal(crBadCount.ok, true);
  assert.equal(crBadCount.venue.worksCount, 0);

  // Punctuation-substituted private note overlap blocked in VenueLedger
  const notesEl = document.getElementById("private-notes");
  notesEl.value = "Confidential: NIH-R01-88421 (2027)";
  notesEl.dispatch("input");
  const punctBlock = await App.page.addVenueByQuery("Confidential NIH R01 88421 2027");
  assert.equal(punctBlock.ok, false);
  assert.equal(punctBlock.blockedByEgressGuard, true);
  App.page.clearLocalVault();
});
