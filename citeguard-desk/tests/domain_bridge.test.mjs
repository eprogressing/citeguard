// Domain, bridge, cryptographic tamper-detection, PII egress guard, and F5–F9 integration tests.
// Run: node --test "citeguard-desk/tests/*.test.mjs"
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ActionRegistry } from "../runtime/actions.js";
import { StubElement } from "./stub_element.mjs";
import {
  App,
  AssistantMount,
  BASE,
  NETWORK_NAME,
  buildRegistry,
  createMockFetch,
  installFetch,
  openalex,
  registerBridgeActions,
  sanitizeBibtexFieldValue,
  verifier,
} from "./site_harness.mjs";

const {
  SAMPLE_BIBTEX,
  auditBibtexBatchLive,
  auditPaperLive,
  classifyPaperRisk,
  parseBibtex,
} = openalex;

const {
  canonicalizeJson,
  computeCanonicalSha256,
  verifyArtifact,
  verifyArtifactChain,
} = verifier;

installFetch(createMockFetch());

test("F8 live bridge actions execute in ActionRegistry and verify_integrity_receipt detects 1-byte tamper", async () => {
  const bridgeManifest = JSON.parse(
    await readFile(new URL("../bridge/agent-manifest.json", import.meta.url), "utf8"),
  );
  assert.equal(bridgeManifest.actions.module, "./bridge-actions.js");

  const rawDefs = [];
  await registerBridgeActions({ register: (def) => rawDefs.push(def) });
  assert.deepEqual(
    rawDefs.map((d) => d.name),
    ["get_desk_state", "audit_doi", "audit_bibtex_batch", "verify_integrity_receipt"],
  );
  for (const def of rawDefs) {
    assert.equal(def.effect, "read");
    assert.equal(def.availability, "bridge");
    assert.deepEqual(def.callerOrigins, ["*"]);
  }

  const bridgeReg = new ActionRegistry();
  const scope = { base: BASE, network: NETWORK_NAME };
  await registerBridgeActions({ register: bridgeReg.register.bind(bridgeReg, scope) });

  const catalog = bridgeReg.catalog(scope);
  assert.deepEqual(
    catalog.map((c) => c.name),
    ["get_desk_state", "audit_doi", "audit_bibtex_batch", "verify_integrity_receipt"],
  );
  for (const entry of catalog) {
    assert.equal(entry.effect, "read");
    assert.equal(entry.availability, "bridge");
  }

  const ref = (name) => catalog.find((c) => c.name === name).ref;
  const approve = async () => true;

  // get_desk_state never leaks #private-notes
  document.getElementById("private-notes").value = "SECRET-BRIDGE-NOTE-12345";
  const deskRes = await bridgeReg.execute(
    bridgeReg.prepare({ kind: "action", action: ref("get_desk_state"), arguments: {} }),
    approve,
    "bridge-state",
  );
  assert.equal(deskRes[0].status, "succeeded");
  assert.equal(deskRes[0].result.site, "CiteGuard Desk");
  assert.equal(JSON.stringify(deskRes[0].result).includes("SECRET-BRIDGE-NOTE-12345"), false);
  document.getElementById("private-notes").value = "";

  // audit_doi
  const auditRes = await bridgeReg.execute(
    bridgeReg.prepare({
      kind: "action",
      action: ref("audit_doi"),
      arguments: { query: "10.1016/j.socscimed.2019.112552" },
    }),
    approve,
    "bridge-audit",
  );
  assert.equal(auditRes[0].result.ok, true);
  assert.equal(auditRes[0].result.paper.verdict, "CONTAMINATED_2ND_HOP");

  // audit_doi blocks email/API key patterns before network fetch
  let fetchCalledOnLeak = false;
  installFetch(async (...args) => {
    fetchCalledOnLeak = true;
    return createMockFetch()(...args);
  });
  const blockedBridge = await bridgeReg.execute(
    bridgeReg.prepare({
      kind: "action",
      action: ref("audit_doi"),
      arguments: { query: "alice@university.edu sk-secret123456" },
    }),
    approve,
    "bridge-block",
  );
  assert.equal(fetchCalledOnLeak, false);
  assert.equal(blockedBridge[0].result.ok, false);
  assert.equal(blockedBridge[0].result.blockedByPrivacyGuard, true);
  installFetch(createMockFetch());

  // audit_bibtex_batch
  const bibRes = await bridgeReg.execute(
    bridgeReg.prepare({
      kind: "action",
      action: ref("audit_bibtex_batch"),
      arguments: { bibtex: SAMPLE_BIBTEX },
    }),
    approve,
    "bridge-bib",
  );
  assert.equal(bibRes[0].result.ok, true);
  assert.equal(bibRes[0].result.summary.auditedCount, 3);

  // verify_integrity_receipt valid & 1-byte tamper fail-closed
  App.page.clearAuditList();
  await App.page.addPaperByQuery("10.1038/nature14539");
  const sealed = await App.page.sealIntegrityReceipt({
    manuscriptLabel: "Bridge Verify Test",
    expectedVersion: App.page.getState().version,
  });
  const validJson = JSON.stringify(sealed.receipt.bundle);
  const vOk = await bridgeReg.execute(
    bridgeReg.prepare({
      kind: "action",
      action: ref("verify_integrity_receipt"),
      arguments: { receiptJson: validJson },
    }),
    approve,
    "bridge-verify-ok",
  );
  assert.equal(vOk[0].result.ok, true);
  assert.equal(vOk[0].result.sha256Match, true);

  const tampered = JSON.parse(validJson);
  tampered.payload.manuscriptLabel = "Bridge Verify TesX";
  const vBad = await bridgeReg.execute(
    bridgeReg.prepare({
      kind: "action",
      action: ref("verify_integrity_receipt"),
      arguments: { receiptJson: JSON.stringify(tampered) },
    }),
    approve,
    "bridge-verify-tamper",
  );
  assert.equal(vBad[0].result.ok, false);
  assert.equal(vBad[0].result.sha256Match, false);
});

