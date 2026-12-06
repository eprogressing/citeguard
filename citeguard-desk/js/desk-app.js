// CiteGuard Desk page controller.
// Exports App.page so page buttons, forms, and agent site actions share one deterministic state.
import {
  SAMPLE_BIBTEX,
  SAMPLE_CASES,
  auditBibtexBatchLive,
  auditPaperLive,
  compactAuditPaperForAction,
  compactBibtexBatchForAction,
  normalizeDoi,
} from "./openalex-client.js";
import {
  generateAttestationKeyPair,
  scanTextForSensitivePatterns,
  signArtifact,
  verifyArtifact,
  verifyArtifactChain,
} from "./verifier.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_EGRESS_LOG = 50;
const MIN_PUNCT_OVERLAP = 18;

function normalizePunctuationOverlap(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function safeDecodePercentDesk(str) {
  const safeInput = str.replace(/%(?![0-9A-Fa-f]{2})/g, "%25");
  try {
    return decodeURIComponent(safeInput);
  } catch {
    return str.replace(/%[0-9A-Fa-f]{2}/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function collectDeskOverlapVariants(rawText) {
  const variants = [rawText];
  const seen = new Set(variants);
  const addPasses = (startStr) => {
    let cur = startStr;
    for (let pass = 0; pass < 3; pass++) {
      if (!cur.includes("%")) break;
      const next = safeDecodePercentDesk(cur);
      if (next === cur) break;
      if (!seen.has(next)) {
        seen.add(next);
        variants.push(next);
      }
      cur = next;
    }
  };
  addPasses(rawText);
  if (rawText.includes("+")) {
    const plusReplaced = rawText.replace(/\+/g, " ");
    if (!seen.has(plusReplaced)) {
      seen.add(plusReplaced);
      variants.push(plusReplaced);
    }
    addPasses(plusReplaced);
  }
  return variants;
}

export function scanTextWithPunctuationOverlap(text, privateNotesText = "") {
  const rawText = String(text ?? "");
  const rawNotes = String(privateNotesText ?? "");
  const base = scanTextForSensitivePatterns(rawText, rawNotes);
  const findings = [...base.findings];

  if (!findings.some((f) => f.type === "private_note_overlap")) {
    const normNotes = normalizePunctuationOverlap(rawNotes);
    if (normNotes.length >= MIN_PUNCT_OVERLAP) {
      const variants = collectDeskOverlapVariants(rawText);
      outer: for (const variant of variants) {
        const normText = normalizePunctuationOverlap(variant);
        if (normText.length < MIN_PUNCT_OVERLAP) continue;
        for (let i = 0; i <= normNotes.length - MIN_PUNCT_OVERLAP; i++) {
          const seed = normNotes.slice(i, i + MIN_PUNCT_OVERLAP);
          if (normText.includes(seed)) {
            findings.push({
              type: "private_note_overlap",
              matchPreview: "[redacted-private-note-overlap]",
            });
            break outer;
          }
        }
      }
    }
  }

  return {
    safe: findings.length === 0,
    findings,
  };
}

export function sanitizeMarkdownInline(raw) {
  return String(raw ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/[\\`*[\]()#<>!|]/g, (ch) => `\\${ch}`)
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeBibtexFieldValue(raw) {
  return String(raw ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/\\+([{}])/g, "$1")
    .replace(/([{}])/g, "\\$1")
    .replace(/\s+/g, " ")
    .replace(/[\\\s]+$/, "")
    .trim();
}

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

class CiteGuardPage {
  constructor() {
    this.papers = [];
    this.receipts = [];
    this.egressLog = [];
    this._egressSeq = 0;
    this.version = 0;
    this._clearEpoch = 0;
    this._sealQueue = Promise.resolve();
    this._doiLookupInflight = 0;
    this._bibtexLookupInflight = 0;
    this.attestationKeyPair = undefined;
    this._keyPairPromise = null;
    this.badgeTheme = "light";
    this._selectedGraphDoi = null;
    this.fetchImpl = (...args) => globalThis.fetch(...args);

    const signToggle = document.getElementById("sign-ecdsa-toggle");
    if (signToggle && signToggle.checked === undefined) {
      signToggle.checked = true;
      signToggle.defaultChecked = true;
    }

    this.bindEvents();
    this.render();

    if (typeof window !== "undefined" && typeof location !== "undefined" && location.search) {
      void this.handleUrlSearch(location.search);
    }
  }

  /**
   * Allow deterministic tests to inject a custom fetch function.
   */
  setFetch(fn) {
    this.fetchImpl = fn;
  }

  getVenueLedgerBaseUrl() {
    const link = document.getElementById("venueledger-link");
    const raw = link?.getAttribute?.("href") || link?.href || "http://localhost:8081/";
    return safeHttpUrl(raw) || "http://localhost:8081/";
  }

  buildVenueLedgerUrl(issn) {
    const base = this.getVenueLedgerBaseUrl();
    const u = new URL(base);
    u.searchParams.set("issn", String(issn || "").trim());
    return u.href;
  }

  readPrivateNotes() {
    const el = document.getElementById("private-notes");
    return typeof el?.value === "string" ? el.value : "";
  }

  isEcdsaEnabled() {
    const toggle = document.getElementById("sign-ecdsa-toggle");
    return toggle ? toggle.checked !== false : true;
  }

  async getAttestationKeyPair() {
    if (!this.isEcdsaEnabled()) return null;
    if (this.attestationKeyPair !== undefined) return this.attestationKeyPair;
    if (!this._keyPairPromise) {
      this._keyPairPromise = generateAttestationKeyPair()
        .then((kp) => {
          this.attestationKeyPair = kp;
          return kp;
        })
        .catch(() => {
          this.attestationKeyPair = null;
          return null;
        });
    }
    return this._keyPairPromise;
  }

  setButtonBusy(btnId, busy, busyLabel, idleLabel) {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    btn.disabled = Boolean(busy);
    if (busy) {
      btn.setAttribute("aria-busy", "true");
      if (busyLabel) btn.textContent = busyLabel;
    } else {
      btn.removeAttribute("aria-busy");
      if (idleLabel) btn.textContent = idleLabel;
    }
  }

  showEgressBanner(title, detail) {
    const banner = document.getElementById("egress-guard-banner");
    const titleEl = document.getElementById("egress-guard-title");
    const detailEl = document.getElementById("egress-guard-detail");
    if (titleEl && title) titleEl.textContent = title;
    if (detailEl) detailEl.textContent = detail || "";
    if (banner) banner.hidden = false;
  }

  hideEgressBanner() {
    const banner = document.getElementById("egress-guard-banner");
    if (banner) banner.hidden = true;
  }

  /**
   * Actively scan outbound text against emails, API keys, and local private notes.
   * Read-only actions pass { mutateDom: false, recordLog: false } so neither DOM nor getState() mutates.
   */
  checkOutboundEgress(text, {
    destination = "External Registry",
    action = "Outbound query",
    scope = "cross-origin",
    mutateDom = true,
    recordLog = true,
  } = {}) {
    const scan = scanTextWithPunctuationOverlap(String(text ?? ""), this.readPrivateNotes());
    if (scan.safe) {
      return { ok: true, findings: [] };
    }
    const summaryTypes = Array.from(new Set(scan.findings.map((f) => f.type))).join(", ");
    const previews = scan.findings.map((f) => `${f.type}: ${f.matchPreview}`).join("; ");
    const reason = `Privacy Guard blocked outbound ${action} to ${destination} (detected ${summaryTypes}). Remove emails, API keys, or text overlapping local private notes.`;

    if (recordLog) {
      this.recordEgressEvent(
        {
          scope,
          destination,
          action,
          status: "blocked",
          dataShared: "None — blocked prior to network dispatch",
          localOnlyKept: "Private notes & detected sensitive tokens withheld locally",
          findings: scan.findings,
          detail: previews,
        },
        { mutateDom },
      );
    }
    if (mutateDom) {
      this.showEgressBanner(`Egress Privacy Guard blocked ${action}`, `${reason} [${previews}]`);
    }
    return {
      ok: false,
      blockedByPrivacyGuard: true,
      findings: scan.findings,
      reason,
    };
  }

  recordEgressEvent(entry, { mutateDom = true } = {}) {
    const item = {
      id: `eg-${++this._egressSeq}`,
      timestamp: new Date().toISOString(),
      scope: entry.scope || "local-only",
      destination: entry.destination || "Browser Tab",
      action: entry.action || "Event",
      status: entry.status || "local",
      dataShared: entry.dataShared || "",
      localOnlyKept: entry.localOnlyKept || "Private notes kept local-only",
      findings: Array.isArray(entry.findings) ? entry.findings : undefined,
      detail: entry.detail || "",
    };
    this.egressLog.unshift(item);
    if (this.egressLog.length > MAX_EGRESS_LOG) {
      this.egressLog.length = MAX_EGRESS_LOG;
    }
    if (mutateDom) {
      this.renderEgressLog();
    }
    return item;
  }

  getEgressLog() {
    return this.egressLog.map((e) => ({ ...e }));
  }

  clearEgressLog() {
    this.egressLog = [];
    this.hideEgressBanner();
    this.renderEgressLog();
  }

  bindEvents() {
    const doiForm = document.getElementById("doi-form");
    if (doiForm) {
      doiForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const input = document.getElementById("doi-input");
        const query = input ? input.value : "";
        const res = await this.addPaperByQuery(query);
        if (res.ok && input) {
          input.value = "";
        }
      });
    }

    const bibForm = document.getElementById("bibtex-form");
    if (bibForm) {
      bibForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const area = document.getElementById("bibtex-input");
        await this.addBibtexBatch(area ? area.value : "");
      });
    }

    const clearBtn = document.getElementById("clear-audit-btn");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        this.clearAuditList();
      });
    }

    const sealForm = document.getElementById("seal-form");
    if (sealForm) {
      sealForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const labelEl = document.getElementById("manuscript-label");
        const label = labelEl ? labelEl.value : "Draft Bibliography Audit";
        await this.sealIntegrityReceipt({
          manuscriptLabel: label,
          expectedVersion: this.version,
        });
      });
    }

    const bindSample = (btnId, doi) => {
      const btn = document.getElementById(btnId);
      if (btn) {
        btn.addEventListener("click", async () => {
          const input = document.getElementById("doi-input");
          if (input) input.value = doi;
          await this.addPaperByQuery(doi);
        });
      }
    };
    bindSample("sample-retracted", SAMPLE_CASES[0].doi);
    bindSample("sample-2ndhop", SAMPLE_CASES[1].doi);
    bindSample("sample-clean", SAMPLE_CASES[2].doi);

    const sampleBibBtn = document.getElementById("sample-bibtex");
    if (sampleBibBtn) {
      sampleBibBtn.addEventListener("click", async () => {
        const drawer = document.getElementById("bibtex-drawer");
        if (drawer) drawer.open = true;
        const area = document.getElementById("bibtex-input");
        if (area) area.value = SAMPLE_BIBTEX;
        await this.addBibtexBatch(SAMPLE_BIBTEX);
      });
    }

    const exportBibBtn = document.getElementById("export-clean-bibtex-btn");
    if (exportBibBtn) {
      exportBibBtn.addEventListener("click", () => {
        this.exportCleanBibtex();
      });
    }

    const exportMdBtn = document.getElementById("export-markdown-btn");
    if (exportMdBtn) {
      exportMdBtn.addEventListener("click", () => {
        this.exportMarkdownReport();
      });
    }

    const exportChainBtn = document.getElementById("export-receipt-chain-btn");
    if (exportChainBtn) {
      exportChainBtn.addEventListener("click", () => {
        this.exportReceiptChain();
      });
    }

    const verifyBtn = document.getElementById("verify-receipt-btn");
    if (verifyBtn) {
      verifyBtn.addEventListener("click", async () => {
        const input = document.getElementById("verify-receipt-input");
        const raw = input ? input.value : "";
        const res = await this.verifyIntegrityReceipt(raw);
        this.renderVerifyResult(res);
      });
    }

    const tamperBtn = document.getElementById("tamper-test-btn");
    if (tamperBtn) {
      tamperBtn.addEventListener("click", async () => {
        await this.runTamperSimulation();
      });
    }

    const testGuardBtn = document.getElementById("test-egress-guard-btn");
    if (testGuardBtn) {
      testGuardBtn.addEventListener("click", () => {
        const notes = this.readPrivateNotes().trim();
        const probe = notes.length >= 18
          ? `Check paper mentioning ${notes.slice(0, 24)}`
          : "Lookup reviewer@example.org with token sk-demo1234567890";
        this.checkOutboundEgress(probe, {
          destination: "OpenAlex + Crossref (Simulated Guard Probe)",
          action: "Egress Guard Test",
          scope: "local-only",
          mutateDom: true,
          recordLog: true,
        });
      });
    }

    const clearEgressBtn = document.getElementById("clear-egress-btn");
    if (clearEgressBtn) {
      clearEgressBtn.addEventListener("click", () => {
        this.clearEgressLog();
      });
    }

    const privateNotesEl = document.getElementById("private-notes");
    if (privateNotesEl) {
      privateNotesEl.addEventListener("change", () => {
        const val = this.readPrivateNotes().trim();
        if (val) {
          this.recordEgressEvent({
            scope: "local-only",
            destination: "Browser Vault (Tab Memory)",
            action: "Private notes updated",
            status: "local",
            dataShared: "None — kept strictly inside this browser tab",
            localOnlyKept: `${val.length} chars guarded by egress overlap filter`,
          });
        }
      });
    }

    const themeToggle = document.getElementById("badge-theme-toggle");
    if (themeToggle) {
      themeToggle.addEventListener("click", () => {
        this.toggleBadgeTheme();
      });
    }
  }

  toggleBadgeTheme() {
    this.badgeTheme = this.badgeTheme === "light" ? "dark" : "light";
    for (const id of [
      "badge-demo-retracted",
      "badge-demo-2ndhop",
      "badge-demo-clean",
      "badge-demo-detailed",
    ]) {
      const el = document.getElementById(id);
      if (el) el.setAttribute("theme", this.badgeTheme);
    }
    const btn = document.getElementById("badge-theme-toggle");
    if (btn) {
      btn.textContent = this.badgeTheme === "dark" ? "Toggle Light Theme" : "Toggle Dark Theme";
    }
    const snippet = document.getElementById("badge-snippet");
    if (snippet) {
      const themeAttr = this.badgeTheme === "dark" ? ' theme="dark"' : "";
      const target = snippet.querySelector?.("code") || snippet;
      target.textContent =
        `<script type="module" src="https://citeguard-desk.netlify.app/citeguard-badge.js"></script>\n` +
        `<citeguard-badge doi="10.1016/S0140-6736(97)11096-0" mode="detailed"${themeAttr} mailto="citeguard@worldwideagenticweb.org"></citeguard-badge>`;
    }
  }

  /**
   * Handle ?query= or ?doi= URL query parameters on load or in tests.
   */
  async handleUrlSearch(searchOrUrl) {
    const raw = typeof searchOrUrl === "string" ? searchOrUrl.trim() : "";
    if (!raw) return null;
    let queryString = raw;
    if (/^https?:\/\//i.test(raw)) {
      try {
        queryString = new URL(raw).search;
      } catch {
        return null;
      }
    }
    const params = new URLSearchParams(queryString.startsWith("?") ? queryString.slice(1) : queryString);
    const target = (params.get("query") || params.get("doi") || "").trim();
    if (!target) return null;
    const input = document.getElementById("doi-input");
    if (input) input.value = target;
    return this.addPaperByQuery(target);
  }

  async handleUrlParams(searchOrUrl) {
    return this.handleUrlSearch(searchOrUrl);
  }

  /**
   * Return plain JSON snapshot of public workbench state (never leaks private reviewer notes).
   */
  getState() {
    const venueLink = document.getElementById("venueledger-link");
    const policyNote = document.getElementById("desk-policy-note");
    const labelEl = document.getElementById("manuscript-label");
    const now = new Date();
    const todayIso = now.toISOString().slice(0, 10);
    const todayReadable = now.toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });

    const privateNotes = this.readPrivateNotes();
    const rawLabel = (labelEl && typeof labelEl.value === "string" && labelEl.value.trim())
      ? labelEl.value.trim()
      : "Draft Bibliography Audit";
    const labelScan = scanTextWithPunctuationOverlap(rawLabel, privateNotes);
    const safeLabel = labelScan.safe ? rawLabel : "[REDACTED BY PRIVACY GUARD]";

    const summary = this.computeSummary();
    const egressSummary = {
      total: this.egressLog.length,
      crossOrigin: this.egressLog.filter((e) => e.scope === "cross-origin" && e.status === "allowed").length,
      localOnly: this.egressLog.filter((e) => e.scope === "local-only" || e.status === "local").length,
      blocked: this.egressLog.filter((e) => e.status === "blocked").length,
    };

    return {
      today: todayIso,
      todayReadable,
      version: this.version,
      manuscriptLabel: safeLabel,
      privateNotesPresent: Boolean(privateNotes.trim()),
      privateNotesBoundary: "kept strictly browser-local; omitted from agent and peer state",
      summary,
      auditedPapers: this.papers.map((p) => ({
        doi: p.doi,
        title: p.title,
        year: p.year,
        venue: p.venue,
        issn: p.issn,
        verdict: p.verdict,
        severity: p.severity,
        score: p.score,
        isRetracted: p.isRetracted,
        crossrefChecked: Boolean(p.crossrefChecked),
        crossrefError: p.crossrefError || null,
        matchedBy: p.matchedBy || "doi",
        titleMatchSimilarity: p.titleMatchSimilarity ?? 1,
        titleMatchWarning: p.titleMatchWarning || null,
        referencesScanned: p.referencesScanned,
        referencesTotal: p.referencesTotal,
        referencesScanComplete: p.referencesScanComplete !== false,
        referencesScanError: p.referencesScanError || null,
        referencesTruncated: Boolean(p.referencesTruncated),
        retractedReferences: p.retractedReferences.map((r) => ({
          doi: r.doi,
          title: r.title,
          year: r.year,
        })),
        openAccess: { ...p.openAccess },
        reasons: [...p.reasons],
      })),
      sealedReceipts: this.receipts.map((r) => ({
        receiptId: r.receiptId,
        manuscriptLabel: r.manuscriptLabel,
        sha256: r.sha256,
        prevSha256: r.prevSha256 ?? null,
        algorithm: r.algorithm,
        signed: Boolean(r.signature),
        paperCount: r.paperCount,
        retractedCount: r.retractedCount,
        contaminatedCount: r.contaminatedCount,
        cleanCount: r.cleanCount,
        sealedAt: r.sealedAt,
      })),
      egressSummary,
      recentEgress: this.egressLog.slice(0, 10).map((e) => ({
        id: e.id,
        timestamp: e.timestamp,
        scope: e.scope,
        destination: e.destination,
        action: e.action,
        status: e.status,
      })),
      sampleCases: SAMPLE_CASES.map((c) => ({ ...c })),
      pageFacts: {
        policy: policyNote?.textContent?.trim() || "CiteGuard Desk verifies scholarly DOIs and BibTeX references via OpenAlex and Crossref.",
        partnerLinks: {
          venueledger: venueLink?.href || "http://localhost:8081/",
        },
        dataSources: ["https://api.openalex.org", "https://api.crossref.org"],
      },
    };
  }

  computeSummary() {
    return {
      total: this.papers.length,
      retracted: this.papers.filter((p) => p.verdict === "RETRACTED").length,
      contaminated: this.papers.filter((p) => p.verdict === "CONTAMINATED_2ND_HOP").length,
      caution: this.papers.filter((p) =>
        p.verdict === "CAUTION_UNVERIFIED_REFS" ||
        p.verdict === "REFERENCE_SCAN_INCOMPLETE" ||
        p.verdict === "PARTIAL_SCAN",
      ).length,
      incomplete: this.papers.filter((p) =>
        p.verdict === "REFERENCE_SCAN_INCOMPLETE" ||
        p.verdict === "PARTIAL_SCAN",
      ).length,
      clean: this.papers.filter((p) => p.verdict === "VERIFIED_CLEAN").length,
    };
  }

  /**
   * Read-only audit of a single DOI or title (does not modify the workbench list, DOM, or getState).
   */
  async readAuditPaper(query) {
    const cleanQuery = typeof query === "string" ? query.trim() : "";
    const guard = this.checkOutboundEgress(cleanQuery, {
      destination: "OpenAlex + Crossref",
      action: "DOI/title lookup",
      scope: "cross-origin",
      mutateDom: false,
      recordLog: false,
    });
    if (!guard.ok) {
      return { ok: false, blockedByPrivacyGuard: true, findings: guard.findings, reason: guard.reason, field: "query" };
    }
    return auditPaperLive(cleanQuery, { fetchImpl: this.fetchImpl });
  }

  /**
   * Read-only batch audit of BibTeX text (does not modify the workbench list, DOM, or getState).
   */
  async readAuditBibtex(bibtexText) {
    const guard = this.checkOutboundEgress(bibtexText, {
      destination: "OpenAlex + Crossref",
      action: "BibTeX batch scan",
      scope: "cross-origin",
      mutateDom: false,
      recordLog: false,
    });
    if (!guard.ok) {
      return { ok: false, blockedByPrivacyGuard: true, findings: guard.findings, reason: guard.reason, field: "bibtex" };
    }
    return auditBibtexBatchLive(bibtexText, { fetchImpl: this.fetchImpl });
  }

  /**
   * Write operation: audit a DOI or title and add/update it in the workbench list.
   */
  async addPaperByQuery(query) {
    this.setError("workbench-error", "");
    const cleanQuery = typeof query === "string" ? query.trim() : "";
    if (!cleanQuery) {
      const reason = "Enter a DOI (such as 10.1038/nature14539) or a paper title.";
      this.setError("workbench-error", reason);
      return { ok: false, reason, field: "query" };
    }

    const guard = this.checkOutboundEgress(cleanQuery, {
      destination: "OpenAlex + Crossref",
      action: "DOI/title lookup",
      scope: "cross-origin",
      mutateDom: true,
      recordLog: true,
    });
    if (!guard.ok) {
      this.setError("workbench-error", guard.reason);
      this.setStatus("Outbound query blocked by Egress Privacy Guard.");
      return { ok: false, blockedByPrivacyGuard: true, findings: guard.findings, reason: guard.reason, field: "query" };
    }

    const clearEpochAtStart = this._clearEpoch;
    this.hideEgressBanner();
    this.setStatus(`Querying OpenAlex & Crossref for "${cleanQuery}"…`);
    this._doiLookupInflight += 1;
    this.setButtonBusy("audit-doi-btn", true, "Auditing…", "Audit & Add");
    let audited;
    try {
      audited = await auditPaperLive(cleanQuery, { fetchImpl: this.fetchImpl });
    } finally {
      this._doiLookupInflight = Math.max(0, this._doiLookupInflight - 1);
      this.setButtonBusy("audit-doi-btn", this._doiLookupInflight > 0, "Auditing…", "Audit & Add");
    }

    if (this._clearEpoch !== clearEpochAtStart) {
      return { ok: false, reason: "Audit list was cleared while lookup was in flight.", field: "query" };
    }

    this.recordEgressEvent({
      scope: "cross-origin",
      destination: "OpenAlex + Crossref",
      action: "DOI/title lookup",
      status: "allowed",
      dataShared: `Query only (${cleanQuery.slice(0, 60)})`,
      localOnlyKept: "Private notes and manuscript label withheld",
    });

    if (!audited.ok) {
      this.setError("workbench-error", audited.reason);
      this.setStatus("Audit did not add a paper.");
      return { ok: false, reason: audited.reason, field: "query" };
    }

    const paper = audited.paper;
    const idx = this.papers.findIndex((p) => p.doi.toLowerCase() === paper.doi.toLowerCase());
    if (idx >= 0) {
      this.papers[idx] = paper;
    } else {
      this.papers.unshift(paper);
    }
    this.version += 1;
    this.setStatus(`Audited "${paper.title}" → ${paper.verdict}.`);
    this.render();
    return {
      ok: true,
      version: this.version,
      paper,
      summary: this.computeSummary(),
    };
  }

  /**
   * Write operation: audit a BibTeX string and merge all resolved papers into the workbench list.
   */
  async addBibtexBatch(bibtexText) {
    this.setError("workbench-error", "");
    if (typeof bibtexText !== "string" || !bibtexText.trim()) {
      const reason = "Paste at least one BibTeX entry containing a DOI or title.";
      this.setError("workbench-error", reason);
      return { ok: false, reason, field: "bibtex" };
    }

    const guard = this.checkOutboundEgress(bibtexText, {
      destination: "OpenAlex + Crossref",
      action: "BibTeX batch scan",
      scope: "cross-origin",
      mutateDom: true,
      recordLog: true,
    });
    if (!guard.ok) {
      this.setError("workbench-error", guard.reason);
      this.setStatus("BibTeX scan blocked by Egress Privacy Guard.");
      return { ok: false, blockedByPrivacyGuard: true, findings: guard.findings, reason: guard.reason, field: "bibtex" };
    }

    const clearEpochAtStart = this._clearEpoch;
    this.hideEgressBanner();
    this.setStatus("Scanning BibTeX references against OpenAlex & Crossref…");
    this._bibtexLookupInflight += 1;
    this.setButtonBusy("audit-bibtex-btn", true, "Scanning…", "Scan BibTeX Batch");
    let batch;
    try {
      batch = await auditBibtexBatchLive(bibtexText, { fetchImpl: this.fetchImpl });
    } finally {
      this._bibtexLookupInflight = Math.max(0, this._bibtexLookupInflight - 1);
      this.setButtonBusy("audit-bibtex-btn", this._bibtexLookupInflight > 0, "Scanning…", "Scan BibTeX Batch");
    }

    if (this._clearEpoch !== clearEpochAtStart) {
      return { ok: false, reason: "Audit list was cleared while BibTeX scan was in flight.", field: "bibtex" };
    }

    this.recordEgressEvent({
      scope: "cross-origin",
      destination: "OpenAlex + Crossref",
      action: "BibTeX batch scan",
      status: "allowed",
      dataShared: "Extracted BibTeX DOIs and titles only",
      localOnlyKept: "Private notes and manuscript label withheld",
    });

    if (!batch.ok) {
      this.setError("workbench-error", batch.reason);
      this.setStatus("BibTeX scan failed.");
      return { ok: false, reason: batch.reason, field: "bibtex" };
    }

    let added = 0;
    for (const item of batch.results) {
      if (!item.ok) continue;
      const idx = this.papers.findIndex((p) => p.doi.toLowerCase() === item.paper.doi.toLowerCase());
      if (idx >= 0) {
        this.papers[idx] = item.paper;
      } else {
        this.papers.push(item.paper);
      }
      added += 1;
    }
    if (added > 0) {
      this.version += 1;
    }

    const truncNote = batch.summary.truncatedCount > 0
      ? ` (${batch.summary.truncatedCount} of ${batch.summary.totalParsed} entries skipped — batch limit is ${batch.summary.limit})`
      : "";
    this.setStatus(
      `Batch scan complete: ${batch.summary.auditedCount} audited (${batch.summary.retractedCount} retracted, ${batch.summary.contaminatedCount} 2nd-hop risk).${truncNote}`,
    );
    this.render();
    return {
      ok: true,
      version: this.version,
      batchSummary: batch.summary,
      summary: this.computeSummary(),
    };
  }

  /**
   * Write operation: remove a paper from the audit list by DOI.
   */
  removePaper(doi) {
    this.setError("workbench-error", "");
    const target = normalizeDoi(doi || "").toLowerCase();
    if (!target) {
      return { ok: false, reason: "Provide the DOI of the paper to remove.", field: "doi" };
    }
    const before = this.papers.length;
    this.papers = this.papers.filter((p) => p.doi.toLowerCase() !== target);
    if (this.papers.length === before) {
      return { ok: false, reason: `DOI "${doi}" is not currently in the audit list.`, field: "doi" };
    }
    this.version += 1;
    this.setStatus(`Removed ${doi} from audit list.`);
    const detail = document.getElementById("graph-node-detail");
    if (detail && (this.papers.length === 0 || this._selectedGraphDoi === target)) {
      detail.hidden = true;
      this._selectedGraphDoi = null;
    }
    this.render();
    return { ok: true, version: this.version, summary: this.computeSummary() };
  }

  clearAuditList() {
    this.setError("workbench-error", "");
    this.papers = [];
    this.version += 1;
    this._clearEpoch += 1;
    this.setStatus("Audit list cleared.");
    this._selectedGraphDoi = null;
    const detail = document.getElementById("graph-node-detail");
    if (detail) detail.hidden = true;
    this.render();
    return { ok: true, version: this.version, summary: this.computeSummary() };
  }

  /**
   * Read-only preflight check for sealing an integrity receipt (called both by UI dialog and seal action).
   */
  checkSealReceipt(args = {}) {
    const label = typeof args.manuscriptLabel === "string" ? args.manuscriptLabel.trim() : "";
    if (!label) {
      return { ok: false, reason: "Provide a manuscript label (for example 'Draft Bibliography Audit').", field: "manuscriptLabel" };
    }
    if (label.length > 120) {
      return { ok: false, reason: "Manuscript label must be 120 characters or fewer.", field: "manuscriptLabel" };
    }
    const labelScan = scanTextWithPunctuationOverlap(label, this.readPrivateNotes());
    if (!labelScan.safe) {
      return {
        ok: false,
        reason: "Manuscript label blocked by Privacy Guard (overlaps local private notes or contains an email or API key).",
        field: "manuscriptLabel",
      };
    }
    if (this.papers.length === 0) {
      return { ok: false, reason: "Your audit list is empty. Add at least one paper before sealing a receipt.", field: "papers" };
    }
    if (args.expectedVersion !== this.version) {
      return {
        ok: false,
        reason: `Audit list changed since it was last read (expected version ${args.expectedVersion}, current version ${this.version}). Read the desk state again and retry.`,
        field: "expectedVersion",
      };
    }
    const summary = this.computeSummary();
    return {
      ok: true,
      manuscriptLabel: label,
      version: this.version,
      paperCount: summary.total,
      retractedCount: summary.retracted,
      contaminatedCount: summary.contaminated,
      cautionCount: summary.caution,
      cleanCount: summary.clean,
      dois: this.papers.map((p) => p.doi),
      prevSha256: this.receipts.length > 0 ? this.receipts[0].sha256 : null,
      signingMode: this.isEcdsaEnabled()
        ? "ECDSA-P256-SHA256 (Web Crypto) + SHA-256 hash chain"
        : "Canonical SHA-256 hash chain",
    };
  }

  /**
   * Irreversible operation: seal a canonical hash-chained (and optional ECDSA P-256 signed) Citation Integrity Receipt.
   */
  async sealIntegrityReceipt(args = {}) {
    const run = async () => this._sealIntegrityReceiptUnlocked(args);
    const pending = this._sealQueue.then(run, run);
    this._sealQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  async _sealIntegrityReceiptUnlocked(args = {}) {
    this.setError("seal-error", "");
    const check = this.checkSealReceipt(args);
    if (!check.ok) {
      this.setError("seal-error", check.reason);
      return check;
    }

    if (!globalThis.crypto?.subtle) {
      const reason = "Web Crypto API (globalThis.crypto.subtle) is unavailable in this environment.";
      this.setError("seal-error", reason);
      this.setStatus("Receipt sealing failed: Web Crypto API unavailable.");
      return { ok: false, reason };
    }

    const expectedVersion = check.version;
    const clearEpochAtStart = this._clearEpoch;

    this.setButtonBusy("seal-receipt-btn", true, "Sealing…", "Seal Verifiable Receipt");
    try {
      if (this.version !== expectedVersion || this._clearEpoch !== clearEpochAtStart || this.papers.length === 0) {
        const reason = `Audit list changed before sealing (expected version ${expectedVersion}, current version ${this.version}). Read the desk state again and retry.`;
        this.setError("seal-error", reason);
        return { ok: false, reason, field: "expectedVersion" };
      }

      const sealedAt = new Date().toISOString();
      const prevSha256 = this.receipts.length > 0 ? this.receipts[0].sha256 : null;
      const canonicalPayload = {
        schema: "citeguard-integrity-receipt/v2",
        chainIndex: this.receipts.length,
        manuscriptLabel: check.manuscriptLabel,
        sealedAt,
        summary: this.computeSummary(),
        papers: this.papers.map((p) => ({
          doi: p.doi,
          verdict: p.verdict,
          score: p.score,
          isRetracted: p.isRetracted,
          crossrefChecked: Boolean(p.crossrefChecked),
          referencesTotal: p.referencesTotal,
          referencesScanned: p.referencesScanned,
          referencesScanComplete: p.referencesScanComplete !== false,
          retractedReferences: p.retractedReferences.map((r) => r.doi || r.openalexId),
        })),
      };

      let bundle;
      try {
        const keyPair = await this.getAttestationKeyPair();
        bundle = await signArtifact(canonicalPayload, { keyPair, prevSha256 });
      } catch (err) {
        const reason = err?.message || "Cryptographic signing failed (Web Crypto API unavailable).";
        this.setError("seal-error", reason);
        this.setStatus("Receipt sealing failed.");
        return { ok: false, reason };
      }

      if (this.version !== expectedVersion || this._clearEpoch !== clearEpochAtStart || this.papers.length === 0) {
        const reason = `Audit list changed while sealing (expected version ${expectedVersion}, current version ${this.version}). Read the desk state again and retry.`;
        this.setError("seal-error", reason);
        this.setStatus("Receipt sealing aborted because audit list changed.");
        return { ok: false, reason, field: "expectedVersion" };
      }

      const receipt = {
        receiptId: `CG-${bundle.sha256.slice(0, 10).toUpperCase()}`,
        manuscriptLabel: check.manuscriptLabel,
        sealedAt,
        paperCount: check.paperCount,
        retractedCount: check.retractedCount,
        contaminatedCount: check.contaminatedCount,
        cautionCount: check.cautionCount,
        cleanCount: check.cleanCount,
        sha256: bundle.sha256,
        prevSha256: bundle.prevSha256,
        canonicalJson: bundle.canonicalJson,
        algorithm: bundle.algorithm,
        signature: bundle.signature || null,
        publicKeyJwk: bundle.publicKeyJwk || null,
        payload: bundle.payload,
        bundle,
      };

      this.receipts.unshift(receipt);
      this.recordEgressEvent({
        scope: "local-only",
        destination: "Browser Web Crypto (Local Only)",
        action: `Sealed ${receipt.receiptId}`,
        status: "local",
        dataShared: "None — canonical SHA-256 / ECDSA receipt sealed in browser",
        localOnlyKept: "Private reviewer notes excluded from receipt payload",
      });
      this.renderReceipts();
      this.setStatus(`Sealed ${bundle.algorithm} Integrity Receipt ${receipt.receiptId}.`);
      return { ok: true, receipt };
    } finally {
      this.setButtonBusy("seal-receipt-btn", false, "Sealing…", "Seal Verifiable Receipt");
    }
  }

  /**
   * Read-only cryptographic verification of a receipt JSON string, bundle, or hash-chained array.
   * Does NOT mutate the page DOM so read-only agent calls preserve document.snapshot().
   */
  async verifyIntegrityReceipt(bundleOrJson) {
    let parsed = bundleOrJson;
    if (typeof bundleOrJson === "string") {
      try {
        parsed = JSON.parse(bundleOrJson);
      } catch (err) {
        return {
          ok: false,
          sha256Match: false,
          expectedSha256: "",
          actualSha256: "",
          signatureVerified: null,
          reason: `Invalid receipt JSON: ${err?.message || "parse error"}`,
        };
      }
    }
    if (Array.isArray(parsed)) {
      const normalized = parsed.map((item) =>
        item && typeof item === "object" && item.bundle && !Object.hasOwn(item, "payload")
          ? item.bundle
          : item,
      );
      return verifyArtifactChain(normalized);
    }
    const target =
      parsed && typeof parsed === "object" && parsed.bundle && !Object.hasOwn(parsed, "payload")
        ? parsed.bundle
        : parsed;
    return verifyArtifact(target);
  }

  async verifyReceiptChain() {
    if (!this.receipts.length) {
      return { ok: false, brokenAtIndex: null, results: [], reason: "No receipts sealed in this session." };
    }
    const chronological = [...this.receipts].reverse().map((r) => r.bundle);
    return verifyArtifactChain(chronological);
  }

  getExportReceiptJson(receiptId) {
    const target = receiptId
      ? this.receipts.find((r) => r.receiptId === receiptId)
      : this.receipts[0];
    if (!target) return "";
    return JSON.stringify(target.bundle, null, 2);
  }

  getExportChainJson() {
    const chronological = [...this.receipts].reverse().map((r) => r.bundle);
    return JSON.stringify(chronological, null, 2);
  }

  downloadTextFile(filename, content, mimeType = "text/plain;charset=utf-8") {
    if (typeof URL?.createObjectURL !== "function" || typeof Blob === "undefined") {
      return false;
    }
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    if (typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(url);
    }
    return true;
  }

  exportReceiptBundle(receipt) {
    if (!receipt) return "";
    const json = JSON.stringify(receipt.bundle, null, 2);
    this.downloadTextFile(`${receipt.receiptId.toLowerCase()}.json`, json, "application/json");
    return json;
  }

  exportReceiptChain() {
    if (!this.receipts.length) return "";
    const json = this.getExportChainJson();
    this.downloadTextFile("citeguard-receipt-chain.json", json, "application/json");
    return json;
  }

  async runTamperSimulation() {
    const input = document.getElementById("verify-receipt-input");
    if (!this.receipts.length) {
      const res = await this.verifyIntegrityReceipt(input ? input.value : "");
      this.renderVerifyResult(res);
      return res;
    }
    const cloned = JSON.parse(JSON.stringify(this.receipts[0].bundle));
    if (cloned?.payload && typeof cloned.payload.manuscriptLabel === "string") {
      const orig = cloned.payload.manuscriptLabel;
      cloned.payload.manuscriptLabel = orig.slice(0, -1) + (orig.endsWith("X") ? "Y" : "X");
    }
    const tamperedJson = JSON.stringify(cloned, null, 2);
    if (input) input.value = tamperedJson;
    const res = await this.verifyIntegrityReceipt(tamperedJson);
    this.renderVerifyResult(res, { simulatedTamper: true });
    return res;
  }

  renderVerifyResult(res, { simulatedTamper = false } = {}) {
    const box = document.getElementById("verify-receipt-result");
    if (!box) return;
    if (res?.ok) {
      box.className = "verify-result verify-ok";
      if (Array.isArray(res.results)) {
        box.textContent = `VERIFIED CHAIN (${res.results.length} receipt(s) intact · no tampering detected).`;
      } else {
        const sigNote = res.signatureVerified === true
          ? "ECDSA P-256 signature valid"
          : "Canonical SHA-256 digest valid";
        box.textContent = `VERIFIED PASS: ${sigNote} (${res.actualSha256?.slice(0, 16)}…).`;
      }
    } else {
      box.className = "verify-result verify-fail";
      const prefix = simulatedTamper ? "1-BYTE TAMPER DETECTED (Fail-Closed): " : "VERIFICATION FAILED: ";
      box.textContent = `${prefix}${res?.reason || "Integrity mismatch detected."}`;
    }
  }

  buildCleanBibtex() {
    const cleanPapers = this.papers.filter(
      (p) => p.verdict !== "RETRACTED" && p.verdict !== "CONTAMINATED_2ND_HOP",
    );
    const excludedCount = this.papers.length - cleanPapers.length;
    const lines = [
      `% CiteGuard Desk Clean BibTeX Export (${new Date().toISOString()})`,
      `% Included: ${cleanPapers.length} paper(s); Excluded: ${excludedCount} flagged paper(s) (retracted or 2nd-hop contaminated).`,
      "",
    ];
    cleanPapers.forEach((p, idx) => {
      const slug = (p.authors?.[0] || "author").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "ref";
      const yearSlug = String(p.year ?? "nd").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || "nd";
      const citekey = `${slug}${yearSlug}_${idx + 1}`.replace(/[^A-Za-z0-9_-]/g, "") || `ref_${idx + 1}`;
      if (p.verdict !== "VERIFIED_CLEAN") {
        const safeVerdict = String(p.verdict || "").replace(/\r?\n+/g, " ").trim();
        const safeReason = String(p.reasons?.[0] || "verify manually").replace(/\r?\n+/g, " ").trim();
        lines.push(`% WARNING: Verdict is ${safeVerdict} (${safeReason})`);
      }
      lines.push(`@article{${citekey},`);
      lines.push(`  title={${sanitizeBibtexFieldValue(p.title)}},`);
      if (p.authors?.length) lines.push(`  author={${sanitizeBibtexFieldValue(p.authors.join(" and "))}},`);
      if (p.venue) lines.push(`  journal={${sanitizeBibtexFieldValue(p.venue)}},`);
      if (p.year) lines.push(`  year={${sanitizeBibtexFieldValue(p.year)}},`);
      lines.push(`  doi={${sanitizeBibtexFieldValue(p.doi)}}`);
      lines.push("}");
      lines.push("");
    });
    return lines.join("\n");
  }

  exportCleanBibtex() {
    const content = this.buildCleanBibtex();
    this.downloadTextFile("citeguard-clean-references.bib", content, "text/plain;charset=utf-8");
    this.setStatus("Exported Clean BibTeX (retracted and 2nd-hop contaminated papers excluded).");
    return content;
  }

  buildMarkdownReport() {
    const summary = this.computeSummary();
    const lines = [
      `# CiteGuard Desk Audit Report`,
      `- Generated: ${new Date().toISOString()}`,
      `- List Version: v${this.version}`,
      `- Summary: ${summary.total} total · ${summary.retracted} retracted · ${summary.contaminated} 2nd-hop risk · ${summary.caution} caution/incomplete · ${summary.clean} clean`,
      "",
      "## Audited Papers",
      "",
    ];
    for (const p of this.papers) {
      const safeVerdict = String(p.verdict || "").replace(/[\r\n`<>]/g, " ").trim();
      const safeDoiUrl = safeHttpUrl(p.doiUrl);
      const safeIssn = String(p.issn || "").replace(/[^\dXx-]/g, "");
      const safeScore = Number.isFinite(Number(p.score)) ? Number(p.score) : 0;
      lines.push(`### ${sanitizeMarkdownInline(p.title)}`);
      lines.push(`- **Verdict**: \`${safeVerdict}\` (score: ${safeScore}/100)`);
      lines.push(`- **DOI**: ${sanitizeMarkdownInline(p.doi)}${safeDoiUrl ? ` (${safeDoiUrl})` : ""}`);
      lines.push(`- **Venue**: ${sanitizeMarkdownInline(p.venue)}${p.year ? ` (${sanitizeMarkdownInline(p.year)})` : ""}${safeIssn ? ` · ISSN: ${safeIssn} · [Check on VenueLedger](${this.buildVenueLedgerUrl(safeIssn)})` : ""}`);
      lines.push(`- **2nd-Hop Scan**: ${Number(p.referencesScanned || 0)}/${Number(p.referencesTotal || 0)} references scanned (complete: ${p.referencesScanComplete !== false})`);
      if (p.retractedReferences.length) {
        lines.push(`- **Retracted Upstream Citations**:`);
        for (const ref of p.retractedReferences) {
          lines.push(`  - ${sanitizeMarkdownInline(ref.title)} (${sanitizeMarkdownInline(ref.year || "n/a")}, DOI: ${sanitizeMarkdownInline(ref.doi || ref.openalexId)})`);
        }
      }
      lines.push("");
    }
    return lines.join("\n");
  }

  exportMarkdownReport() {
    const content = this.buildMarkdownReport();
    this.downloadTextFile("citeguard-audit-report.md", content, "text/markdown;charset=utf-8");
    this.setStatus("Exported Markdown audit report.");
    return content;
  }

  setStatus(text) {
    const el = document.getElementById("workbench-status");
    if (el) el.textContent = text;
  }

  setError(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  render() {
    const summary = this.computeSummary();
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(val);
    };
    setVal("kpi-total", summary.total);
    setVal("kpi-retracted", summary.retracted);
    setVal("kpi-contaminated", summary.contaminated);
    setVal("kpi-clean", summary.clean);
    setVal("audit-version-tag", `List v${this.version}`);

    const bibBtn = document.getElementById("export-clean-bibtex-btn");
    if (bibBtn) bibBtn.disabled = this.papers.length === 0;
    const mdBtn = document.getElementById("export-markdown-btn");
    if (mdBtn) mdBtn.disabled = this.papers.length === 0;

    this.renderAuditList();
    this.renderGraph();
    this.renderReceipts();
    this.renderEgressLog();
  }

  renderEgressLog() {
    const summaryEl = document.getElementById("egress-summary");
    const list = document.getElementById("egress-log-list");
    const cross = this.egressLog.filter((e) => e.scope === "cross-origin" && e.status === "allowed").length;
    const local = this.egressLog.filter((e) => e.scope === "local-only" || e.status === "local").length;
    const blocked = this.egressLog.filter((e) => e.status === "blocked").length;
    if (summaryEl) {
      summaryEl.textContent = `${cross} cross-origin · ${local} local · ${blocked} blocked`;
    }
    if (!list) return;
    list.textContent = "";
    if (!this.egressLog.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No outbound requests recorded yet. Private notes remain local-only.";
      list.append(empty);
      return;
    }
    for (const entry of this.egressLog.slice(0, 15)) {
      const row = document.createElement("div");
      const statusClass = entry.status === "blocked" ? "egress-blocked" : entry.status === "local" ? "egress-local" : "";
      row.className = `egress-entry ${statusClass}`.trim();

      const head = document.createElement("div");
      head.className = "egress-entry-head";
      const left = document.createElement("span");
      left.textContent = `${entry.status.toUpperCase()} · ${entry.action}`;
      const right = document.createElement("span");
      right.textContent = entry.destination;
      head.append(left, right);

      const meta = document.createElement("div");
      meta.className = "egress-entry-meta";
      meta.textContent = `${entry.dataShared}${entry.detail ? ` (${entry.detail})` : ""}`;

      row.append(head, meta);
      list.append(row);
    }
  }

  renderAuditList() {
    const list = document.getElementById("audit-list");
    if (!list) return;
    list.textContent = "";
    if (!this.papers.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No papers audited yet. Load a live example above or paste a DOI.";
      list.append(empty);
      return;
    }

    for (const paper of this.papers) {
      const card = document.createElement("article");
      card.className = `paper-card sev-${paper.severity}`;

      const top = document.createElement("div");
      top.className = "paper-top";
      const h3 = document.createElement("h3");
      h3.className = "paper-title";
      h3.textContent = paper.title;
      const badge = document.createElement("span");
      badge.className = `verdict-badge verdict-${paper.verdict}`;
      badge.textContent = paper.verdict.replace(/_/g, " ");
      top.append(h3, badge);

      const meta = document.createElement("div");
      meta.className = "paper-meta";
      const authorsText = paper.authors.length ? `${paper.authors.slice(0, 3).join(", ")}${paper.authors.length > 3 ? " et al." : ""} · ` : "";
      meta.textContent = `${authorsText}${paper.venue}${paper.year ? ` (${paper.year})` : ""} · DOI: ${paper.doi}${paper.issn ? ` · ISSN: ${paper.issn}` : ""} · Citations: ${paper.citedByCount}`;

      const signals = document.createElement("div");
      signals.className = "paper-signals";
      const crPill = document.createElement("span");
      crPill.className = `signal-pill ${paper.crossrefChecked ? "signal-ok" : "signal-warn"}`;
      crPill.textContent = paper.crossrefChecked ? "Crossref checked" : "Crossref unavailable";
      const scanPill = document.createElement("span");
      scanPill.className = `signal-pill ${paper.referencesScanComplete !== false ? "signal-ok" : "signal-warn"}`;
      scanPill.textContent = `Refs scanned: ${paper.referencesScanned}/${paper.referencesTotal}`;
      signals.append(crPill, scanPill);
      if (paper.titleMatchWarning) {
        const simPill = document.createElement("span");
        simPill.className = "signal-pill signal-warn";
        simPill.textContent = `Title match ${Math.round((paper.titleMatchSimilarity || 0) * 100)}%`;
        signals.append(simPill);
      }

      const ul = document.createElement("ul");
      ul.className = "paper-reasons";
      for (const r of paper.reasons) {
        const li = document.createElement("li");
        li.textContent = r;
        ul.append(li);
      }

      card.append(top, meta, signals, ul);

      if (paper.retractedReferences.length) {
        const box = document.createElement("div");
        box.className = "paper-retracted-refs";
        const strong = document.createElement("strong");
        strong.textContent = "Detected retracted upstream reference(s): ";
        box.append(strong);
        const items = paper.retractedReferences
          .map((ref) => `${ref.title} (${ref.year || "n/a"}, DOI: ${ref.doi || ref.openalexId})`)
          .join("; ");
        box.append(items);
        card.append(box);
      }

      const actions = document.createElement("div");
      actions.className = "paper-actions";
      const links = document.createElement("span");
      let hasLink = false;

      const safeDoiUrl = safeHttpUrl(paper.doiUrl);
      if (safeDoiUrl) {
        const a = document.createElement("a");
        a.href = safeDoiUrl;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = "Open DOI ↗";
        links.append(a);
        hasLink = true;
      }

      const safeOaUrl = safeHttpUrl(paper.openAccess?.url);
      if (safeOaUrl) {
        if (hasLink) links.append("  ·  ");
        const oa = document.createElement("a");
        oa.href = safeOaUrl;
        oa.target = "_blank";
        oa.rel = "noopener noreferrer";
        oa.textContent = "Open Access PDF ↗";
        links.append(oa);
        hasLink = true;
      }

      if (paper.issn) {
        if (hasLink) links.append("  ·  ");
        const vl = document.createElement("a");
        vl.href = this.buildVenueLedgerUrl(paper.issn);
        vl.target = "_blank";
        vl.rel = "noopener noreferrer";
        vl.textContent = "Check Journal on VenueLedger ↗";
        links.append(vl);
      }

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "btn-remove";
      removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", () => this.removePaper(paper.doi));
      actions.append(links, removeBtn);

      card.append(actions);
      list.append(card);
    }
  }

  selectGraphNode(nodeInfo) {
    this._selectedGraphDoi = nodeInfo.doi ? normalizeDoi(nodeInfo.doi).toLowerCase() : null;
    const detail = document.getElementById("graph-node-detail");
    if (!detail) return;
    if (typeof detail.replaceChildren === "function") detail.replaceChildren();
    else detail.textContent = "";
    detail.hidden = false;

    const heading = document.createElement("h3");
    heading.textContent = nodeInfo.heading;
    const p1 = document.createElement("p");
    p1.textContent = nodeInfo.summary;
    detail.append(heading, p1);

    if (nodeInfo.subtext) {
      const p2 = document.createElement("p");
      p2.textContent = nodeInfo.subtext;
      detail.append(p2);
    }

    const linkRow = document.createElement("p");
    const safeDoi = safeHttpUrl(nodeInfo.doiUrl);
    if (safeDoi) {
      const a = document.createElement("a");
      a.href = safeDoi;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = "Inspect DOI ↗";
      linkRow.append(a);
    }
    if (nodeInfo.issn) {
      if (safeDoi) linkRow.append("  ·  ");
      const vl = document.createElement("a");
      vl.href = this.buildVenueLedgerUrl(nodeInfo.issn);
      vl.target = "_blank";
      vl.rel = "noopener noreferrer";
      vl.textContent = "Check Journal on VenueLedger ↗";
      linkRow.append(vl);
    }
    if (linkRow.children.length) {
      detail.append(linkRow);
    }
  }

  renderGraph() {
    const container = document.getElementById("graph-container");
    if (!container) return;
    if (typeof container.replaceChildren === "function") container.replaceChildren();
    else container.textContent = "";
    if (!this.papers.length || typeof document.createElementNS !== "function") {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = this.papers.length
        ? `${this.papers.length} paper(s) audited in graph.`
        : "Audit one or more papers to render the citation contamination graph.";
      container.append(empty);
      return;
    }

    const upstreamNodes = [];
    const upstreamMap = new Map();
    for (const p of this.papers) {
      for (const ref of p.retractedReferences) {
        const key = `ref:${ref.doi || ref.openalexId}`;
        if (!upstreamMap.has(key)) {
          const item = { kind: "retracted_ref", key, ref, sourcePaper: p };
          upstreamMap.set(key, item);
          upstreamNodes.push(item);
        }
      }
      for (const upd of p.crossrefUpdates || []) {
        if (!upd?.doi) continue;
        const key = `cr:${upd.doi}`;
        if (!upstreamMap.has(key)) {
          const item = { kind: "crossref_update", key, update: upd, sourcePaper: p };
          upstreamMap.set(key, item);
          upstreamNodes.push(item);
        }
      }
    }

    const rows = Math.max(this.papers.length, upstreamNodes.length, 1);
    const height = Math.max(170, rows * 68 + 36);
    const width = 460;

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Citation risk provenance graph");

    const colorFor = (verdict) => {
      if (verdict === "RETRACTED") return { fill: "#fef2f2", stroke: "#b91c1c", text: "#991b1b" };
      if (verdict === "CONTAMINATED_2ND_HOP") return { fill: "#fffbeb", stroke: "#b45309", text: "#92400e" };
      if (verdict === "VERIFIED_CLEAN") return { fill: "#ecfdf5", stroke: "#15803d", text: "#166534" };
      return { fill: "#f0f9ff", stroke: "#0369a1", text: "#075985" };
    };

    const upPositions = new Map();
    upstreamNodes.forEach((node, i) => {
      const y = 34 + i * 68;
      upPositions.set(node.key, { x: 265, y });
    });

    const wireInteractiveNode = (g, label, nodeInfo) => {
      g.setAttribute("class", "graph-node");
      g.setAttribute("tabindex", "0");
      g.setAttribute("role", "button");
      g.setAttribute("aria-label", label);
      g.addEventListener("click", () => this.selectGraphNode(nodeInfo));
      g.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.selectGraphNode(nodeInfo);
        }
      });
    };

    this.papers.forEach((p, i) => {
      const y = 34 + i * 68;
      for (const ref of p.retractedReferences) {
        const target = upPositions.get(`ref:${ref.doi || ref.openalexId}`);
        if (!target) continue;
        const line = document.createElementNS(SVG_NS, "line");
        line.setAttribute("x1", "195");
        line.setAttribute("y1", String(y + 20));
        line.setAttribute("x2", String(target.x));
        line.setAttribute("y2", String(target.y + 20));
        line.setAttribute("stroke", "#dc2626");
        line.setAttribute("stroke-width", "2");
        line.setAttribute("stroke-dasharray", "5,3");
        svg.append(line);
      }

      for (const upd of p.crossrefUpdates || []) {
        if (!upd?.doi) continue;
        const target = upPositions.get(`cr:${upd.doi}`);
        if (!target) continue;
        const line = document.createElementNS(SVG_NS, "line");
        line.setAttribute("x1", "195");
        line.setAttribute("y1", String(y + 26));
        line.setAttribute("x2", String(target.x));
        line.setAttribute("y2", String(target.y + 20));
        line.setAttribute("stroke", "#be185d");
        line.setAttribute("stroke-width", "1.6");
        line.setAttribute("stroke-dasharray", "3,3");
        svg.append(line);
      }

      const g = document.createElementNS(SVG_NS, "g");
      const titleEl = document.createElementNS(SVG_NS, "title");
      titleEl.textContent = `${p.title} — ${p.verdict} (${p.referencesScanned}/${p.referencesTotal} refs scanned)`;

      const c = colorFor(p.verdict);
      const rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("x", "12");
      rect.setAttribute("y", String(y));
      rect.setAttribute("width", "183");
      rect.setAttribute("height", "42");
      rect.setAttribute("rx", "8");
      rect.setAttribute("fill", c.fill);
      rect.setAttribute("stroke", c.stroke);
      rect.setAttribute("stroke-width", p.referencesScanComplete === false ? "2" : "1.5");
      if (p.referencesScanComplete === false) {
        rect.setAttribute("stroke-dasharray", "4,2");
      }

      const t1 = document.createElementNS(SVG_NS, "text");
      t1.setAttribute("x", "20");
      t1.setAttribute("y", String(y + 17));
      t1.setAttribute("font-size", "10.5");
      t1.setAttribute("font-weight", "700");
      t1.setAttribute("fill", c.text);
      t1.textContent = p.title.length > 24 ? `${p.title.slice(0, 23)}…` : p.title;

      const t2 = document.createElementNS(SVG_NS, "text");
      t2.setAttribute("x", "20");
      t2.setAttribute("y", String(y + 32));
      t2.setAttribute("font-size", "9");
      t2.setAttribute("fill", "#52606d");
      t2.textContent = `${p.verdict.replace(/_/g, " ")} (${p.year || "n/a"})`;

      g.append(titleEl, rect, t1, t2);
      wireInteractiveNode(g, `Inspect audited paper ${p.title}`, {
        heading: p.title,
        summary: `Verdict: ${p.verdict} (${p.score}/100) · ${p.venue}${p.year ? ` (${p.year})` : ""}`,
        subtext: `DOI: ${p.doi} · 2nd-hop refs scanned: ${p.referencesScanned}/${p.referencesTotal} · Crossref checked: ${Boolean(p.crossrefChecked)}`,
        doi: p.doi,
        doiUrl: p.doiUrl,
        issn: p.issn,
      });
      svg.append(g);
    });

    upstreamNodes.forEach((node) => {
      const pos = upPositions.get(node.key);
      const g = document.createElementNS(SVG_NS, "g");
      const titleEl = document.createElementNS(SVG_NS, "title");
      const rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("x", String(pos.x));
      rect.setAttribute("y", String(pos.y));
      rect.setAttribute("width", "183");
      rect.setAttribute("height", "42");
      rect.setAttribute("rx", "8");

      const t1 = document.createElementNS(SVG_NS, "text");
      t1.setAttribute("x", String(pos.x + 8));
      t1.setAttribute("y", String(pos.y + 17));
      t1.setAttribute("font-size", "10.5");
      t1.setAttribute("font-weight", "700");

      const t2 = document.createElementNS(SVG_NS, "text");
      t2.setAttribute("x", String(pos.x + 8));
      t2.setAttribute("y", String(pos.y + 32));
      t2.setAttribute("font-size", "9");

      if (node.kind === "retracted_ref") {
        const ref = node.ref;
        titleEl.textContent = `RETRACTED REFERENCE: ${ref.title} (${ref.doi || ref.openalexId})`;
        rect.setAttribute("fill", "#fef2f2");
        rect.setAttribute("stroke", "#b91c1c");
        rect.setAttribute("stroke-width", "1.8");
        t1.setAttribute("fill", "#991b1b");
        t1.textContent = `RETRACTED REF (${ref.year || "n/a"})`;
        t2.setAttribute("fill", "#7f1d1d");
        t2.textContent = ref.title.length > 26 ? `${ref.title.slice(0, 25)}…` : ref.title;
        wireInteractiveNode(g, `Inspect retracted reference ${ref.title}`, {
          heading: `Retracted Upstream Reference: ${ref.title}`,
          summary: `Year: ${ref.year || "n/a"} · Citations: ${ref.citedByCount || 0}`,
          subtext: `DOI / OpenAlex: ${ref.doi || ref.openalexId}`,
          doi: node.sourcePaper?.doi || null,
          doiUrl: ref.doi ? `https://doi.org/${ref.doi}` : null,
        });
      } else {
        const upd = node.update;
        titleEl.textContent = `CROSSREF UPDATE (${upd.type}): ${upd.doi}`;
        rect.setAttribute("fill", "#fdf2f8");
        rect.setAttribute("stroke", "#be185d");
        rect.setAttribute("stroke-width", "1.5");
        t1.setAttribute("fill", "#9d174d");
        t1.textContent = `CROSSREF: ${String(upd.type || "update").toUpperCase().slice(0, 18)}`;
        t2.setAttribute("fill", "#831843");
        t2.textContent = upd.doi.length > 26 ? `${upd.doi.slice(0, 25)}…` : upd.doi;
        wireInteractiveNode(g, `Inspect Crossref update ${upd.doi}`, {
          heading: `Crossref Notice (${upd.type})`,
          summary: `Linked DOI: ${upd.doi}`,
          subtext: `Reported for: ${node.sourcePaper.title}`,
          doi: node.sourcePaper?.doi || null,
          doiUrl: `https://doi.org/${upd.doi}`,
        });
      }

      g.append(titleEl, rect, t1, t2);
      svg.append(g);
    });

    container.append(svg);
  }

  renderReceipts() {
    const list = document.getElementById("receipt-list");
    const chainStatus = document.getElementById("receipt-chain-status");
    const exportChainBtn = document.getElementById("export-receipt-chain-btn");
    const tamperBtn = document.getElementById("tamper-test-btn");

    if (exportChainBtn) exportChainBtn.disabled = this.receipts.length === 0;
    if (tamperBtn) tamperBtn.disabled = this.receipts.length === 0;
    if (chainStatus) {
      if (!this.receipts.length) {
        chainStatus.textContent = "No receipts sealed yet.";
      } else {
        const latestAlgo = this.receipts[0].algorithm;
        chainStatus.textContent = `Chain active (${this.receipts.length} receipt(s) · latest: ${latestAlgo})`;
      }
    }

    if (!list) return;
    list.textContent = "";
    if (!this.receipts.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No receipts sealed yet.";
      list.append(empty);
      return;
    }

    for (const r of this.receipts) {
      const card = document.createElement("div");
      card.className = "receipt-card";
      const head = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent = `${r.receiptId} · ${r.manuscriptLabel} (${r.algorithm})`;
      head.append(strong);
      const stats = document.createElement("div");
      stats.textContent = `${r.paperCount} papers (${r.retractedCount} retracted, ${r.contaminatedCount} 2nd-hop risk, ${r.cleanCount} clean) · ${r.sealedAt}`;
      const hash = document.createElement("div");
      hash.className = "receipt-hash";
      hash.textContent = `SHA-256: ${r.sha256}\nPrev: ${r.prevSha256 || "Genesis (null)"}`;

      const actions = document.createElement("div");
      actions.className = "receipt-card-actions";
      const exportBtn = document.createElement("button");
      exportBtn.type = "button";
      exportBtn.className = "btn-ghost btn-xs";
      exportBtn.textContent = "Export Signed JSON";
      exportBtn.addEventListener("click", () => this.exportReceiptBundle(r));

      const loadBtn = document.createElement("button");
      loadBtn.type = "button";
      loadBtn.className = "btn-ghost btn-xs";
      loadBtn.textContent = "Load & Verify";
      loadBtn.addEventListener("click", async () => {
        const input = document.getElementById("verify-receipt-input");
        const json = JSON.stringify(r.bundle, null, 2);
        if (input) input.value = json;
        const res = await this.verifyIntegrityReceipt(json);
        this.renderVerifyResult(res);
      });

      actions.append(exportBtn, loadBtn);
      card.append(head, stats, hash, actions);
      list.append(card);
    }
  }
}

export class App {
  static page = new CiteGuardPage();
}
