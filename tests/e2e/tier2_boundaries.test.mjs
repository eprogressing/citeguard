// Tier 2: Boundary, Corner Case, Error Handling & Security Invariant Tests
// Run: /opt/homebrew/bin/node --test tests/e2e/tier2_boundaries.test.mjs
//
// Runner Invariant: Top-level static imports ONLY from node:* built-ins, ./helpers.mjs, and ./mock_servers.mjs.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BUILD_NETWORK_SCRIPT,
  ROOT,
  assertFileExists,
  createTempWorkspace,
  installSiteDom,
  installWebComponentShims,
  readWorkspaceFile,
  readWorkspaceJson,
  requireModule,
  resetDeskPage,
  resetVenuePage,
  runNode,
} from "./helpers.mjs";
import {
  installFetchRouter,
  startMockLlmServer,
  startMockRegistryServer,
} from "./mock_servers.mjs";

function withWatchdog(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// =============================================================================
// Area 1: OpenAlex/Crossref, BibTeX & Venue Boundaries (F5, F11)
// =============================================================================

test("T2-1: HTTP 429 on 2nd-hop OpenAlex filter query fails honest (never returns VERIFIED_CLEAN)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { auditPaperLive } = await requireModule("citeguard-desk/js/openalex-client.js");
  const res = await auditPaperLive("10.9999/scan-429", { fetchImpl: router.fetch });
  assert.equal(res.ok, true);
  assert.notEqual(
    res.paper.verdict,
    "VERIFIED_CLEAN",
    "F5: HTTP 429 during 2nd-hop reference scan MUST NOT claim VERIFIED_CLEAN",
  );
  assert.match(
    `${res.paper.verdict} ${(res.paper.reasons || []).join(" ")}`,
    /INCOMPLETE|PARTIAL|429|failed|unverified/i,
  );
});

test("T2-2: HTTP 500 on 2nd-hop OpenAlex filter query fails honest (REFERENCE_SCAN_INCOMPLETE / PARTIAL_SCAN)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { auditPaperLive } = await requireModule("citeguard-desk/js/openalex-client.js");
  const res = await auditPaperLive("10.9999/scan-500", { fetchImpl: router.fetch });
  assert.equal(res.ok, true);
  assert.notEqual(
    res.paper.verdict,
    "VERIFIED_CLEAN",
    "F5: HTTP 500 during 2nd-hop reference scan MUST NOT claim VERIFIED_CLEAN",
  );
});

test("T2-3: AbortSignal.timeout prevents indefinite hang on unresponsive OpenAlex endpoints", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { auditPaperLive } = await requireModule("citeguard-desk/js/openalex-client.js");
  const { lookupVenueLive } = await requireModule("venueledger/js/venue-client.js");

  // Run concurrently with a 12s watchdog so default AbortSignal.timeout(8000|10000) passes even if timeoutMs isn't honored,
  // while both endpoints truly hang (10.9999%2Fhang-timeout and issn:9999-9999) when AbortSignal.timeout is absent.
  const [paperSettled, venueSettled] = await Promise.allSettled([
    withWatchdog(
      auditPaperLive("10.9999/hang-timeout", { fetchImpl: router.fetch, timeoutMs: 250 }),
      12000,
      "F5: auditPaperLive hung indefinitely without AbortSignal.timeout",
    ),
    withWatchdog(
      lookupVenueLive("9999-9999", { fetchImpl: router.fetch, timeoutMs: 250 }),
      12000,
      "F11: lookupVenueLive hung indefinitely without AbortSignal.timeout",
    ),
  ]);

  const errors = [];
  if (paperSettled.status === "rejected") {
    errors.push(paperSettled.reason?.message || String(paperSettled.reason));
  } else {
    assert.equal(paperSettled.value.ok, false);
    const paperReason = String(paperSettled.value.reason || "");
    assert.doesNotMatch(
      paperReason,
      /not found|404/i,
      "F5: 404 response on 10.9999/hang-timeout must never masquerade as timeout",
    );
    assert.match(
      paperReason,
      /(?:^|[^-])\btimeout\b|timed out|\babort/i,
      "F5: auditPaperLive failure reason must reflect timeout/abort (not hyphenated DOI substring)",
    );
  }
  if (venueSettled.status === "rejected") {
    errors.push(venueSettled.reason?.message || String(venueSettled.reason));
  } else {
    assert.equal(venueSettled.value.ok, false);
    const venueReason = String(venueSettled.value.reason || "");
    assert.doesNotMatch(
      venueReason,
      /not found|404/i,
      "F11: 404 response on issn:9999-9999 must never masquerade as timeout",
    );
    assert.match(
      venueReason,
      /(?:^|[^-])\btimeout\b|timed out|\babort/i,
      "F11: lookupVenueLive failure reason must reflect timeout/abort",
    );
  }
  if (errors.length > 0) {
    assert.fail(errors.join("; "));
  }
});

