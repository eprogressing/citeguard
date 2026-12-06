// Tier 5: White-Box Adversarial, Concurrency, Security & Edge-Case Hardening Suite
// Run: /opt/homebrew/bin/node --test tests/e2e/tier5_adversarial.test.mjs
//
// Runner Invariant: Top-level static imports ONLY from node:* built-ins, ./helpers.mjs, and ./mock_servers.mjs.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BUILD_NETWORK_SCRIPT,
  BridgeWindowShim,
  ROOT,
  StubElement,
  createTempWorkspace,
  installSiteDom,
  installWebComponentShims,
  pickLocalSpecialistTool,
  requireModule,
  resetDeskPage,
  resetVenuePage,
  runInlineNode,
  runNode,
} from "./helpers.mjs";
import {
  installFetchRouter,
  startMockLlmServer,
  startMockRegistryServer,
  startSwitchedTempServers,
} from "./mock_servers.mjs";

function collectAllElements(root, out = []) {
  if (!root || typeof root !== "object") return out;
  out.push(root);
  for (const c of root.children || []) {
    if (c && typeof c === "object" && c.nodeType === 1) {
      collectAllElements(c, out);
    }
  }
  return out;
}

// =============================================================================
// Challenger 1 Proposed Adversarial Tests (T5-1 .. T5-10)
// =============================================================================

test("T5-1: Hostile OpenAlex/Crossref XSS, javascript: URLs & BibTeX/Markdown export injection (CiteGuard Desk)", async (t) => {
  const doc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/", { setWindow: true });
  const prevCreateElementNS = doc.createElementNS.bind(doc);
  doc.createElementNS = (_ns, tag) => new StubElement(tag);
  t.after(() => {
    doc.createElementNS = prevCreateElementNS;
    doc.restoreWindow?.();
  });

  const { App } = await requireModule("citeguard-desk/js/desk-app.js");
  const { parseBibtex } = await requireModule("citeguard-desk/js/openalex-client.js");

  const hostileFetch = async (url) => {
    const s = String(url);
    if (s.includes("api.crossref.org")) {
      return { ok: true, status: 200, json: async () => ({ message: {} }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: "javascript:alert(1)",
        doi: "https://doi.org/10.9999/hostile-xss",
        title: '<img src=x onerror=alert(1)> " /><svg/onload=alert(1)>\n# Injected Heading\n[Click](javascript:alert(1))',
        publication_year: "2024},\n@article{injected,doi={10.1/evil}",
        is_retracted: false,
        cited_by_count: 7,
        open_access: { is_oa: true, oa_status: "gold", oa_url: "javascript:alert(1)" },
        primary_location: { source: { display_name: "<script>alert(2)</script>", issn_l: "1932-6203" } },
        authorships: [{ author: { display_name: "Evil Author" } }],
        referenced_works: [],
      }),
    };
  };

  resetDeskPage(App, hostileFetch);
  const res = await App.page.addPaperByQuery("10.9999/hostile-xss");
  assert.equal(res.ok, true);

  // 1. DOM must contain zero raw <img>, <svg onerror/onload>, <script>, or href="javascript:"
  const auditEls = collectAllElements(doc.getElementById("audit-list"));
  assert.equal(auditEls.some((el) => ["img", "svg", "script"].includes(el.tag.toLowerCase())), false);
  const auditLinks = auditEls.filter((el) => el.tag.toLowerCase() === "a");
  assert.equal(auditLinks.some((a) => String(a.href).trim().toLowerCase().startsWith("javascript:")), false);

  // Inspect graph node detail as well
  const graphEls = collectAllElements(doc.getElementById("graph-container"));
  const graphNodes = graphEls.filter((el) => el.tag.toLowerCase() === "g");
  assert.ok(graphNodes.length >= 1);
  graphNodes[0].dispatch("click");
  const detailLinks = collectAllElements(doc.getElementById("graph-node-detail")).filter(
    (el) => el.tag.toLowerCase() === "a",
  );
  assert.equal(detailLinks.some((a) => String(a.href).trim().toLowerCase().startsWith("javascript:")), false);

  // 2. Clean BibTeX must parse back to exactly 1 entry with no injected @article
  const cleanBib = App.page.buildCleanBibtex();
  const reparsed = parseBibtex(cleanBib);
  assert.equal(reparsed.length, 1);
  assert.equal(reparsed[0].doi, "10.9999/hostile-xss");
  assert.equal(reparsed.some((e) => e.citekey === "injected"), false);

  // 3. Markdown report must escape newlines, heading injection, and link injection
  const md = App.page.buildMarkdownReport();
  assert.equal(md.includes("\n# Injected Heading"), false);
  assert.equal(md.includes("[Click](javascript:alert(1))"), false);
  assert.equal(md.includes("<img src=x onerror=alert(1)>"), false);
  assert.ok(md.includes("\\<img"));
});

test("T5-2: Concurrent receipt sealing hash-chain integrity & clearAuditList mid-flight anti-resurrection", async (t) => {
  const doc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/", { setWindow: true });
  t.after(() => doc.restoreWindow?.());

  const { App } = await requireModule("citeguard-desk/js/desk-app.js");

  let releaseSlowFetch = null;
  const mockFetch = async (url) => {
    const s = decodeURIComponent(String(url));
    if (s.includes("api.crossref.org")) {
      return { ok: true, status: 200, json: async () => ({ message: {} }) };
    }
    if (s.includes("10.1038/nature14539")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "https://openalex.org/W2919115771",
          doi: "https://doi.org/10.1038/nature14539",
          title: "Deep learning",
          publication_year: 2015,
          is_retracted: false,
          cited_by_count: 100,
          open_access: { is_oa: true, oa_status: "green", oa_url: "https://example.org/dl.pdf" },
          primary_location: { source: { display_name: "Nature", issn_l: "0028-0836" } },
          authorships: [{ author: { display_name: "Y. LeCun" } }],
          referenced_works: [],
        }),
      };
    }
    return new Promise((resolve) => {
      releaseSlowFetch = () =>
        resolve({
          ok: true,
          status: 200,
          json: async () => ({
            id: "https://openalex.org/W999999",
            doi: "https://doi.org/10.9999/slow-race",
            title: "Slow Race Paper",
            publication_year: 2024,
            is_retracted: false,
            cited_by_count: 1,
            open_access: { is_oa: false, oa_status: "closed", oa_url: null },
            primary_location: { source: { display_name: "Test", issn_l: "1111-2222" } },
            authorships: [],
            referenced_works: [],
          }),
        });
    });
  };

  resetDeskPage(App, mockFetch);
  await App.page.addPaperByQuery("10.1038/nature14539");
  const ver = App.page.getState().version;

  // 1. Concurrent Promise.all sealIntegrityReceipt calls must serialize without forking prevSha256
  const [s1, s2] = await Promise.all([
    App.page.sealIntegrityReceipt({ manuscriptLabel: "Concurrent 1", expectedVersion: ver }),
    App.page.sealIntegrityReceipt({ manuscriptLabel: "Concurrent 2", expectedVersion: ver }),
  ]);
  assert.equal(s1.ok, true);
  assert.equal(s2.ok, true);
  assert.equal(s1.receipt.prevSha256, null);
  assert.equal(s2.receipt.prevSha256, s1.receipt.sha256);
  const chainCheck = await App.page.verifyReceiptChain();
  assert.equal(chainCheck.ok, true);
  assert.equal(chainCheck.results.length, 2);

  // 2. clearAuditList mid-seal must abort sealing if list changed while awaiting keygen/signing
  App.page.receipts = [];
  const prevGetKp = App.page.getAttestationKeyPair.bind(App.page);
  let releaseKeygen;
  App.page.getAttestationKeyPair = () =>
    new Promise((resolve) => {
      releaseKeygen = () => resolve(prevGetKp());
    });
  try {
    const midSealPromise = App.page.sealIntegrityReceipt({
      manuscriptLabel: "Mid-Seal Clear Test",
      expectedVersion: App.page.getState().version,
    });
    // Wait a microtask so seal enters getAttestationKeyPair
    await new Promise((r) => setTimeout(r, 10));
    App.page.clearAuditList();
    releaseKeygen();
    const midSealRes = await midSealPromise;
    assert.equal(midSealRes.ok, false);
    assert.equal(App.page.receipts.length, 0);
  } finally {
    App.page.getAttestationKeyPair = prevGetKp;
  }

  // 3. clearAuditList while addPaperByQuery is in-flight must prevent resurrection
  const pendingAdd = App.page.addPaperByQuery("10.9999/slow-race");
  await new Promise((r) => setTimeout(r, 10));
  App.page.clearAuditList();
  releaseSlowFetch();
  const raceAddRes = await pendingAdd;
  assert.equal(raceAddRes.ok, false);
  assert.equal(App.page.papers.length, 0);
});