test("F5 OpenAlex 429 / 500 / timeout on 2nd-hop scan fails honestly (never VERIFIED_CLEAN)", async () => {
  for (const mode of ["429", "500", "timeout"]) {
    const mock = createMockFetch({
      onRefScan: async () => {
        if (mode === "429") return { ok: false, status: 429, json: async () => ({}) };
        if (mode === "500") return { ok: false, status: 500, json: async () => ({}) };
        throw new DOMException("Timed out", "TimeoutError");
      },
    });
    const res = await auditPaperLive("10.1038/nature14539", {
      fetchImpl: mock,
      maxRetries: 1,
      retryDelayMs: 1,
    });
    assert.equal(res.ok, true);
    assert.notEqual(res.paper.verdict, "VERIFIED_CLEAN");
    assert.equal(res.paper.verdict, "REFERENCE_SCAN_INCOMPLETE");
    assert.equal(res.paper.referencesScanComplete, false);
    assert.ok(res.paper.referencesScanError);
  }

  // Primary lookup failure
  const failPrimary = await auditPaperLive("10.1038/nature14539", {
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
    maxRetries: 0,
  });
  assert.equal(failPrimary.ok, false);
  assert.match(failPrimary.reason, /500/);
});

test("F5 >45 referenced_works chunking (45/batch) + PARTIAL_SCAN on partial failure", async () => {
  const hundredRefs = Array.from({ length: 100 }, (_, i) => `https://openalex.org/W${i + 1}`);
  const refScanUrls = [];

  const chunkMock = createMockFetch({
    worksByDoi: {
      "10.1038/nature14539": {
        id: "https://openalex.org/W2919115771",
        doi: "https://doi.org/10.1038/nature14539",
        title: "Deep learning",
        publication_year: 2015,
        is_retracted: false,
        cited_by_count: 113199,
        open_access: { is_oa: true, oa_status: "green", oa_url: "https://example.org/dl.pdf" },
        primary_location: { source: { display_name: "Nature", issn_l: "0028-0836" } },
        authorships: [{ author: { display_name: "Yann LeCun" } }],
        referenced_works: hundredRefs,
      },
    },
    onRefScan: async (url) => {
      refScanUrls.push(url);
      const hasW96 = url.includes("W96");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: hasW96
            ? [
                {
                  id: "https://openalex.org/W96",
                  doi: "https://doi.org/10.9999/retracted-w96",
                  title: "Retracted Citation #96",
                  publication_year: 2012,
                  cited_by_count: 50,
                },
              ]
            : [],
        }),
      };
    },
  });

  const res = await auditPaperLive("10.1038/nature14539", { fetchImpl: chunkMock });
  assert.equal(res.ok, true);
  assert.equal(refScanUrls.length, 3);
  assert.equal(res.paper.referencesTotal, 100);
  assert.equal(res.paper.referencesScanned, 100);
  assert.equal(res.paper.referencesScanComplete, true);
  assert.equal(res.paper.retractedReferences.length, 1);
  assert.equal(res.paper.retractedReferences[0].openalexId, "W96");
  assert.equal(res.paper.verdict, "CONTAMINATED_2ND_HOP");

  // Partial scan failure: batch 1 ok (45 scanned), batch 2 fails 500
  let batchIdx = 0;
  const partialMock = createMockFetch({
    worksByDoi: {
      "10.1038/nature14539": {
        id: "https://openalex.org/W2919115771",
        doi: "https://doi.org/10.1038/nature14539",
        title: "Deep learning",
        publication_year: 2015,
        is_retracted: false,
        cited_by_count: 113199,
        open_access: { is_oa: true, oa_status: "green", oa_url: "https://example.org/dl.pdf" },
        primary_location: { source: { display_name: "Nature", issn_l: "0028-0836" } },
        authorships: [{ author: { display_name: "Yann LeCun" } }],
        referenced_works: hundredRefs,
      },
    },
    onRefScan: async () => {
      batchIdx += 1;
      if (batchIdx === 1) return { ok: true, status: 200, json: async () => ({ results: [] }) };
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  const partialRes = await auditPaperLive("10.1038/nature14539", { fetchImpl: partialMock, maxRetries: 0 });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.paper.referencesScanned, 45);
  assert.equal(partialRes.paper.referencesScanComplete, false);
  assert.equal(partialRes.paper.verdict, "PARTIAL_SCAN");
  assert.notEqual(partialRes.paper.verdict, "VERIFIED_CLEAN");
});

test("F5 BibTeX nested braces, single-line multi-entry, metadata blocks, and truncatedCount", async () => {
  const nestedBib = `@article{crispr24, title={Evaluation of {CRISPR-Cas9} in {Human {T}-Cells}}, author={Doe, J.}, year={2024}, doi={10.1038/nature14539}}`;
  const parsedNested = parseBibtex(nestedBib);
  assert.equal(parsedNested.length, 1);
  assert.equal(parsedNested[0].title, "Evaluation of CRISPR-Cas9 in Human T-Cells");
  assert.equal(parsedNested[0].doi, "10.1038/nature14539");

  const singleLine = `@article{a, title={First}, doi={10.1038/nature14539}} @article{b, title={Second}, doi={10.1016/S0140-6736(97)11096-0}}`;
  assert.equal(parseBibtex(singleLine).length, 2);

  const withMeta = `@comment{ @article{fake, title={Fake}, doi={10.1038/nature14539}} } @string{nat="Nature"} @preamble{"\\newcommand{\\noop}[1]{}"} @article{real1, title={Deep learning}, doi={10.1038/nature14539}}`;
  const parsedMeta = parseBibtex(withMeta);
  assert.equal(parsedMeta.length, 1);
  assert.equal(parsedMeta[0].citekey, "real1");

  const tenEntries = Array.from({ length: 10 }, (_, i) =>
    `@article{k${i}, title={Paper ${i}}, doi={10.1038/nature14539}}`,
  ).join("\n");
  const batch = await auditBibtexBatchLive(tenEntries, { fetchImpl: createMockFetch(), limit: 8 });
  assert.equal(batch.ok, true);
  assert.equal(batch.totalParsed, 10);
  assert.equal(batch.truncated, true);
  assert.equal(batch.truncatedCount, 2);
  assert.equal(batch.summary.totalParsed, 10);
  assert.equal(batch.summary.truncatedCount, 2);
  assert.equal(batch.results.length, 8);
});

