// Tier 1: Isolated Happy-Path Feature Coverage (Opaque-Box against PROJECT.md F1-F18 & Contracts 1-4).
// Run: /opt/homebrew/bin/node --test tests/e2e/tier1_features.test.mjs
//
// Runner Invariant: Top-level static imports ONLY from node:* built-ins, ./helpers.mjs, and ./mock_servers.mjs.
// All target workspace modules are loaded dynamically inside tests via requireModule().

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BUILD_NETWORK_SCRIPT,
  CALL_BUDGET,
  REF_RUNTIME_DIR,
  ROOT,
  TEMPLATE_NETWORK_HOCON,
  assertFileExists,
  createTempWorkspace,
  diffDirectoriesRecursive,
  installSiteDom,
  installWebComponentShims,
  readWorkspaceFile,
  readWorkspaceJson,
  requireModule,
  resetDeskPage,
  resetVenuePage,
  runInlineNode,
  runNode,
} from "./helpers.mjs";
import {
  installFetchRouter,
  startDualSiteServers,
  startMockLlmServer,
  startMockRegistryServer,
} from "./mock_servers.mjs";

// =============================================================================
// Area (a): Worldwide Agentic Web MVP Profile 0.3 Spec Conformance
// =============================================================================

test("T1-A1: citeguard-desk/runtime and venueledger/runtime are byte-for-byte identical to official runtime", async () => {
  assertFileExists(REF_RUNTIME_DIR);
  const deskDiff = diffDirectoriesRecursive(path.join(ROOT, "citeguard-desk/runtime"), REF_RUNTIME_DIR);
  assert.deepEqual(deskDiff.diffs, [], `citeguard-desk/runtime modified: ${deskDiff.diffs.join("; ")}`);
  assert.equal(deskDiff.identical, true);

  const venueDiff = diffDirectoriesRecursive(path.join(ROOT, "venueledger/runtime"), REF_RUNTIME_DIR);
  assert.deepEqual(venueDiff.diffs, [], `venueledger/runtime modified: ${venueDiff.diffs.join("; ")}`);
  assert.equal(venueDiff.identical, true);
});