test("T5-3: Engine onConsent('always') Turn 2+ partner egress guard blocks secrets & allows clean Turn 3 on both sites", async (t) => {
  let reg = null;
  let servers = null;
  let router = null;
  let llm = null;
  let shim = null;
  let doc = null;
  t.after(async () => {
    try { shim?.restore(); } catch {}
    try { router?.restore(); } catch {}
    try { doc?.restoreWindow?.(); } catch {}
    await Promise.allSettled([
      llm ? llm.stop() : Promise.resolve(),
      servers ? servers.stopAll() : Promise.resolve(),
      reg ? reg.stop() : Promise.resolve(),
    ]);
  });

  reg = await startMockRegistryServer();
  servers = await startSwitchedTempServers();
  router = installFetchRouter({
    registryBaseUrl: reg.baseUrl,
    stripActionsOrigins: new Set([servers.desk.origin, servers.venue.origin]),
  });

  let activeMode = "desk";
  let turnIdx = 0;
  llm = await startMockLlmServer(async (body) => {
    const toolNames = (body.tools || []).map((x) => x.function?.name);
    const toolMsgs = (body.messages || []).filter((m) => m.role === "tool");
    if (toolMsgs.length === 0) {
      if (activeMode === "desk") {
        const reqText =
          turnIdx === 1
            ? "Check ISSN 1932-6203"
            : turnIdx === 2
              ? "Check ISSN 1932-6203 with sk-proj-secret123456 and biomarker XR-99 predicts relapse"
              : "Check ISSN 0028-0836";
        if (toolNames.includes("venueledger_desk")) {
          return { toolCalls: [{ name: "venueledger_desk", arguments: { request: reqText } }] };
        }
        const specialist = pickLocalSpecialistTool(body, {
          preferKeywords: ["venue", "journal", "ledger", "partner", "liaison"],
        });
        if (specialist) {
          return { toolCalls: [{ name: specialist, arguments: { request: reqText } }] };
        }
        if (toolNames.includes("website_lookup_venue")) {
          return { toolCalls: [{ name: "website_lookup_venue", arguments: { query: "1932-6203" } }] };
        }
      } else {
        const reqText =
          turnIdx === 1
            ? "Check DOI 10.1038/nature14539"
            : turnIdx === 2
              ? "Check DOI 10.1038/nature14539 with SK-proj1234567890abcdef and alice%2540university.edu"
              : "Check DOI 10.1016/S0140-6736(97)11096-0";
        if (toolNames.includes("citeguard_desk")) {
          return { toolCalls: [{ name: "citeguard_desk", arguments: { request: reqText } }] };
        }
        const specialist = pickLocalSpecialistTool(body, {
          preferKeywords: ["citeguard", "retract", "doi", "partner", "dossier"],
        });
        if (specialist) {
          return { toolCalls: [{ name: specialist, arguments: { request: reqText } }] };
        }
        if (toolNames.includes("website_audit_doi")) {
          return { toolCalls: [{ name: "website_audit_doi", arguments: { query: "10.1038/nature14539" } }] };
        }
      }
    }
    return { content: "Turn finished." };
  });

  // --- Phase 1: CiteGuard Desk -> VenueLedger ---
  doc = await installSiteDom("citeguard-desk", `${servers.desk.origin}/`, { setWindow: false });
  doc.cookie = "";
  doc.provide("#ns-input", [new StubElement("input")]);
  const { App: DeskApp } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(DeskApp, router.fetch);
  doc.getElementById("private-notes").value = "Confidential: biomarker XR-99 predicts relapse in cohort B";

  const { AssistantMount: DeskMount } = await requireModule("citeguard-desk/site.js");
  doc = await installSiteDom("citeguard-desk", `${servers.desk.origin}/`, { setWindow: true });
  doc.cookie = "";
  doc.provide("#ns-input", [new StubElement("input")]);
  doc.getElementById("private-notes").value = "Confidential: biomarker XR-99 predicts relapse in cohort B";
  const { cloneData, validateData } = await requireModule("citeguard-desk/runtime/actions.js");

  shim = new BridgeWindowShim({
    pageOrigin: servers.desk.origin,
    originToDir: { [servers.desk.origin]: servers.desk.dir, [servers.venue.origin]: servers.venue.dir },
    validateActionModule: validateData,
    cloneActionData: cloneData,
  });
  shim.install();

  const { Engine } = await requireModule("citeguard-desk/runtime/engine.js");
  const deskEngine = new Engine({
    originUrl: servers.desk.origin,
    byokKey: "sk-test-t5-3",
    routerOverride: llm.baseUrl,
    modelOverride: "alibaba/qwen3.8-flash",
  });

  let deskConsentCalls = 0;
  const origDeskConsent = DeskMount.defaultConsent;
  DeskMount.defaultConsent = async () => {
    deskConsentCalls += 1;
    return "always";
  };
  t.after(() => {
    DeskMount.defaultConsent = origDeskConsent;
  });

  deskEngine.onConsent = DeskMount.consent;
  DeskMount.installConsentGuard(deskEngine);

  await deskEngine.loadTop();
  router.unstripActionsFor(servers.desk.origin);

  const deskSiteSrc = readFileSync(path.join(ROOT, "citeguard-desk/site.js"), "utf8");
  assert.ok(deskSiteSrc.includes("AssistantMount.installConsentGuard(booted.engine)"));

  turnIdx = 1;
  await deskEngine.runTurn("Turn 1 check ISSN 1932-6203");
  assert.equal(deskConsentCalls, 1);
  assert.equal(deskEngine.consent.get(new URL(servers.venue.origin).host), "always");

  const venueLogLinesBeforeTurn2 = servers.venue.logFile
    ? readFileSync(servers.venue.logFile, "utf8").trim().split("\n").filter(Boolean).length
    : 0;
  const framesBeforeTurn2 = shim.frames.length;

  turnIdx = 2;
  const deskTurn2 = await deskEngine.runTurn("Turn 2 leaky check");
  assert.equal(deskConsentCalls, 1, "Desk consent prompt should still only have run on Turn 1");
  assert.match(deskTurn2.text, /Turn finished|declined/i);

  const venueLogLinesAfterTurn2 = servers.venue.logFile
    ? readFileSync(servers.venue.logFile, "utf8").trim().split("\n").filter(Boolean).length
    : 0;
  assert.equal(venueLogLinesAfterTurn2, venueLogLinesBeforeTurn2, "Blocked Turn 2 must make 0 HTTP calls to partner");
  assert.equal(shim.frames.length, framesBeforeTurn2, "Blocked Turn 2 must open 0 new bridge iframes");
  assert.ok(
    DeskApp.page.getEgressLog().some((e) => e.status === "blocked" && e.action === "Partner consent request"),
    "Turn 2 blocked egress must be recorded in DeskApp.page.egressLog",
  );

  // --- Phase 2: VenueLedger -> CiteGuard Desk (installConsentGuard Turn 2 block + Turn 3 clean allow) ---
  shim.restore();
  doc.restoreWindow?.();
  activeMode = "venue";

  doc = await installSiteDom("venueledger", `${servers.venue.origin}/`, { setWindow: false });
  doc.cookie = "";
  doc.provide("#ns-input", [new StubElement("input")]);
  const { App: VenueApp } = await requireModule("venueledger/js/venue-app.js");
  resetVenuePage(VenueApp, router.fetch);
  VenueApp.page.privateNotes = "Confidential: biomarker XR-99 predicts relapse in cohort B";

  const { AssistantMount: VenueMount } = await requireModule("venueledger/site.js");
  doc = await installSiteDom("venueledger", `${servers.venue.origin}/`, { setWindow: true });
  doc.cookie = "";
  doc.provide("#ns-input", [new StubElement("input")]);
  VenueApp.page.privateNotes = "Confidential: biomarker XR-99 predicts relapse in cohort B";

  shim = new BridgeWindowShim({
    pageOrigin: servers.venue.origin,
    originToDir: { [servers.desk.origin]: servers.desk.dir, [servers.venue.origin]: servers.venue.dir },
    validateActionModule: validateData,
    cloneActionData: cloneData,
  });
  shim.install();

  const { Engine: VenueEngine } = await requireModule("venueledger/runtime/engine.js");
  const venueEngine = new VenueEngine({
    originUrl: servers.venue.origin,
    byokKey: "sk-test-t5-3-venue",
    routerOverride: llm.baseUrl,
    modelOverride: "alibaba/qwen3.8-flash",
  });

  let venueConsentCalls = 0;
  const origVenueConsent = VenueMount.defaultConsent;
  VenueMount.defaultConsent = async () => {
    venueConsentCalls += 1;
    return "always";
  };
  t.after(() => {
    VenueMount.defaultConsent = origVenueConsent;
  });

  venueEngine.onConsent = VenueMount.consent;
  VenueMount.installConsentGuard(venueEngine);

  await venueEngine.loadTop();
  router.unstripActionsFor(servers.venue.origin);

  const venueSiteSrc = readFileSync(path.join(ROOT, "venueledger/site.js"), "utf8");
  assert.ok(venueSiteSrc.includes("AssistantMount.installConsentGuard(booted.engine)"));

  // Turn 1: clean request, visitor caches "always"
  turnIdx = 1;
  await venueEngine.runTurn("Turn 1 check DOI 10.1038/nature14539");
  assert.equal(venueConsentCalls, 1);
  assert.equal(venueEngine.consent.get(new URL(servers.desk.origin).host), "always");

  const deskLogBeforeTurn2 = servers.desk.logFile
    ? readFileSync(servers.desk.logFile, "utf8").trim().split("\n").filter(Boolean).length
    : 0;
  const venueFramesBeforeTurn2 = shim.frames.length;

  // Turn 2: unsafe uppercase SK- and double-encoded %2540 MUST be blocked even with "always" cached
  turnIdx = 2;
  const venueTurn2 = await venueEngine.runTurn("Turn 2 leaky check");
  assert.equal(venueConsentCalls, 1, "Venue consent prompt should only run on Turn 1");
  assert.match(venueTurn2.text, /Turn finished|declined/i);
  const deskLogAfterTurn2 = servers.desk.logFile
    ? readFileSync(servers.desk.logFile, "utf8").trim().split("\n").filter(Boolean).length
    : 0;
  assert.equal(deskLogAfterTurn2, deskLogBeforeTurn2, "Blocked Venue Turn 2 must make 0 HTTP calls to CiteGuard Desk");
  assert.equal(shim.frames.length, venueFramesBeforeTurn2, "Blocked Venue Turn 2 must open 0 new bridge iframes");
  assert.ok(
    VenueApp.page.egressLog.some((e) => e.safe === false && String(e.destination).includes("Partner:")),
    "Venue Turn 2 blocked egress must be recorded in VenueApp.page.egressLog",
  );

  // Turn 3: clean request after blocked Turn 2 MUST succeed using cached "always"
  turnIdx = 3;
  const venueTurn3 = await venueEngine.runTurn("Turn 3 clean DOI check");
  assert.equal(venueConsentCalls, 1, "Clean Turn 3 reuses cached 'always' without re-prompting");
  assert.match(venueTurn3.text, /Turn finished/i);
  assert.ok(
    VenueApp.page.egressLog.some((e) => e.safe === true && String(e.destination).includes("Partner:")),
    "Clean Venue Turn 3 allowed egress must be logged",
  );
});