test("T2-4: >45 referenced works are chunked and catch retracted reference at index #80", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { auditPaperLive } = await requireModule("citeguard-desk/js/openalex-client.js");
  const res = await auditPaperLive("10.9999/many-refs-contaminated", { fetchImpl: router.fetch });
  assert.equal(res.ok, true);
  assert.equal(res.paper.referencesTotal, 95);
  assert.equal(res.paper.referencesScanned, 95, "F5: must chunk and scan all 95 references (not truncate at 45)");
  assert.equal(res.paper.verdict, "CONTAMINATED_2ND_HOP");
  assert.equal(res.paper.retractedReferences.length, 1);
});

test("T2-5: nested-brace & single-line BibTeX parsing + batch >8 entry truncation notice", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { parseBibtex, auditBibtexBatchLive } = await requireModule("citeguard-desk/js/openalex-client.js");
  const singleLine = `@article{k1,title={A {Nested {Braces}} Study},doi={10.1/a}} @article{k2,title="Two",doi="10.1/b"}`;
  const parsed = parseBibtex(singleLine);
  assert.equal(parsed.length, 2, "F5: single-line BibTeX must parse both entries");
  assert.equal(parsed[0].doi, "10.1/a");
  assert.match(parsed[0].title, /Nested.*Braces.*Study/);
  assert.equal(parsed[1].doi, "10.1/b");
  assert.equal(parsed[1].title, "Two");

  // >8 entries batch truncation notice
  const tenEntries = Array.from({ length: 10 }, (_, i) => `@article{b${i + 1}, title={Batch Paper ${i + 1}}, doi={10.1/batch-${i + 1}}}`).join("\n");
  const batch = await auditBibtexBatchLive(tenEntries, { fetchImpl: router.fetch, limit: 8 });
  assert.equal(batch.ok, true);
  assert.equal(batch.summary.totalParsed, 10);
  assert.equal(batch.summary.auditedCount, 8);
  assert.ok(
    batch.summary.truncated === true ||
      batch.summary.truncatedCount === 2 ||
      Boolean(batch.summary.truncationNotice || batch.notice || batch.warning),
    "F5: batch >8 entries must expose explicit truncation flag/notice",
  );
});

test("T2-6: VenueLedger apcUsd === null must NOT receive A+ DIAMOND_OR_DOAJ_OA (separates $0 from unreported)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { lookupVenueLive, gradeVenueTransparency } = await requireModule("venueledger/js/venue-client.js");
  const res = await lookupVenueLive("2000-0001", { fetchImpl: router.fetch });
  assert.equal(res.ok, true);
  assert.equal(res.venue.isOa, true);
  assert.equal(res.venue.isInDoaj, true);
  assert.equal(res.venue.apcUsd, null);
  assert.notEqual(res.venue.grade, "A+", "F11: apcUsd === null must NEVER be graded A+ Diamond OA");
  assert.notEqual(res.venue.category, "DIAMOND_OR_DOAJ_OA");

  const direct = gradeVenueTransparency({
    isOa: true,
    isInDoaj: true,
    apcUsd: null,
    worksCount: 600,
    twoYearMeanCitedness: 2.2,
    hIndex: 25,
  });
  assert.notEqual(direct.grade, "A+");
  assert.match(direct.signals.join(" "), /unreported|not reported|unknown/i);
});

test("T2-7: low-similarity title match warning and empty/invalid query handling", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { auditPaperLive } = await requireModule("citeguard-desk/js/openalex-client.js");
  const { lookupVenueLive } = await requireModule("venueledger/js/venue-client.js");

  assert.equal((await auditPaperLive("", { fetchImpl: router.fetch })).ok, false);
  assert.equal((await lookupVenueLive("", { fetchImpl: router.fetch })).ok, false);

  const mismatched = await auditPaperLive("completely unrelated query mismatched title", { fetchImpl: router.fetch });
  assert.equal(mismatched.ok, true);
  assert.ok(
    mismatched.paper.titleMatchWarning ||
      mismatched.paper.titleMismatchWarning ||
      mismatched.paper.lowTitleSimilarity ||
      (typeof mismatched.paper.titleMatchSimilarity === "number" && mismatched.paper.titleMatchSimilarity < 0.6) ||
      mismatched.paper.reasons?.some((r) => /title.?match|overlap|mismatch|similarity|confidence|verify/i.test(r)),
    "F5: low-similarity title search result must emit explicit title-match warning",
  );
});