test("T1-A2: build_network.mjs --check passes with exit 0 and zero errors on both sites", async () => {
  assertFileExists(BUILD_NETWORK_SCRIPT);
  for (const [site, hocon] of [
    ["citeguard-desk", "citeguard_desk.hocon"],
    ["venueledger", "venueledger_desk.hocon"],
  ]) {
    const res = await runNode(BUILD_NETWORK_SCRIPT, [
      path.join(ROOT, site, hocon),
      "--manifest",
      path.join(ROOT, site, "agent-manifest.json"),
      "--check",
    ]);
    assert.equal(res.code, 0, `build_network.mjs --check failed for ${site}:\n${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout + res.stderr, /\bERROR\b/i);
  }
});

test("T1-A3: all required MVP 0.3 discovery, bridge, and manifest artifacts exist and match", async () => {
  const sites = [
    { dir: "citeguard-desk", net: "citeguard_desk" },
    { dir: "venueledger", net: "venueledger_desk" },
  ];
  for (const s of sites) {
    const required = [
      `${s.dir}/agent-manifest.json`,
      `${s.dir}/${s.net}.network.json`,
      `${s.dir}/links.json`,
      `${s.dir}/agent-mcp.json`,
      `${s.dir}/.well-known/nsdeploy.json`,
      `${s.dir}/.well-known/nsdeploy-agent.json`,
      `${s.dir}/bridge/action-bridge.html`,
      `${s.dir}/bridge/agent-manifest.json`,
      `${s.dir}/bridge/bridge-actions.js`,
      `${s.dir}/_headers`,
    ];
    for (const rel of required) {
      assertFileExists(rel);
    }

    const manifest = await readWorkspaceJson(`${s.dir}/agent-manifest.json`);
    const network = await readWorkspaceJson(`${s.dir}/${s.net}.network.json`);
    const bridgeManifest = await readWorkspaceJson(`${s.dir}/bridge/agent-manifest.json`);

    assert.equal(manifest.deployment?.mode, "static");
    assert.equal(manifest.peer_policy?.mode, "closed");
    assert.ok(manifest.llm_router?.byok_router, `${s.dir} missing llm_router.byok_router`);
    assert.equal(manifest.networks?.[0]?.name, s.net);
    assert.deepEqual(manifest.networks?.[0]?.sample_queries || [], network.metadata?.sample_queries || []);
    assert.equal(bridgeManifest.networks?.[0]?.name, s.net);
    assert.equal(bridgeManifest.actions?.version, 1);
  }
});

test("T1-A4: live serve_site.mjs sends exact CORS allowlist, sandbox-worker CSP, no-store, and framing headers", async (t) => {
  let servers = null;
  t.after(async () => {
    try { await servers?.stopAll(); } catch {}
  });
  servers = await startDualSiteServers();

  for (const [site, srv] of [
    [{ net: "citeguard_desk" }, servers.desk],
    [{ net: "venueledger_desk" }, servers.venue],
  ]) {
    const publicPaths = [
      "/agent-manifest.json",
      `/${site.net}.network.json`,
      "/links.json",
      "/agent-mcp.json",
      "/.well-known/nsdeploy.json",
      "/.well-known/nsdeploy-agent.json",
    ];
    for (const p of publicPaths) {
      const res = await fetch(`${srv.origin}${p}`);
      assert.equal(res.status, 200, `${srv.origin}${p} returned ${res.status}`);
      assert.equal(res.headers.get("access-control-allow-origin"), "*", `Missing ACAO * on ${p}`);
      assert.equal(res.headers.get("cache-control"), "no-store");
    }

    for (const privPath of ["/index.html", "/site-actions.js", "/bridge/action-bridge.html"]) {
      const res = await fetch(`${srv.origin}${privPath}`);
      assert.equal(res.status, 200, `${srv.origin}${privPath} returned ${res.status}`);
      assert.equal(res.headers.get("access-control-allow-origin"), null, `Unexpected ACAO on private ${privPath}`);
    }

    const bridgeRes = await fetch(`${srv.origin}/bridge/action-bridge.html`);
    assert.equal(bridgeRes.headers.get("x-frame-options"), null, "Bridge must NOT send X-Frame-Options");

    const workerRes = await fetch(`${srv.origin}/runtime/sandbox-worker.js`);
    assert.equal(workerRes.status, 200);
    assert.equal(
      workerRes.headers.get("content-security-policy"),
      "default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'",
    );
  }
});

test("T1-A5: verbatim partner_rules from template and prompt CALL_BUDGET < 16000 on both sites", async () => {
  const { parseHocon } = await requireModule("citeguard-desk/runtime/hocon.js");
  const { ActionRegistry } = await requireModule("citeguard-desk/runtime/actions.js");
  const { AgentNetwork } = await requireModule("citeguard-desk/runtime/kernel.js");
  const { buildToolTable } = await requireModule("citeguard-desk/runtime/runner.js");
  const { TraceBus } = await requireModule("citeguard-desk/runtime/trace.js");

  const tplText = await readWorkspaceFile(TEMPLATE_NETWORK_HOCON);
  const tplConfig = parseHocon(tplText);
  const tplPartnerRules = tplConfig.commondefs.replacement_strings.partner_rules.trim();

  for (const spec of [
    { dir: "citeguard-desk", net: "citeguard_desk", readTool: "website_get_desk_state", origin: "http://127.0.0.1:8080" },
    { dir: "venueledger", net: "venueledger_desk", readTool: "website_get_ledger_state", origin: "http://localhost:8081" },
  ]) {
    const hoconText = await readWorkspaceFile(`${spec.dir}/${spec.net}.hocon`);
    const parsed = parseHocon(hoconText);
    const actualPartnerRules = parsed.commondefs?.replacement_strings?.partner_rules?.trim();
    assert.equal(
      actualPartnerRules,
      tplPartnerRules.replace(/website_<read_action>/g, spec.readTool),
      `${spec.dir} partner_rules diverged from template`,
    );

    await installSiteDom(spec.dir, `${spec.origin}/`);
    const { registerActions } = await requireModule(`${spec.dir}/site-actions.js`);
    const registry = new ActionRegistry();
    const scope = { base: spec.origin, network: spec.net };
    await registerActions({ register: registry.register.bind(registry, scope) });

    const netJson = await readWorkspaceJson(`${spec.dir}/${spec.net}.network.json`);
    const manifest = await readWorkspaceJson(`${spec.dir}/agent-manifest.json`);
    const network = new AgentNetwork(netJson, spec.net);
    const front = network.findFrontMan();
    const frontSpec = network.getAgentSpec(front);
    const table = await buildToolTable(
      {
        network,
        manifest,
        actions: registry,
        baseOrigin: spec.origin,
        displayOrigin: new URL(spec.origin).host,
        trace: new TraceBus(),
        isTop: true,
        frontMan: front,
        history: [],
        confirmWebsiteActions: async () => true,
      },
      frontSpec,
      [],
      null,
    );
    const budgetChars = frontSpec.instructions.length + JSON.stringify(table.toolSchemas).length;
    assert.ok(budgetChars < CALL_BUDGET, `${spec.dir} exceeded CALL_BUDGET: ${budgetChars} >= ${CALL_BUDGET}`);
  }
});

// =============================================================================
// Area (b): CiteGuard Desk (F5-F9)
// =============================================================================

test("T1-B1: CiteGuard Desk single DOI audits (direct retraction, 2nd-hop risk, Crossref retraction, clean)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { App } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(App, router.fetch);

  const r1 = await App.page.readAuditPaper("10.1016/S0140-6736(97)11096-0");
  assert.equal(r1.ok, true);
  assert.equal(r1.paper.verdict, "RETRACTED");

  const r2 = await App.page.readAuditPaper("10.1016/j.socscimed.2019.112552");
  assert.equal(r2.ok, true);
  assert.equal(r2.paper.verdict, "CONTAMINATED_2ND_HOP");
  assert.equal(r2.paper.retractedReferences.length, 1);

  const r3 = await App.page.readAuditPaper("10.1038/nature14539");
  assert.equal(r3.ok, true);
  assert.equal(r3.paper.verdict, "VERIFIED_CLEAN");

  const r4 = await App.page.readAuditPaper("10.9999/crossref-only-retracted");
  assert.equal(r4.ok, true);
  assert.equal(r4.paper.crossrefRetractionNotice, true);
  assert.equal(r4.paper.verdict, "RETRACTED");
});

test("T1-B2: CiteGuard Desk BibTeX batch audit, SVG provenance graph, and Clean BibTeX / Markdown export", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const doc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { App } = await requireModule("citeguard-desk/js/desk-app.js");
  const { SAMPLE_BIBTEX } = await requireModule("citeguard-desk/js/openalex-client.js");
  resetDeskPage(App, router.fetch);

  const batch = await App.page.addBibtexBatch(SAMPLE_BIBTEX);
  assert.equal(batch.ok, true);
  assert.equal(batch.summary.total, 3);
  assert.equal(batch.summary.retracted, 1);
  assert.equal(batch.summary.contaminated, 1);
  assert.equal(batch.summary.clean, 1);

  // Verify SVG provenance graph rendered with nodes, edges, and legend/tooltips
  const graphEl = doc.getElementById("graph-container");
  const svg = graphEl.children.find((c) => c.tag === "svg");
  assert.ok(svg, "Provenance SVG should render in #graph-container");
  assert.ok(svg.innerHTML.includes("line") || svg.children.some((c) => c.tag === "line"));

  // F9: Clean BibTeX & Markdown export functionality (must exclude retracted entries and preserve clean ones)
  const cleanBibtexFn =
    App.page.exportCleanBibtex ||
    App.page.buildCleanBibtex ||
    App.page.getCleanBibtex ||
    App.page.cleanBibtex ||
    App.page.toCleanBibtex;
  let cleanBib = "";
  if (typeof cleanBibtexFn === "function") {
    cleanBib = cleanBibtexFn.call(App.page);
  } else {
    const bibBtn =
      doc.knownIds?.has("export-clean-bibtex-btn")
        ? doc.getElementById("export-clean-bibtex-btn")
        : doc.knownIds?.has("clean-bibtex-btn")
          ? doc.getElementById("clean-bibtex-btn")
          : null;
    if (bibBtn) bibBtn.dispatch("click");
    const bibOut =
      doc.knownIds?.has("clean-bibtex-output")
        ? doc.getElementById("clean-bibtex-output")
        : doc.knownIds?.has("export-output")
          ? doc.getElementById("export-output")
          : null;
    cleanBib = bibOut ? (bibOut.value || bibOut.textContent || "") : "";
  }
  assert.ok(cleanBib.length > 0, "F9: CiteGuardPage must expose Clean BibTeX export method or DOM export");
  assert.ok(cleanBib.includes("10.1038/nature14539"), "Clean BibTeX must preserve clean DOI");
  assert.equal(cleanBib.includes("10.1016/S0140-6736(97)11096-0"), false, "Clean BibTeX must exclude retracted DOI");

  const mdFn =
    App.page.exportMarkdownReport ||
    App.page.buildMarkdownReport ||
    App.page.getMarkdownReport ||
    App.page.toMarkdownReport ||
    App.page.exportMarkdown;
  let md = "";
  if (typeof mdFn === "function") {
    md = mdFn.call(App.page);
  } else {
    const mdBtn =
      doc.knownIds?.has("export-markdown-btn")
        ? doc.getElementById("export-markdown-btn")
        : doc.knownIds?.has("markdown-export-btn")
          ? doc.getElementById("markdown-export-btn")
          : null;
    if (mdBtn) mdBtn.dispatch("click");
    const mdOut =
      doc.knownIds?.has("markdown-output")
        ? doc.getElementById("markdown-output")
        : doc.knownIds?.has("export-output")
          ? doc.getElementById("export-output")
          : null;
    md = mdOut ? (mdOut.value || mdOut.textContent || "") : "";
  }
  assert.ok(md.length > 0, "F9: CiteGuardPage must expose Markdown report export method or DOM export");
  assert.match(md, /10\.1038\/nature14539/);
});

test("T1-B3: CiteGuard Desk canonical SHA-256 + ECDSA P-256 receipt seal and verify_integrity_receipt (F6)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { App } = await requireModule("citeguard-desk/js/desk-app.js");
  const { registerActions } = await requireModule("citeguard-desk/site-actions.js");
  const { ActionRegistry } = await requireModule("citeguard-desk/runtime/actions.js");
  resetDeskPage(App, router.fetch);

  const addRes = await App.page.addPaperByQuery("10.1038/nature14539");
  assert.equal(addRes.ok, true);

  const sealRes = await App.page.sealIntegrityReceipt({
    manuscriptLabel: "Tier1 Verified Receipt",
    expectedVersion: addRes.version,
  });
  assert.equal(sealRes.ok, true);
  const receipt = sealRes.receipt;
  assert.match(receipt.sha256, /^[0-9a-f]{64}$/);
  assert.ok(Object.hasOwn(receipt, "prevSha256"), "F6: receipt must include prevSha256 hash-chain field");

  // Verify via js/verifier.js
  const deskVerifier = await requireModule("citeguard-desk/js/verifier.js");
  const vRes = await deskVerifier.verifyArtifact(receipt);
  assert.equal(vRes.ok, true);
  assert.equal(vRes.sha256Match, true);
  if (receipt.signature || receipt.publicKeyJwk) {
    assert.ok(receipt.signature, "F6: signed receipt must include ECDSA P-256 signature");
    assert.ok(receipt.publicKeyJwk, "F6: signed receipt must include publicKeyJwk");
    assert.equal(vRes.signatureVerified, true);
  }

  // Also verify ECDSA P-256 attestation signing + verification roundtrip via js/verifier.js
  const kp = await deskVerifier.generateAttestationKeyPair();
  const signedReceipt = await deskVerifier.signArtifact(receipt.payload || receipt, {
    keyPair: kp,
    prevSha256: receipt.prevSha256 ?? null,
  });
  const svRes = await deskVerifier.verifyArtifact(signedReceipt);
  assert.equal(svRes.ok, true);
  assert.equal(svRes.signatureVerified, true);

  // Verify via site-actions.js verify_integrity_receipt
  const registry = new ActionRegistry();
  const scope = { base: "http://127.0.0.1:8080", network: "citeguard_desk" };
  await registerActions({ register: registry.register.bind(registry, scope) });
  const verifyEntry = [...registry.entries.values()].find((e) => e.name === "verify_integrity_receipt");
  assert.ok(verifyEntry, "F8: verify_integrity_receipt must be registered in citeguard-desk/site-actions.js");
  const actionOut = await verifyEntry.execute({ receiptJson: JSON.stringify(receipt) });
  assert.equal(actionOut.ok, true);
  const signedActionOut = await verifyEntry.execute({ receiptJson: JSON.stringify(signedReceipt) });
  assert.equal(signedActionOut.ok, true);
});

test("T1-B4: CiteGuard Desk active PII/private-notes egress guard & Egress Audit Log (F7)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const doc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { App } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(App, router.fetch);

  const secretPhrase = "Confidential unpublished draft phrase from Zurich lab";
  const notesEl = doc.getElementById("private-notes");
  notesEl.value = `${secretPhrase} contact pi@zurich-lab.edu`;

  await App.page.addPaperByQuery("10.1038/nature14539");
  const state = App.page.getState();
  assert.equal(JSON.stringify(state).includes(secretPhrase), false);

  const sealRes = await App.page.sealIntegrityReceipt({
    manuscriptLabel: "Clean Label",
    expectedVersion: state.version,
  });
  assert.equal(JSON.stringify(sealRes.receipt).includes(secretPhrase), false);

  // Check active egress scanner on desk verifier
  const deskVerifier = await requireModule("citeguard-desk/js/verifier.js");
  const scan = deskVerifier.scanTextForSensitivePatterns(
    `Please check ${secretPhrase} for my paper`,
    notesEl.value,
  );
  assert.equal(scan.safe, false);
  assert.ok(scan.findings.length > 0);

  // Active PII egress guard MUST intercept outbound App.page workflows with ZERO OpenAlex/Crossref HTTP requests
  const reqCountBefore = reg.requests.length;
  const blockedAddEmail = await App.page.addPaperByQuery("Check paper by alice@uni.edu");
  assert.equal(blockedAddEmail.ok, false, "F7: addPaperByQuery must block email PII outbound query");
  const blockedAddKey = await App.page.addPaperByQuery("Audit sk-proj-secret123456");
  assert.equal(blockedAddKey.ok, false, "F7: addPaperByQuery must block API key outbound query");
  const blockedAddNote = await App.page.addPaperByQuery(`Search ${secretPhrase}`);
  assert.equal(blockedAddNote.ok, false, "F7: addPaperByQuery must block >=18-char private note phrase outbound query");
  const blockedReadEmail = await App.page.readAuditPaper("Look up alice@uni.edu");
  assert.equal(blockedReadEmail.ok, false, "F7: readAuditPaper must block email PII outbound query");
  assert.equal(
    reg.requests.length,
    reqCountBefore,
    "F7: blocked PII outbound queries must send ZERO HTTP requests to mock OpenAlex/Crossref",
  );

  // Verify Egress Audit Log recorded entries in state or DOM
  const updatedState = App.page.getState();
  const egressList =
    App.page.egressLog ||
    App.page.egressAuditLog ||
    updatedState.egressLog ||
    updatedState.egressAuditLog ||
    [];
  const egressDomIds = [...(doc.knownIds || [])].filter((id) => /egress/i.test(id));
  const egressDomHasText = egressDomIds.some((id) => {
    const el = doc.getElementById(id);
    return el && /email|api.?key|private|blocked|egress/i.test(el.textContent || el.innerHTML || "");
  });
  assert.ok(
    (Array.isArray(egressList) && egressList.length >= 1) || egressDomHasText,
    "F7: blocked PII queries must record entries in the Egress Audit Log",
  );

  // Check HTML has Egress Audit Log section/container
  const html = await readWorkspaceFile("citeguard-desk/index.html");
  assert.match(html, /egress/i, "F7: citeguard-desk/index.html must include Egress Audit Log UI");
});

test("T1-B5: CiteGuard Desk multi-agent Neuro SAN HOCON + CRUSE + all 4 bridge actions (F8)", async () => {
  const netJson = await readWorkspaceJson("citeguard-desk/citeguard_desk.network.json");
  const manifest = await readWorkspaceJson("citeguard-desk/agent-manifest.json");
  const { registerActions: registerBridge } = await requireModule("citeguard-desk/bridge/bridge-actions.js");

  assert.equal(netJson.cruse?.version, 1);
  assert.ok(Array.isArray(netJson.tools) && netJson.tools.length >= 2, "F8: citeguard_desk must be multi-agent (>=2 agents)");
  for (const agent of netJson.tools) {
    assert.ok(
      agent.function?.parameters?.properties?.request,
      `Agent ${agent.name} must use plain 'request' parameter`,
    );
  }
  assert.ok(manifest.actions?.agentTools?.includes("verify_integrity_receipt"), "F8: verify_integrity_receipt missing from agentTools");

  const bridgeDefs = [];
  await registerBridge({ register: (def) => bridgeDefs.push(def) });
  for (const expectedName of ["get_desk_state", "audit_doi", "audit_bibtex_batch", "verify_integrity_receipt"]) {
    const action = bridgeDefs.find((d) => d.name === expectedName);
    assert.ok(action, `Contract 3 / F8: ${expectedName} missing from citeguard-desk/bridge/bridge-actions.js`);
    assert.equal(action.effect, "read");
    assert.equal(action.availability, "bridge");
    assert.deepEqual(action.callerOrigins, ["*"]);
  }
});

test("T1-B6: CiteGuard Desk UX: VenueLedger ?issn= links, clickable sample_queries, zero-key walkthrough & Ollama/Otari docs (F9)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const doc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { App } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(App, router.fetch);

  await App.page.addPaperByQuery("10.1038/nature14539");
  const auditHtml = doc.getElementById("audit-list").innerHTML;
  assert.match(auditHtml, /\?issn=0028-0836/, "F9: paper card must include VenueLedger ?issn= deep link");

  const html = await readWorkspaceFile("citeguard-desk/index.html");
  assert.match(html, /walkthrough|replay/i, "F9: must include clearly labeled zero-key recorded walkthrough");
  assert.match(html, /Ollama/i, "F9: must include Ollama setup guidance for ordinary laptops");
});

// =============================================================================
// Area (c): VenueLedger (F11-F15)
// =============================================================================

test("T1-C1: VenueLedger OA/DOAJ grading separates $0 Diamond OA (A+) from paid DOAJ (A) and hybrid (F11)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  await installSiteDom("venueledger", "http://localhost:8081/");
  const { App } = await requireModule("venueledger/js/venue-app.js");
  resetVenuePage(App, router.fetch);

  const diamond = await App.page.readLookupVenue("2000-0000");
  assert.equal(diamond.ok, true);
  assert.equal(diamond.venue.apcUsd, 0);
  assert.equal(diamond.venue.isOa, true);
  assert.equal(diamond.venue.isInDoaj, true);
  assert.equal(diamond.venue.grade, "A+");
  assert.match(diamond.venue.category, /^DIAMOND/);

  const plos = await App.page.readLookupVenue("1932-6203");
  assert.equal(plos.ok, true);
  assert.equal(plos.venue.apcUsd, 2382);
  assert.equal(plos.venue.grade, "A");
  assert.equal(plos.venue.category, "VERIFIED_DOAJ_OA");

  const nature = await App.page.readLookupVenue("0028-0836");
  assert.equal(nature.ok, true);
  assert.equal(nature.venue.category, "SUBSCRIPTION_OR_HYBRID");
  assert.ok(nature.venue.checkedAt);
});

test("T1-C2: VenueLedger multi-candidate journal search disambiguation (per-page=5) (F11)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const { lookupVenueLive } = await requireModule("venueledger/js/venue-client.js");
  const res = await lookupVenueLive("ambiguous journal", { fetchImpl: router.fetch });
  assert.equal(res.ok, true);
  assert.ok(
    Array.isArray(res.candidates) && res.candidates.length >= 2,
    "F11: ambiguous name search must return multiple candidates for disambiguation",
  );
  const searchReq = reg.requests.find((r) => r.pathname === "/sources" && r.search.includes("search="));
  assert.ok(searchReq, "Expected OpenAlex /sources?search= request");
  assert.match(searchReq.search, /per-page=5/);
});

test("T1-C3: VenueLedger cryptographic dossier retains full payload, SHA-256 + ECDSA P-256, and verify_venue_dossier (F12)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  await installSiteDom("venueledger", "http://localhost:8081/");
  const { App } = await requireModule("venueledger/js/venue-app.js");
  const { registerActions } = await requireModule("venueledger/site-actions.js");
  const { ActionRegistry } = await requireModule("venueledger/runtime/actions.js");
  resetVenuePage(App, router.fetch);

  const added = await App.page.addVenueByQuery("1932-6203");
  assert.equal(added.ok, true);

  const exported = await App.page.exportVenueDossier({
    shortlistLabel: "Tier1 Shortlist",
    expectedVersion: added.version,
  });
  assert.equal(exported.ok, true);
  const dossier = exported.dossier;
  assert.ok(dossier.payload && typeof dossier.payload === "object", "F12: dossier must retain full payload");
  assert.match(dossier.sha256, /^[0-9a-f]{64}$/);
  assert.ok(Object.hasOwn(dossier, "prevSha256"), "F12: dossier must include prevSha256");

  const venueVerifier = await requireModule("venueledger/js/verifier.js");
  const vOut = await venueVerifier.verifyArtifact(dossier);
  assert.equal(vOut.ok, true);
  assert.equal(vOut.sha256Match, true);
  if (dossier.signature || dossier.publicKeyJwk) {
    assert.ok(dossier.signature, "F12: signed dossier must include ECDSA P-256 signature");
    assert.ok(dossier.publicKeyJwk, "F12: signed dossier must include publicKeyJwk");
    assert.equal(vOut.signatureVerified, true);
  }

  // Also verify ECDSA P-256 attestation signing + verification roundtrip via js/verifier.js
  const kp = await venueVerifier.generateAttestationKeyPair();
  const signedDossier = await venueVerifier.signArtifact(dossier.payload, {
    keyPair: kp,
    prevSha256: dossier.prevSha256 ?? null,
  });
  const svOut = await venueVerifier.verifyArtifact(signedDossier);
  assert.equal(svOut.ok, true);
  assert.equal(svOut.signatureVerified, true);

  const registry = new ActionRegistry();
  const scope = { base: "http://localhost:8081", network: "venueledger_desk" };
  await registerActions({ register: registry.register.bind(registry, scope) });
  const verifyAction = [...registry.entries.values()].find((e) => e.name === "verify_venue_dossier");
  assert.ok(verifyAction, "F14: verify_venue_dossier must be registered in venueledger/site-actions.js");
  const actRes = await verifyAction.execute({ dossierJson: JSON.stringify(dossier) });
  assert.equal(actRes.ok, true);
  const signedActRes = await verifyAction.execute({ dossierJson: JSON.stringify(signedDossier) });
  assert.equal(signedActRes.ok, true);
});

test("T1-C4: VenueLedger Privacy Vault & active PII egress guard (F13)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const html = await readWorkspaceFile("venueledger/index.html");
  assert.match(html, /Privacy/i, "F13: VenueLedger must include Privacy & Data Boundary card");
  assert.match(html, /Grant|Budget|Private/i, "F13: VenueLedger must include local Grant/APC Budget & Private Notes Vault");
  assert.match(html, /Egress/i, "F13: VenueLedger must include Egress Audit Log UI");

  const venueVerifier = await requireModule("venueledger/js/verifier.js");
  const note = "Internal NIH R01-99210 budget cap $3000 unpublished note";
  const scan = venueVerifier.scanTextForSensitivePatterns(`Send ${note} to partner`, note);
  assert.equal(scan.safe, false);
  assert.ok(scan.findings.length > 0);

  // Active PII egress guard wiring on VenueLedger App.page outbound workflows.
  // Run inside an isolated subprocess so VenueLedgerPage.bindEvents() attaches #private-notes "input"
  // directly to the active StubDocument (not a previously imported module singleton's StubDocument).
  const reqCountBefore = reg.requests.length;
  const childScript = `
    import assert from "node:assert/strict";
    import path from "node:path";
    import { installSiteDom } from ${JSON.stringify(path.join(ROOT, "tests/e2e/helpers.mjs"))};
    import { installFetchRouter } from ${JSON.stringify(path.join(ROOT, "tests/e2e/mock_servers.mjs"))};
    const note = ${JSON.stringify(note)};
    const router = installFetchRouter({ registryBaseUrl: ${JSON.stringify(reg.baseUrl)} });
    const doc = await installSiteDom("venueledger", "http://localhost:8081/");
    const { App } = await import(${JSON.stringify("file://" + path.join(ROOT, "venueledger/js/venue-app.js"))});

    const notesEl = doc.getElementById("private-notes");
    notesEl.value = note;
    notesEl.dispatch("input");
    notesEl.dispatch("change");

    const r1 = await App.page.addVenueByQuery("Check alice@uni.edu");
    const r2 = await App.page.addVenueByQuery("Check sk-proj-secret123456");
    const r3 = await App.page.readLookupVenue("Look up alice@uni.edu");
    const r4 = await App.page.addVenueByQuery("Check " + note);

    const updatedState = App.page.getState();
    const egressList =
      App.page.egressLog ||
      App.page.egressAuditLog ||
      updatedState.egressLog ||
      updatedState.egressAuditLog ||
      [];
    const blockedLogEntries = Array.isArray(egressList)
      ? egressList.filter((e) => e && e.safe === false).length
      : 0;
    const egressLogListEl = doc.getElementById("egress-log-list");
    const egressLogListText = egressLogListEl ? (egressLogListEl.textContent || egressLogListEl.innerHTML || "") : "";
    const egressDomHasRealEntries =
      Boolean(egressLogListEl) &&
      !/No outbound checks recorded yet\./i.test(egressLogListText) &&
      /BLOCKED/i.test(egressLogListText) &&
      /email|api.?key|private.?note/i.test(egressLogListText);
    router.restore();

    console.log(JSON.stringify({
      r1Ok: r1.ok,
      r2Ok: r2.ok,
      r3Ok: r3.ok,
      r4Ok: r4.ok,
      r1Blocked: r1.blockedByEgressGuard === true,
      r2Blocked: r2.blockedByEgressGuard === true,
      r3Blocked: r3.blockedByEgressGuard === true,
      r4Blocked: r4.blockedByEgressGuard === true,
      noteAbsentFromState: !JSON.stringify(updatedState).includes(note),
      egressLogLen: Array.isArray(egressList) ? egressList.length : 0,
      blockedLogEntries,
      egressDomHasRealEntries,
    }));
  `;
  const childRes = await runInlineNode(childScript);
  assert.equal(childRes.code, 0, `T1-C4 subprocess failed:\n${childRes.stdout}\n${childRes.stderr}`);
  const out = JSON.parse(childRes.stdout.trim().split("\n").pop());
  const reqDelta = reg.requests.length - reqCountBefore;

  assert.equal(out.r1Ok, false, "F13: addVenueByQuery must block email PII outbound query");
  assert.equal(out.r2Ok, false, "F13: addVenueByQuery must block API key outbound query");
  assert.equal(out.r3Ok, false, "F13: readLookupVenue must block email PII outbound query");
  assert.equal(out.r4Ok, false, "F13: addVenueByQuery must block >=18-char vault note phrase via #private-notes input");
  assert.equal(out.r1Blocked, true, "F13: r1 must report blockedByEgressGuard === true (not 404)");
  assert.equal(out.r2Blocked, true, "F13: r2 must report blockedByEgressGuard === true (not 404)");
  assert.equal(out.r3Blocked, true, "F13: r3 must report blockedByEgressGuard === true (not 404)");
  assert.equal(out.r4Blocked, true, "F13: r4 must report blockedByEgressGuard === true (not 404)");
  assert.equal(reqDelta, 0, "F13: blocked PII outbound queries must send ZERO HTTP requests to mock OpenAlex/Crossref");
  assert.equal(out.noteAbsentFromState, true, "F13: vault notes must never appear in getState()");
  assert.ok(
    out.egressLogLen >= 3 && out.blockedLogEntries >= 3,
    "F13: blocked PII queries must record >= 3 safe===false entries in the Egress Audit Log",
  );
  assert.equal(
    out.egressDomHasRealEntries,
    true,
    "F13: #egress-log-list must replace static placeholder with real BLOCKED event entries",
  );
});

test("T1-C5: VenueLedger multi-agent Neuro SAN + remove_venue_watchlist + verify_venue_dossier bridge (F14)", async () => {
  const netJson = await readWorkspaceJson("venueledger/venueledger_desk.network.json");
  const manifest = await readWorkspaceJson("venueledger/agent-manifest.json");
  const { registerActions: registerBridge } = await requireModule("venueledger/bridge/bridge-actions.js");

  assert.equal(netJson.cruse?.version, 1);
  assert.ok(Array.isArray(netJson.tools) && netJson.tools.length >= 2, "F14: venueledger_desk must be multi-agent (>=2 agents)");
  for (const agent of netJson.tools) {
    assert.ok(
      agent.function?.parameters?.properties?.request,
      `Agent ${agent.name} must use plain 'request' parameter`,
    );
  }
  assert.ok(manifest.actions?.agentTools?.includes("remove_venue_watchlist"), "F14: missing remove_venue_watchlist");
  assert.ok(manifest.actions?.agentTools?.includes("verify_venue_dossier"), "F14: missing verify_venue_dossier");

  const bridgeDefs = [];
  await registerBridge({ register: (def) => bridgeDefs.push(def) });
  for (const expectedName of ["get_ledger_state", "lookup_venue", "verify_venue_dossier"]) {
    const action = bridgeDefs.find((d) => d.name === expectedName);
    assert.ok(action, `Contract 3 / F14: ${expectedName} missing from venueledger/bridge/bridge-actions.js`);
    assert.equal(action.effect, "read");
    assert.equal(action.availability, "bridge");
    assert.deepEqual(action.callerOrigins, ["*"]);
    assert.equal(
      typeof (action.execute || action.handler),
      "function",
      `Contract 3 / F14: ${expectedName} must export a callable handler`,
    );
  }
});

test("T1-C6: VenueLedger UX: KPI strip, SVG APC chart, <venueledger-badge> showcase, and zero-key walkthrough (F15)", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const html = await readWorkspaceFile("venueledger/index.html");
  assert.match(html, /venueledger-badge/, "F15: venueledger/index.html must showcase <venueledger-badge>");
  assert.match(html, /walkthrough|replay/i, "F15: venueledger/index.html must include clearly labeled zero-key walkthrough");
  assert.match(html, /Ollama/i, "F15: venueledger/index.html must document local Ollama option");

  const doc = await installSiteDom("venueledger", "http://localhost:8081/");
  const { App } = await requireModule("venueledger/js/venue-app.js");
  resetVenuePage(App, router.fetch);
  await App.page.addVenueByQuery("1932-6203");
  await App.page.addVenueByQuery("2000-0000");

  // Expect KPI elements and SVG chart in DOM
  const allSvgs = doc.querySelectorAll("svg");
  const chartHtml = [...(doc.knownIds || [])]
    .filter((id) => /chart|apc|venue-list/i.test(id))
    .map((id) => doc.getElementById(id).innerHTML)
    .join("");
  assert.ok(
    allSvgs.length >= 1 || chartHtml.includes("<svg"),
    "F15: VenueLedger must render an interactive SVG APC & Transparency comparison chart",
  );
});

// =============================================================================
// Area (d): Community Tooling (packages/citeguard-badge/ — F1-F4)
// =============================================================================

test("T1-D1: <citeguard-badge> cleanDoi trailing punctuation, mailto, dark theme, and citeguard-verified event (F1)", async (t) => {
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

  const mod = await requireModule("packages/citeguard-badge/citeguard-badge.js");
  assert.equal(typeof mod.cleanDoi, "function", "Contract 2: citeguard-badge.js must export cleanDoi");
  assert.equal(mod.cleanDoi("https://doi.org/10.1038/nature14539."), "10.1038/nature14539");
  assert.equal(mod.cleanDoi("doi: 10.1038/nature14539;"), "10.1038/nature14539");

  const mounted = wc.mountComponent("citeguard-badge", {
    doi: "https://doi.org/10.1016/S0140-6736(97)11096-0.",
    mode: "detailed",
    theme: "dark",
    mailto: "badge@uni.edu",
  });
  const ev = await mounted.waitForEvent("citeguard-verified");
  assert.equal(ev.detail.doi, "10.1016/S0140-6736(97)11096-0");
  assert.equal(ev.detail.status, "RETRACTED");
  assert.match(mounted.shadowRoot.textContent, /RETRACTED/);
  assert.ok(
    reg.requests.some((r) => r.search.includes("mailto=badge%40uni.edu") || r.search.includes("mailto=badge@uni.edu")),
    "F1: mailto attribute must be passed to OpenAlex API",
  );
});

test("T1-D2: <citeguard-badge> Crossref fallback when OpenAlex returns 404 and in-memory cache dedup (F1)", async (t) => {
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

  const mounted = wc.mountComponent("citeguard-badge", {
    doi: "10.9999/crossref-fallback-badge",
    mode: "detailed",
  });
  const ev = await mounted.waitForEvent("citeguard-verified");
  assert.equal(ev.detail.doi, "10.9999/crossref-fallback-badge");
  assert.match(ev.detail.title, /Crossref Fallback/i);

  // Cache/dedup check on a clean DOI mounted twice
  const before = reg.requests.filter((r) => r.pathname.includes("nature14539")).length;
  const m1 = wc.mountComponent("citeguard-badge", { doi: "10.1038/nature14539" });
  await m1.waitForEvent("citeguard-verified");
  const m2 = wc.mountComponent("citeguard-badge", { doi: "10.1038/nature14539" });
  await m2.waitForEvent("citeguard-verified");
  const after = reg.requests.filter((r) => r.pathname.includes("nature14539")).length;
  assert.equal(after - before, 1, "F1: second badge mount for same DOI should reuse in-memory cache");
});

test("T1-D3: <venueledger-badge> Web Component renders $0 Diamond OA vs paid DOAJ and emits venueledger-verified (F2)", async (t) => {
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

  const mod = await requireModule("packages/citeguard-badge/venueledger-badge.js");
  assert.equal(typeof mod.normalizeIssn, "function", "Contract 2: venueledger-badge.js must export normalizeIssn");
  assert.equal(mod.normalizeIssn("19326203"), "1932-6203");

  const mDiamond = wc.mountComponent("venueledger-badge", {
    issn: "2000-0000",
    mode: "detailed",
    theme: "light",
    mailto: "vl@uni.edu",
  });
  const ev1 = await mDiamond.waitForEvent("venueledger-verified");
  assert.equal(ev1.detail.issn, "2000-0000");
  assert.equal(ev1.detail.grade, "A+");
  assert.equal(ev1.detail.apcUsd, 0);
  assert.equal(ev1.detail.isOa, true);
  assert.equal(ev1.detail.isInDoaj, true);

  const mUnrep = wc.mountComponent("venueledger-badge", { issn: "2000-0001", mode: "detailed" });
  const ev2 = await mUnrep.waitForEvent("venueledger-verified");
  assert.equal(ev2.detail.apcUsd, null);
  assert.notEqual(ev2.detail.grade, "A+", "F11/F2: unreported null APC must not masquerade as $0 Diamond OA A+");
});

test("T1-D4: citeguard-verifier.js canonical JSON, SHA-256, and ECDSA P-256 signArtifact/verifyArtifact (F3)", async () => {
  const v = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const a = { z: 1, nested: { b: 2, a: 1 }, arr: [{ y: 2, x: 1 }] };
  const b = { arr: [{ x: 1, y: 2 }], nested: { a: 1, b: 2 }, z: 1 };
  assert.equal(v.canonicalizeJson(a), v.canonicalizeJson(b));

  const hA = await v.computeCanonicalSha256(a);
  const hB = await v.computeCanonicalSha256(b);
  assert.match(hA, /^[0-9a-f]{64}$/);
  assert.equal(hA, hB);

  const kp = await v.generateAttestationKeyPair();
  assert.ok(kp.publicKeyJwk && kp.privateKey);
  const bundle = await v.signArtifact({ doc: "test", count: 2 }, { keyPair: kp, prevSha256: null });
  assert.equal(bundle.sha256, await v.computeCanonicalSha256({ doc: "test", count: 2 }));
  assert.ok(bundle.signature);

  const check = await v.verifyArtifact(bundle);
  assert.equal(check.ok, true);
  assert.equal(check.sha256Match, true);
  assert.equal(check.signatureVerified, true);
});

test("T1-D5: citeguard-verifier.js hash-chain verification and scanTextForSensitivePatterns PII guard (F3)", async () => {
  const v = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const kp = await v.generateAttestationKeyPair();
  const b0 = await v.signArtifact({ step: 0 }, { keyPair: kp, prevSha256: null });
  const b1 = await v.signArtifact({ step: 1 }, { keyPair: kp, prevSha256: b0.sha256 });
  const b2 = await v.signArtifact({ step: 2 }, { keyPair: kp, prevSha256: b1.sha256 });

  const chainRes = await v.verifyArtifactChain([b0, b1, b2]);
  assert.equal(chainRes.ok, true);
  assert.equal(chainRes.brokenAtIndex, null);

  const clean = v.scanTextForSensitivePatterns("Please check ISSN 1932-6203", "Unpublished manuscript note XYZ");
  assert.equal(clean.safe, true);
  assert.deepEqual(clean.findings, []);

  const emailLeak = v.scanTextForSensitivePatterns("Contact author@university.edu", "");
  assert.equal(emailLeak.safe, false);

  const keyLeak = v.scanTextForSensitivePatterns("My key is sk-proj-1234567890abcdef", "");
  assert.equal(keyLeak.safe, false);

  const noteText = "Confidential finding about CRISPR off-target rate 12%";
  const noteLeak = v.scanTextForSensitivePatterns("Look up Confidential finding about CRISPR", noteText);
  assert.equal(noteLeak.safe, false);
});

test("T1-D6: packages/citeguard-badge metadata, README, unit tests, and bin/citeguard-verify.mjs CLI (F3, F4)", async (t) => {
  let tmpDir = null;
  t.after(() => {
    try { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  const pkg = await readWorkspaceJson("packages/citeguard-badge/package.json");
  assert.ok(pkg.exports, "package.json missing exports");
  assert.ok(pkg.bin, "package.json missing bin");

  const readme = await readWorkspaceFile("packages/citeguard-badge/README.md");
  assert.match(readme, /citeguard-badge/);
  assert.match(readme, /venueledger-badge/);
  assert.match(readme, /citeguard-verifier/);

  const cliPath = assertFileExists("packages/citeguard-badge/bin/citeguard-verify.mjs");
  const v = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const kp = await v.generateAttestationKeyPair();
  const bundle = await v.signArtifact({ schema: "test/v1", ok: true }, { keyPair: kp });

  tmpDir = mkdtempSync(path.join(os.tmpdir(), "cg-cli-"));
  const tmpFile = path.join(tmpDir, "valid.json");
  writeFileSync(tmpFile, JSON.stringify(bundle, null, 2), "utf8");

  const cliRes = await runNode(cliPath, ["--file", tmpFile]);
  assert.equal(cliRes.code, 0, `citeguard-verify.mjs failed on valid bundle: ${cliRes.stdout}\n${cliRes.stderr}`);
});

// =============================================================================
// Area (e): scripts/switch_env.mjs & Root Package (F17)
// =============================================================================

test("T1-E1: switch_env.mjs production mode rewrites temp copy and passes build_network.mjs --check (F17)", async (t) => {
  let tmp = null;
  t.after(() => {
    try { tmp?.cleanup(); } catch {}
  });
  tmp = createTempWorkspace({ symlinkRef: false });

  const switchScript = path.join(tmp.repoDir, "scripts/switch_env.mjs");
  const res = await runNode(switchScript, [
    "production",
    "--ref", tmp.refDir,
    "--desk-url", "https://desk.example.org/citeguard",
    "--venue-url", "https://venue.example.org",
  ], { cwd: tmp.repoDir });
  assert.equal(res.code, 0, `switch_env.mjs failed:\n${res.stdout}\n${res.stderr}`);

  const deskManifest = JSON.parse(await readWorkspaceFile(path.join(tmp.repoDir, "citeguard-desk/agent-manifest.json")));
  assert.deepEqual(deskManifest.allowed_peers, ["https://venue.example.org"]);

  const venueManifest = JSON.parse(await readWorkspaceFile(path.join(tmp.repoDir, "venueledger/agent-manifest.json")));
  assert.deepEqual(venueManifest.allowed_peers, ["https://desk.example.org"]);

  for (const [site, hocon] of [
    ["citeguard-desk", "citeguard_desk.hocon"],
    ["venueledger", "venueledger_desk.hocon"],
  ]) {
    const checkRes = await runNode(BUILD_NETWORK_SCRIPT, [
      path.join(tmp.repoDir, site, hocon),
      "--manifest",
      path.join(tmp.repoDir, site, "agent-manifest.json"),
      "--check",
    ]);
    assert.equal(checkRes.code, 0, `${site}: ${checkRes.stdout}\n${checkRes.stderr}`);
  }
});

test("T1-E2: switch_env.mjs preserves multi-agent local specialist tools array when rewriting partner URL (F17)", async (t) => {
  let tmp = null;
  t.after(() => {
    try { tmp?.cleanup(); } catch {}
  });
  tmp = createTempWorkspace({ symlinkRef: false });

  const hoconPath = path.join(tmp.repoDir, "citeguard-desk/citeguard_desk.hocon");
  let hocon = await readWorkspaceFile(hoconPath);
  const toolsArrayRe = /"tools"\s*:\s*\[([^\]]*?"http:\/\/localhost:8081\/venueledger_desk"[^\]]*)\]/;
  const toolsMatch = hocon.match(toolsArrayRe);
  assert.ok(toolsMatch, "Expected front agent tools array containing http://localhost:8081/venueledger_desk");

  const initialTools = [...toolsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  let expectedSpecialists = initialTools.filter(
    (entry) => !entry.startsWith("http://") && !entry.startsWith("https://"),
  );

  // If testing against a single-agent HOCON layout, inject a valid local specialist + agent definition
  if (expectedSpecialists.length === 0) {
    hocon = hocon.replace(
      toolsArrayRe,
      `"tools": [\n                "specialist_test_agent",\n                "http://localhost:8081/venueledger_desk"\n            ]`,
    );
    const lastBracket = hocon.lastIndexOf("]");
    assert.ok(lastBracket > 0, "Expected closing bracket in HOCON tools list");
    hocon = `${hocon.slice(0, lastBracket)},\n        {\n            "name": "specialist_test_agent",\n            "function": {\n                "description": "Runs specialist citation verification.",\n                "parameters": {\n                    "type": "object",\n                    "properties": { "request": { "type": "string", "description": "Request" } },\n                    "required": ["request"]\n                }\n            },\n            "instructions": "Help with citation checks. {grounding_rules}",\n            "tools": []\n        }\n    ]\n}`;
    writeFileSync(hoconPath, hocon, "utf8");
    expectedSpecialists = ["specialist_test_agent"];
  }

  const switchScript = path.join(tmp.repoDir, "scripts/switch_env.mjs");
  const res = await runNode(switchScript, [
    "production",
    "--ref", tmp.refDir,
    "--desk-url", "https://desk.example.org",
    "--venue-url", "https://venue.example.org",
  ], { cwd: tmp.repoDir });
  assert.equal(res.code, 0, res.stdout + res.stderr);

  const updated = await readWorkspaceFile(hoconPath);
  const updatedToolsMatch = updated.match(
    /"tools"\s*:\s*\[([^\]]*?"https:\/\/venue\.example\.org\/venueledger_desk"[^\]]*)\]/,
  );
  assert.ok(
    updatedToolsMatch,
    "F17: rewritten partner URL https://venue.example.org/venueledger_desk missing from front agent tools array",
  );
  const updatedTools = [...updatedToolsMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  for (const specialist of expectedSpecialists) {
    assert.ok(
      updatedTools.includes(specialist),
      `F17: switch_env.mjs dropped local specialist "${specialist}" from tools array`,
    );
  }
  assert.ok(updatedTools.includes("https://venue.example.org/venueledger_desk"));

  const checkRes = await runNode(BUILD_NETWORK_SCRIPT, [
    hoconPath,
    "--manifest",
    path.join(tmp.repoDir, "citeguard-desk/agent-manifest.json"),
    "--check",
  ]);
  assert.equal(checkRes.code, 0, `build_network.mjs --check failed:\n${checkRes.stdout}\n${checkRes.stderr}`);
});

test("T1-E3: switch_env.mjs uses exact runtime safeName() for long/hyphenated URLs (F17)", async (t) => {
  let tmp = null;
  t.after(() => {
    try { tmp?.cleanup(); } catch {}
  });
  tmp = createTempWorkspace({ symlinkRef: false });

  const { safeName } = await requireModule("citeguard-desk/runtime/runner.js");
  const { parseExternalAgent } = await requireModule("citeguard-desk/runtime/kernel.js");
  const longPath = "/org-sub/very-long-network-name-that-exceeds-sixty-characters-1234567";
  const venueUrl = `https://venue.example.org${longPath}`;
  const fullNetUrl = `${venueUrl}/venueledger_desk`;
  const expectedToolName = safeName(parseExternalAgent(fullNetUrl, "https://desk.example.org").agentName);

  const switchScript = path.join(tmp.repoDir, "scripts/switch_env.mjs");
  const res = await runNode(switchScript, [
    "production",
    "--ref", tmp.refDir,
    "--desk-url", "https://desk.example.org",
    "--venue-url", venueUrl,
  ], { cwd: tmp.repoDir });
  assert.equal(res.code, 0, res.stdout + res.stderr);

  const hocon = await readWorkspaceFile(path.join(tmp.repoDir, "citeguard-desk/citeguard_desk.hocon"));
  assert.ok(
    hocon.includes(expectedToolName),
    `Expected exact runtime safeName '${expectedToolName}' in updated HOCON`,
  );
  assert.equal(expectedToolName.length <= 60, true);
});