test("T5-4: PII egress guard obfuscation matrix (URL-encoded, underscore-prefixed, space-collapsed, CJK punctuation)", async (t) => {
  const doc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/", { setWindow: true });
  t.after(() => doc.restoreWindow?.());

  const { scanTextForSensitivePatterns } = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const { scanTextWithPunctuationOverlap, App } = await requireModule("citeguard-desk/js/desk-app.js");
  const { registerActions: registerBridge } = await requireModule("citeguard-desk/bridge/bridge-actions.js");
  const { ActionRegistry } = await requireModule("citeguard-desk/runtime/actions.js");

  const latinNote = "Confidential clinical finding: biomarker XR-99 predicts early relapse";
  const cjkNote = "機密研究計画書：未公開バイオ：マーカーXR99：臨床試験データ";

  const latinVectors = [
    "Check paper for alice%40university.edu",
    "Check paper for alice%2540university.edu",
    "Check 100% legit alice%40university.edu",
    "Check%20Confidential%20clinical%20finding%20biomarker%20XR-99",
    "Check%2520Confidential%2520clinical%2520finding%2520biomarker%2520XR-99",
    "Check token_sk-proj1234567890abcdef",
    "Check SK-proj1234567890abcdef",
    "Check Sk-proj1234567890abcdef",
    "Check OTK_1234567890abcdef",
    "Check aiza1234567890abcdef",
    "Check GHP_1234567890abcdef",
    "Check XOXB-1234567890abcdef",
    "ConfidentialclinicalfindingbiomarkerXR99",
  ];

  let fetchCalls = 0;
  resetDeskPage(App, async () => {
    fetchCalls += 1;
    return { ok: false, status: 500, json: async () => ({}) };
  });
  doc.getElementById("private-notes").value = latinNote;

  for (const vec of latinVectors) {
    assert.equal(scanTextForSensitivePatterns(vec, latinNote).safe, false, `verifier failed on: ${vec}`);
    assert.equal(scanTextWithPunctuationOverlap(vec, latinNote).safe, false, `desk overlap failed on: ${vec}`);
    const addRes = await App.page.addPaperByQuery(vec);
    assert.equal(addRes.ok, false);
    assert.equal(addRes.blockedByPrivacyGuard, true);
  }

  // Boundary preservation: DOIs/words containing prefix substrings stay safe
  for (const safeVec of ["10.1000/desk-123456", "task-123456"]) {
    assert.equal(scanTextForSensitivePatterns(safeVec, latinNote).safe, true, `false positive on: ${safeVec}`);
    assert.equal(scanTextWithPunctuationOverlap(safeVec, latinNote).safe, true, `desk false positive on: ${safeVec}`);
  }

  // Non-ASCII CJK punctuation-substituted private note
  const cjkLeak = "機密研究計画書 未公開バイオ マーカーXR99 臨床試験データ";
  doc.getElementById("private-notes").value = cjkNote;
  assert.equal(scanTextForSensitivePatterns(cjkLeak, cjkNote).safe, false);
  assert.equal(scanTextWithPunctuationOverlap(cjkLeak, cjkNote).safe, false);
  const cjkAddRes = await App.page.addPaperByQuery(cjkLeak);
  assert.equal(cjkAddRes.ok, false);
  assert.equal(cjkAddRes.blockedByPrivacyGuard, true);

  // Bridge actions also block URL-encoded email & underscore-prefixed API key with 0 fetches
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: false, status: 500 };
  };
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  const reg = new ActionRegistry();
  const scope = { base: "http://127.0.0.1:8080", network: "citeguard_desk" };
  await registerBridge({ register: reg.register.bind(reg, scope) });
  const auditDoiRef = reg.catalog(scope).find((c) => c.name === "audit_doi").ref;

  for (const bridgeVec of ["alice%40university.edu", "token_sk-proj1234567890abcdef"]) {
    const out = await reg.execute(
      reg.prepare({ kind: "action", action: auditDoiRef, arguments: { query: bridgeVec } }),
      async () => true,
      `t5-4-${bridgeVec}`,
    );
    assert.equal(out[0].status, "succeeded");
    assert.equal(out[0].result.ok, false);
    assert.equal(out[0].result.blockedByPrivacyGuard, true);
  }
  assert.equal(fetchCalls, 0, "Blocked obfuscation vectors must make 0 outbound fetches");
});

