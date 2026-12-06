// Tier 3: Pairwise Cross-Feature & Cross-Origin Integration Tests
// Run: /opt/homebrew/bin/node --test tests/e2e/tier3_cross_feature.test.mjs
//
// Runner Invariant: Top-level static imports ONLY from node:* built-ins, ./helpers.mjs, and ./mock_servers.mjs.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  BUILD_NETWORK_SCRIPT,
  CHECK_PARTNER_SCRIPT,
  ROOT,
  assertFileExists,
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
  startDualSiteServers,
  startMockLlmServer,
  startMockRegistryServer,
  startSwitchedTempServers,
} from "./mock_servers.mjs";

test("T3-1: live CORS HTTP (127.0.0.1 <-> localhost) passes bidirectional check_partner.mjs with and without --origin", async (t) => {
  assertFileExists(CHECK_PARTNER_SCRIPT);
  let servers = null;
  t.after(async () => {
    try { await servers?.stopAll(); } catch {}
  });
  servers = await startDualSiteServers();

  const checks = [
    [servers.desk.origin + "/citeguard_desk", "--origin", servers.venue.origin],
    [servers.venue.origin + "/venueledger_desk", "--origin", servers.desk.origin],
    [servers.desk.origin + "/citeguard_desk"],
    [servers.venue.origin + "/venueledger_desk"],
  ];

  for (const args of checks) {
    const res = await runNode(CHECK_PARTNER_SCRIPT, args);
    assert.equal(res.code, 0, `check_partner.mjs ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
  }
});

test("T3-2: live cross-site Engine composition (citeguard-desk -> venueledger_desk) over HTTP + BridgeWindowShim MessageChannel", async (t) => {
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

  llm = await startMockLlmServer(async (body) => {
    const toolNames = (body.tools || []).map((x) => x.function?.name);
    const toolMsgs = (body.messages || []).filter((m) => m.role === "tool");
    const hasToolResult = toolMsgs.length > 0;

    if (!hasToolResult && toolNames.includes("venueledger_desk")) {
      return {
        toolCalls: [{ name: "venueledger_desk", arguments: { request: "Check ISSN 1932-6203 Open Access, DOAJ, and APC." } }],
      };
    }
    if (!hasToolResult && toolNames.includes("website_lookup_venue")) {
      return {
        toolCalls: [{ name: "website_lookup_venue", arguments: { query: "1932-6203" } }],
      };
    }
    if (!hasToolResult) {
      const specialist = pickLocalSpecialistTool(body, {
        preferKeywords: ["venue", "journal", "ledger", "partner", "liaison", "apc", "doaj"],
      });
      if (specialist) {
        return {
          toolCalls: [{ name: specialist, arguments: { request: "Check ISSN 1932-6203 Open Access, DOAJ, and APC." } }],
        };
      }
    }
    if (hasToolResult && toolNames.includes("website_lookup_venue")) {
      const toolMsg = toolMsgs[toolMsgs.length - 1];
      const parsed = JSON.parse(toolMsg.content);
      return {
        content: `VenueLedger verified ${parsed.result.venue.name}: Grade ${parsed.result.venue.grade}, DOAJ=${parsed.result.venue.isInDoaj}, APC=$${parsed.result.venue.apcUsd}.`,
      };
    }
    const partnerReply = toolMsgs[toolMsgs.length - 1];
    if (partnerReply && !/PLOS ONE|2382/i.test(partnerReply.content)) {
      const nextSpecialist = pickLocalSpecialistTool(body, {
        preferKeywords: ["venue", "journal", "ledger", "partner", "liaison", "apc", "doaj"],
      });
      if (nextSpecialist) {
        return {
          toolCalls: [{ name: nextSpecialist, arguments: { request: "Check ISSN 1932-6203 Open Access, DOAJ, and APC." } }],
        };
      }
    }
    return { content: `CiteGuard Desk relayed from VenueLedger: ${partnerReply?.content || ""}` };
  });

  const { cloneData, validateData } = await requireModule("citeguard-desk/runtime/actions.js");
  const { BridgeWindowShim } = await import("./helpers.mjs");
  shim = new BridgeWindowShim({
    pageOrigin: servers.desk.origin,
    originToDir: {
      [servers.desk.origin]: servers.desk.dir,
      [servers.venue.origin]: servers.venue.dir,
    },
    validateActionModule: validateData,
    cloneActionData: cloneData,
  });
  shim.install();

  const { Engine } = await requireModule("citeguard-desk/runtime/engine.js");
  const engine = new Engine({
    originUrl: servers.desk.origin,
    byokKey: "sk-test-cross-site",
    routerOverride: llm.baseUrl,
    modelOverride: "alibaba/qwen3.8-flash",
  });

  const consentSeen = [];
  engine.onConsent = async (info) => {
    consentSeen.push(info);
    return "allow";
  };

  await engine.loadTop();
  router.unstripActionsFor(servers.desk.origin);

  const result = await engine.runTurn("Ask VenueLedger about ISSN 1932-6203.");
  assert.equal(consentSeen.length, 1);
  assert.equal(consentSeen[0].peerLabel, "VenueLedger");
  assert.match(result.text, /PLOS ONE/);
  assert.match(result.text, /2382/);
  assert.ok(shim.frames.some((f) => f.ready && f.executed.includes("lookup_venue")), "Expected MessageChannel bridge lookup_venue execution");
});

test("T3-3: reverse Engine composition (venueledger -> citeguard_desk) with onConsent decline sends 0 HTTP requests to partner", async (t) => {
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
    stripActionsOrigins: new Set([servers.venue.origin]),
  });

  llm = await startMockLlmServer(async (body) => {
    const toolNames = (body.tools || []).map((x) => x.function?.name);
    const toolMsgs = (body.messages || []).filter((m) => m.role === "tool");
    const hasToolResult = toolMsgs.length > 0;
    if (!hasToolResult && toolNames.includes("citeguard_desk")) {
      return {
        toolCalls: [{ name: "citeguard_desk", arguments: { request: "Check if DOI 10.1016/S0140-6736(97)11096-0 is retracted." } }],
      };
    }
    if (!hasToolResult) {
      const specialist = pickLocalSpecialistTool(body, {
        preferKeywords: ["citeguard", "retraction", "citation", "doi", "partner", "liaison"],
      });
      if (specialist) {
        return {
          toolCalls: [{ name: specialist, arguments: { request: "Check if DOI 10.1016/S0140-6736(97)11096-0 is retracted." } }],
        };
      }
    }
    const lastTool = toolMsgs[toolMsgs.length - 1];
    if (lastTool && !/declined|skipped/i.test(lastTool.content)) {
      const nextSpecialist = pickLocalSpecialistTool(body, {
        preferKeywords: ["citeguard", "retraction", "citation", "doi", "partner", "liaison"],
      });
      if (nextSpecialist) {
        return {
          toolCalls: [{ name: nextSpecialist, arguments: { request: "Check if DOI 10.1016/S0140-6736(97)11096-0 is retracted." } }],
        };
      }
    }
    return { content: `Partner was not contacted: ${lastTool?.content || ""}` };
  });

  const { cloneData, validateData } = await requireModule("venueledger/runtime/actions.js");
  const { BridgeWindowShim } = await import("./helpers.mjs");
  shim = new BridgeWindowShim({
    pageOrigin: servers.venue.origin,
    originToDir: {
      [servers.desk.origin]: servers.desk.dir,
      [servers.venue.origin]: servers.venue.dir,
    },
    validateActionModule: validateData,
    cloneActionData: cloneData,
  });
  shim.install();

  const { Engine } = await requireModule("venueledger/runtime/engine.js");
  const engine = new Engine({
    originUrl: servers.venue.origin,
    byokKey: "sk-test-decline",
    routerOverride: llm.baseUrl,
    modelOverride: "alibaba/qwen3.8-flash",
  });

  engine.onConsent = async () => "decline";

  await engine.loadTop();
  router.unstripActionsFor(servers.venue.origin);

  const deskLogBefore = servers.desk.logFile ? (await readFile(servers.desk.logFile, "utf8").catch(() => "")).length : 0;
  const result = await engine.runTurn("Ask CiteGuard Desk about Wakefield DOI.");
  const deskLogAfter = servers.desk.logFile ? (await readFile(servers.desk.logFile, "utf8").catch(() => "")).length : 0;

  assert.equal(deskLogAfter, deskLogBefore, "Declining consent must make ZERO HTTP requests to partner");
  assert.equal(shim.frames.length, 0, "Declining consent must open ZERO bridge frames");
  assert.match(result.text, /declined/i);
});

test("T3-4: onConsent('always') caches per peerOrigin across turns and consent card sees <=140 chars preview", async (t) => {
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

  llm = await startMockLlmServer(async (body) => {
    const toolNames = (body.tools || []).map((x) => x.function?.name);
    const toolMsgs = (body.messages || []).filter((m) => m.role === "tool");
    const hasToolResult = toolMsgs.length > 0;
    if (!hasToolResult && toolNames.includes("venueledger_desk")) {
      return { toolCalls: [{ name: "venueledger_desk", arguments: { request: "Check ISSN 2000-0000." } }] };
    }
    if (!hasToolResult && toolNames.includes("website_lookup_venue")) {
      return { toolCalls: [{ name: "website_lookup_venue", arguments: { query: "2000-0000" } }] };
    }
    if (!hasToolResult) {
      const specialist = pickLocalSpecialistTool(body, {
        preferKeywords: ["venue", "journal", "ledger", "partner", "liaison"],
      });
      if (specialist) {
        return { toolCalls: [{ name: specialist, arguments: { request: "Check ISSN 2000-0000." } }] };
      }
    }
    const lastTool = toolMsgs[toolMsgs.length - 1];
    if (lastTool && !toolNames.includes("website_lookup_venue") && !/Diamond/i.test(lastTool.content)) {
      const nextSpecialist = pickLocalSpecialistTool(body, {
        preferKeywords: ["venue", "journal", "ledger", "partner", "liaison"],
      });
      if (nextSpecialist) {
        return { toolCalls: [{ name: nextSpecialist, arguments: { request: "Check ISSN 2000-0000." } }] };
      }
    }
    return { content: "Checked Diamond OA." };
  });

  const { cloneData, validateData } = await requireModule("citeguard-desk/runtime/actions.js");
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
    byokKey: "sk-test-always",
    routerOverride: llm.baseUrl,
    modelOverride: "alibaba/qwen3.8-flash",
  });

  let consentCalls = 0;
  engine.onConsent = async (info) => {
    consentCalls += 1;
    assert.equal(typeof info.requestText, "string");
    assert.ok(info.requestText.length > 0 && info.requestText.length <= 140);
    return "always";
  };

  await engine.loadTop();
  router.unstripActionsFor(servers.desk.origin);

  await engine.runTurn("Turn 1 check ISSN 2000-0000");
  await engine.runTurn("Turn 2 check ISSN 2000-0000 again");
  assert.equal(consentCalls, 1, "onConsent('always') must cache consent for peerOrigin across turns");
  assert.ok(
    shim.frames.some((f) => f.ready && f.executed.includes("lookup_venue")),
    "T3-4: expected genuine MessageChannel bridge execution of lookup_venue",
  );
  for (const call of llm.captured) {
    for (const m of call.body?.messages || []) {
      if (m.role === "tool") {
        assert.doesNotMatch(
          String(m.content),
          /Policy:|Error from tool/i,
          "T3-4: captured tool messages must contain zero Policy/Error from tool failures",
        );
      }
    }
  }
});

test("T3-5: URL handoff params (?query=, ?doi= on CiteGuard Desk and ?issn= on VenueLedger) auto-run on load (Contract 3)", async (t) => {
  let reg = null;
  t.after(async () => {
    try { await reg?.stop(); } catch {}
  });
  reg = await startMockRegistryServer();

  // Run each site boot in a fresh isolated Node subprocess so App.page constructor runs with URL params
  for (const paramName of ["query", "doi"]) {
    const deskChildScript = `
      import assert from "node:assert/strict";
      import { installSiteDom } from ${JSON.stringify(path.join(ROOT, "tests/e2e/helpers.mjs"))};
      import { installFetchRouter } from ${JSON.stringify(path.join(ROOT, "tests/e2e/mock_servers.mjs"))};
      const router = installFetchRouter({ registryBaseUrl: ${JSON.stringify(reg.baseUrl)} });
      const doc = await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/?${paramName}=10.1038%2Fnature14539", { setWindow: true });
      const doiInput = doc.getElementById("doi-input");
      const seenValues = [];
      let backing = doiInput.value;
      Object.defineProperty(doiInput, "value", {
        get() { return backing; },
        set(v) { backing = String(v ?? ""); seenValues.push(backing); },
        configurable: true,
      });
      const { App } = await import(${JSON.stringify("file://" + path.join(ROOT, "citeguard-desk/js/desk-app.js"))});
      doc.dispatchEvent({ type: "DOMContentLoaded" });
      globalThis.window?.dispatchEvent?.({ type: "DOMContentLoaded" });
      for (let i = 0; i < 30 && App.page.papers.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(
        seenValues.some((v) => v.includes("10.1038/nature14539")) || doiInput.value.includes("10.1038/nature14539"),
        "Expected ?${paramName}= to populate #doi-input.value",
      );
      const state = App.page.getState();
      assert.equal(state.auditedPapers.length, 1, "Expected ?${paramName}= auto-audit to populate auditedPapers");
      assert.equal(state.auditedPapers[0].doi, "10.1038/nature14539");
      router.restore();
    `;
    const deskRes = await runInlineNode(deskChildScript);
    assert.equal(deskRes.code, 0, `CiteGuard Desk ?${paramName}= auto-audit failed:\n${deskRes.stdout}\n${deskRes.stderr}`);
  }

  const venueChildScript = `
    import assert from "node:assert/strict";
    import { installSiteDom } from ${JSON.stringify(path.join(ROOT, "tests/e2e/helpers.mjs"))};
    import { installFetchRouter } from ${JSON.stringify(path.join(ROOT, "tests/e2e/mock_servers.mjs"))};
    const router = installFetchRouter({ registryBaseUrl: ${JSON.stringify(reg.baseUrl)} });
    const doc = await installSiteDom("venueledger", "http://localhost:8081/?issn=1932-6203", { setWindow: true });
    const venueInput = doc.getElementById("venue-input");
    const seenValues = [];
    let backing = venueInput.value;
    Object.defineProperty(venueInput, "value", {
      get() { return backing; },
      set(v) { backing = String(v ?? ""); seenValues.push(backing); },
      configurable: true,
    });
    const { App } = await import(${JSON.stringify("file://" + path.join(ROOT, "venueledger/js/venue-app.js"))});
    doc.dispatchEvent({ type: "DOMContentLoaded" });
    globalThis.window?.dispatchEvent?.({ type: "DOMContentLoaded" });
    for (let i = 0; i < 30 && App.page.venues.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(
      seenValues.some((v) => v.includes("1932-6203")) || venueInput.value.includes("1932-6203"),
      "Expected ?issn= to populate #venue-input.value",
    );
    const state = App.page.getState();
    assert.equal(state.watchlist.length, 1, "Expected ?issn= auto-lookup to populate watchlist");
    assert.equal(state.watchlist[0].issn, "1932-6203");
    router.restore();
  `;
  const venueRes = await runInlineNode(venueChildScript);
  assert.equal(venueRes.code, 0, `VenueLedger ?issn= auto-lookup failed:\n${venueRes.stdout}\n${venueRes.stderr}`);
});

test("T3-6: sly_data deny-by-default boundary + TraceBus redaction + PII egress blocking during cross-site Engine turn", async (t) => {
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

  const SECRET_NOTE = "CONFIDENTIAL_MANUSCRIPT_SECRET_9911";
  llm = await startMockLlmServer(async (body) => {
    const toolNames = (body.tools || []).map((x) => x.function?.name);
    const hasToolResult = body.messages?.some((m) => m.role === "tool");
    if (!hasToolResult && toolNames.includes("venueledger_desk")) {
      return { toolCalls: [{ name: "venueledger_desk", arguments: { request: "Check ISSN 1932-6203." } }] };
    }
    if (!hasToolResult && toolNames.includes("website_lookup_venue")) {
      return { toolCalls: [{ name: "website_lookup_venue", arguments: { query: "1932-6203" } }] };
    }
    if (!hasToolResult) {
      const specialist = pickLocalSpecialistTool(body, {
        preferKeywords: ["venue", "journal", "ledger", "partner", "liaison"],
      });
      if (specialist) {
        return { toolCalls: [{ name: specialist, arguments: { request: "Check ISSN 1932-6203." } }] };
      }
    }
    return { content: "Completed safely." };
  });

  const { cloneData, validateData } = await requireModule("citeguard-desk/runtime/actions.js");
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
    byokKey: "sk-test-sly",
    routerOverride: llm.baseUrl,
    modelOverride: "alibaba/qwen3.8-flash",
  });
  engine.onConsent = async () => "allow";
  await engine.loadTop();
  router.unstripActionsFor(servers.desk.origin);

  await engine.runTurn("Check PLOS ONE", {
    slyData: { privateVault: SECRET_NOTE, grantId: "R01-SECRET-77" },
  });

  assert.ok(llm.captured.length >= 1, "Expected at least one LLM request to verify sly_data isolation");
  assert.ok(
    shim.frames.some((f) => f.ready && f.executed.includes("lookup_venue")),
    "T3-6: expected genuine MessageChannel bridge execution of lookup_venue",
  );
  // Assert secret sly_data NEVER appeared in any LLM request or trace event, and no tool errors occurred
  for (const call of llm.captured) {
    assert.equal(JSON.stringify(call.body).includes(SECRET_NOTE), false, "sly_data leaked to LLM prompt");
    for (const m of call.body?.messages || []) {
      if (m.role === "tool") {
        assert.doesNotMatch(
          String(m.content),
          /Policy:|Error from tool/i,
          "T3-6: captured tool messages must contain zero Policy/Error from tool failures",
        );
      }
    }
  }
  const traceStr = JSON.stringify(engine.trace.events || []);
  assert.equal(traceStr.includes(SECRET_NOTE), false, "sly_data leaked unredacted into TraceBus");
});

test("T3-7: CiteGuard Desk receipts and VenueLedger dossiers pass shared citeguard-verifier.js & CLI", async (t) => {
  let reg = null;
  let router = null;
  t.after(async () => {
    try { router?.restore(); } catch {}
    await Promise.allSettled([reg ? reg.stop() : Promise.resolve()]);
  });

  reg = await startMockRegistryServer();
  router = installFetchRouter({ registryBaseUrl: reg.baseUrl });

  const verifier = await requireModule("packages/citeguard-badge/citeguard-verifier.js");

  await installSiteDom("citeguard-desk", "http://127.0.0.1:8080/");
  const { App: DeskApp } = await requireModule("citeguard-desk/js/desk-app.js");
  resetDeskPage(DeskApp, router.fetch);
  const addP = await DeskApp.page.addPaperByQuery("10.1038/nature14539");
  const receiptRes = await DeskApp.page.sealIntegrityReceipt({
    manuscriptLabel: "Interop Receipt",
    expectedVersion: addP.version,
  });
  assert.equal(receiptRes.ok, true);
  assert.equal((await verifier.verifyArtifact(receiptRes.receipt)).ok, true);

  await installSiteDom("venueledger", "http://localhost:8081/");
  const { App: VenueApp } = await requireModule("venueledger/js/venue-app.js");
  resetVenuePage(VenueApp, router.fetch);
  const addV = await VenueApp.page.addVenueByQuery("2000-0000");
  const dossierRes = await VenueApp.page.exportVenueDossier({
    shortlistLabel: "Interop Dossier",
    expectedVersion: addV.version,
  });
  assert.equal(dossierRes.ok, true);
  assert.equal((await verifier.verifyArtifact(dossierRes.dossier)).ok, true);
});

test("T3-8: <citeguard-badge> and <venueledger-badge> co-mounted on same page emit independent verified events", async (t) => {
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

  const cg = wc.mountComponent("citeguard-badge", { doi: "10.1016/j.socscimed.2019.112552", mode: "compact" });
  const vl = wc.mountComponent("venueledger-badge", { issn: "2000-0000", mode: "detailed" });

  const [evCg, evVl] = await Promise.all([
    cg.waitForEvent("citeguard-verified"),
    vl.waitForEvent("venueledger-verified"),
  ]);
  assert.equal(evCg.detail.doi, "10.1016/j.socscimed.2019.112552");
  assert.equal(evVl.detail.issn, "2000-0000");
  assert.equal(evVl.detail.grade, "A+");
});

test("T3-9: switch_env.mjs -> build_network.mjs --check -> serve_site.mjs -> bidirectional check_partner.mjs pipeline", async (t) => {
  let tmp = null;
  let servers = null;
  t.after(async () => {
    await Promise.allSettled([servers ? servers.stopAll() : Promise.resolve()]);
    try { tmp?.cleanup(); } catch {}
  });

  tmp = createTempWorkspace({ symlinkRef: false });
  servers = await startDualSiteServers({ repoDir: tmp.repoDir });

  const switchScript = path.join(tmp.repoDir, "scripts/switch_env.mjs");
  const sw = await runNode(switchScript, [
    "production",
    "--ref", tmp.refDir,
    "--desk-url", servers.desk.origin,
    "--venue-url", servers.venue.origin,
  ], { cwd: tmp.repoDir });
  assert.equal(sw.code, 0, sw.stdout + sw.stderr);

  const swCheck = await runNode(switchScript, [
    "production",
    "--check",
    "--ref", tmp.refDir,
    "--desk-url", servers.desk.origin,
    "--venue-url", servers.venue.origin,
  ], { cwd: tmp.repoDir });
  assert.equal(swCheck.code, 0, swCheck.stdout + swCheck.stderr);

  const b1 = await runNode(BUILD_NETWORK_SCRIPT, [
    path.join(tmp.repoDir, "citeguard-desk/citeguard_desk.hocon"),
    "--manifest",
    path.join(tmp.repoDir, "citeguard-desk/agent-manifest.json"),
    "--check",
  ]);
  assert.equal(b1.code, 0, b1.stdout + b1.stderr);

  const p1 = await runNode(CHECK_PARTNER_SCRIPT, [
    `${servers.venue.origin}/venueledger_desk`,
    "--origin",
    servers.desk.origin,
  ]);
  const p2 = await runNode(CHECK_PARTNER_SCRIPT, [
    `${servers.desk.origin}/citeguard_desk`,
    "--origin",
    servers.venue.origin,
  ]);
  assert.equal(p1.code, 0, p1.stdout + p1.stderr);
  assert.equal(p2.code, 0, p2.stdout + p2.stderr);
});

test("T3-10: Engine + Mock HTTP SSE Router + CRUSE render_cruse + Authorization isolation in serve_site.mjs logs", async (t) => {
  let reg = null;
  let servers = null;
  let router = null;
  let llm = null;
  t.after(async () => {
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

  const BYOK_KEY = "sk-byok-isolation-secret-999";
  llm = await startMockLlmServer(async (body) => {
    const toolNames = (body.tools || []).map((x) => x.function?.name);
    const hasCruseResult = body.messages?.some((m) => m.role === "tool" && String(m.content).includes("presentation"));
    if (!hasCruseResult && toolNames.includes("render_cruse")) {
      return {
        toolCalls: [
          {
            name: "render_cruse",
            arguments: {
              presentation: {
                version: 1,
                components: [
                  {
                    id: "cmp-table",
                    kind: "table",
                    columns: ["Venue", "APC USD", "Grade"],
                    rows: [["Diamond OSQ", 0, "A+"], ["PLOS ONE", 2382, "A"]],
                  },
                  {
                    id: "cmp-chart",
                    kind: "chart",
                    chartType: "bar",
                    labels: ["Diamond OSQ", "PLOS ONE"],
                    series: [{ name: "APC USD", values: [0, 2382] }],
                    summary: "APC comparison",
                  },
                ],
              },
            },
          },
        ],
      };
    }
    return { content: "Rendered APC comparison table and chart." };
  });

  const { Engine } = await requireModule("citeguard-desk/runtime/engine.js");
  const engine = new Engine({
    originUrl: servers.desk.origin,
    byokKey: BYOK_KEY,
    routerOverride: llm.baseUrl,
    modelOverride: "alibaba/qwen3.8-flash",
  });

  await engine.loadTop();
  router.unstripActionsFor(servers.desk.origin);

  const turn = await engine.runTurn("Compare APC fees visually");
  assert.ok(turn.presentation && turn.presentation.components.length === 2);
  assert.equal(turn.presentationIssues, undefined);

  // Verify Authorization header went ONLY to mock LLM router, NEVER to citeguard-desk or venueledger
  assert.ok(llm.captured.length >= 1);
  assert.equal(llm.captured[0].headers.authorization, `Bearer ${BYOK_KEY}`);

  for (const logPath of [servers.desk.logFile, servers.venue.logFile].filter(Boolean)) {
    const logContent = await readFile(logPath, "utf8").catch(() => "");
    assert.equal(logContent.includes(BYOK_KEY), false, "BYOK key leaked to static site server");
    for (const line of logContent.trim().split("\n").filter(Boolean)) {
      const rec = JSON.parse(line);
      assert.equal(rec.authorization, false, `Static site ${logPath} received Authorization header`);
    }
  }
});