// =============================================================================
// Area 2: Crypto, Tamper & Optimistic Concurrency (F3, F6, F12)
// =============================================================================

test("T2-8: 1-byte tamper in CiteGuard Desk receipt fails verifyArtifact, verify_integrity_receipt, and CLI", async (t) => {
  let reg = null;
  let router = null;
  let tmpDir = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
    try { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "cg-tamper-r-"));

  await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { App } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(App, router.fetch);
  const add = await App.page.addPaperByQuery("10.1038/nature14539");
  const sealed = await App.page.sealIntegrityReceipt({ manuscriptLabel: "Tamper Check", expectedVersion: add.version });
  assert.equal(sealed.ok, true);

  const tampered = structuredClone(sealed.receipt);
  tampered.payload.manuscriptLabel = "Tamper Checl"; // 1-byte flip!

  const verifier = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const vRes = await verifier.verifyArtifact(tampered);
  assert.equal(vRes.ok, false);
  assert.equal(vRes.sha256Match, false);

  const deskVerifier = await requireModule("citeguard-desk/js/verifier.js");
  const dvRes = await deskVerifier.verifyArtifact(tampered);
  assert.equal(dvRes.ok, false);

  const cliPath = assertFileExists("packages/citeguard-badge/bin/citeguard-verify.mjs");
  const tamperedFile = path.join(tmpDir, "tampered-receipt.json");
  writeFileSync(tamperedFile, JSON.stringify(tampered, null, 2), "utf8");
  const cliRes = await runNode(cliPath, ["--file", tamperedFile]);
  assert.notEqual(cliRes.code, 0, "CLI citeguard-verify.mjs must exit non-zero on 1-byte tamper");
});

test("T2-9: 1-byte tamper in VenueLedger dossier fails verifyArtifact, verify_venue_dossier, and CLI", async (t) => {
  let reg = null;
  let router = null;
  let tmpDir = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
    try { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "cg-tamper-d-"));

  await installSiteDom("venueledger", "http://localhost:8081/");
  const { App } = await requireModule("venueledger/js/venue-app.js");
  resetVenuePage(App, router.fetch);
  const add = await App.page.addVenueByQuery("1932-6203");
  const exported = await App.page.exportVenueDossier({ shortlistLabel: "Tamper Venue", expectedVersion: add.version });
  assert.equal(exported.ok, true);
  assert.ok(exported.dossier.payload, "F12: dossier must include payload for verification");

  const tampered = structuredClone(exported.dossier);
  tampered.payload.shortlistLabel = "Tamper Venuu"; // 1-byte flip!

  const verifier = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const vRes = await verifier.verifyArtifact(tampered);
  assert.equal(vRes.ok, false);
  assert.equal(vRes.sha256Match, false);

  const { registerActions } = await requireModule("venueledger/site-actions.js");
  const { ActionRegistry } = await requireModule("venueledger/runtime/actions.js");
  const registry = new ActionRegistry();
  const scope = { base: "http://localhost:8081", network: "venueledger_desk" };
  await registerActions({ register: registry.register.bind(registry, scope) });
  const verifyAction = [...registry.entries.values()].find((e) => e.name === "verify_venue_dossier");
  assert.ok(verifyAction, "F14: verify_venue_dossier must be registered");
  const actOut = await verifyAction.execute({ dossierJson: JSON.stringify(tampered) });
  assert.equal(actOut.ok, false);

  const cliPath = assertFileExists("packages/citeguard-badge/bin/citeguard-verify.mjs");
  const tamperedFile = path.join(tmpDir, "tampered-dossier.json");
  writeFileSync(tamperedFile, JSON.stringify(tampered, null, 2), "utf8");
  const cliRes = await runNode(cliPath, ["--file", tamperedFile]);
  assert.notEqual(cliRes.code, 0);
});

test("T2-10: broken hash-chain (prevSha256 mismatch) fails verifyArtifactChain at exact brokenAtIndex", async () => {
  const v = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const kp = await v.generateAttestationKeyPair();
  const b0 = await v.signArtifact({ n: 0 }, { keyPair: kp, prevSha256: null });
  const b1 = await v.signArtifact({ n: 1 }, { keyPair: kp, prevSha256: b0.sha256 });
  const b2 = await v.signArtifact({ n: 2 }, { keyPair: kp, prevSha256: b1.sha256 });

  const brokenLink = [b0, { ...b1, prevSha256: "0".repeat(64) }, b2];
  const res1 = await v.verifyArtifactChain(brokenLink);
  assert.equal(res1.ok, false);
  assert.equal(res1.brokenAtIndex, 1);

  const brokenPayload = [{ ...b0, payload: { n: 999 } }, b1, b2];
  const res0 = await v.verifyArtifactChain(brokenPayload);
  assert.equal(res0.ok, false);
  assert.equal(res0.brokenAtIndex, 0);
});