test("T5-5: 64 KB ActionRegistry.cloneData stress on audit_bibtex_batch (local & bridge)", async (t) => {
  let servers = null;
  let shim = null;
  let doc = null;
  const prevFetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = prevFetch;
    try { shim?.restore(); } catch {}
    try { doc?.restoreWindow?.(); } catch {}
    await Promise.allSettled([servers ? servers.stopAll() : Promise.resolve()]);
  });

  doc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/", { setWindow: true });
  servers = await startSwitchedTempServers();

  const hugeRefs = Array.from({ length: 45 }, (_, i) => `https://openalex.org/W6600${String(i).padStart(3, "0")}`);
  const hugeBib = Array.from({ length: 8 }, (_, i) => `@article{h${i}, title={Huge ${i}}, doi={10.1000/huge-${i}}}`).join("\n");

  const stressFetch = async (url, init) => {
    const s = String(url);
    if (s.startsWith("http://127.0.0.1:") || s.startsWith("http://localhost:")) {
      return prevFetch(url, init);
    }
    if (s.includes("api.crossref.org")) {
      return { ok: true, status: 200, json: async () => ({ message: {} }) };
    }
    if (s.includes("is_retracted:true") || s.includes("is_retracted%3Atrue")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: hugeRefs.map((id, idx) => ({
            id,
            doi: `https://doi.org/10.9999/retracted-long-ref-${idx}-${"x".repeat(70)}`,
            title: `Long Retracted Reference Title ${idx} ${"A".repeat(180)}`,
            publication_year: 2020,
            cited_by_count: 50,
          })),
        }),
      };
    }
    const m = decodeURIComponent(s).match(/10\.1000\/huge-\d+/);
    if (m) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: `https://openalex.org/W77${m[0].slice(-1)}`,
          doi: `https://doi.org/${m[0]}-${"d".repeat(1480)}`,
          title: `Huge Paper ${m[0]} ${"T".repeat(400)}`,
          publication_year: 2024,
          is_retracted: false,
          cited_by_count: 10,
          open_access: { is_oa: true, oa_status: "gold", oa_url: `https://example.org/oa/${"u".repeat(2000)}.pdf` },
          primary_location: { source: { display_name: `Journal ${"V".repeat(4000)}`, issn_l: "1234-5678" } },
          authorships: Array.from({ length: 6 }, (_, aIdx) => ({
            author: { display_name: `Author ${aIdx} ${"N".repeat(1000)}` },
          })),
          referenced_works: hugeRefs,
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  globalThis.fetch = stressFetch;
  const { App } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(App, stressFetch);
  const { registerActions } = await requireModule("citeguard-desk/site-actions.js");
  const { ActionRegistry, cloneData, validateData } = await requireModule("citeguard-desk/runtime/actions.js");
  const { ActionBridgeClient } = await requireModule("citeguard-desk/runtime/action-transport.js");

  // 1. Local site-actions ActionRegistry execution
  const reg = new ActionRegistry();
  const scope = { base: servers.desk.origin, network: "citeguard_desk" };
  await registerActions({ register: reg.register.bind(reg, scope) });
  const batchRef = reg.catalog(scope).find((c) => c.name === "audit_bibtex_batch").ref;
  const localOut = await reg.execute(
    reg.prepare({ kind: "action", action: batchRef, arguments: { bibtex: hugeBib } }),
    async () => true,
    "t5-5-local",
  );
  assert.equal(localOut[0].status, "succeeded");
  assert.equal(localOut[0].result.ok, true);
  assert.equal(localOut[0].result.results[0].paper?.totalRetractedReferences, 45);
  assert.ok(JSON.stringify(localOut[0].result).length <= 65536);

  // 2. Remote bridge execution over BridgeWindowShim
  shim = new BridgeWindowShim({
    pageOrigin: servers.venue.origin,
    originToDir: { [servers.desk.origin]: servers.desk.dir, [servers.venue.origin]: servers.venue.dir },
    validateActionModule: validateData,
    cloneActionData: cloneData,
  });
  shim.install();
  const client = new ActionBridgeClient(
    `${servers.desk.origin}/bridge/action-bridge.html`,
    "CiteGuard Desk",
  );
  await client.connect();
  let bridgeOut;
  try {
    bridgeOut = await client.request("execute", {
      name: "audit_bibtex_batch",
      args: { bibtex: hugeBib },
      requestId: "t5-5-bridge-req-1",
    });
  } finally {
    client.dispose();
  }
  assert.equal(bridgeOut.ok, true);
  assert.equal(bridgeOut.results.length, 8);
  assert.ok(JSON.stringify(bridgeOut).length <= 65536);
  assert.equal(
    bridgeOut.results[0].paper?.totalRetractedReferences,
    45,
    `Unexpected result[0]: ${JSON.stringify(bridgeOut.results[0])}`,
  );
});

test("T5-6: Cryptographic verifier adversarial attacks & verify_integrity_receipt wrapper spoofing", async () => {
  const {
    generateAttestationKeyPair,
    signArtifact,
    verifyArtifact,
    verifyArtifactChain,
  } = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const { registerActions: registerBridge } = await requireModule("citeguard-desk/bridge/bridge-actions.js");
  const { ActionRegistry } = await requireModule("citeguard-desk/runtime/actions.js");

  const kp = await generateAttestationKeyPair();
  const b0 = await signArtifact({ step: 0 }, { keyPair: kp });
  const b1 = await signArtifact({ step: 1 }, { keyPair: kp, prevSha256: b0.sha256 });
  const u1 = await signArtifact({ step: 1 }, { prevSha256: b0.sha256 });

  // Reordered, duplicated, mixed chains fail closed
  assert.equal((await verifyArtifactChain([b1, b0])).ok, false);
  assert.equal((await verifyArtifactChain([b0, b0])).ok, false);
  assert.equal((await verifyArtifactChain([b0, u1])).ok, false);

  // Malformed JWK (P-384 / missing y) and non-64-byte signature
  const p384Jwk = { ...b0, publicKeyJwk: { ...b0.publicKeyJwk, crv: "P-384" } };
  assert.equal((await verifyArtifact(p384Jwk)).ok, false);
  const missingY = { ...b0, publicKeyJwk: { kty: "EC", crv: "P-256", x: b0.publicKeyJwk.x } };
  assert.equal((await verifyArtifact(missingY)).ok, false);
  const shortSig = { ...b0, signature: Buffer.from(new Uint8Array(63)).toString("base64url") };
  assert.equal((await verifyArtifact(shortSig)).ok, false);

  // Wrapper spoof via bridge verify_integrity_receipt: { bundle: tampered, payload: valid }
  // Bridge unwraps parsed.bundle only when !Object.hasOwn(parsed, "payload"); if payload is present on outer
  // without outer sha256/algorithm, outer verification fails closed too.
  const tamperedB0 = structuredClone(b0);
  tamperedB0.payload.step = 999;
  const spoof1 = { bundle: tamperedB0 };
  const spoof2 = { bundle: tamperedB0, payload: b0.payload };

  const reg = new ActionRegistry();
  const scope = { base: "http://127.0.0.1:8080", network: "citeguard_desk" };
  await registerBridge({ register: reg.register.bind(reg, scope) });
  const verifyRef = reg.catalog(scope).find((c) => c.name === "verify_integrity_receipt").ref;

  for (const [idx, obj] of [spoof1, spoof2].entries()) {
    const out = await reg.execute(
      reg.prepare({ kind: "action", action: verifyRef, arguments: { receiptJson: JSON.stringify(obj) } }),
      async () => true,
      `t5-6-spoof-${idx}`,
    );
    assert.equal(out[0].result.ok, false);
  }

  // Prototype pollution JSON must not pollute Object.prototype
  const protoJson = '{"__proto__":{"polluted":true},"payload":{"x":1},"sha256":"bad","algorithm":"SHA-256"}';
  const protoOut = await reg.execute(
    reg.prepare({ kind: "action", action: verifyRef, arguments: { receiptJson: protoJson } }),
    async () => true,
    "t5-6-proto",
  );
  assert.equal(protoOut[0].result.ok, false);
  assert.equal(({}).polluted, undefined);
});