test("F5 Crossref crossrefChecked, is-retracted-by, and title-match similarity warning", async () => {
  const crRetractMock = createMockFetch({
    onCrossref: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        message: {
          relation: { "is-retracted-by": [{ id: "10.1038/retraction-notice" }] },
        },
      }),
    }),
  });
  const retractedByCrossref = await auditPaperLive("10.1038/nature14539", { fetchImpl: crRetractMock });
  assert.equal(retractedByCrossref.paper.crossrefChecked, true);
  assert.equal(retractedByCrossref.paper.crossrefRetractionNotice, true);
  assert.equal(retractedByCrossref.paper.verdict, "RETRACTED");

  const crFailMock = createMockFetch({
    onCrossref: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });
  const crFailed = await auditPaperLive("10.1038/nature14539", { fetchImpl: crFailMock, maxRetries: 0 });
  assert.equal(crFailed.paper.crossrefChecked, false);
  assert.ok(crFailed.paper.crossrefError);

  const mismatchMock = createMockFetch({
    onSearch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        results: [
          {
            id: "https://openalex.org/W2919115771",
            doi: "https://doi.org/10.1038/nature14539",
            title: "Concrete Compressive Strength Analysis",
            publication_year: 2015,
            is_retracted: false,
            cited_by_count: 10,
            open_access: { is_oa: false, oa_status: "closed", oa_url: null },
            primary_location: { source: { display_name: "Journal", issn_l: "0028-0836" } },
            authorships: [],
            referenced_works: ["https://openalex.org/W1000000001"],
          },
        ],
      }),
    }),
  });
  const lowMatch = await auditPaperLive("Quantum Gravity Effects in Marine Biofilms", { fetchImpl: mismatchMock });
  assert.equal(lowMatch.ok, true);
  assert.equal(lowMatch.paper.matchedBy, "title_search");
  assert.ok(lowMatch.paper.titleMatchSimilarity < 0.6);
  assert.ok(lowMatch.paper.titleMatchWarning);
  assert.ok(lowMatch.paper.reasons.some((r) => r.includes("Low title-match confidence")));

  const goodMatch = await auditPaperLive("Deep learning", { fetchImpl: createMockFetch() });
  assert.equal(goodMatch.paper.titleMatchWarning, null);
});

test("F6 Cryptographic receipt hash-chain, ECDSA P-256 attestation, and 1-byte tamper detection", async () => {
  // Verify verbatim sync with packages/citeguard-badge/citeguard-verifier.js
  const pkgVerifier = await readFile(
    new URL("../../packages/citeguard-badge/citeguard-verifier.js", import.meta.url),
    "utf8",
  );
  const deskVerifier = await readFile(new URL("../js/verifier.js", import.meta.url), "utf8");
  assert.equal(deskVerifier, pkgVerifier);

  installFetch(createMockFetch());
  App.page.clearAuditList();
  App.page.receipts = [];

  await App.page.addPaperByQuery("10.1038/nature14539");
  const s1 = await App.page.sealIntegrityReceipt({
    manuscriptLabel: "Chain Genesis",
    expectedVersion: App.page.getState().version,
  });
  assert.equal(s1.ok, true);
  const r1 = s1.receipt;
  assert.equal(r1.prevSha256, null);
  assert.equal(r1.canonicalJson, canonicalizeJson(r1.payload));
  assert.equal(r1.sha256, await computeCanonicalSha256(r1.payload));
  assert.equal(r1.algorithm, "ECDSA-P256-SHA256");

  const v1 = await verifyArtifact(r1.bundle);
  assert.equal(v1.ok, true);
  assert.equal(v1.signatureVerified, true);

  await App.page.addPaperByQuery("10.1016/j.socscimed.2019.112552");
  const s2 = await App.page.sealIntegrityReceipt({
    manuscriptLabel: "Chain Step 2",
    expectedVersion: App.page.getState().version,
  });
  assert.equal(s2.ok, true);
  const r2 = s2.receipt;
  assert.equal(r2.prevSha256, r1.sha256);

  const chainRes = await App.page.verifyReceiptChain();
  assert.equal(chainRes.ok, true);
  assert.equal(chainRes.results.length, 2);

  // 1-byte tamper fails closed across App.page, site-actions, and verifyArtifactChain
  const tampered = JSON.parse(JSON.stringify(r2.bundle));
  tampered.payload.manuscriptLabel = "Chain Step 3";
  const pageVerify = await App.page.verifyIntegrityReceipt(JSON.stringify(tampered));
  assert.equal(pageVerify.ok, false);
  assert.equal(pageVerify.sha256Match, false);

  const { registry, scope } = await buildRegistry();
  const verifyEntry = registry.catalog(scope).find((c) => c.name === "verify_integrity_receipt");
  const actionVerify = await registry.execute(
    registry.prepare({
      kind: "action",
      action: verifyEntry.ref,
      arguments: { receiptJson: JSON.stringify(tampered) },
    }),
    async () => true,
    "tamper-action",
  );
  assert.equal(actionVerify[0].result.ok, false);

  const tamperedChain = await verifyArtifactChain([r1.bundle, tampered]);
  assert.equal(tamperedChain.ok, false);
  assert.equal(tamperedChain.brokenAtIndex, 1);
});

