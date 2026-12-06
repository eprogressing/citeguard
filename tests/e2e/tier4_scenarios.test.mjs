// Tier 4: Full Real-World End-to-End Application Scenarios
// Run: /opt/homebrew/bin/node --test tests/e2e/tier4_scenarios.test.mjs
//
// Runner Invariant: Top-level static imports ONLY from node:* built-ins, ./helpers.mjs, and ./mock_servers.mjs.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertFileExists,
  installSiteDom,
  installWebComponentShims,
  pickLocalSpecialistTool,
  readWorkspaceFile,
  requireModule,
  resetDeskPage,
  resetVenuePage,
  runNode,
} from "./helpers.mjs";
import {
  installFetchRouter,
  startDualSiteServers,
  startMockLlmServer,
  startMockRegistryServer,
  startSwitchedTempServers,
} from "./mock_servers.mjs";

test("T4-S1: Manuscript Retraction Remediation -> Venue Check -> Clean BibTeX -> Signed 2-Receipt Chain & Tamper Check", async (t) => {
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
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "cg-s1-"));

  // 1. Load mixed BibTeX containing direct retracted, >45-ref 2nd-hop contaminated, and clean OA paper
  const deskDoc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { App: DeskApp } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(DeskApp, router.fetch);

  const mixedBibtex = `
    @article{wakefield1998, title={Ileal-lymphoid-nodular hyperplasia}, doi={10.1016/S0140-6736(97)11096-0}}
    @article{meta95, title={Large-Scale Meta-Analysis With 95 References}, doi={10.9999/many-refs-contaminated}}
    @article{lecun2015, title={Deep learning}, doi={10.1038/nature14539}}
  `;
  const batch = await DeskApp.page.addBibtexBatch(mixedBibtex);
  assert.equal(batch.ok, true);
  assert.equal(batch.summary.retracted, 1);
  assert.equal(batch.summary.contaminated, 1);
  assert.equal(batch.summary.clean, 1);

  // Verify SVG provenance graph rendered
  const svg = deskDoc.getElementById("graph-container").children.find((c) => c.tag === "svg");
  assert.ok(svg, "Provenance SVG graph must render");

  // Seal receipt #1 (pre-remediation audit)
  const r1 = await DeskApp.page.sealIntegrityReceipt({
    manuscriptLabel: "Pre-Remediation Draft",
    expectedVersion: DeskApp.page.version,
  });
  assert.equal(r1.ok, true);

  // 2. Check target journals on VenueLedger ($0 Diamond OA vs paid DOAJ)
  await installSiteDom("venueledger", "http://localhost:8081/");
  const { App: VenueApp } = await requireModule("venueledger/js/venue-app.js");
  resetVenuePage(VenueApp, router.fetch);

  const diamond = await VenueApp.page.addVenueByQuery("2000-0000");
  const paidDoaj = await VenueApp.page.addVenueByQuery("1932-6203");
  assert.equal(diamond.venue.grade, "A+");
  assert.equal(diamond.venue.apcUsd, 0);
  assert.equal(paidDoaj.venue.grade, "A");
  assert.equal(paidDoaj.venue.apcUsd, 2382);

  // 3. Remediate bibliography on CiteGuard Desk: remove retracted & contaminated papers, export Clean BibTeX
  await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  DeskApp.page.removePaper("10.1016/S0140-6736(97)11096-0");
  DeskApp.page.removePaper("10.9999/many-refs-contaminated");
  assert.equal(DeskApp.page.papers.length, 1);

  const cleanBibFn =
    DeskApp.page.exportCleanBibtex ||
    DeskApp.page.buildCleanBibtex ||
    DeskApp.page.getCleanBibtex ||
    DeskApp.page.cleanBibtex ||
    DeskApp.page.toCleanBibtex;
  let cleanBib = "";
  if (typeof cleanBibFn === "function") {
    cleanBib = cleanBibFn.call(DeskApp.page);
  } else {
    const bibBtn =
      deskDoc.knownIds?.has("export-clean-bibtex-btn")
        ? deskDoc.getElementById("export-clean-bibtex-btn")
        : deskDoc.knownIds?.has("clean-bibtex-btn")
          ? deskDoc.getElementById("clean-bibtex-btn")
          : null;
    if (bibBtn) bibBtn.dispatch("click");
    const bibOut =
      deskDoc.knownIds?.has("clean-bibtex-output")
        ? deskDoc.getElementById("clean-bibtex-output")
        : deskDoc.knownIds?.has("export-output")
          ? deskDoc.getElementById("export-output")
          : null;
    cleanBib = bibOut ? (bibOut.value || bibOut.textContent || "") : "";
  }
  assert.ok(cleanBib.length > 0, "F9: Clean BibTeX export must exist");
  assert.ok(cleanBib.includes("10.1038/nature14539"));
  assert.equal(cleanBib.includes("10.1016/S0140-6736(97)11096-0"), false);

  // Seal receipt #2 (remediated clean bibliography, linked via prevSha256)
  const r2 = await DeskApp.page.sealIntegrityReceipt({
    manuscriptLabel: "Remediated Camera-Ready Draft",
    expectedVersion: DeskApp.page.version,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.receipt.prevSha256, r1.receipt.sha256, "F6: second receipt must chain prevSha256 to first receipt");

  // 4. Verify 2-receipt chain with community verifier & CLI, and confirm 1-byte tamper fails closed
  const verifier = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const chainCheck = await verifier.verifyArtifactChain([r1.receipt, r2.receipt]);
  assert.equal(chainCheck.ok, true);
  assert.equal(chainCheck.brokenAtIndex, null);

  const cliPath = assertFileExists("packages/citeguard-badge/bin/citeguard-verify.mjs");
  const validPath = path.join(tmpDir, "chain-r2.json");
  writeFileSync(validPath, JSON.stringify(r2.receipt, null, 2), "utf8");
  assert.equal((await runNode(cliPath, ["--file", validPath])).code, 0);

  const tampered = structuredClone(r2.receipt);
  tampered.payload.manuscriptLabel = "Remediated Camera-Ready Drafu";
  assert.equal((await verifier.verifyArtifact(tampered)).ok, false);
  const tamperedPath = path.join(tmpDir, "tampered-r2.json");
  writeFileSync(tamperedPath, JSON.stringify(tampered, null, 2), "utf8");
  assert.notEqual((await runNode(cliPath, ["--file", tamperedPath])).code, 0);
});