test("T5-7: Absent crypto.subtle graceful degradation on sealIntegrityReceipt & verifyIntegrityReceipt", async (t) => {
  const doc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/", { setWindow: true });
  const cryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  t.after(() => {
    if (cryptoDesc) Object.defineProperty(globalThis, "crypto", cryptoDesc);
    doc.restoreWindow?.();
  });

  const { App } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(App, async (url) => {
    const s = String(url);
    if (s.includes("api.crossref.org")) return { ok: true, status: 200, json: async () => ({ message: {} }) };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: "https://openalex.org/W2919115771",
        doi: "https://doi.org/10.1038/nature14539",
        title: "Deep learning",
        publication_year: 2015,
        is_retracted: false,
        cited_by_count: 100,
        open_access: { is_oa: true, oa_status: "green", oa_url: "https://example.org/dl.pdf" },
        primary_location: { source: { display_name: "Nature", issn_l: "0028-0836" } },
        authorships: [],
        referenced_works: [],
      }),
    };
  });

  await App.page.addPaperByQuery("10.1038/nature14539");
  Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });

  const sealRes = await App.page.sealIntegrityReceipt({
    manuscriptLabel: "No Subtle Test",
    expectedVersion: App.page.getState().version,
  });
  assert.equal(sealRes.ok, false);
  assert.match(sealRes.reason, /Web Crypto/i);
  assert.match(doc.getElementById("seal-error").textContent, /Web Crypto/i);

  const verifyRes = await App.page.verifyIntegrityReceipt(
    JSON.stringify({ payload: { a: 1 }, sha256: "0".repeat(64), algorithm: "SHA-256" }),
  );
  assert.equal(verifyRes.ok, false);
  assert.match(verifyRes.reason, /Web Crypto/i);
});

test("T5-8: <citeguard-badge> >40-reference contamination, >450 partial CAUTION & rapid attribute race", async (t) => {
  let reg = null;
  let router = null;
  const shims = installWebComponentShims();
  t.after(async () => {
    shims.restore();
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const pkgBadgeMod = await requireModule("packages/citeguard-badge/citeguard-badge.js");
  const deskBadgeMod = await requireModule("citeguard-desk/citeguard-badge.js");
  pkgBadgeMod.clearCiteGuardCache();
  deskBadgeMod.clearCiteGuardCache();

  // 1. 95-ref contaminated paper (retracted ref at index 79) must NEVER emit CLEAN_OA
  const mounted = shims.mountComponent("citeguard-badge", {
    doi: "10.9999/many-refs-contaminated",
    mode: "detailed",
  });
  const ev = await mounted.waitForEvent("citeguard-verified");
  assert.equal(ev.detail.status, "CONTAMINATED");
  assert.equal(ev.detail.retractedRefCount, 1);
  assert.notEqual(ev.detail.status, "CLEAN_OA");
  assert.ok(ev.detail.riskScore > 0);
  mounted.disconnect();

  // 2. >450 references with 0 retracted must surface CAUTION, never CLEAN_OA
  const refs500 = Array.from({ length: 500 }, (_, i) => `https://openalex.org/W5500${i + 1}`);
  const over450Res = await pkgBadgeMod.lookupDoi("10.9999/over-450-clean", {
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
      return { ok: true, status: 200, json: async () => ({ meta: { count: 0 }, results: [] }) };
    },
  });
  assert.equal(over450Res.status, "CAUTION");
  assert.equal(over450Res.refsTruncated, true);

  // 3. Rapid attribute switch slow DOI A -> fast DOI B drops stale slow DOI A response
  let releaseSlowA;
  const raceBadge = new pkgBadgeMod.CiteGuardBadge();
  raceBadge._attrs = { doi: "10.1000/slow-a" };
  raceBadge.isConnected = true;
  if (!raceBadge.shadowRoot && typeof raceBadge.attachShadow === "function") {
    raceBadge.attachShadow({ mode: "open" });
  }
  raceBadge.getAttribute = (k) => (Object.hasOwn(raceBadge._attrs, k) ? raceBadge._attrs[k] : null);
  raceBadge.setAttribute = (k, v) => {
    const oldVal = raceBadge.getAttribute(k);
    raceBadge._attrs[k] = String(v);
    raceBadge.attributeChangedCallback(k, oldVal, String(v));
  };
  const raceEvents = [];
  raceBadge.dispatchEvent = (e) => {
    raceEvents.push(e);
    return true;
  };
  raceBadge.setFetch(async (url) => {
    if (String(url).includes("slow-a")) {
      return new Promise((resolve) => {
        releaseSlowA = () =>
          resolve({
            ok: true,
            status: 200,
            json: async () => ({
              title: "Stale Slow Paper A",
              publication_year: 2020,
              is_retracted: false,
              open_access: { is_oa: false },
              referenced_works: [],
            }),
          });
      });
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        title: "Fresh Fast Paper B",
        publication_year: 2024,
        is_retracted: false,
        open_access: { is_oa: true },
        referenced_works: [],
      }),
    };
  });

  const pSlow = raceBadge.refresh();
  raceBadge.setAttribute("doi", "10.1000/fast-b");
  await new Promise((r) => setTimeout(r, 20));
  releaseSlowA?.();
  await pSlow;
  assert.equal(raceEvents.length, 1);
  assert.equal(raceEvents[0].detail.title, "Fresh Fast Paper B");
});

test("T5-9: Hostile/malformed OpenAlex payloads (null JSON, HTML captive portal), CJK title similarity & # BibTeX concat", async () => {
  const { auditPaperLive, computeTitleSimilarity, parseBibtex } = await requireModule(
    "citeguard-desk/js/openalex-client.js",
  );

  // 1. null JSON 200 body
  const nullRes = await auditPaperLive("10.1000/null-body", {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => null }),
    maxRetries: 0,
  });
  assert.equal(nullRes.ok, false);
  assert.match(nullRes.reason, /empty|malformed/i);

  // 2. HTML captive-portal 200 response (res.json() throws SyntaxError)
  const htmlPortalRes = await auditPaperLive("10.1000/captive-portal", {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => JSON.parse("<html><body>Sign in to Wi-Fi</body></html>"),
    }),
    maxRetries: 0,
  });
  assert.equal(htmlPortalRes.ok, false);
  assert.ok(htmlPortalRes.reason.length > 0);

  // 3. Identical CJK title similarity == 1
  assert.equal(computeTitleSimilarity("人工知能による医療診断", "人工知能による医療診断"), 1);

  // 4. #-concatenated BibTeX DOI parses without spurious space
  const parsed = parseBibtex('@article{k1, title={Foo}, doi={10.1000/} # {abc}}');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].doi, "10.1000/abc");
});