test("F7 Active PII / private-notes egress guard blocks before fetch and updates audit log", async () => {
  const secret = "CONFIDENTIAL-UNPUBLISHED-TRIAL-DATA-991";
  document.getElementById("private-notes").value = secret;
  App.page.clearEgressLog();

  let outboundFetchCount = 0;
  installFetch(async (...args) => {
    outboundFetchCount += 1;
    return createMockFetch()(...args);
  });

  const attempts = [
    `Study of ${secret}`,
    "Contact jane.researcher@mit.edu for 10.1038/nature14539",
    "Check paper sk-proj1234567890abcdef",
    "Check paper otk_live_secret123456",
  ];

  for (const query of attempts) {
    const readRes = await App.page.readAuditPaper(query);
    assert.equal(readRes.ok, false);
    assert.equal(readRes.blockedByPrivacyGuard, true);
    assert.equal(outboundFetchCount, 0);

    const writeRes = await App.page.addPaperByQuery(query);
    assert.equal(writeRes.ok, false);
    assert.equal(writeRes.blockedByPrivacyGuard, true);
    assert.equal(outboundFetchCount, 0);
    const errText = document.getElementById("workbench-error").textContent;
    assert.ok(errText.includes("Privacy Guard"));
    assert.equal(errText.includes(secret), false);
    assert.equal(errText.includes("jane.researcher@mit.edu"), false);
  }

  const logAfterBlocked = App.page.getEgressLog();
  assert.ok(logAfterBlocked.some((e) => e.status === "blocked"));
  assert.equal(JSON.stringify(logAfterBlocked).includes(secret), false);

  // Clean query succeeds and logs allowed egress
  const cleanRes = await App.page.addPaperByQuery("10.1038/nature14539");
  assert.equal(cleanRes.ok, true);
  assert.ok(outboundFetchCount > 0);
  assert.ok(App.page.getEgressLog().some((e) => e.status === "allowed"));

  document.getElementById("private-notes").value = "";
  installFetch(createMockFetch());
});

test("F9 URL params, Clean BibTeX & Markdown exports, VenueLedger deep links, safe oaUrl, SVG graph & badge sync", async () => {
  App.page.clearAuditList();
  installFetch(createMockFetch());

  // ?query= and ?doi=
  const qRes = await App.page.handleUrlSearch("http://127.0.0.1:8080/?query=10.1038/nature14539");
  assert.equal(qRes.ok, true);
  assert.equal(document.getElementById("doi-input").value, "10.1038/nature14539");

  const dRes = await App.page.handleUrlSearch("?doi=10.1016/S0140-6736(97)11096-0");
  assert.equal(dRes.ok, true);
  await App.page.addPaperByQuery("10.1016/j.socscimed.2019.112552");

  // Clean BibTeX excludes RETRACTED and CONTAMINATED_2ND_HOP
  const cleanBib = App.page.buildCleanBibtex();
  assert.ok(cleanBib.includes("10.1038/nature14539"));
  assert.equal(cleanBib.includes("10.1016/S0140-6736(97)11096-0"), false);
  assert.equal(cleanBib.includes("10.1016/j.socscimed.2019.112552"), false);

  // Markdown report includes VenueLedger ?issn= link and verdicts
  const md = App.page.buildMarkdownReport();
  assert.ok(md.includes("VERIFIED_CLEAN"));
  assert.ok(md.includes("CONTAMINATED_2ND_HOP"));
  assert.ok(md.includes("?issn=0028-0836"));

  // VenueLedger ?issn= deep link on rendered card + javascript: oaUrl blocked
  const auditList = document.getElementById("audit-list");
  const links = auditList.querySelectorAll("a");
  assert.ok(links.some((a) => String(a.href).includes("?issn=0028-0836")));

  const xssMock = createMockFetch({
    worksByDoi: {
      "10.1038/nature14539": {
        id: "https://openalex.org/W2919115771",
        doi: "https://doi.org/10.1038/nature14539",
        title: "Deep learning",
        publication_year: 2015,
        is_retracted: false,
        cited_by_count: 10,
        open_access: { is_oa: true, oa_status: "gold", oa_url: "javascript:alert(1)" },
        primary_location: { source: { display_name: "Nature", issn_l: "0028-0836" } },
        authorships: [],
        referenced_works: ["https://openalex.org/W1000000001"],
      },
    },
  });
  installFetch(xssMock);
  await App.page.addPaperByQuery("10.1038/nature14539");
  const renderedLinks = document.getElementById("audit-list").querySelectorAll("a");
  assert.equal(renderedLinks.some((a) => String(a.href).startsWith("javascript:")), false);
  installFetch(createMockFetch());

  // SVG provenance graph tooltips + click-to-inspect
  document.createElementNS = (_ns, tag) => new StubElement(tag);
  try {
    App.page.renderGraph();
    const container = document.getElementById("graph-container");
    const svg = container.querySelector("svg");
    assert.ok(svg, "SVG element missing from #graph-container");
    const titles = svg.querySelectorAll("title");
    assert.ok(titles.length >= 3);
    const nodes = svg.querySelectorAll("g");
    assert.ok(nodes.length >= 3);
    nodes[0].dispatch("click");
    const detail = document.getElementById("graph-node-detail");
    assert.equal(detail.hidden, false);
    assert.ok(detail.children.length >= 2);
  } finally {
    delete document.createElementNS;
  }

  // <citeguard-badge> sync & index.html check
  const pkgBadge = await readFile(new URL("../../packages/citeguard-badge/citeguard-badge.js", import.meta.url), "utf8");
  const deskBadge = await readFile(new URL("../citeguard-badge.js", import.meta.url), "utf8");
  assert.equal(deskBadge, pkgBadge);

  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(html.includes('<script type="module" src="citeguard-badge.js"></script>'));
  assert.ok(html.includes("<citeguard-badge"));
  assert.ok(html.includes("RECORDED REPLAY · NO LIVE LLM"));
});