test("T4-S2: Zero-Key Judge Walkthrough across both live sites (no GPU, no API key)", async (t) => {
  let reg = null;
  let servers = null;
  let router = null;
  let wc = null;
  t.after(async () => {
    try { wc?.restore(); } catch {}
    try { router?.restore(); } catch {}
    await Promise.allSettled([
      servers ? servers.stopAll() : Promise.resolve(),
      reg ? reg.stop() : Promise.resolve(),
    ]);
  });

  reg = await startMockRegistryServer();
  servers = await startDualSiteServers({ withLogs: true });
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });
  wc = installWebComponentShims();

  // Judge loads CiteGuard Desk with zero API keys
  const deskDoc = await installSiteDom("citeguard-desk", `${servers.desk.origin}/`);
  const { App: DeskApp } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(DeskApp, router.fetch);
  await DeskApp.page.addPaperByQuery("10.1016/j.socscimed.2019.112552");
  assert.equal(deskDoc.getElementById("kpi-contaminated").textContent, "1");
  assert.ok(deskDoc.getElementById("graph-container").children.some((c) => c.tag === "svg"));

  // Judge loads VenueLedger with zero API keys
  const venueDoc = await installSiteDom("venueledger", `${servers.venue.origin}/`);
  const { App: VenueApp } = await requireModule("venueledger/js/venue-app.js");
  resetVenuePage(VenueApp, router.fetch);
  await VenueApp.page.addVenueByQuery("2000-0000");
  await VenueApp.page.addVenueByQuery("1932-6203");
  assert.ok(venueDoc.querySelectorAll("svg").length >= 1, "VenueLedger SVG APC chart must render with zero keys");

  // Clearly labeled zero-key recorded walkthrough present on both sites
  const deskHtml = await readWorkspaceFile("citeguard-desk/index.html");
  const venueHtml = await readWorkspaceFile("venueledger/index.html");
  assert.match(deskHtml, /walkthrough|replay/i);
  assert.match(venueHtml, /walkthrough|replay/i);

  // Badges render without keys
  await requireModule("packages/citeguard-badge/citeguard-badge.js");
  await requireModule("packages/citeguard-badge/venueledger-badge.js");
  const b1 = wc.mountComponent("citeguard-badge", { doi: "10.1038/nature14539" });
  const b2 = wc.mountComponent("venueledger-badge", { issn: "2000-0000" });
  assert.equal((await b1.waitForEvent("citeguard-verified")).detail.status, "CLEAN_OA");
  assert.equal((await b2.waitForEvent("venueledger-verified")).detail.grade, "A+");

  // Unconfigured BYOK assistant degrades gracefully and never sends "demo" outbound
  const { LlmClient } = await requireModule("citeguard-desk/runtime/llm.js");
  const noKeyLlm = new LlmClient({ baseUrl: "https://api.otari.ai/api/v1", apiKey: "demo", mock: false });
  await assert.rejects(() => noKeyLlm.chat({ model: "alibaba/qwen3.8-flash", messages: [{ role: "user", content: "hi" }] }));
  assert.equal(router.externalBlocked.length, 0);
});