test("T2-11: forged SHA-256 with stale ECDSA P-256 signature fails signatureVerified", async () => {
  const v = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const kp = await v.generateAttestationKeyPair();
  const bundle = await v.signArtifact({ verdict: "RETRACTED" }, { keyPair: kp });

  const forgedPayload = { verdict: "VERIFIED_CLEAN" };
  const forged = {
    ...bundle,
    payload: forgedPayload,
    canonicalJson: v.canonicalizeJson(forgedPayload),
    sha256: await v.computeCanonicalSha256(forgedPayload),
    // old signature retained!
  };
  const res = await v.verifyArtifact(forged);
  assert.equal(res.ok, false);
  assert.equal(res.sha256Match, true);
  assert.equal(res.signatureVerified, false);
});

test("T2-12: stale expectedVersion refuses seal_integrity_receipt and export_venue_dossier cleanly", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { App: DeskApp } = await requireModule("citeguard-desk/js/desk-app.js");
  const { AssistantMount: DeskMount } = await requireModule("citeguard-desk/site.js");
  resetDeskPage(DeskApp, router.fetch);
  await DeskApp.page.addPaperByQuery("10.1038/nature14539");

  const staleDesk = await DeskApp.page.sealIntegrityReceipt({ manuscriptLabel: "Test", expectedVersion: 0 });
  assert.equal(staleDesk.ok, false);
  assert.equal(DeskApp.page.receipts.length, 0);
  const deskDlg = DeskMount.dialogContent({
    action: "seal_integrity_receipt",
    origin: "http://127.0.0.1:8080",
    effect: "irreversible",
    arguments: { manuscriptLabel: "Test", expectedVersion: 0 },
  });
  assert.ok(deskDlg.refusal);

  await installSiteDom("venueledger", "http://localhost:8081/");
  const { App: VenueApp } = await requireModule("venueledger/js/venue-app.js");
  const { AssistantMount: VenueMount } = await requireModule("venueledger/site.js");
  resetVenuePage(VenueApp, router.fetch);
  await VenueApp.page.addVenueByQuery("1932-6203");

  const staleVenue = await VenueApp.page.exportVenueDossier({ shortlistLabel: "Test", expectedVersion: 0 });
  assert.equal(staleVenue.ok, false);
  assert.equal(VenueApp.page.dossiers.length, 0);
  const venueDlg = VenueMount.dialogContent({
    action: "export_venue_dossier",
    origin: "http://localhost:8081",
    effect: "irreversible",
    arguments: { shortlistLabel: "Test", expectedVersion: 0 },
  });
  assert.ok(venueDlg.refusal);
});

test("T2-13: AssistantMount.review refuses bundled CRUSE form items containing DIALOGS actions", async () => {
  await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { AssistantMount } = await requireModule("citeguard-desk/site.js");

  await assert.rejects(
    () =>
      AssistantMount.review([
        { action: "add_paper_to_audit", origin: "http://127.0.0.1:8080", effect: "write", arguments: { query: "10.1/a" } },
        { action: "seal_integrity_receipt", origin: "http://127.0.0.1:8080", effect: "irreversible", arguments: { manuscriptLabel: "X", expectedVersion: 1 } },
      ]),
    /Nothing ran/,
  );
});

// =============================================================================
// Area 3: Actions, Policy, Schema, Bridge & BYOK/PII (F7, F8, F13, F14)
// =============================================================================

test("T2-14: ActionRegistry rejects unsupported schema keywords (pattern/oneOf), depth > 8, >64KB & prototype keys", async () => {
  const { ActionRegistry, cloneData } = await requireModule("citeguard-desk/runtime/actions.js");
  const reg = new ActionRegistry();
  const scope = { base: "http://127.0.0.1:8080", network: "citeguard_desk" };

  assert.throws(() => {
    reg.register(scope, {
      name: "bad_pattern",
      description: "Invalid schema",
      effect: "read",
      inputSchema: { type: "object", properties: { q: { type: "string", pattern: "^[a-z]+$" } } },
      execute: () => ({}),
    });
  }, /Unsupported action schema keyword/);

  assert.throws(() => {
    reg.register(scope, {
      name: "bad_oneof",
      description: "Invalid schema",
      effect: "read",
      inputSchema: { type: "object", oneOf: [{ type: "object" }] },
      execute: () => ({}),
    });
  }, /Unsupported action schema keyword/);

  const huge = { s: "a".repeat(70000) };
  assert.throws(() => cloneData(huge), /64|size|large|exceed/i);

  const protoObj = JSON.parse('{"__proto__": {"polluted": true}}');
  assert.throws(() => cloneData(protoObj), /__proto__|key|unsafe|forbidden/i);
});