test("F5 regression: paren-delimited nested braces, unclosed entry recovery, EOF truncation, and escaped braces", () => {
  // 1. (...) delimited entry containing unmatched ')' inside {...}
  const parenEntry = `@inproceedings(conf2024, title={Scaling Laws (Part 1) and ) Edge Case}, booktitle={Proc. (ICML)}, doi={10.1000/conf2024})`;
  const parsedParen = parseBibtex(parenEntry);
  assert.equal(parsedParen.length, 1);
  assert.equal(parsedParen[0].doi, "10.1000/conf2024");
  assert.equal(parsedParen[0].title, "Scaling Laws (Part 1) and ) Edge Case");

  // 2. Quoted field inside (...) delimited entry
  const parenQuoted = `@article(q1, title="Foo ) Bar", doi={10.1000/q1})`;
  const parsedQuoted = parseBibtex(parenQuoted);
  assert.equal(parsedQuoted.length, 1);
  assert.equal(parsedQuoted[0].doi, "10.1000/q1");
  assert.equal(parsedQuoted[0].title, "Foo ) Bar");

  // 3. Unclosed entry before valid next entry must not swallow the next entry
  const unclosedThenValid = `@article{unclosed_no_brace, title={Hello}, doi={10.1000/unclosed1}\n@article{valid_after, title={Valid After}, doi={10.1000/valid1}}`;
  const parsedTwo = parseBibtex(unclosedThenValid);
  assert.equal(parsedTwo.length, 2);
  assert.equal(parsedTwo[0].citekey, "unclosed_no_brace");
  assert.equal(parsedTwo[0].doi, "10.1000/unclosed1");
  assert.equal(parsedTwo[1].citekey, "valid_after");
  assert.equal(parsedTwo[1].doi, "10.1000/valid1");

  // 4. Unclosed inner field brace before next entry still recovers next entry
  const unclosedFieldThenValid = `@article{unclosed_field, title={Hello\n@article{valid_after, title={Valid After}, doi={10.1000/valid1}}`;
  const parsedFieldTwo = parseBibtex(unclosedFieldThenValid);
  assert.equal(parsedFieldTwo.length, 2);
  assert.equal(parsedFieldTwo[1].citekey, "valid_after");
  assert.equal(parsedFieldTwo[1].doi, "10.1000/valid1");

  // 5. Unclosed entry at EOF must not drop the final character
  const unclosedEof = `@article{unclosed_eof, title={Hello}, doi={10.1000/abc`;
  const parsedEof = parseBibtex(unclosedEof);
  assert.equal(parsedEof.length, 1);
  assert.equal(parsedEof[0].doi, "10.1000/abc");

  // 6. Escaped braces \{ and \} preserved while grouping braces stripped
  const escaped = `@article{esc1, title={Set \\{A, B\\} and {C}}, doi={10.1000/esc1}}`;
  const parsedEsc = parseBibtex(escaped);
  assert.equal(parsedEsc.length, 1);
  assert.equal(parsedEsc[0].title, "Set {A, B} and C");
});

test("F7 regression: punctuation-substituted private-notes excerpt blocked across all egress surfaces", async () => {
  const secretNote = "Confidential clinical finding: biomarker XR-99 predicts early relapse in cohort B";
  const punctVariant = "Confidential-clinical-finding,-biomarker-XR99";
  const query = `Paper about ${punctVariant}`;

  installFetch(createMockFetch());
  App.page.clearAuditList();
  await App.page.addPaperByQuery("10.1038/nature14539");

  document.getElementById("private-notes").value = secretNote;
  App.page.clearEgressLog();

  let fetchCalls = 0;
  installFetch(async (...args) => {
    fetchCalls += 1;
    return createMockFetch()(...args);
  });

  const origDefaultConsent = AssistantMount.defaultConsent;
  let consentCalled = false;
  AssistantMount.defaultConsent = async () => {
    consentCalled = true;
    return "allow";
  };

  try {
    const addRes = await App.page.addPaperByQuery(query);
    assert.equal(addRes.ok, false);
    assert.equal(addRes.blockedByPrivacyGuard, true);

    const readRes = await App.page.readAuditPaper(query);
    assert.equal(readRes.ok, false);
    assert.equal(readRes.blockedByPrivacyGuard, true);

    const bibText = `@article{p1, title={${query}}, doi={10.1038/nature14539}}`;
    const addBibRes = await App.page.addBibtexBatch(bibText);
    assert.equal(addBibRes.ok, false);
    assert.equal(addBibRes.blockedByPrivacyGuard, true);

    const readBibRes = await App.page.readAuditBibtex(bibText);
    assert.equal(readBibRes.ok, false);
    assert.equal(readBibRes.blockedByPrivacyGuard, true);

    const sealCheck = App.page.checkSealReceipt({
      manuscriptLabel: query,
      expectedVersion: App.page.getState().version,
    });
    assert.equal(sealCheck.ok, false);
    assert.match(sealCheck.reason, /Privacy Guard/);

    const labelEl = document.getElementById("manuscript-label");
    const prevLabel = labelEl.value;
    labelEl.value = `Draft ${punctVariant}`;
    const state = App.page.getState();
    assert.equal(state.manuscriptLabel, "[REDACTED BY PRIVACY GUARD]");
    labelEl.value = prevLabel;

    const consentDecision = await AssistantMount.consent({
      peerLabel: "VenueLedger",
      peerOrigin: "http://localhost:8081",
      requestText: query,
    });
    assert.equal(consentDecision, "decline");
    assert.equal(consentCalled, false);

    assert.equal(fetchCalls, 0);
    const serializedLog = JSON.stringify(App.page.getEgressLog());
    assert.equal(serializedLog.includes(punctVariant), false);
    assert.equal(serializedLog.includes("biomarker XR-99"), false);
  } finally {
    AssistantMount.defaultConsent = origDefaultConsent;
    document.getElementById("private-notes").value = "";
    installFetch(createMockFetch());
  }
});