test("T1-E4: switch_env.mjs syncs badge/verifier assets and updates embed snippet URLs (F17)", async (t) => {
  let tmp = null;
  t.after(() => {
    try { tmp?.cleanup(); } catch {}
  });
  tmp = createTempWorkspace({ symlinkRef: false });

  const markerBadge = "// E2E_SYNC_MARKER_BADGE_12345";
  const pkgBadge = path.join(tmp.repoDir, "packages/citeguard-badge/citeguard-badge.js");
  writeFileSync(pkgBadge, `${await readWorkspaceFile(pkgBadge)}\n${markerBadge}\n`, "utf8");

  const markerVenue = "// E2E_SYNC_MARKER_VENUE_12345";
  const pkgVenueBadge = path.join(tmp.repoDir, "packages/citeguard-badge/venueledger-badge.js");
  writeFileSync(pkgVenueBadge, `${await readWorkspaceFile(pkgVenueBadge)}\n${markerVenue}\n`, "utf8");

  const markerVerifier = "// E2E_SYNC_MARKER_VERIFIER_12345";
  const pkgVerifier = path.join(tmp.repoDir, "packages/citeguard-badge/citeguard-verifier.js");
  writeFileSync(pkgVerifier, `${await readWorkspaceFile(pkgVerifier)}\n${markerVerifier}\n`, "utf8");

  const switchScript = path.join(tmp.repoDir, "scripts/switch_env.mjs");
  const res = await runNode(switchScript, [
    "production",
    "--ref", tmp.refDir,
    "--desk-url", "https://desk.example.org/app",
    "--venue-url", "https://venue.example.org/vl",
  ], { cwd: tmp.repoDir });
  assert.equal(res.code, 0, res.stdout + res.stderr);

  const syncedDeskBadge = await readWorkspaceFile(path.join(tmp.repoDir, "citeguard-desk/citeguard-badge.js"));
  assert.ok(syncedDeskBadge.includes(markerBadge), "F17: citeguard-badge.js was not synced into citeguard-desk/");

  const syncedVenueBadgePath = path.join(tmp.repoDir, "venueledger/venueledger-badge.js");
  assert.ok(existsSync(syncedVenueBadgePath), "F17: venueledger-badge.js must be synced into venueledger/");
  const syncedVenueBadge = await readWorkspaceFile(syncedVenueBadgePath);
  assert.ok(syncedVenueBadge.includes(markerVenue), "F17: venueledger-badge.js was not synced into venueledger/");

  const syncedDeskVerifier = await readWorkspaceFile(path.join(tmp.repoDir, "citeguard-desk/js/verifier.js"));
  assert.ok(syncedDeskVerifier.includes(markerVerifier), "Contract 4 / F17: citeguard-verifier.js was not synced into citeguard-desk/js/verifier.js");
  const syncedVenueVerifier = await readWorkspaceFile(path.join(tmp.repoDir, "venueledger/js/verifier.js"));
  assert.ok(syncedVenueVerifier.includes(markerVerifier), "Contract 4 / F17: citeguard-verifier.js was not synced into venueledger/js/verifier.js");

  const deskHtml = await readWorkspaceFile(path.join(tmp.repoDir, "citeguard-desk/index.html"));
  assert.ok(
    deskHtml.includes("https://desk.example.org/app/citeguard-badge.js"),
    "F17: citeguard-desk/index.html #badge-snippet URL must update to switched desk URL",
  );

  const venueHtml = await readWorkspaceFile(path.join(tmp.repoDir, "venueledger/index.html"));
  assert.ok(
    venueHtml.includes("https://venue.example.org/vl/venueledger-badge.js"),
    "F17: venueledger/index.html snippet URL must update to switched venue URL",
  );
});