test("T4-S3: BYOK Multi-Agent Neuro SAN + CRUSE Bidirectional Assistant Session (Consent + Decline + Approve)", async (t) => {
  let reg = null;
  let servers = null;
  let router = null;
  let llm = null;
  let shim = null;
  t.after(async () => {
    try { shim?.restore(); } catch {}
    try { router?.restore(); } catch {}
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
    stripActionsOrigins: new Set([servers.desk.origin]),
  });

  const BYOK_KEY = "sk-byok-judge-session-777";
  let turnPhase = "audit_and_partner";

  llm = await startMockLlmServer(async (body) => {
    const toolNames = (body.tools || []).map((x) => x.function?.name);
    const allMsgs = body.messages || [];
    let lastUserIdx = -1;
    for (let i = allMsgs.length - 1; i >= 0; i -= 1) {
      if (allMsgs[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    const turnMsgs = lastUserIdx >= 0 ? allMsgs.slice(lastUserIdx + 1) : allMsgs;
    const toolMsgs = turnMsgs.filter((m) => m.role === "tool");

    // 1. VenueLedger OA specialist (or single-agent VenueLedger)
    if (toolNames.includes("website_lookup_venue") && !toolNames.includes("website_add_paper_to_audit")) {
      if (!toolMsgs.length) {
        return { toolCalls: [{ name: "website_lookup_venue", arguments: { query: "2000-0000" } }] };
      }
      return { content: "Diamond Open Science Quarterly (2000-0000) is Grade A+ with $0 APC and DOAJ listing." };
    }

    // 2. VenueLedger front_man (delegates to oa_compliance_analyst in multi-agent mode)
    if (toolNames.includes("citeguard_desk") && !toolNames.includes("venueledger_desk")) {
      if (!toolMsgs.length) {
        const oaSpecialist = pickLocalSpecialistTool(body, {
          preferKeywords: ["oa", "compliance", "venue", "journal"],
        });
        if (oaSpecialist) {
          return {
            toolCalls: [{ name: oaSpecialist, arguments: { request: "Check ISSN 2000-0000 OA and APC." } }],
          };
        }
      }
      return { content: toolMsgs[toolMsgs.length - 1]?.content || "Diamond Open Science Quarterly (2000-0000) is Grade A+ with $0 APC and DOAJ listing." };
    }

    // 3. CiteGuard Desk retraction_auditor specialist
    if (toolNames.includes("website_add_paper_to_audit") && !toolNames.includes("venueledger_desk") && !toolNames.includes("render_cruse")) {
      if (!toolMsgs.length) {
        return {
          toolCalls: [{ name: "website_add_paper_to_audit", arguments: { query: "10.1038/nature14539" } }],
        };
      }
      return { content: toolMsgs[toolMsgs.length - 1]?.content || "Added 10.1038/nature14539 (VERIFIED_CLEAN)." };
    }

    // 4. CiteGuard Desk privacy_receipt_specialist (or single-agent seal phase)
    if (
      toolNames.includes("website_seal_integrity_receipt") &&
      (turnPhase === "seal" || !toolNames.includes("website_add_paper_to_audit"))
    ) {
      const hasGetState = toolMsgs.some((m) => m.content.includes("auditedPapers"));
      if (!hasGetState) {
        return { toolCalls: [{ name: "website_get_desk_state", arguments: {} }] };
      }
      const hasSeal = toolMsgs.some((m) => m.content.includes("cancelled") || m.content.includes("receiptId"));
      if (!hasSeal) {
        const stateMsg = toolMsgs.find((m) => m.content.includes("auditedPapers"));
        const parsedState = JSON.parse(stateMsg.content);
        const version = parsedState?.result?.version ?? parsedState?.version;
        return {
          toolCalls: [
            {
              name: "website_seal_integrity_receipt",
              arguments: { manuscriptLabel: "Judge Session Receipt", expectedVersion: version },
            },
          ],
        };
      }
      return { content: toolMsgs[toolMsgs.length - 1]?.content || "Receipt action completed." };
    }

    // 5. Delegated partner specialist inside multi-agent citeguard_desk (if venueledger_desk is on a specialist)
    if (
      turnPhase === "audit_and_partner" &&
      toolNames.includes("venueledger_desk") &&
      !toolNames.includes("render_cruse")
    ) {
      if (!toolMsgs.length) {
        return {
          toolCalls: [{ name: "venueledger_desk", arguments: { request: "Check ISSN 2000-0000 OA and APC." } }],
        };
      }
      return { content: toolMsgs[toolMsgs.length - 1].content };
    }

    // 6. Top network (citeguard_desk front_man)
    if (turnPhase === "audit_and_partner") {
      const hasPaperAudit = toolMsgs.some((m) => /nature14539|VERIFIED_CLEAN/i.test(m.content));
      const hasPartnerReply = toolMsgs.some((m) => /Diamond|2000-0000|Grade A\+/i.test(m.content));
      const hasCruseResult = turnMsgs.some(
        (m) =>
          m.role === "assistant" &&
          Array.isArray(m.tool_calls) &&
          m.tool_calls.some((tc) => tc.function?.name === "render_cruse"),
      );

      if (!hasPaperAudit) {
        if (toolNames.includes("website_add_paper_to_audit")) {
          return {
            toolCalls: [{ name: "website_add_paper_to_audit", arguments: { query: "10.1038/nature14539" } }],
          };
        }
        const auditSpecialist = pickLocalSpecialistTool(body, {
          preferKeywords: ["retraction", "audit", "citation", "doi"],
        });
        if (auditSpecialist) {
          return {
            toolCalls: [{ name: auditSpecialist, arguments: { request: "Audit and add DOI 10.1038/nature14539 to the desk." } }],
          };
        }
      }
      if (!hasPartnerReply) {
        if (toolNames.includes("venueledger_desk")) {
          return {
            toolCalls: [{ name: "venueledger_desk", arguments: { request: "Check ISSN 2000-0000 OA and APC." } }],
          };
        }
        const specialist = pickLocalSpecialistTool(body, {
          preferKeywords: ["venue", "journal", "ledger", "partner", "liaison"],
        });
        if (specialist) {
          return {
            toolCalls: [{ name: specialist, arguments: { request: "Check ISSN 2000-0000 OA and APC." } }],
          };
        }
      }
      if (!hasCruseResult && toolNames.includes("render_cruse")) {
        return {
          toolCalls: [
            {
              name: "render_cruse",
              arguments: {
                presentation: {
                  version: 1,
                  components: [
                    { id: "summary-tbl", kind: "table", columns: ["Item", "Result"], rows: [["Paper", "VERIFIED_CLEAN"], ["Venue", "Grade A+ ($0)"]] },
                    { id: "apc-bar", kind: "chart", chartType: "bar", labels: ["Diamond OSQ"], series: [{ name: "APC", values: [0] }], summary: "Zero APC" },
                  ],
                },
              },
            },
          ],
        };
      }
      return { content: "Paper is verified clean and Diamond OSQ is Grade A+ ($0 APC)." };
    }

    // Turn 2 & Turn 3: seal receipt via privacy_receipt_specialist
    if (!toolMsgs.length) {
      const receiptSpecialist = pickLocalSpecialistTool(body, {
        preferKeywords: ["receipt", "privacy", "seal", "state"],
      });
      if (receiptSpecialist) {
        return {
          toolCalls: [{ name: receiptSpecialist, arguments: { request: "Check desk state and seal integrity receipt labeled Judge Session Receipt." } }],
        };
      }
    }
    return { content: "Receipt action completed." };
  });

  await installSiteDom("citeguard-desk", `${servers.desk.origin}/`);
  const { App: DeskApp } = await requireModule("citeguard-desk/js/desk-app.js");
  const { registerActions } = await requireModule("citeguard-desk/site-actions.js");
  const { cloneData, validateData } = await requireModule("citeguard-desk/runtime/actions.js");
  resetDeskPage(DeskApp, router.fetch);

  const { BridgeWindowShim } = await import("./helpers.mjs");
  shim = new BridgeWindowShim({
    pageOrigin: servers.desk.origin,
    originToDir: { [servers.desk.origin]: servers.desk.dir, [servers.venue.origin]: servers.venue.dir },
    validateActionModule: validateData,
    cloneActionData: cloneData,
  });
  shim.install();

  const { Engine } = await requireModule("citeguard-desk/runtime/engine.js");
  const engine = new Engine({
    originUrl: servers.desk.origin,
    byokKey: BYOK_KEY,
    routerOverride: llm.baseUrl,
    modelOverride: "alibaba/qwen3.8-flash",
  });

  let allowIrreversible = false;
  const consentHistory = [];
  engine.onConsent = async (info) => {
    consentHistory.push(info);
    return "allow";
  };
  engine.onActionConfirm = async () => allowIrreversible;

  await engine.loadTop();
  router.unstripActionsFor(servers.desk.origin);
  engine.top.manifest = await (await fetch(`${servers.desk.origin}/agent-manifest.json`)).json();
  await registerActions({
    register: engine.actions.register.bind(engine.actions, {
      base: servers.desk.origin,
      network: "citeguard_desk",
    }),
  });

  // Turn 1: add paper + consult VenueLedger over bridge + render CRUSE table & chart
  const t1 = await engine.runTurn("Audit 10.1038/nature14539 and ask VenueLedger about 2000-0000.");
  assert.equal(consentHistory.length, 1);
  assert.equal(DeskApp.page.papers.length, 1);
  assert.ok(t1.presentation && t1.presentation.components.length === 2);

  // Turn 2: propose seal -> user declines -> 0 receipts sealed
  turnPhase = "seal";
  allowIrreversible = false;
  await engine.runTurn("Seal a receipt for this list.");
  assert.equal(DeskApp.page.receipts.length, 0);

  // Turn 3: propose seal -> user approves -> 1 receipt sealed and verified
  allowIrreversible = true;
  await engine.runTurn("Okay, seal it now.");
  assert.equal(DeskApp.page.receipts.length, 1);

  const verifier = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  assert.equal((await verifier.verifyArtifact(DeskApp.page.receipts[0])).ok, true);

  assert.ok(
    shim.frames.some((f) => f.ready && f.executed.includes("lookup_venue")),
    "T4-S3: expected genuine MessageChannel bridge execution of lookup_venue",
  );
  for (const call of llm.captured) {
    for (const m of call.body?.messages || []) {
      if (m.role === "tool") {
        assert.doesNotMatch(
          String(m.content),
          /Policy:|Error from tool/i,
          "T4-S3: captured tool messages must contain zero Policy/Error from tool failures",
        );
      }
    }
  }

  // Confirm static servers never saw BYOK key
  for (const logPath of [servers.desk.logFile, servers.venue.logFile].filter(Boolean)) {
    const content = await readFile(logPath, "utf8").catch(() => "");
    assert.equal(content.includes(BYOK_KEY), false);
  }
});

test("T4-S4: External Lab Website adopting packages/citeguard-badge (badges + verifier + CLI)", async (t) => {
  let reg = null;
  let router = null;
  let wc = null;
  let tmpDir = null;
  t.after(async () => {
    try { wc?.restore(); } catch {}
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
    try { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });
  wc = installWebComponentShims();
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "cg-lab-"));

  await requireModule("packages/citeguard-badge/citeguard-badge.js");
  await requireModule("packages/citeguard-badge/venueledger-badge.js");
  const verifier = await requireModule("packages/citeguard-badge/citeguard-verifier.js");

  const b1 = wc.mountComponent("citeguard-badge", { doi: "10.1016/S0140-6736(97)11096-0", mode: "compact" });
  const b2 = wc.mountComponent("citeguard-badge", { doi: "10.1016/j.socscimed.2019.112552", mode: "compact" });
  const b3 = wc.mountComponent("citeguard-badge", { doi: "10.9999/crossref-fallback-badge", mode: "detailed" });
  const v1 = wc.mountComponent("venueledger-badge", { issn: "2000-0000", mode: "detailed" });
  const v2 = wc.mountComponent("venueledger-badge", { issn: "2000-0001", mode: "detailed" });

  const [e1, e2, e3, ev1, ev2] = await Promise.all([
    b1.waitForEvent("citeguard-verified"),
    b2.waitForEvent("citeguard-verified"),
    b3.waitForEvent("citeguard-verified"),
    v1.waitForEvent("venueledger-verified"),
    v2.waitForEvent("venueledger-verified"),
  ]);

  assert.equal(e1.detail.status, "RETRACTED");
  assert.equal(e2.detail.status, "CONTAMINATED");
  assert.match(e3.detail.title, /Crossref Fallback/i);
  assert.equal(ev1.detail.grade, "A+");
  assert.notEqual(ev2.detail.grade, "A+");

  const kp = await verifier.generateAttestationKeyPair();
  const s1 = await verifier.signArtifact({ lab: "BioLab", step: 1 }, { keyPair: kp });
  const s2 = await verifier.signArtifact({ lab: "BioLab", step: 2 }, { keyPair: kp, prevSha256: s1.sha256 });
  assert.equal((await verifier.verifyArtifactChain([s1, s2])).ok, true);

  const bundleFile = path.join(tmpDir, "lab-receipt.json");
  writeFileSync(bundleFile, JSON.stringify(s2, null, 2), "utf8");
  const cliPath = assertFileExists("packages/citeguard-badge/bin/citeguard-verify.mjs");
  assert.equal((await runNode(cliPath, ["--file", bundleFile])).code, 0);
});

test("T4-S5: Predatory / Unreported-APC Journal Investigation -> Watchlist Removal -> Dossier Bridge Verification", async (t) => {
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
  const { registerActions: registerBridge } = await requireModule("venueledger/bridge/bridge-actions.js");
  const { ActionRegistry } = await requireModule("venueledger/runtime/actions.js");
  resetVenuePage(App, router.fetch);

  // 1. Ambiguous search returns multiple candidates
  const search = await App.page.readLookupVenue("ambiguous");
  assert.equal(search.ok, true);
  assert.ok(Array.isArray(search.candidates) && search.candidates.length >= 2);

  // 2. Inspect non-DOAJ unreported APC (2000-0002), DOAJ unreported APC (2000-0001), and $0 Diamond OA (2000-0000)
  const rPred = await App.page.addVenueByQuery("2000-0002");
  const rUnrep = await App.page.addVenueByQuery("2000-0001");
  const rDiam = await App.page.addVenueByQuery("2000-0000");

  assert.equal(rPred.venue.category, "OA_NOT_IN_DOAJ");
  assert.notEqual(rUnrep.venue.grade, "A+");
  assert.equal(rDiam.venue.grade, "A+");

  // 3. Remove predatory journal via remove_venue_watchlist site action (inspect inputSchema dynamically)
  const registry = new ActionRegistry();
  const scope = { base: "http://localhost:8081", network: "venueledger_desk" };
  await registerActions({ register: registry.register.bind(registry, scope) });
  const rmAction = [...registry.entries.values()].find((e) => e.name === "remove_venue_watchlist");
  assert.ok(rmAction, "F14: remove_venue_watchlist action must exist");
  const rmProps = Object.keys(rmAction.inputSchema?.properties || {});
  const rmKey =
    rmProps.find((k) => ["issnOrName", "query", "issn"].includes(k)) ||
    rmProps[0] ||
    "issnOrName";
  const rmRes = await rmAction.execute({ [rmKey]: "2000-0002" });
  assert.equal(rmRes.ok, true);
  assert.equal(App.page.venues.length, 2);

  // 4. Seal dossier & verify via bridge verify_venue_dossier (inspect inputSchema dynamically)
  const exported = await App.page.exportVenueDossier({
    shortlistLabel: "Vetted OA Venues",
    expectedVersion: App.page.version,
  });
  assert.equal(exported.ok, true);

  const bridgeDefs = [];
  await registerBridge({ register: (def) => bridgeDefs.push(def) });
  const verifyBridge = bridgeDefs.find((d) => d.name === "verify_venue_dossier");
  assert.ok(verifyBridge, "F14: verify_venue_dossier must exist on bridge");
  const vbProps = verifyBridge.inputSchema?.properties || {};
  const vbKeys = Object.keys(vbProps);
  const vbKey =
    vbKeys.find((k) => ["dossierJson", "json", "dossier"].includes(k)) ||
    vbKeys[0] ||
    "dossierJson";
  const vbArg = vbProps[vbKey]?.type === "object" ? exported.dossier : JSON.stringify(exported.dossier);
  const verified = await verifyBridge.execute({ [vbKey]: vbArg });
  assert.equal(verified.ok, true);
});

test("T4-S6: Privacy-Preserving Grant Audit with Active PII Egress Blocking & sly_data Isolation", async (t) => {
  let reg = null;
  let servers = null;
  let router = null;
  let llm = null;
  let shim = null;
  t.after(async () => {
    try { shim?.restore(); } catch {}
    try { router?.restore(); } catch {}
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
    stripActionsOrigins: new Set([servers.desk.origin]),
  });

  const SECRET_GRANT = "NIH-R01-CONFIDENTIAL-88421";
  const SECRET_EMAIL = "pi@research-lab.edu";
  const SECRET_TOKEN = "sk-test-secret-leak-987654";

  llm = await startMockLlmServer(async (body) => {
    const toolNames = (body.tools || []).map((x) => x.function?.name);
    const hasToolResult = body.messages?.some((m) => m.role === "tool");
    if (!hasToolResult && toolNames.includes("venueledger_desk")) {
      return { toolCalls: [{ name: "venueledger_desk", arguments: { request: "Check ISSN 2000-0000 OA status." } }] };
    }
    if (!hasToolResult && toolNames.includes("website_lookup_venue")) {
      return { toolCalls: [{ name: "website_lookup_venue", arguments: { query: "2000-0000" } }] };
    }
    if (!hasToolResult) {
      const specialist = pickLocalSpecialistTool(body, {
        preferKeywords: ["venue", "journal", "ledger", "partner", "liaison"],
      });
      if (specialist) {
        return { toolCalls: [{ name: specialist, arguments: { request: "Check ISSN 2000-0000 OA status." } }] };
      }
    }
    return { content: "Diamond OSQ verified clean for grant submission." };
  });

  await installSiteDom("citeguard-desk", `${servers.desk.origin}/`);
  const { App: DeskApp } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(DeskApp, router.fetch);

  const { cloneData, validateData } = await requireModule("citeguard-desk/runtime/actions.js");
  const { BridgeWindowShim } = await import("./helpers.mjs");
  shim = new BridgeWindowShim({
    pageOrigin: servers.desk.origin,
    originToDir: { [servers.desk.origin]: servers.desk.dir, [servers.venue.origin]: servers.venue.dir },
    validateActionModule: validateData,
    cloneActionData: cloneData,
  });
  shim.install();

  // 1. Active PII egress guard catches leaked vault phrase, email, and API token via verifier AND App.page outbound workflow
  const verifier = await requireModule("packages/citeguard-badge/citeguard-verifier.js");
  const vaultNote = `Unpublished manuscript budget under ${SECRET_GRANT} by ${SECRET_EMAIL}`;
  const blocked = verifier.scanTextForSensitivePatterns(
    `Ask partner about ${SECRET_GRANT} and contact ${SECRET_EMAIL} using ${SECRET_TOKEN}`,
    vaultNote,
  );
  assert.equal(blocked.safe, false);
  assert.ok(blocked.findings.length >= 2);

  const notesEl = globalThis.document.getElementById("private-notes");
  notesEl.value = vaultNote;
  const reqBefore = reg.requests.length;
  const blockedEmailOut = await DeskApp.page.addPaperByQuery(`Audit paper for ${SECRET_EMAIL}`);
  assert.equal(blockedEmailOut.ok, false, "F7: CiteGuard Desk App.page must block email PII outbound query");
  const blockedTokenOut = await DeskApp.page.addPaperByQuery(`Audit with ${SECRET_TOKEN}`);
  assert.equal(blockedTokenOut.ok, false, "F7: CiteGuard Desk App.page must block API token PII outbound query");
  assert.equal(reg.requests.length, reqBefore, "F7: blocked PII outbound queries must make 0 OpenAlex HTTP requests");

  // 2. Sanitized query runs over live Engine + MessageChannel bridge while sly_data remains strictly isolated
  const { Engine } = await requireModule("citeguard-desk/runtime/engine.js");
  const engine = new Engine({
    originUrl: servers.desk.origin,
    byokKey: "sk-clean-judge-key",
    routerOverride: llm.baseUrl,
    modelOverride: "alibaba/qwen3.8-flash",
  });
  engine.onConsent = async () => "allow";
  await engine.loadTop();
  router.unstripActionsFor(servers.desk.origin);

  const turn = await engine.runTurn("Check Diamond OSQ 2000-0000", {
    slyData: { grantId: SECRET_GRANT, piEmail: SECRET_EMAIL },
  });
  assert.match(turn.text, /Diamond OSQ/i);
  assert.ok(llm.captured.length >= 1, "Expected at least one LLM request to verify sly_data isolation");
  assert.ok(
    shim.frames.some((f) => f.ready && f.executed.includes("lookup_venue")),
    "T4-S6: expected genuine MessageChannel bridge execution of lookup_venue",
  );

  for (const call of llm.captured) {
    const s = JSON.stringify(call.body);
    assert.equal(s.includes(SECRET_GRANT), false);
    assert.equal(s.includes(SECRET_EMAIL), false);
    for (const m of call.body?.messages || []) {
      if (m.role === "tool") {
        assert.doesNotMatch(
          String(m.content),
          /Policy:|Error from tool/i,
          "T4-S6: captured tool messages must contain zero Policy/Error from tool failures",
        );
      }
    }
  }
  const traceStr = JSON.stringify(engine.trace.events || []);
  assert.equal(traceStr.includes(SECRET_GRANT), false);
  assert.equal(traceStr.includes(SECRET_EMAIL), false);
});