test("F9 regression: sample_queries chip click, buildCleanBibtex round-trip, toggleBadgeTheme, and removePaper detail hide", async () => {
  // 1. sample_queries chip click with #ns-input provided via document.provide
  const manifest = JSON.parse(await readFile(new URL("../agent-manifest.json", import.meta.url), "utf8"));
  const chatInput = new StubElement("input");
  document.provide("#ns-input", [chatInput]);
  AssistantMount.renderSampleQueries(manifest);
  const bar = document.getElementById("assistant-sample-queries");
  assert.ok(bar.children.length > 0);
  bar.children[0].dispatch("click");
  assert.equal(chatInput.value, manifest.networks[0].sample_queries[0]);
  assert.equal(chatInput.focused, true);

  // 2. buildCleanBibtex sanitizes unbalanced braces and newlines so parseBibtex round-trips
  const unbalancedMock = createMockFetch({
    worksByDoi: {
      "10.1000/unbalanced": {
        id: "https://openalex.org/W900000001",
        doi: "https://doi.org/10.1000/unbalanced",
        title: "Incomplete Scan: {Balanced} & Unbalanced { Brace\nNextLine",
        publication_year: 2022,
        is_retracted: false,
        cited_by_count: 5,
        open_access: { is_oa: false, oa_status: "closed", oa_url: null },
        primary_location: { source: { display_name: "Test {Journal}\nVol 2", issn_l: "1234-5678" } },
        authorships: [{ author: { display_name: "Alice {Smith}" } }],
        referenced_works: [],
      },
      "10.1000/clean2": {
        id: "https://openalex.org/W900000002",
        doi: "https://doi.org/10.1000/clean2",
        title: "Second Clean Paper",
        publication_year: 2023,
        is_retracted: false,
        cited_by_count: 12,
        open_access: { is_oa: false, oa_status: "closed", oa_url: null },
        primary_location: { source: { display_name: "Clean Journal", issn_l: "8765-4321" } },
        authorships: [{ author: { display_name: "Bob Jones" } }],
        referenced_works: [],
      },
    },
  });
  installFetch(unbalancedMock);
  App.page.clearAuditList();
  await App.page.addPaperByQuery("10.1000/unbalanced");
  await App.page.addPaperByQuery("10.1000/clean2");

  const exportedBib = App.page.buildCleanBibtex();
  const roundTripped = parseBibtex(exportedBib);
  assert.equal(roundTripped.length, 2);
  assert.deepEqual(
    roundTripped.map((e) => e.doi).sort(),
    ["10.1000/clean2", "10.1000/unbalanced"],
  );

  // 3. toggleBadgeTheme preserves inner <code> child when present
  const snippet = document.getElementById("badge-snippet");
  const codeChild = new StubElement("code");
  snippet.replaceChildren(codeChild);
  const prevTheme = App.page.badgeTheme;
  App.page.toggleBadgeTheme();
  assert.equal(snippet.children[0], codeChild);
  assert.ok(codeChild.textContent.includes("<citeguard-badge"));
  if (App.page.badgeTheme !== prevTheme) {
    App.page.toggleBadgeTheme();
  }

  // 4. removePaper hides #graph-node-detail when inspected node is removed or list empties
  document.createElementNS = (_ns, tag) => new StubElement(tag);
  try {
    App.page.renderGraph();
    const nodes = document.getElementById("graph-container").querySelector("svg").querySelectorAll("g");
    nodes[0].dispatch("click");
    const detail = document.getElementById("graph-node-detail");
    assert.equal(detail.hidden, false);
    const firstDoi = App.page.papers[0].doi;
    App.page.removePaper(firstDoi);
    assert.equal(detail.hidden, true);
  } finally {
    delete document.createElementNS;
    installFetch(createMockFetch());
  }
});

test("F9 regression: sanitizeBibtexFieldValue and buildCleanBibtex round-trip trailing backslash + whitespace/CRLF", async () => {
  const cases = [
    ["Trailing backslash with space \\   ", "Trailing backslash with space"],
    ["Trailing backslash with CRLF \\\r\n", "Trailing backslash with CRLF"],
    ["Title \\  \\ ", "Title"],
    ["Set \\\\{A\\} and \\\\ ", "Set \\{A\\} and"],
    ["Exact trailing\\", "Exact trailing"],
  ];
  for (const [raw, expected] of cases) {
    const out = sanitizeBibtexFieldValue(raw);
    assert.equal(out, expected);
    assert.equal(out.endsWith("\\"), false);
  }

  const trailingBackslashMock = createMockFetch({
    worksByDoi: {
      "10.1000/bs1": {
        id: "https://openalex.org/W910000001",
        doi: "https://doi.org/10.1000/bs1",
        title: "Trailing backslash with space \\   ",
        publication_year: 2021,
        is_retracted: false,
        cited_by_count: 8,
        open_access: { is_oa: false, oa_status: "closed", oa_url: null },
        primary_location: { source: { display_name: "Journal \\  \\ ", issn_l: "1111-2222" } },
        authorships: [{ author: { display_name: "A. {Author} \\ " } }],
        referenced_works: [],
      },
      "10.1000/bs2": {
        id: "https://openalex.org/W910000002",
        doi: "https://doi.org/10.1000/bs2",
        title: "Trailing backslash with CRLF \\\r\n",
        publication_year: 2022,
        is_retracted: false,
        cited_by_count: 4,
        open_access: { is_oa: false, oa_status: "closed", oa_url: null },
        primary_location: { source: { display_name: "CRLF Journal \\\r\n", issn_l: "3333-4444" } },
        authorships: [{ author: { display_name: "B. Author \\  \\ " } }],
        referenced_works: [],
      },
      "10.1000/bs3": {
        id: "https://openalex.org/W910000003",
        doi: "https://doi.org/10.1000/bs3",
        title: "Title \\  \\ ",
        publication_year: 2023,
        is_retracted: false,
        cited_by_count: 2,
        open_access: { is_oa: false, oa_status: "closed", oa_url: null },
        primary_location: { source: { display_name: "Normal Journal", issn_l: "5555-6666" } },
        authorships: [{ author: { display_name: "C. Author" } }],
        referenced_works: [],
      },
    },
  });

  installFetch(trailingBackslashMock);
  App.page.clearAuditList();
  try {
    await App.page.addPaperByQuery("10.1000/bs1");
    await App.page.addPaperByQuery("10.1000/bs2");
    await App.page.addPaperByQuery("10.1000/bs3");

    const exported = App.page.buildCleanBibtex();
    const parsed = parseBibtex(exported);
    assert.equal(parsed.length, 3);
    assert.deepEqual(
      parsed.map((e) => e.doi),
      ["10.1000/bs3", "10.1000/bs2", "10.1000/bs1"],
    );
    const byDoi = Object.fromEntries(parsed.map((e) => [e.doi, e]));
    assert.equal(byDoi["10.1000/bs1"].title, "Trailing backslash with space");
    assert.equal(byDoi["10.1000/bs2"].title, "Trailing backslash with CRLF");
    assert.equal(byDoi["10.1000/bs3"].title, "Title");
  } finally {
    installFetch(createMockFetch());
  }
});