test("T1-E5: switch_env.mjs --check mode & root package.json scripts exist (F17)", async (t) => {
  let tmp = null;
  t.after(() => {
    try { tmp?.cleanup(); } catch {}
  });

  const rootPkg = await readWorkspaceJson("package.json");
  assert.ok(rootPkg.scripts && Object.keys(rootPkg.scripts).length >= 3, "F17: root package.json scripts missing");

  tmp = createTempWorkspace({ symlinkRef: false });
  const switchScript = path.join(tmp.repoDir, "scripts/switch_env.mjs");

  const cleanCheck = await runNode(switchScript, ["local", "--check", "--ref", tmp.refDir], { cwd: tmp.repoDir });
  assert.equal(cleanCheck.code, 0, `switch_env.mjs --check failed on clean copy:\n${cleanCheck.stdout}\n${cleanCheck.stderr}`);
});

test("T1-E6: Competition gap analysis, architecture, Devpost & judge walkthrough docs exist (F18)", async () => {
  const docs = [
    { path: "README.md", pattern: /CiteGuard Desk/i },
    { path: "docs/COMPETITIVE_GAP_ANALYSIS.md", pattern: /Stage 2|Implementation|Design|Potential Impact|Creativity/i },
    { path: "docs/ARCHITECTURE.md", pattern: /CiteGuard Desk[\s\S]*VenueLedger|MVP Profile 0\.3/i },
    { path: "docs/DEVPOST_SUBMISSION.md", pattern: /CiteGuard/i },
    { path: "docs/JUDGE_WALKTHROUGH.md", pattern: /walkthrough|judge|zero.?key/i },
  ];
  for (const docSpec of docs) {
    assertFileExists(docSpec.path);
    const content = await readWorkspaceFile(docSpec.path);
    assert.ok(content.trim().length > 200, `F18: ${docSpec.path} must contain substantive documentation`);
    assert.match(content, docSpec.pattern, `F18: ${docSpec.path} missing expected competition/architecture content`);
  }
});