test("T5-10: BridgeWindowShim malformed input & replay fuzzing", async (t) => {
  let reg = null;
  let servers = null;
  let router = null;
  let shim = null;
  let client = null;
  t.after(async () => {
    try { client?.dispose(); } catch {}
    try { shim?.restore(); } catch {}
    try { router?.restore(); } catch {}
    await Promise.allSettled([
      servers ? servers.stopAll() : Promise.resolve(),
      reg ? reg.stop() : Promise.resolve(),
    ]);
  });

  reg = await startMockRegistryServer();
  servers = await startSwitchedTempServers();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { cloneData, validateData } = await requireModule("citeguard-desk/runtime/actions.js");
  const { ActionBridgeClient } = await requireModule("citeguard-desk/runtime/action-transport.js");

  shim = new BridgeWindowShim({
    pageOrigin: servers.venue.origin,
    originToDir: { [servers.desk.origin]: servers.desk.dir, [servers.venue.origin]: servers.venue.dir },
    validateActionModule: validateData,
    cloneActionData: cloneData,
  });
  shim.install();

  client = new ActionBridgeClient(
    `${servers.desk.origin}/bridge/action-bridge.html`,
    "CiteGuard Desk",
  );
  await client.connect();

  // 1. Whitespace-only query: "   " (minLength 3 passes schema, fails gracefully in auditPaperLive)
  const wsOut = await client.request("execute", {
    name: "audit_doi",
    args: { query: "   " },
    requestId: "t5-10-ws",
  });
  assert.equal(wsOut.ok, false);

  // 2. Oversized receiptJson (>55000 chars) rejected by inputSchema
  await assert.rejects(
    () =>
      client.request("execute", {
        name: "verify_integrity_receipt",
        args: { receiptJson: "x".repeat(55001) },
        requestId: "t5-10-oversized",
      }),
    /Invalid arguments\.receiptJson/i,
  );

  // 3. Invalid JSON to verify_integrity_receipt returns { ok: false } cleanly
  const badJsonOut = await client.request("execute", {
    name: "verify_integrity_receipt",
    args: { receiptJson: "{broken" },
    requestId: "t5-10-badjson",
  });
  assert.equal(badJsonOut.ok, false);
  assert.match(badJsonOut.reason, /Invalid receipt JSON/i);

  // 4. audit_doi with PII blocked by privacy guard
  const piiOut = await client.request("execute", {
    name: "audit_doi",
    args: { query: "alice@university.edu" },
    requestId: "t5-10-pii",
  });
  assert.equal(piiOut.ok, false);
  assert.equal(piiOut.blockedByPrivacyGuard, true);

  // 5. Duplicate requestId rejected as replay
  const okFirst = await client.request("execute", {
    name: "get_desk_state",
    args: {},
    requestId: "t5-10-replay-id",
  });
  assert.equal(okFirst.site, "CiteGuard Desk");
  await assert.rejects(
    () =>
      client.request("execute", {
        name: "get_desk_state",
        args: {},
        requestId: "t5-10-replay-id",
      }),
    /repeated request ID/i,
  );
});

// =============================================================================
// Challenger 2 Proposed Adversarial Tests (T5-V1 .. T5-S1)
// =============================================================================

test("T5-V1: VenueLedger XSS, javascript:/data: URL scheme & ?issn= param sanitization", async (t) => {
  const doc = await installSiteDom("venueledger", "http://localhost:8081/", { setWindow: true });
  const prevCreateElementNS = doc.createElementNS.bind(doc);
  doc.createElementNS = (_ns, tag) => new StubElement(tag);
  const shims = installWebComponentShims();
  t.after(() => {
    shims.restore();
    doc.createElementNS = prevCreateElementNS;
    doc.restoreWindow?.();
  });

  const { App } = await requireModule("venueledger/js/venue-app.js");
  const { lookupVenueLive } = await requireModule("venueledger/js/venue-client.js");
  const { fetchVenueMetadata } = await requireModule("packages/citeguard-badge/venueledger-badge.js");

  const hostileFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      id: "https://openalex.org/S777",
      display_name: '<img src=x onerror="alert(1)">',
      issn_l: "1932-6203",
      is_oa: true,
      is_in_doaj: true,
      apc_usd: 0,
      host_organization_name: "<script>alert(2)</script>",
      homepage_url: "data:text/html,<script>alert(1)</script>",
      works_count: 100,
    }),
  });

  const liveRes = await lookupVenueLive("1932-6203", { fetchImpl: hostileFetch });
  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.venue.homepageUrl, "");

  const badgeRes = await fetchVenueMetadata("1932-6203", {
    useCache: false,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: "https://openalex.org/S778",
        display_name: '<img src=x onerror="alert(1)">',
        issn_l: "1932-6203",
        is_oa: true,
        is_in_doaj: true,
        apc_usd: 0,
        homepage_url: "javascript:alert(1)",
      }),
    }),
  });
  assert.equal(badgeRes.data.homepageUrl, null);

  resetVenuePage(App, hostileFetch);
  await App.page.addVenueByQuery("1932-6203");
  const venueLinks = collectAllElements(doc.getElementById("venue-list")).filter(
    (el) => el.tag.toLowerCase() === "a",
  );
  assert.equal(
    venueLinks.some((a) => /^(javascript|data):/i.test(String(a.href).trim())),
    false,
  );
  const venueEls = collectAllElements(doc.getElementById("venue-list"));
  assert.equal(venueEls.some((el) => ["img", "script"].includes(el.tag.toLowerCase())), false);

  // ?issn=<script>alert(1)</script> param sets input value cleanly and renders error via textContent
  const paramRes = await App.page.initFromUrl(`?issn=${encodeURIComponent("<script>alert(1)</script>")}`);
  assert.equal(doc.getElementById("venue-input").value, "<script>alert(1)</script>");
  assert.ok(paramRes);
  const errEls = collectAllElements(doc.getElementById("venue-error"));
  assert.equal(errEls.some((el) => el.tag.toLowerCase() === "script"), false);
});

test("T5-V2: VenueLedger & Badge numeric/boolean integrity matrix (is_oa: null, apcUsd <0/NaN/Inf, bad counts)", async () => {
  const { lookupVenueLive } = await requireModule("venueledger/js/venue-client.js");
  const { fetchVenueMetadata } = await requireModule("packages/citeguard-badge/venueledger-badge.js");
  const { lookupDoi } = await requireModule("packages/citeguard-badge/citeguard-badge.js");

  const partialPayload = {
    id: "https://openalex.org/S12345",
    display_name: "Partial OpenAlex Source",
    issn_l: "1111-2222",
    is_oa: null,
    is_in_doaj: null,
    apc_usd: null,
    works_count: "bad",
    cited_by_count: "bad",
  };
  const partialFetch = async () => ({ ok: true, status: 200, json: async () => partialPayload });

  const vlPartial = await lookupVenueLive("1111-2222", { fetchImpl: partialFetch });
  const badgePartial = await fetchVenueMetadata("1111-2222", { fetchImpl: partialFetch, useCache: false });
  assert.equal(vlPartial.venue.grade, "U");
  assert.equal(vlPartial.venue.category, "UNKNOWN_OA_STATUS");
  assert.equal(badgePartial.data.grade, "U");
  assert.equal(badgePartial.data.category, "UNKNOWN_OA_STATUS");
  assert.equal(vlPartial.venue.worksCount, 0);
  assert.equal(badgePartial.data.worksCount, 0);
  assert.equal(badgePartial.data.citedByCount, 0);

  for (const badApc of [-50, Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = await lookupVenueLive("2222-3333", {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          id: "https://openalex.org/S222",
          display_name: "Bad APC Venue",
          issn_l: "2222-3333",
          is_oa: true,
          is_in_doaj: true,
          apc_usd: badApc,
        }),
      }),
    });
    assert.equal(res.venue.apcUsd, null);
    assert.equal(res.venue.grade, "A-");
  }

  const crBad = await lookupVenueLive("4444-5555", {
    fetchImpl: async (url) => {
      if (String(url).includes("api.openalex.org")) return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        json: async () => ({ message: { title: "CR Bad Count", counts: { "total-dois": "bad" } } }),
      };
    },
  });
  assert.equal(crBad.venue.worksCount, 0);

  const cgBad = await lookupDoi("10.1000/bad-counts", {
    useCache: false,
    fetchImpl: async (url) => {
      if (String(url).includes("api.openalex.org")) return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        json: async () => ({ message: { title: ["CR Paper"], "is-referenced-by-count": "bad" } }),
      };
    },
  });
  assert.equal(cgBad.citedByCount, 0);
});