test("F9 regression: removePaper hides #graph-node-detail when upstream retracted_ref of removed paper was inspected", async () => {
  installFetch(createMockFetch());
  App.page.clearAuditList();
  await App.page.addPaperByQuery("10.1016/j.socscimed.2019.112552");
  await App.page.addPaperByQuery("10.1038/nature14539");

  document.createElementNS = (_ns, tag) => new StubElement(tag);
  try {
    App.page.renderGraph();
    const nodes = document.getElementById("graph-container").querySelector("svg").querySelectorAll("g");
    const upstreamNode = nodes.find((g) => String(g.getAttribute("aria-label")).startsWith("Inspect retracted reference"));
    assert.ok(upstreamNode, "Expected retracted reference upstream node");
    upstreamNode.dispatch("click");
    const detail = document.getElementById("graph-node-detail");
    assert.equal(detail.hidden, false);

    // Removing the contaminated paper hides the inspected upstream node detail even though 1 paper remains
    App.page.removePaper("10.1016/j.socscimed.2019.112552");
    assert.equal(App.page.papers.length, 1);
    assert.equal(detail.hidden, true);
  } finally {
    delete document.createElementNS;
  }
});

test("Hardening regression: concurrent seal serialization, clear-epoch anti-resurrection, export escaping, CJK similarity, null payload, and <64KB batch cap", async () => {
  // 1. Concurrent sealIntegrityReceipt serializes without forking prevSha256
  installFetch(createMockFetch());
  App.page.clearAuditList();
  App.page.receipts = [];
  await App.page.addPaperByQuery("10.1038/nature14539");
  const ver = App.page.getState().version;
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

  // 2. clearAuditList mid-flight prevents addPaperByQuery resurrection
  let releaseFetch;
  installFetch(async (url) => {
    if (String(url).includes("api.crossref.org")) {
      return { ok: true, status: 200, json: async () => ({ message: {} }) };
    }
    return new Promise((resolve) => {
      releaseFetch = () => resolve({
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
      });
    });
  });
  const pendingAdd = App.page.addPaperByQuery("10.1038/nature14539");
  await new Promise((r) => setTimeout(r, 5));
  App.page.clearAuditList();
  releaseFetch();
  const addRes = await pendingAdd;
  assert.equal(addRes.ok, false);
  assert.equal(App.page.papers.length, 0);

  // 3. Hostile year/title export sanitization + # BibTeX concat + CJK similarity + null JSON guard
  const hostileMock = createMockFetch({
    worksByDoi: {
      "10.1000/hostile-export": {
        id: "https://openalex.org/W9900001",
        doi: "https://doi.org/10.1000/hostile-export",
        title: "Hostile Title\n# Injected Heading\n[Click](javascript:alert(1))",
        publication_year: "2024},\n@article{injected,doi={10.1/evil}",
        is_retracted: false,
        cited_by_count: 1,
        open_access: { is_oa: false, oa_status: "closed", oa_url: "javascript:alert(1)" },
        primary_location: { source: { display_name: "Test", issn_l: "1234-5678" } },
        authorships: [{ author: { display_name: "Mallory" } }],
        referenced_works: [],
      },
    },
  });
  installFetch(hostileMock);
  await App.page.addPaperByQuery("10.1000/hostile-export");
  const cleanBib = App.page.buildCleanBibtex();
  const reparsed = parseBibtex(cleanBib);
  assert.equal(reparsed.length, 1);
  assert.equal(reparsed[0].doi, "10.1000/hostile-export");
  const md = App.page.buildMarkdownReport();
  assert.equal(md.includes("\n# Injected Heading"), false);
  assert.equal(md.includes("[Click](javascript:alert(1))"), false);

  assert.equal(parseBibtex('@article{k1, title={Foo}, doi={10.1000/} # {abc}}')[0].doi, "10.1000/abc");
  assert.equal(openalex.computeTitleSimilarity("人工知能による医療診断", "人工知能による医療診断"), 1);

  const nullBodyRes = await auditPaperLive("10.1000/null-json", {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => null }),
    maxRetries: 0,
  });
  assert.equal(nullBodyRes.ok, false);

  // 4. audit_bibtex_batch stays < 64 KB even for 8 papers x 45 long retracted references
  const hugeRefs = Array.from({ length: 45 }, (_, i) => `https://openalex.org/W6600${String(i).padStart(3, "0")}`);
  const hugeBib = Array.from({ length: 8 }, (_, i) => `@article{h${i}, title={Huge ${i}}, doi={10.1000/huge-${i}}}`).join("\n");
  installFetch(async (url) => {
    const s = String(url);
    if (s.includes("api.crossref.org")) return { ok: true, status: 200, json: async () => ({ message: {} }) };
    if (s.includes("is_retracted:true") || s.includes("is_retracted%3Atrue")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: hugeRefs.map((id, idx) => ({
            id,
            doi: `https://doi.org/10.9999/retracted-long-ref-${idx}-${"x".repeat(60)}`,
            title: `Long Retracted Reference Title ${idx} ${"A".repeat(160)}`,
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
          doi: `https://doi.org/${m[0]}`,
          title: `Huge Paper ${m[0]}`,
          publication_year: 2024,
          is_retracted: false,
          cited_by_count: 10,
          open_access: { is_oa: false, oa_status: "closed", oa_url: null },
          primary_location: { source: { display_name: "Journal", issn_l: "1234-5678" } },
          authorships: [],
          referenced_works: hugeRefs,
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
  const { registry, scope } = await buildRegistry();
  const batchRef = registry.catalog(scope).find((c) => c.name === "audit_bibtex_batch").ref;
  const execRes = await registry.execute(
    registry.prepare({ kind: "action", action: batchRef, arguments: { bibtex: hugeBib } }),
    async () => true,
    "huge-batch",
  );
  assert.equal(execRes[0].status, "succeeded");
  assert.ok(JSON.stringify(execRes[0].result).length <= 65536);

  // 5. Missing crypto.subtle fails gracefully with #seal-error
  const cryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true });
  try {
    installFetch(createMockFetch());
    App.page.clearAuditList();
    await App.page.addPaperByQuery("10.1038/nature14539");
    const noSubtleRes = await App.page.sealIntegrityReceipt({
      manuscriptLabel: "No Crypto Test",
      expectedVersion: App.page.getState().version,
    });
    assert.equal(noSubtleRes.ok, false);
    assert.match(document.getElementById("seal-error").textContent, /Web Crypto/i);
  } finally {
    if (cryptoDesc) Object.defineProperty(globalThis, "crypto", cryptoDesc);
    installFetch(createMockFetch());
  }
});

test("Hardening regression (B-NEW-1/B-NEW-2): multi-pass decode overlap, case-insensitive keys, and full 64KB metadata compaction", async () => {
  const { scanTextWithPunctuationOverlap } = await import("../js/desk-app.js");
  const { compactAuditPaperForAction } = openalex;
  const notes = "Confidential clinical finding: biomarker XR-99 predicts early relapse";

  // B-NEW-1: double/triple URL-encoded note overlap & uppercase keys caught, DOIs/words remain safe
  assert.equal(
    scanTextWithPunctuationOverlap("Check%2520Confidential%2520clinical%2520finding%2520biomarker%2520XR-99", notes).safe,
    false,
  );
  assert.equal(scanTextWithPunctuationOverlap("Check SK-proj1234567890abcdef", notes).safe, false);
  assert.equal(scanTextWithPunctuationOverlap("10.1000/desk-123456", notes).safe, true);
  assert.equal(scanTextWithPunctuationOverlap("task-123456", notes).safe, true);

  // B-NEW-2: 8 papers with 4KB venue, 6x1KB authors, 2KB openAccess.url, 1.5KB doi, and 45 retracted refs
  const hugeRefs = Array.from({ length: 45 }, (_, i) => `https://openalex.org/W8800${String(i).padStart(3, "0")}`);
  const hugeBib = Array.from({ length: 8 }, (_, i) => `@article{m${i}, title={Meta ${i}}, doi={10.1000/meta-${i}}}`).join("\n");
  installFetch(async (url) => {
    const s = String(url);
    if (s.includes("api.crossref.org")) return { ok: true, status: 200, json: async () => ({ message: {} }) };
    if (s.includes("is_retracted:true") || s.includes("is_retracted%3Atrue")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: hugeRefs.map((id, idx) => ({
            id,
            doi: `https://doi.org/10.9999/retracted-meta-ref-${idx}-${"r".repeat(120)}`,
            title: `Long Retracted Meta Ref ${idx} ${"M".repeat(250)}`,
            publication_year: 2020,
            cited_by_count: 50,
          })),
        }),
      };
    }
    const m = decodeURIComponent(s).match(/10\.1000\/meta-\d+/);
    if (m) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: `https://openalex.org/W99${m[0].slice(-1)}`,
          doi: `https://doi.org/${m[0]}-${"d".repeat(1480)}`,
          title: `Huge Metadata Paper ${m[0]} ${"T".repeat(1000)}`,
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
  });

  try {
    const { registry, scope } = await buildRegistry();
    const batchRef = registry.catalog(scope).find((c) => c.name === "audit_bibtex_batch").ref;
    const execRes = await registry.execute(
      registry.prepare({ kind: "action", action: batchRef, arguments: { bibtex: hugeBib } }),
      async () => true,
      "huge-metadata-batch",
    );
    assert.equal(execRes[0].status, "succeeded");
    assert.equal(execRes[0].result.ok, true);
    assert.equal(execRes[0].result.results.length, 8);
    assert.equal(execRes[0].result.results[0].paper.totalRetractedReferences, 45);
    assert.ok(JSON.stringify(execRes[0].result).length <= 65536);

    const singleCompacted = compactAuditPaperForAction(
      await auditPaperLive("10.1000/meta-0", { fetchImpl: globalThis.fetch }),
      2000,
    );
    assert.ok(JSON.stringify(singleCompacted).length <= 2000);
  } finally {
    installFetch(createMockFetch());
  }
});