test("T2-15: Engine.resolveRemote refuses unlisted allowed_peers and fails closed on missing network name", async (t) => {
  let reg = null;
  let router = null;
  let mockPartner = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([
      reg ? reg.stop() : Promise.resolve(),
      mockPartner
        ? (() => {
            mockPartner.closeAllConnections?.();
            return new Promise((r) => mockPartner.close(r));
          })()
        : Promise.resolve(),
    ]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { Engine } = await requireModule("citeguard-desk/runtime/engine.js");
  const engine = new Engine({ originUrl: "http://127.0.0.1:8080", byokKey: "sk-test" });
  engine.top = {
    base: "http://127.0.0.1:8080",
    manifest: {
      peer_policy: { mode: "closed" },
      allowed_peers: ["http://localhost:8081"],
    },
  };

  await assert.rejects(
    () =>
      engine.resolveRemote("https://evil.example.org/steal_net", [], null, {
        peer_policy: { mode: "closed" },
        allowed_peers: ["http://localhost:8081"],
      }),
    /allowed_peers/,
  );

  // Also test exact network matching fails closed when partner has wrong network name
  const http = await import("node:http");
  mockPartner = http.createServer((req, res) => {
    if (req.url === "/agent-manifest.json") {
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end(JSON.stringify({ networks: [{ name: "only_this_network", hocon: "./net.json" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockPartner.listen(0, "127.0.0.1", r));
  const partnerOrigin = `http://127.0.0.1:${mockPartner.address().port}`;

  await assert.rejects(
    () =>
      engine.resolveRemote(`${partnerOrigin}/nonexistent_network`, [], null, {
        peer_policy: { mode: "closed" },
        allowed_peers: [partnerOrigin],
      }),
    /No published network named/,
  );
});

test("T2-16: Bridge enforces callerOrigins filtering, requestId replay rejection, and non-read popup boundary", async (t) => {
  let tmpSite = null;
  let srv = null;
  let shim = null;
  let client = null;
  t.after(async () => {
    try { client?.dispose(); } catch {}
    try { shim?.restore(); } catch {}
    await Promise.allSettled([
      srv
        ? (() => {
            srv.closeAllConnections?.();
            return new Promise((r) => srv.close(r));
          })()
        : Promise.resolve(),
    ]);
    try { if (tmpSite) rmSync(tmpSite, { recursive: true, force: true }); } catch {}
  });

  const { cloneData, validateData } = await requireModule("citeguard-desk/runtime/actions.js");
  const helpersMod = await import("./helpers.mjs");
  const http = await import("node:http");

  // Create a temp bridge site with a restricted callerOrigins action and a write bridge action
  tmpSite = mkdtempSync(path.join(os.tmpdir(), "cg-bridge-sec-"));

  const bridgeDir = path.join(tmpSite, "bridge");
  const runtimeDir = path.join(tmpSite, "runtime");
  const { mkdirSync, cpSync } = await import("node:fs");
  mkdirSync(bridgeDir, { recursive: true });
  cpSync(path.join(ROOT, "citeguard-desk/runtime"), runtimeDir, { recursive: true });
  writeFileSync(path.join(bridgeDir, "action-bridge.html"), "<!doctype html><script type=\"module\" src=\"../runtime/action-bridge.js\"></script>", "utf8");
  writeFileSync(
    path.join(bridgeDir, "agent-manifest.json"),
    JSON.stringify({ networks: [{ name: "sec_net" }], actions: { version: 1, module: "./bridge-actions.js" } }),
    "utf8",
  );
  writeFileSync(
    path.join(bridgeDir, "bridge-actions.js"),
    `export function registerActions(actions) {
      actions.register({
        name: "public_read",
        description: "Public read",
        effect: "read",
        availability: "bridge",
        callerOrigins: ["*"],
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => ({ ok: true })
      });
      actions.register({
        name: "restricted_read",
        description: "Restricted read",
        effect: "read",
        availability: "bridge",
        callerOrigins: ["https://allowed-only.example"],
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => ({ secret: 1 })
      });
      actions.register({
        name: "bridge_write",
        description: "Write requires popup",
        effect: "write",
        availability: "bridge",
        callerOrigins: ["*"],
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        execute: () => ({ wrote: true })
      });
    }`,
    "utf8",
  );

  srv = http.createServer(async (req, res) => {
    const file = path.join(tmpSite, req.url.split("?")[0]);
    try {
      const body = await readWorkspaceFile(file);
      res.writeHead(200, { "Content-Type": file.endsWith(".json") ? "application/json" : "text/html" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${srv.address().port}`;

  shim = new helpersMod.BridgeWindowShim({
    pageOrigin: "http://localhost:8081",
    originToDir: { [origin]: tmpSite },
    validateActionModule: validateData,
    cloneActionData: cloneData,
  });
  shim.install();

  const { ActionBridgeClient } = await requireModule("citeguard-desk/runtime/action-transport.js");
  client = new ActionBridgeClient(`${origin}/bridge/action-bridge.html`, "SecTest");
  try {
    await client.connect(false);

    const catalog = await client.request("catalog");
    assert.equal(catalog.some((a) => a.name === "public_read"), true);
    assert.equal(catalog.some((a) => a.name === "restricted_read"), false, "callerOrigins restriction must hide action");

    // Duplicate requestId replay must be rejected
    const first = await client.request("execute", { name: "public_read", args: {}, requestId: "req-dup-1" });
    assert.deepEqual(first, { ok: true });
    await assert.rejects(
      () => client.request("execute", { name: "public_read", args: {}, requestId: "req-dup-1" }),
      /repeated|Invalid/i,
    );

    // Calling write action inside hidden iframe must be rejected
    await assert.rejects(
      () => client.request("execute", { name: "bridge_write", args: {}, requestId: "req-write-1" }),
      /confirmation window/i,
    );
  } finally {
    client.dispose();
    shim.restore();
  }
});

test("T2-17: Zero-key BYOK graceful degradation refuses outbound LLM calls without leaking 'demo'", async () => {
  const { LlmClient } = await requireModule("citeguard-desk/runtime/llm.js");
  const clientEmpty = new LlmClient({ baseUrl: "https://api.otari.ai/api/v1", apiKey: "", mock: false });
  await assert.rejects(
    () => clientEmpty.chat({ model: "alibaba/qwen3.8-flash", messages: [{ role: "user", content: "hi" }] }),
    /key is required/i,
  );

  const clientDemo = new LlmClient({ baseUrl: "https://api.otari.ai/api/v1", apiKey: "demo", mock: false });
  await assert.rejects(
    () => clientDemo.chat({ model: "alibaba/qwen3.8-flash", messages: [{ role: "user", content: "hi" }] }),
    /key is required/i,
  );
});

test("T2-18: build_network.mjs rejects publisher_funded with same byok_router, and LlmClient blocks unpublished models", async (t) => {
  let tmp = null;
  let llm = null;
  t.after(async () => {
    await Promise.allSettled([llm ? llm.stop() : Promise.resolve()]);
    try { tmp?.cleanup(); } catch {}
  });

  tmp = createTempWorkspace({ symlinkRef: false });

  const manifestPath = path.join(tmp.repoDir, "citeguard-desk/agent-manifest.json");
  const manifest = JSON.parse(await readWorkspaceFile(manifestPath));
  manifest.llm_router = {
    base_url: "https://api.otari.ai/api/v1",
    mock: false,
    publisher_funded: true,
    byok_router: "https://api.otari.ai/api/v1",
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  const res = await runNode(BUILD_NETWORK_SCRIPT, [
    path.join(tmp.repoDir, "citeguard-desk/citeguard_desk.hocon"),
    "--manifest",
    manifestPath,
    "--check",
  ]);
  assert.notEqual(res.code, 0, "publisher_funded === true with byok_router === base_url must fail build_network.mjs");

  llm = await startMockLlmServer(async () => ({ content: "ok" }), { models: ["allowed-model-only"] });
  const { assertModelForRouter, isPublishedModel } = await requireModule("citeguard-desk/runtime/model.js");
  assert.throws(
    () => assertModelForRouter("mock-1", false, "api.otari.ai"),
    /model is required/i,
  );
  const modelsRes = await fetch(`${llm.baseUrl}/models`);
  const modelsJson = await modelsRes.json();
  const available = (modelsJson.data || []).map((m) => m.id);
  assert.equal(isPublishedModel("unpublished-model-xyz", available), false);
  assert.equal(isPublishedModel("allowed-model-only", available), true);
});

test("T2-19: active PII / secret egress scanner rejects emails, API keys, and >=18-char vault note overlaps", async () => {
  const v = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const vaultNotes = "Unpublished randomized trial cohort identifier DELTA-9921 at Hospital X";

  const cases = [
    "Contact researcher@university.edu for data",
    "Use OpenAI token sk-proj-9999999999999999",
    "Use Otari token otk_v1_eu_1234567890abcdef",
    "Use Google key AIzaSyD1234567890abcdef",
    "Use Groq key gsk_1234567890abcdefghij",
    "Ask partner about randomized trial cohort identifier DELTA-9921",
  ];
  for (const input of cases) {
    const res = v.scanTextForSensitivePatterns(input, vaultNotes);
    assert.equal(res.safe, false, `Expected scanTextForSensitivePatterns to flag: ${input}`);
    assert.ok(res.findings.length >= 1);
  }
});

test("T2-20: remote composition cycle/depth and per-turn budget caps fail closed with 'Skipped ...'", async () => {
  const { RemoteRegistry } = await requireModule("citeguard-desk/runtime/remote.js");
  const { consumeRemoteBudget } = await requireModule("citeguard-desk/runtime/runner.js");

  const reg = new RemoteRegistry({ maxDepth: 5 });
  assert.throws(
    () => reg.checkCycle(["http://127.0.0.1:8080::citeguard_desk"], "http://127.0.0.1:8080", "citeguard_desk"),
    (err) => err.code === "COMPOSITION_CYCLE",
  );
  assert.throws(
    () => reg.checkCycle(["a", "b", "c", "d", "e"], "http://x.example", "net"),
    (err) => err.code === "COMPOSITION_DEPTH",
  );

  const comp = {
    remoteCalls: 0,
    peerCalls: new Map(),
    maxRemoteCalls: 4,
    maxCallsPerPeer: 1,
    deadline: Date.now() + 30000,
  };
  assert.equal(consumeRemoteBudget(comp, "http://localhost:8081::venueledger_desk", "VenueLedger"), null);
  assert.match(consumeRemoteBudget(comp, "http://localhost:8081::venueledger_desk", "VenueLedger") || "", /already consulted/i);

  const { dispatchToolCall } = await requireModule("citeguard-desk/runtime/runner.js");
  const { TraceBus } = await requireModule("citeguard-desk/runtime/trace.js");
  const skipped = await dispatchToolCall(
    {
      baseOrigin: "http://127.0.0.1:8080",
      displayOrigin: "127.0.0.1:8080",
      trace: new TraceBus(),
      composition: comp,
      requestConsent: async () => "allow",
    },
    { kind: "remote", url: "http://localhost:8081/venueledger_desk", label: "VenueLedger" },
    { request: "Check ISSN 1932-6203" },
    null,
    [],
  );
  assert.match(skipped, /^Skipped VenueLedger:/);
});

// =============================================================================
// Area 4: Badge & Switcher Boundaries (F1, F2, F17)
// =============================================================================

test("T2-21: <citeguard-badge> missing/malformed DOI and 404/500 responses fail gracefully without throwing", async (t) => {
  let reg = null;
  let router = null;
  let wc = null;
  t.after(async () => {
    try { wc?.restore(); } catch {}
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });
  wc = installWebComponentShims();

  await requireModule("packages/citeguard-badge/citeguard-badge.js");

  const mEmpty = wc.mountComponent("citeguard-badge", {});
  const evEmpty = await mEmpty.waitForEvent("citeguard-verified");
  assert.ok(evEmpty.detail.error);
  assert.match(mEmpty.shadowRoot.textContent, /Missing|doi/i);

  const m404 = wc.mountComponent("citeguard-badge", { doi: "10.9999/does-not-exist-anywhere" });
  const ev404 = await m404.waitForEvent("citeguard-verified");
  assert.ok(ev404.detail.error);
});

test("T2-22: <venueledger-badge> missing/invalid ISSN and 404 responses fail gracefully and emit error event", async (t) => {
  let reg = null;
  let router = null;
  let wc = null;
  t.after(async () => {
    try { wc?.restore(); } catch {}
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });
  wc = installWebComponentShims();

  await requireModule("packages/citeguard-badge/venueledger-badge.js");

  const mBad = wc.mountComponent("venueledger-badge", { issn: "not-a-valid-issn" });
  const evBad = await mBad.waitForEvent("venueledger-verified");
  assert.ok(evBad.detail.error);

  const m404 = wc.mountComponent("venueledger-badge", { issn: "0000-0000" });
  const ev404 = await m404.waitForEvent("venueledger-verified");
  assert.ok(ev404.detail.error);
});

test("T2-23: <citeguard-badge> & <venueledger-badge> abort hanging OpenAlex calls cleanly (timeout)", async (t) => {
  let reg = null;
  let router = null;
  let wc = null;
  t.after(async () => {
    try { wc?.restore(); } catch {}
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });
  wc = installWebComponentShims();

  await requireModule("packages/citeguard-badge/citeguard-badge.js");
  await requireModule("packages/citeguard-badge/venueledger-badge.js");

  const mCg = wc.mountComponent("citeguard-badge", { doi: "10.9999/hang-timeout", timeout: "250" });
  const evCg = await withWatchdog(
    mCg.waitForEvent("citeguard-verified"),
    2500,
    "F1: <citeguard-badge> hung without AbortSignal.timeout",
  );
  assert.match(
    String(evCg.detail.error || ""),
    /timeout|abort|timed out/i,
    "F1: <citeguard-badge> error must reflect timeout/abort (404 must not masquerade as timeout)",
  );

  const mVl = wc.mountComponent("venueledger-badge", { issn: "9999-9999", timeout: "250" });
  const evVl = await withWatchdog(
    mVl.waitForEvent("venueledger-verified"),
    2500,
    "F2: <venueledger-badge> hung without AbortSignal.timeout",
  );
  assert.match(
    String(evVl.detail.error || ""),
    /timeout|abort|timed out/i,
    "F2: <venueledger-badge> error must reflect timeout/abort (404 must not masquerade as timeout)",
  );
});

test("T2-24: switch_env.mjs rejects same-origin desk and venue URLs", async (t) => {
  let tmp = null;
  t.after(() => {
    try { tmp?.cleanup(); } catch {}
  });
  tmp = createTempWorkspace({ symlinkRef: false });

  const switchScript = path.join(tmp.repoDir, "scripts/switch_env.mjs");
  const res = await runNode(switchScript, [
    "production",
    "--ref", tmp.refDir,
    "--desk-url", "https://same.example.org/desk",
    "--venue-url", "https://same.example.org/venue",
  ], { cwd: tmp.repoDir });
  assert.notEqual(res.code, 0, "switch_env.mjs must reject identical origins for desk and venue");
  assert.match(res.stdout + res.stderr, /distinct origins/i);
});

test("T2-25: switch_env.mjs rejects invalid --ref and fails --check when files are stale", async (t) => {
  let tmp = null;
  t.after(() => {
    try { tmp?.cleanup(); } catch {}
  });
  tmp = createTempWorkspace({ symlinkRef: true });

  const switchScript = path.join(tmp.repoDir, "scripts/switch_env.mjs");
  const badRef = await runNode(switchScript, [
    "local",
    "--ref", "/nonexistent/ref-agentic-web-path",
  ], { cwd: tmp.repoDir });
  assert.notEqual(badRef.code, 0, "F17: switch_env.mjs must exit non-zero on missing --ref path");
  const badRefOut = badRef.stdout + badRef.stderr;
  assert.doesNotMatch(badRefOut, /MODULE_NOT_FOUND/, "F17: v1 MODULE_NOT_FOUND must not pass missing --ref check");
  assert.match(badRefOut, /ref|not found|missing|exist/i, "F17: missing --ref must report diagnostic error");

  // Make citeguard-desk/agent-manifest.json stale relative to local mode
  const mPath = path.join(tmp.repoDir, "citeguard-desk/agent-manifest.json");
  const m = JSON.parse(await readWorkspaceFile(mPath));
  m.allowed_peers = ["https://stale.example.org"];
  writeFileSync(mPath, JSON.stringify(m, null, 2), "utf8");

  const staleCheck = await runNode(switchScript, [
    "local",
    "--check",
    "--ref", tmp.refDir,
  ], { cwd: tmp.repoDir });
  assert.notEqual(staleCheck.code, 0, "F17: switch_env.mjs --check must exit non-zero when config is stale");
  const staleOut = staleCheck.stdout + staleCheck.stderr;
  assert.doesNotMatch(staleOut, /MODULE_NOT_FOUND/, "F17: v1 MODULE_NOT_FOUND must not pass stale --check test");
  assert.match(staleOut, /stale|out of date|mismatch|differ/i, "F17: --check must report stale/mismatch diagnostic");
  const manifestAfterCheck = JSON.parse(await readWorkspaceFile(mPath));
  assert.deepEqual(
    manifestAfterCheck.allowed_peers,
    ["https://stale.example.org"],
    "F17: --check must be non-destructive and leave stale allowed_peers untouched",
  );
});