test("T5-V3: VenueLedger local vault isolation, chain lock & malformed dossier fail-closed", async (t) => {
  const doc = await installSiteDom("venueledger", "http://localhost:8081/", { setWindow: true });
  t.after(() => doc.restoreWindow?.());

  const { App } = await requireModule("venueledger/js/venue-app.js");
  const { registerActions: registerBridge } = await requireModule("venueledger/bridge/bridge-actions.js");
  const { ActionRegistry } = await requireModule("venueledger/runtime/actions.js");

  resetVenuePage(App, async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      id: "https://openalex.org/S202381698",
      display_name: "PLOS ONE",
      issn_l: "1932-6203",
      is_oa: true,
      is_in_doaj: true,
      apc_usd: 2382,
      works_count: 1000,
    }),
  }));

  const capEl = doc.getElementById("grant-cap-usd");
  capEl.value = "2500";
  capEl.dispatch("input");
  const notesEl = doc.getElementById("private-notes");
  notesEl.value = "SECRET_GRANT_CAP_NOTE_XYZ";
  notesEl.dispatch("input");

  await App.page.addVenueByQuery("1932-6203");
  const seal = await App.page.exportVenueDossier({
    shortlistLabel: "Vault Isolation Dossier",
    expectedVersion: App.page.getState().version,
  });
  assert.equal(seal.ok, true);
  assert.equal(JSON.stringify(App.page.getState()).includes("SECRET_GRANT_CAP_NOTE_XYZ"), false);
  assert.equal(JSON.stringify(App.page.getState()).includes("2500"), false);
  assert.equal(JSON.stringify(seal.dossier).includes("SECRET_GRANT_CAP_NOTE_XYZ"), false);

  const reg = new ActionRegistry();
  const scope = { base: "http://localhost:8081", network: "venueledger_desk" };
  registerBridge({ register: reg.register.bind(reg, scope) });
  const getStateRef = reg.catalog(scope).find((c) => c.name === "get_ledger_state").ref;
  const verifyRef = reg.catalog(scope).find((c) => c.name === "verify_venue_dossier").ref;

  const bridgeState = await reg.execute(
    reg.prepare({ kind: "action", action: getStateRef, arguments: {} }),
    async () => true,
    "t5-v3-state",
  );
  assert.equal(JSON.stringify(bridgeState[0].result).includes("SECRET_GRANT_CAP_NOTE_XYZ"), false);

  for (const malformed of [{ bundle: null }, [null], [{ bundle: null }], []]) {
    const res = await reg.execute(
      reg.prepare({
        kind: "action",
        action: verifyRef,
        arguments: { dossierJson: JSON.stringify(malformed) },
      }),
      async () => true,
      `t5-v3-bad-${Math.random()}`,
    );
    assert.equal(res[0].result.ok, false);
  }
});

test("T5-V4: VenueLedger overlapping addVenueByQuery concurrency & SVG chart extreme scaling + keyboard activation", async (t) => {
  const doc = await installSiteDom("venueledger", "http://localhost:8081/", { setWindow: true });
  const prevCreateElementNS = doc.createElementNS.bind(doc);
  doc.createElementNS = (_ns, tag) => new StubElement(tag);
  t.after(() => {
    doc.createElementNS = prevCreateElementNS;
    doc.restoreWindow?.();
  });

  const { App } = await requireModule("venueledger/js/venue-app.js");

  let releaseSlow;
  resetVenuePage(App, async (url) => {
    const s = String(url);
    if (s.includes("api.openalex.org") && s.includes("1111-1111")) {
      return new Promise((resolve) => {
        releaseSlow = () =>
          resolve({
            ok: true,
            status: 200,
            json: async () => ({
              id: "https://openalex.org/S111",
              display_name: "Zero APC Diamond Journal",
              issn_l: "1111-1111",
              is_oa: true,
              is_in_doaj: true,
              apc_usd: 0,
              works_count: 100,
              host_organization_name: "Diamond Commons",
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
          display_name: "Unreported APC Journal",
          issn_l: "2222-2222",
          is_oa: true,
          is_in_doaj: true,
          apc_usd: null,
          works_count: 200,
          host_organization_name: "Unreported Press",
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });

  const btn = doc.getElementById("lookup-venue-btn");
  const pSlow = App.page.addVenueByQuery("1111-1111");
  const pFast = App.page.addVenueByQuery("2222-2222");
  await pFast;
  assert.equal(btn.disabled, true, "#lookup-venue-btn must stay disabled while slow lookup is still pending");
  releaseSlow();
  await pSlow;
  assert.equal(btn.disabled, false);

  const capEl = doc.getElementById("grant-cap-usd");
  capEl.value = "1000000";
  capEl.dispatch("input");
  App.page.renderChart();

  const chartEls = collectAllElements(doc.getElementById("chart-container"));
  const rects = chartEls.filter((el) => el.tag.toLowerCase() === "rect");
  assert.equal(rects.length, 2);
  for (const r of rects) {
    assert.ok(Number(r.getAttribute("width")) >= 8);
  }

  const barGroups = chartEls.filter((el) => el.tag.toLowerCase() === "g" && el.getAttribute("role") === "button");
  assert.equal(barGroups.length, 2);
  barGroups[0].dispatch("keydown", { key: "Enter" });
  assert.match(doc.getElementById("chart-inspect-note").textContent, /Zero APC Diamond Journal|Unreported APC Journal/);
  barGroups[1].dispatch("keydown", { key: " " });
  assert.match(doc.getElementById("chart-inspect-note").textContent, /Grade/);
  assert.equal(doc.getElementById("chart-inspect-note").getAttribute("aria-live"), "polite");
});

test("T5-B1: Community badges stale-response race (_requestSeq) & cleanDoi edge cases", async (t) => {
  const shims = installWebComponentShims();
  t.after(() => shims.restore());

  const { CiteGuardBadge, cleanDoi } = await requireModule("packages/citeguard-badge/citeguard-badge.js");

  // cleanDoi balanced parens & punctuation
  assert.equal(cleanDoi("(10.1016/S0140-6736(97)11096-0)).;"), "10.1016/S0140-6736(97)11096-0");

  // Stale response race
  let releaseSlow;
  const badge = new CiteGuardBadge();
  badge._attrs = { doi: "10.1000/slow", mode: "detailed" };
  badge.isConnected = true;
  if (!badge.shadowRoot && typeof badge.attachShadow === "function") {
    badge.attachShadow({ mode: "open" });
  }
  badge.getAttribute = (k) => (Object.hasOwn(badge._attrs, k) ? badge._attrs[k] : null);
  badge.setAttribute = (k, v) => {
    const oldVal = badge.getAttribute(k);
    badge._attrs[k] = String(v);
    badge.attributeChangedCallback(k, oldVal, String(v));
  };
  const events = [];
  badge.dispatchEvent = (e) => {
    events.push(e);
    return true;
  };
  badge.setFetch(async (url) => {
    if (String(url).includes("slow")) {
      return new Promise((resolve) => {
        releaseSlow = () =>
          resolve({
            ok: true,
            status: 200,
            json: async () => ({
              title: "Slow Stale Paper",
              publication_year: 2020,
              is_retracted: false,
              open_access: { is_oa: true, oa_url: "data:text/html,x" },
              referenced_works: [],
            }),
          });
      });
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        title: "Fast Winning Paper",
        publication_year: 2024,
        is_retracted: false,
        open_access: { is_oa: true, oa_url: "data:text/html,x" },
        referenced_works: [],
      }),
    };
  });

  const slowPromise = badge.refresh();
  badge.setAttribute("doi", "10.1000/fast");
  await new Promise((r) => setTimeout(r, 20));
  releaseSlow?.();
  await slowPromise;

  assert.equal(events.length, 1);
  assert.equal(events[0].detail.title, "Fast Winning Paper");
  const shadowLinks = collectAllElements(badge.shadowRoot).filter((el) => el.tag.toLowerCase() === "a");
  assert.equal(shadowLinks.length, 0, "data:text/html oa_url must be stripped");
});

test("T5-C1: citeguard-verifier.js prototype pollution, null-proto, 15k deep recursion & malformed JWK/sig attacks", async () => {
  const {
    canonicalizeJson,
    signArtifact,
    verifyArtifact,
    generateAttestationKeyPair,
  } = await requireModule("packages/citeguard-badge/citeguard-verifier.js");

  // 1. Prototype pollution JSON
  const polluted = JSON.parse('{"__proto__":{"polluted":true},"z":1,"a":2}');
  const kp = await generateAttestationKeyPair();
  const signedProto = await signArtifact(polluted, { keyPair: kp });
  const verifiedProto = await verifyArtifact(signedProto);
  assert.equal(verifiedProto.ok, true);
  assert.equal(({}).polluted, undefined);

  // 2. Object.create(null)
  const nullProto = Object.assign(Object.create(null), { b: 2, a: 1 });
  assert.equal(canonicalizeJson(nullProto), '{"a":1,"b":2}');

  // 3. Top-level toJSON() => undefined throws TypeError
  assert.throws(() => canonicalizeJson({ toJSON: () => undefined }), TypeError);

  // 4. 15,000-deep nested object in verifyArtifact returns { ok: false } without unhandled crash
  let deep = { leaf: 1 };
  for (let i = 0; i < 15000; i += 1) {
    deep = { next: deep };
  }
  const deepRes = await verifyArtifact({ payload: deep, sha256: "0".repeat(64), algorithm: "SHA-256" });
  assert.equal(deepRes.ok, false);

  // 5. Malformed JWK, 63-byte signature, and SHA-256 bundle carrying stray signature fields
  const valid = await signArtifact({ x: 1 }, { keyPair: kp });
  assert.equal((await verifyArtifact({ ...valid, publicKeyJwk: { ...valid.publicKeyJwk, crv: "P-384" } })).ok, false);
  assert.equal((await verifyArtifact({ ...valid, signature: Buffer.from(new Uint8Array(63)).toString("base64url") })).ok, false);
  assert.equal((await verifyArtifact({ ...valid, algorithm: "SHA-256" })).ok, false);
});

test("T5-C2: Chain reordering, genesis duplication & citeguard-verify CLI --file=/--chain= type confusion", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "cg-t5-c2-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const {
    generateAttestationKeyPair,
    signArtifact,
    verifyArtifactChain,
  } = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const cliPath = path.join(ROOT, "packages/citeguard-badge/bin/citeguard-verify.mjs");

  const kp = await generateAttestationKeyPair();
  const b0 = await signArtifact({ step: 0 }, { keyPair: kp });
  const b1 = await signArtifact({ step: 1 }, { keyPair: kp, prevSha256: b0.sha256 });

  const reordered = await verifyArtifactChain([b1, b0]);
  assert.equal(reordered.ok, false);
  assert.equal(reordered.brokenAtIndex, 0);

  const dupGenesis = await verifyArtifactChain([b0, b0]);
  assert.equal(dupGenesis.ok, false);
  assert.equal(dupGenesis.brokenAtIndex, 1);

  const singlePath = path.join(tmpDir, "single.json");
  const chainPath = path.join(tmpDir, "chain.json");
  writeFileSync(singlePath, JSON.stringify(b0), "utf8");
  writeFileSync(chainPath, JSON.stringify([b0, b1]), "utf8");

  // Valid = flags
  const okSingle = await runNode(cliPath, [`--file=${singlePath}`, "--json"]);
  assert.equal(okSingle.code, 0);
  assert.equal(JSON.parse(okSingle.stdout).ok, true);

  const okChain = await runNode(cliPath, [`--chain=${chainPath}`, "--json"]);
  assert.equal(okChain.code, 0);
  assert.equal(JSON.parse(okChain.stdout).ok, true);

  // Type confusion: array to --file, object to --chain
  const badFile = await runNode(cliPath, [`--file=${chainPath}`, "--json"]);
  assert.equal(badFile.code, 1);
  assert.equal(JSON.parse(badFile.stdout).ok, false);

  const badChain = await runNode(cliPath, [`--chain=${singlePath}`, "--json"]);
  assert.equal(badChain.code, 1);
  assert.equal(JSON.parse(badChain.stdout).ok, false);
});

test("T5-S1: scripts/switch_env.mjs custom port + multi-segment subpath + 60-char safeName() + asset drift --check", async (t) => {
  const ws = createTempWorkspace({ symlinkRef: true });
  t.after(() => ws.cleanup());

  const { safeName, parseExternalAgent } = await requireModule("scripts/switch_env.mjs");
  const switchScript = path.join(ws.repoDir, "scripts/switch_env.mjs");

  const deskUrl = "https://desk.example.org:8443/org-dept/sub-path-1234567890-extra-long-path/cg";
  const venueUrl = "https://venue.example.org:9443/portal/v2";

  const sw = await runNode(
    switchScript,
    ["production", "--ref", ws.refDir, "--desk-url", deskUrl, "--venue-url", venueUrl],
    { cwd: ws.repoDir },
  );
  assert.equal(sw.code, 0, `${sw.stdout}\n${sw.stderr}`);

  const chk = await runNode(
    switchScript,
    ["production", "--check", "--ref", ws.refDir, "--desk-url", deskUrl, "--venue-url", venueUrl],
    { cwd: ws.repoDir },
  );
  assert.equal(chk.code, 0, `${chk.stdout}\n${chk.stderr}`);

  const expectedDeskTool = safeName(parseExternalAgent(`${deskUrl}/citeguard_desk`).agentName);
  assert.equal(expectedDeskTool.length, 60);
  const venueHocon = readFileSync(path.join(ws.repoDir, "venueledger/venueledger_desk.hocon"), "utf8");
  assert.ok(venueHocon.includes(`ask ${expectedDeskTool} with the DOI or title`));

  const deskApp = readFileSync(path.join(ws.repoDir, "citeguard-desk/js/desk-app.js"), "utf8");
  assert.ok(deskApp.includes(`${deskUrl}/citeguard-badge.js`));

  // build_network.mjs --check passes on both switched sites
  for (const [hoconRel, manRel] of [
    ["citeguard-desk/citeguard_desk.hocon", "citeguard-desk/agent-manifest.json"],
    ["venueledger/venueledger_desk.hocon", "venueledger/agent-manifest.json"],
  ]) {
    const bn = await runNode(
      BUILD_NETWORK_SCRIPT,
      [path.join(ws.repoDir, hoconRel), "--manifest", path.join(ws.repoDir, manRel), "--check"],
      { cwd: ws.repoDir },
    );
    assert.equal(bn.code, 0, `${bn.stdout}\n${bn.stderr}`);
  }

  // 1-byte asset drift in venueledger/venueledger-badge.js fails --check non-destructively
  const badgeCopyPath = path.join(ws.repoDir, "venueledger/venueledger-badge.js");
  const drifted = `${readFileSync(badgeCopyPath, "utf8")} `;
  writeFileSync(badgeCopyPath, drifted, "utf8");
  const driftChk = await runNode(
    switchScript,
    ["production", "--check", "--ref", ws.refDir, "--desk-url", deskUrl, "--venue-url", venueUrl],
    { cwd: ws.repoDir },
  );
  assert.equal(driftChk.code, 1);
  assert.match(driftChk.stderr, /stale|mismatch/i);
  assert.equal(readFileSync(badgeCopyPath, "utf8"), drifted, "--check must not mutate drifted file");
});
