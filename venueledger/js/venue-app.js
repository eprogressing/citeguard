// VenueLedger page controller — exports App.page shared by page controls and site-actions.js.
import {
  SAMPLE_VENUES,
  computeSha256Hex,
  lookupVenueLive,
  normalizeIssn,
} from "./venue-client.js";
import {
  generateAttestationKeyPair,
  signArtifact,
  verifyArtifact,
  verifyArtifactChain,
  scanTextForSensitivePatterns,
} from "./verifier.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const LOCAL_VAULT_STORAGE_KEY = "venueledger-local-vault-v1";
const LOOKUP_BUSY_IDS = [
  "venue-input",
  "lookup-venue-btn",
  "clear-watchlist-btn",
  "sample-plos",
  "sample-lancet",
  "sample-nature",
  "sample-natcomm",
];

class VenueLedgerPage {
  constructor() {
    this.venues = [];
    this.candidates = [];
    this.candidatesQuery = "";
    this.dossiers = [];
    this.version = 0;
    this._clearEpoch = 0;
    this._lookupInflightCount = 0;
    this._sealQueue = Promise.resolve();
    this.attestationKeyPair = null;
    this.egressLog = [];
    this.egressCounts = { allowed: 0, blocked: 0 };
    this.grantCapUsd = null;
    this.privateNotes = "";
    this.selectedChartKey = null;
    this.fetchImpl = (...args) => globalThis.fetch(...args);

    this.loadLocalVault();
    this.bindEvents();
    this.render();
    this.bindUrlAutoLookup();
  }

  setFetch(fn) {
    this.fetchImpl = fn;
  }

  loadLocalVault() {
    try {
      const storage = globalThis.localStorage;
      if (!storage || typeof storage.getItem !== "function") return;
      const raw = storage.getItem(LOCAL_VAULT_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (
        typeof parsed?.grantCapUsd === "number" &&
        Number.isFinite(parsed.grantCapUsd) &&
        parsed.grantCapUsd >= 0
      ) {
        this.grantCapUsd = parsed.grantCapUsd;
      }
      if (typeof parsed?.privateNotes === "string") {
        this.privateNotes = parsed.privateNotes.slice(0, 500);
      }
      const capEl = document.getElementById("grant-cap-usd");
      if (capEl) {
        capEl.value = this.grantCapUsd !== null ? String(this.grantCapUsd) : "";
      }
      const notesEl = document.getElementById("private-notes");
      if (notesEl) {
        notesEl.value = this.privateNotes;
      }
    } catch {
      // Ignore storage errors in restricted environments.
    }
  }

  saveLocalVault() {
    try {
      const storage = globalThis.localStorage;
      if (!storage || typeof storage.setItem !== "function") return;
      if (this.grantCapUsd === null && !this.privateNotes) {
        storage.removeItem?.(LOCAL_VAULT_STORAGE_KEY);
        return;
      }
      storage.setItem(
        LOCAL_VAULT_STORAGE_KEY,
        JSON.stringify({
          grantCapUsd: this.grantCapUsd,
          privateNotes: this.privateNotes,
        }),
      );
    } catch {
      // Ignore storage errors in restricted environments.
    }
  }

  bindUrlAutoLookup() {
    if (typeof window === "undefined" || typeof location === "undefined") return;
    const search = location.search || "";
    if (!search) return;
    setTimeout(() => {
      void this.initFromUrl(search);
    }, 0);
  }

  async initFromUrl(search = globalThis.location?.search || "") {
    if (!search) return null;
    try {
      const params = new URLSearchParams(search);
      const q = (params.get("issn") || params.get("query") || "").trim();
      if (!q) return null;
      const input = document.getElementById("venue-input");
      if (input) input.value = q;
      return await this.addVenueByQuery(q);
    } catch {
      return null;
    }
  }

  bindEvents() {
    const form = document.getElementById("venue-form");
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const input = document.getElementById("venue-input");
        const res = await this.addVenueByQuery(input ? input.value : "");
        if (res.ok && input) input.value = "";
      });
    }

    const dossierForm = document.getElementById("dossier-form");
    if (dossierForm) {
      dossierForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const labelEl = document.getElementById("dossier-label");
        await this.exportVenueDossier({
          shortlistLabel: labelEl ? labelEl.value : "Target Journal Shortlist",
          expectedVersion: this.version,
        });
      });
    }

    const bindSample = (btnId, q) => {
      const btn = document.getElementById(btnId);
      if (btn) {
        btn.addEventListener("click", async () => {
          const input = document.getElementById("venue-input");
          if (input) input.value = q;
          await this.addVenueByQuery(q);
        });
      }
    };
    bindSample("sample-plos", SAMPLE_VENUES[0].query);
    bindSample("sample-lancet", SAMPLE_VENUES[1].query);
    bindSample("sample-nature", SAMPLE_VENUES[2].query);
    bindSample("sample-natcomm", SAMPLE_VENUES[3].query);

    const clearBtn = document.getElementById("clear-watchlist-btn");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => this.clearWatchlist());
    }

    const capInput = document.getElementById("grant-cap-usd");
    if (capInput) {
      capInput.addEventListener("input", () => {
        const raw = String(capInput.value ?? "").trim();
        if (!raw) {
          this.grantCapUsd = null;
        } else {
          const num = Number(raw);
          this.grantCapUsd = Number.isFinite(num) && num >= 0 ? num : null;
        }
        this.saveLocalVault();
        this.renderVaultStatus();
        this.renderVenues();
        this.renderChart();
      });
    }

    const notesInput = document.getElementById("private-notes");
    if (notesInput) {
      notesInput.addEventListener("input", () => {
        this.privateNotes = String(notesInput.value ?? "").slice(0, 500);
        this.saveLocalVault();
        this.renderVaultStatus();
      });
    }

    const clearVaultBtn = document.getElementById("clear-vault-btn");
    if (clearVaultBtn) {
      clearVaultBtn.addEventListener("click", () => this.clearLocalVault());
    }

    const exportChainBtn = document.getElementById("export-chain-btn");
    if (exportChainBtn) {
      exportChainBtn.addEventListener("click", () => {
        const chain = this.getChronologicalChainBundles();
        if (chain.length) {
          this.downloadJson("venueledger-dossier-chain.json", chain);
        }
      });
    }

    const fileInput = document.getElementById("dossier-file-input");
    if (fileInput) {
      fileInput.addEventListener("change", async () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const text = await file.text();
        const verifyInput = document.getElementById("dossier-verify-input");
        if (verifyInput) verifyInput.value = text;
        await this.verifyDossierInput(text);
      });
    }

    const verifyBtn = document.getElementById("verify-dossier-btn");
    if (verifyBtn) {
      verifyBtn.addEventListener("click", async () => {
        const verifyInput = document.getElementById("dossier-verify-input");
        await this.verifyDossierInput(verifyInput ? verifyInput.value : "");
      });
    }

    const tamperBtn = document.getElementById("tamper-test-btn");
    if (tamperBtn) {
      tamperBtn.addEventListener("click", async () => {
        await this.simulateOneByteTamper();
      });
    }

    const loadChainBtn = document.getElementById("load-chain-verify-btn");
    if (loadChainBtn) {
      loadChainBtn.addEventListener("click", async () => {
        if (!this.dossiers.length) {
          this.renderVerifyResult({
            ok: false,
            reason: "Seal at least one dossier above before loading a chain.",
          });
          return;
        }
        const payload =
          this.dossiers.length === 1
            ? this.dossiers[0].bundle
            : this.getChronologicalChainBundles();
        const text = JSON.stringify(payload, null, 2);
        const verifyInput = document.getElementById("dossier-verify-input");
        if (verifyInput) verifyInput.value = text;
        await this.verifyDossierInput(text);
      });
    }
  }

  clearLocalVault() {
    this.grantCapUsd = null;
    this.privateNotes = "";
    const capEl = document.getElementById("grant-cap-usd");
    if (capEl) capEl.value = "";
    const notesEl = document.getElementById("private-notes");
    if (notesEl) notesEl.value = "";
    this.saveLocalVault();
    this.renderVaultStatus();
    this.renderVenues();
    this.renderChart();
  }

  beginLookupBusy() {
    this._lookupInflightCount += 1;
    this.setLookupBusy(true);
  }

  endLookupBusy() {
    this._lookupInflightCount = Math.max(0, this._lookupInflightCount - 1);
    this.setLookupBusy(this._lookupInflightCount > 0);
  }

  setLookupBusy(busy) {
    const form = document.getElementById("venue-form");
    if (form) {
      form.setAttribute("aria-busy", busy ? "true" : "false");
    }
    const btn = document.getElementById("lookup-venue-btn");
    if (btn) {
      btn.textContent = busy ? "Checking…" : "Check & Add";
    }
    for (const id of LOOKUP_BUSY_IDS) {
      const el = document.getElementById(id);
      if (el) el.disabled = Boolean(busy);
    }
  }

  inspectOutboundText(text) {
    return scanTextForSensitivePatterns(String(text ?? ""), this.privateNotes);
  }

  checkOutboundEgress(destination, text) {
    const scan = this.inspectOutboundText(text);
    const reason = scan.safe
      ? ""
      : `Blocked outbound data to ${destination}: detected ${scan.findings.map((f) => `${f.type} (${f.matchPreview})`).join(", ")}.`;
    this.egressLog.unshift({
      timestamp: new Date().toISOString(),
      destination,
      safe: scan.safe,
      findings: scan.findings.map((f) => ({ type: f.type, matchPreview: f.matchPreview })),
    });
    if (this.egressLog.length > 30) {
      this.egressLog.length = 30;
    }
    if (scan.safe) {
      this.egressCounts.allowed += 1;
    } else {
      this.egressCounts.blocked += 1;
    }
    this.renderEgressLog();
    return {
      safe: scan.safe,
      findings: scan.findings,
      reason,
    };
  }

  computeKpis() {
    const checkedCount = this.venues.length;
    let doajCount = 0;
    let diamondCount = 0;
    const numericApcs = [];

    for (const v of this.venues) {
      if (v.isInDoaj === true) doajCount += 1;
      if (v.isOa === true && v.isInDoaj === true && v.apcUsd === 0) diamondCount += 1;
      if (typeof v.apcUsd === "number" && Number.isFinite(v.apcUsd) && v.apcUsd >= 0) {
        numericApcs.push(v.apcUsd);
      }
    }

    numericApcs.sort((a, b) => a - b);
    let medianApcUsd = null;
    let avgApcUsd = null;
    if (numericApcs.length > 0) {
      const mid = Math.floor(numericApcs.length / 2);
      medianApcUsd =
        numericApcs.length % 2 === 1
          ? numericApcs[mid]
          : Math.round((numericApcs[mid - 1] + numericApcs[mid]) / 2);
      avgApcUsd = Math.round(numericApcs.reduce((sum, n) => sum + n, 0) / numericApcs.length);
    }

    return {
      checkedCount,
      doajCount,
      diamondCount,
      medianApcUsd,
      avgApcUsd,
      reportedApcCount: numericApcs.length,
    };
  }

  getState() {
    const cgLink = document.getElementById("citeguard-link");
    const policyNote = document.getElementById("venue-policy-note");
    const labelEl = document.getElementById("dossier-label");
    return {
      version: this.version,
      shortlistLabel:
        labelEl && typeof labelEl.value === "string" && labelEl.value.trim()
          ? labelEl.value.trim()
          : "Target Journal Shortlist",
      summary: this.computeKpis(),
      watchlist: this.venues.map((v) => ({
        openalexId: v.openalexId || null,
        name: v.name,
        issn: v.issn,
        publisher: v.publisher,
        isOa: v.isOa,
        isInDoaj: v.isInDoaj,
        apcUsd: v.apcUsd,
        apcStatus: v.apcStatus,
        apcLabel: v.apcLabel,
        twoYearMeanCitedness: v.twoYearMeanCitedness,
        hIndex: v.hIndex,
        worksCount: v.worksCount,
        grade: v.grade,
        category: v.category,
        source: v.source || "openalex",
        signals: Array.isArray(v.signals) ? [...v.signals] : [],
      })),
      sealedDossiers: this.dossiers.map((d) => ({
        dossierId: d.dossierId,
        shortlistLabel: d.shortlistLabel,
        venueCount: d.venueCount,
        sha256: d.sha256,
        prevSha256: d.prevSha256 ?? null,
        algorithm: d.algorithm,
        signed: Boolean(d.signed),
        sealedAt: d.sealedAt,
      })),
      privacyBoundary: {
        grantCapConfigured: this.grantCapUsd !== null,
        privateNotesConfigured: Boolean(this.privateNotes.trim()),
        sharedWithAgentsOrPeers: false,
        egressChecks: { ...this.egressCounts },
        note: "Grant APC cap and private notes remain strictly browser-local.",
      },
      sampleVenues: SAMPLE_VENUES.map((s) => ({ ...s })),
      pageFacts: {
        policy:
          policyNote?.textContent?.trim() ||
          "VenueLedger verifies public journal metadata from OpenAlex Sources.",
        partnerLinks: {
          citeguard: cgLink?.href || "http://127.0.0.1:8080/",
        },
        dataSources: ["https://api.openalex.org/sources", "https://api.crossref.org/journals"],
      },
    };
  }

  async readLookupVenue(query) {
    const q = typeof query === "string" ? query.trim() : "";
    if (q) {
      const scan = this.inspectOutboundText(q);
      if (!scan.safe) {
        const reason = `Blocked outbound data to OpenAlex / Crossref Lookup (Read): detected ${scan.findings.map((f) => `${f.type} (${f.matchPreview})`).join(", ")}.`;
        return {
          ok: false,
          reason,
          blockedByEgressGuard: true,
          findings: scan.findings,
        };
      }
    }
    return lookupVenueLive(query, { fetchImpl: this.fetchImpl });
  }

  addResolvedVenue(venue) {
    if (!venue) return null;
    const key = (venue.issn || venue.openalexId || venue.name || "").toLowerCase();
    const idx = this.venues.findIndex(
      (v) => (v.issn || v.openalexId || v.name || "").toLowerCase() === key,
    );
    if (idx >= 0) {
      this.venues[idx] = venue;
    } else {
      this.venues.unshift(venue);
    }
    this.version += 1;
    const doajStr = venue.isInDoaj === null ? "Unknown" : venue.isInDoaj ? "Yes" : "No";
    this.setStatus(`Added "${venue.name}" (Grade ${venue.grade}, DOAJ: ${doajStr}).`);
    this.render();
    return { ok: true, version: this.version, venue };
  }

  async addVenueByQuery(query) {
    this.setError("venue-error", "");
    const q = typeof query === "string" ? query.trim() : "";
    if (!q) {
      const reason = "Enter an ISSN (such as 1932-6203) or journal name.";
      this.setError("venue-error", reason);
      return { ok: false, reason, field: "query" };
    }

    const egress = this.checkOutboundEgress("OpenAlex / Crossref Lookup", q);
    if (!egress.safe) {
      this.setError("venue-error", egress.reason);
      this.setStatus("Blocked outbound query by Active Egress Guard.");
      return {
        ok: false,
        reason: egress.reason,
        field: "query",
        blockedByEgressGuard: true,
        findings: egress.findings,
      };
    }

    const clearEpochAtStart = this._clearEpoch;
    this.setStatus(`Querying OpenAlex Sources for "${q}"…`);
    this.beginLookupBusy();
    let res;
    try {
      res = await lookupVenueLive(q, { fetchImpl: this.fetchImpl });
    } finally {
      this.endLookupBusy();
    }

    if (this._clearEpoch !== clearEpochAtStart) {
      return { ok: false, reason: "Watchlist was cleared while lookup was in flight.", field: "query" };
    }

    if (!res.ok) {
      this.candidates = [];
      this.candidatesQuery = "";
      this.renderCandidates();
      this.setError("venue-error", res.reason);
      this.setStatus("Venue lookup did not find a match.");
      return { ok: false, reason: res.reason, field: "query" };
    }

    const candidates = Array.isArray(res.candidates) && res.candidates.length ? res.candidates : [res.venue];
    this.candidates = candidates.length > 1 ? candidates : [];
    this.candidatesQuery = candidates.length > 1 ? q : "";

    const added = this.addResolvedVenue(res.venue);
    return {
      ...added,
      candidates,
    };
  }

  removeVenue(issnOrName) {
    const raw = String(issnOrName || "").trim();
    const target = raw.toLowerCase();
    const normalized = normalizeIssn(raw).toLowerCase();
    const before = this.venues.length;
    this.venues = this.venues.filter((v) => {
      const vIssn = (v.issn || "").toLowerCase();
      const vName = (v.name || "").toLowerCase();
      const vOa = (v.openalexId || "").toLowerCase();
      if (vIssn && (vIssn === target || (normalized && vIssn === normalized))) return false;
      if (vName && vName === target) return false;
      if (vOa && vOa === target) return false;
      return true;
    });
    if (this.venues.length === before) {
      return { ok: false, reason: `Venue "${issnOrName}" is not in the watchlist.` };
    }
    this.version += 1;
    this.setStatus(`Removed "${raw}" from watchlist.`);
    this.render();
    return {
      ok: true,
      removed: before - this.venues.length,
      version: this.version,
      count: this.venues.length,
    };
  }

  clearWatchlist() {
    this.venues = [];
    this.candidates = [];
    this.candidatesQuery = "";
    this.selectedChartKey = null;
    this.version += 1;
    this._clearEpoch += 1;
    this.setError("venue-error", "");
    this.setStatus("Watchlist cleared.");
    this.render();
    return { ok: true, version: this.version };
  }

  /**
   * Pure validation of dossier export arguments (no DOM or state mutations).
   */
  checkExportDossier(args = {}) {
    const label = typeof args.shortlistLabel === "string" ? args.shortlistLabel.trim() : "";
    if (!label) {
      return {
        ok: false,
        reason: "Provide a shortlist label before sealing a venue dossier.",
        field: "shortlistLabel",
      };
    }
    if (label.length > 120) {
      return {
        ok: false,
        reason: "Shortlist label must be 120 characters or fewer.",
        field: "shortlistLabel",
      };
    }
    const scan = this.inspectOutboundText(label);
    if (!scan.safe) {
      return {
        ok: false,
        reason: `Shortlist label blocked by Active Egress Guard: detected ${scan.findings.map((f) => `${f.type} (${f.matchPreview})`).join(", ")}.`,
        field: "shortlistLabel",
        blockedByEgressGuard: true,
        findings: scan.findings,
      };
    }
    if (!this.venues.length) {
      return {
        ok: false,
        reason: "Your venue watchlist is empty. Add at least one journal first.",
        field: "venues",
      };
    }
    if (args.expectedVersion !== this.version) {
      return {
        ok: false,
        reason: `Watchlist changed since last read (expected v${args.expectedVersion}, current v${this.version}). Read ledger state again and retry.`,
        field: "expectedVersion",
      };
    }
    return {
      ok: true,
      shortlistLabel: label,
      version: this.version,
      venueCount: this.venues.length,
      names: this.venues.map((v) => `${v.name} (${v.grade})`),
    };
  }

  shouldSignDossier(args = {}) {
    if (typeof args.sign === "boolean") {
      return args.sign && Boolean(globalThis.crypto?.subtle?.generateKey);
    }
    if (this.dossiers.length > 0) {
      return Boolean(this.dossiers[0].signed) && Boolean(globalThis.crypto?.subtle?.generateKey);
    }
    const toggle = document.getElementById("dossier-ecdsa-toggle");
    const checked = toggle && typeof toggle.checked === "boolean" ? toggle.checked : true;
    return checked && Boolean(globalThis.crypto?.subtle?.generateKey);
  }

  async exportVenueDossier(args = {}) {
    const run = async () => this._exportVenueDossierUnlocked(args);
    const pending = this._sealQueue.then(run, run);
    this._sealQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  async _exportVenueDossierUnlocked(args = {}) {
    this.setError("dossier-error", "");
    const check = this.checkExportDossier(args);
    if (!check.ok) {
      if (check.blockedByEgressGuard) {
        this.checkOutboundEgress(
          "Dossier Seal Label",
          typeof args.shortlistLabel === "string" ? args.shortlistLabel.trim() : "",
        );
      }
      this.setError("dossier-error", check.reason);
      return check;
    }

    if (!globalThis.crypto?.subtle) {
      const reason = "Web Crypto API (globalThis.crypto.subtle) is unavailable in this environment.";
      this.setError("dossier-error", reason);
      this.setStatus("Dossier sealing failed: Web Crypto API unavailable.");
      return { ok: false, reason };
    }

    const expectedVersion = check.version;
    const clearEpochAtStart = this._clearEpoch;
    this.checkOutboundEgress("Dossier Seal Label", check.shortlistLabel);

    if (this.version !== expectedVersion || this._clearEpoch !== clearEpochAtStart || !this.venues.length) {
      const reason = `Watchlist changed before sealing (expected v${expectedVersion}, current v${this.version}). Read ledger state again and retry.`;
      this.setError("dossier-error", reason);
      return { ok: false, reason, field: "expectedVersion" };
    }

    const sealedAt = new Date().toISOString();
    const prevDossierSha256 = this.dossiers.length > 0 ? this.dossiers[0].sha256 : null;

    // Never include local grantCapUsd or privateNotes in sealed dossier payloads.
    const payload = {
      schema: "venueledger-dossier/v2",
      shortlistLabel: check.shortlistLabel,
      sealedAt,
      watchlistVersion: this.version,
      venueCount: check.venueCount,
      prevDossierSha256,
      venues: this.venues.map((v) => ({
        openalexId: v.openalexId || null,
        name: v.name,
        issn: v.issn,
        publisher: v.publisher,
        isOa: v.isOa,
        isInDoaj: v.isInDoaj,
        apcUsd: v.apcUsd,
        apcStatus: v.apcStatus,
        apcLabel: v.apcLabel,
        grade: v.grade,
        category: v.category,
        hIndex: v.hIndex,
        twoYearMeanCitedness: v.twoYearMeanCitedness,
        worksCount: v.worksCount,
        source: v.source || "openalex",
        sourceUrl: v.sourceUrl || null,
        sourceApiUrl: v.sourceApiUrl || null,
        signals: Array.isArray(v.signals) ? [...v.signals] : [],
      })),
    };

    let bundle;
    try {
      let keyPair = null;
      if (this.shouldSignDossier(args)) {
        if (!this.attestationKeyPair) {
          this.attestationKeyPair = await generateAttestationKeyPair();
        }
        keyPair = this.attestationKeyPair;
      }

      bundle = await signArtifact(payload, {
        keyPair,
        prevSha256: prevDossierSha256,
      });
      // Ensure sha256 matches canonical computation
      if (!bundle.sha256) {
        bundle.sha256 = await computeSha256Hex(payload);
      }
    } catch (err) {
      const reason = err?.message || "Cryptographic signing failed (Web Crypto API unavailable).";
      this.setError("dossier-error", reason);
      this.setStatus("Dossier sealing failed.");
      return { ok: false, reason };
    }

    if (this.version !== expectedVersion || this._clearEpoch !== clearEpochAtStart || !this.venues.length) {
      const reason = `Watchlist changed while sealing (expected v${expectedVersion}, current v${this.version}). Read ledger state again and retry.`;
      this.setError("dossier-error", reason);
      this.setStatus("Dossier sealing aborted because watchlist changed.");
      return { ok: false, reason, field: "expectedVersion" };
    }

    const dossier = {
      dossierId: `VL-${bundle.sha256.slice(0, 10).toUpperCase()}`,
      shortlistLabel: check.shortlistLabel,
      venueCount: check.venueCount,
      sealedAt,
      sha256: bundle.sha256,
      prevSha256: bundle.prevSha256,
      prevDossierSha256: bundle.prevSha256,
      algorithm: bundle.algorithm,
      signed: bundle.algorithm === "ECDSA-P256-SHA256",
      payload: bundle.payload,
      bundle,
    };
    this.dossiers.unshift(dossier);
    this.renderDossiers();
    this.setStatus(
      `Sealed Venue Dossier ${dossier.dossierId} (${dossier.algorithm}).`,
    );
    return { ok: true, dossier };
  }

  getChronologicalChainBundles() {
    return [...this.dossiers].reverse().map((d) => d.bundle);
  }

  async verifyDossierJson(rawOrObj, { allowMixedAlgorithms = false } = {}) {
    let parsed = rawOrObj;
    if (typeof rawOrObj === "string") {
      const trimmed = rawOrObj.trim();
      if (!trimmed) {
        return { ok: false, sha256Match: false, reason: "Provide dossier JSON to verify." };
      }
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        return {
          ok: false,
          sha256Match: false,
          reason: `Invalid dossier JSON: ${err?.message || "parse error"}`,
        };
      }
    }

    if (Array.isArray(parsed)) {
      const bundles = parsed.map((item) =>
        item && typeof item === "object" && item.bundle ? item.bundle : item,
      );
      const chainRes = await verifyArtifactChain(bundles, { allowMixedAlgorithms });
      return {
        mode: "chain",
        ...chainRes,
      };
    }

    if (parsed && typeof parsed === "object") {
      const bundle = parsed.bundle && typeof parsed.bundle === "object" ? parsed.bundle : parsed;
      const singleRes = await verifyArtifact(bundle);
      return {
        mode: "single",
        ...singleRes,
      };
    }

    return {
      ok: false,
      sha256Match: false,
      reason: "Dossier JSON must be a bundle object or non-empty array of bundles.",
    };
  }

  async verifyVenueDossier({ dossierJson, dossierId, allowMixedAlgorithms = false } = {}) {
    if (dossierId && !dossierJson) {
      const found = this.dossiers.find((d) => d.dossierId === dossierId);
      if (!found) {
        return { ok: false, sha256Match: false, reason: `Dossier "${dossierId}" was not found.` };
      }
      return this.verifyDossierJson(found.bundle, { allowMixedAlgorithms });
    }
    return this.verifyDossierJson(dossierJson, { allowMixedAlgorithms });
  }

  async verifyDossierInput(rawText) {
    const res = await this.verifyDossierJson(rawText);
    this.renderVerifyResult(res);
    return res;
  }

  async simulateOneByteTamper() {
    const verifyInput = document.getElementById("dossier-verify-input");
    let raw = verifyInput?.value?.trim() || "";
    if (!raw) {
      if (!this.dossiers.length) {
        const res = {
          ok: false,
          reason: "Seal a dossier or paste dossier JSON first to simulate a 1-byte tamper.",
        };
        this.renderVerifyResult(res);
        return res;
      }
      const source =
        this.dossiers.length > 1
          ? this.getChronologicalChainBundles()
          : this.dossiers[0].bundle;
      raw = JSON.stringify(source, null, 2);
    }

    let cloned;
    try {
      cloned = JSON.parse(raw);
    } catch {
      const res = { ok: false, reason: "Cannot tamper invalid JSON input." };
      this.renderVerifyResult(res);
      return res;
    }

    const mutateBundle = (b) => {
      if (!b || typeof b !== "object" || !b.payload || typeof b.payload !== "object") return false;
      const label = String(b.payload.shortlistLabel || "Target");
      const lastChar = label.slice(-1);
      const flipped = lastChar === "X" ? "Y" : "X";
      b.payload.shortlistLabel = `${label.slice(0, -1)}${flipped}`;
      return true;
    };

    const target = Array.isArray(cloned) ? cloned[0] : cloned;
    const unwrapped = target?.bundle && typeof target.bundle === "object" ? target.bundle : target;
    if (!mutateBundle(unwrapped)) {
      const res = { ok: false, reason: "Target JSON does not contain a valid dossier payload." };
      this.renderVerifyResult(res);
      return res;
    }

    const tamperedJson = JSON.stringify(cloned, null, 2);
    if (verifyInput) verifyInput.value = tamperedJson;
    return this.verifyDossierInput(tamperedJson);
  }

  downloadJson(filename, data) {
    if (typeof document === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
      return;
    }
    try {
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      // Non-browser environment.
    }
  }

  setStatus(text) {
    const el = document.getElementById("venue-status");
    if (el) el.textContent = text;
  }

  setError(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  render() {
    const tag = document.getElementById("venue-version-tag");
    if (tag) tag.textContent = `Watchlist v${this.version}`;
    this.renderCandidates();
    this.renderKpis();
    this.renderVenues();
    this.renderChart();
    this.renderVaultStatus();
    this.renderEgressLog();
    this.renderDossiers();
  }

  renderKpis() {
    const kpis = this.computeKpis();
    const checkedEl = document.getElementById("kpi-checked");
    if (checkedEl) checkedEl.textContent = String(kpis.checkedCount);
    const doajEl = document.getElementById("kpi-doaj");
    if (doajEl) doajEl.textContent = String(kpis.doajCount);
    const diamondEl = document.getElementById("kpi-diamond");
    if (diamondEl) diamondEl.textContent = String(kpis.diamondCount);
    const apcEl = document.getElementById("kpi-apc");
    if (apcEl) {
      apcEl.textContent =
        kpis.medianApcUsd !== null ? `$${kpis.medianApcUsd.toLocaleString("en-US")}` : "n/a";
    }
    const apcSubEl = document.getElementById("kpi-apc-sub");
    if (apcSubEl) {
      apcSubEl.textContent =
        kpis.avgApcUsd !== null
          ? `Avg: $${kpis.avgApcUsd.toLocaleString("en-US")} (${kpis.reportedApcCount} reported)`
          : "Avg: n/a";
    }
  }

  renderCandidates() {
    const box = document.getElementById("venue-candidates");
    if (!box) return;
    box.textContent = "";
    if (!this.candidates.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const label = document.createElement("span");
    label.className = "sample-label";
    label.textContent = `Other OpenAlex matches for "${this.candidatesQuery}":`;
    box.append(label);

    for (const cand of this.candidates) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-chip";
      const apcHint =
        cand.apcUsd === 0
          ? "$0"
          : cand.apcUsd !== null
            ? `$${cand.apcUsd.toLocaleString("en-US")}`
            : "APC?";
      btn.textContent = `${cand.name}${cand.issn ? ` (${cand.issn})` : ""} · ${cand.grade} · ${apcHint}`;
      btn.addEventListener("click", () => {
        this.addResolvedVenue(cand);
      });
      box.append(btn);
    }
  }

  renderVaultStatus() {
    const el = document.getElementById("vault-boundary-status");
    if (!el) return;
    const parts = [];
    if (this.grantCapUsd !== null) {
      parts.push(`Cap $${this.grantCapUsd.toLocaleString("en-US")} USD`);
    }
    if (this.privateNotes.trim()) {
      parts.push(`Private notes (${this.privateNotes.trim().length} chars)`);
    }
    el.textContent = parts.length
      ? `Local vault active: ${parts.join(" · ")} · Never sent externally.`
      : "Vault empty · Protected by Active Egress Guard.";
  }

  renderEgressLog() {
    const countsEl = document.getElementById("egress-counts");
    if (countsEl) {
      countsEl.textContent = `${this.egressCounts.allowed} allowed · ${this.egressCounts.blocked} blocked`;
    }
    const list = document.getElementById("egress-log-list");
    if (!list) return;
    list.textContent = "";
    if (!this.egressLog.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No outbound checks recorded yet.";
      list.append(empty);
      return;
    }
    for (const item of this.egressLog.slice(0, 8)) {
      const row = document.createElement("div");
      row.className = `egress-item ${item.safe ? "egress-allowed" : "egress-blocked"}`;
      const badge = document.createElement("strong");
      badge.textContent = item.safe ? "ALLOWED" : "BLOCKED";
      const desc = document.createElement("span");
      desc.textContent = item.safe
        ? ` ${item.destination} (${item.timestamp.slice(11, 19)} UTC)`
        : ` ${item.destination} — ${item.findings.map((f) => `${f.type}: ${f.matchPreview}`).join(", ")}`;
      row.append(badge, desc);
      list.append(row);
    }
  }

  renderVenues() {
    const list = document.getElementById("venue-list");
    if (!list) return;
    list.textContent = "";
    if (!this.venues.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent =
        "No venues checked yet. Look up a journal above to compare OA, DOAJ, and APC transparency.";
      list.append(empty);
      return;
    }

    const cgHref = document.getElementById("citeguard-link")?.href || "http://127.0.0.1:8080/";

    for (const v of this.venues) {
      const card = document.createElement("article");
      card.className = "venue-card";

      const top = document.createElement("div");
      top.className = "venue-top";
      const h3 = document.createElement("h3");
      h3.className = "venue-title";
      h3.textContent = `${v.name}${v.issn ? ` (ISSN ${v.issn})` : ""}`;

      const badges = document.createElement("div");
      badges.className = "venue-badges";
      const grade = document.createElement("span");
      grade.className = "grade-pill";
      grade.textContent = `Grade ${v.grade}`;
      badges.append(grade);

      if (this.grantCapUsd !== null) {
        const bPill = document.createElement("span");
        if (typeof v.apcUsd === "number") {
          const within = v.apcUsd <= this.grantCapUsd;
          bPill.className = `budget-pill ${within ? "budget-ok" : "budget-over"}`;
          bPill.textContent = within
            ? `Within $${this.grantCapUsd.toLocaleString("en-US")} cap`
            : `Exceeds cap by $${(v.apcUsd - this.grantCapUsd).toLocaleString("en-US")}`;
        } else {
          bPill.className = "budget-pill budget-unknown";
          bPill.textContent = "APC unverified vs cap";
        }
        badges.append(bPill);
      }

      top.append(h3, badges);

      const grid = document.createElement("div");
      grid.className = "venue-grid";
      const mkMetric = (lbl, val) => {
        const box = document.createElement("div");
        box.className = "metric";
        const l = document.createElement("div");
        l.className = "metric-lbl";
        l.textContent = lbl;
        const valEl = document.createElement("div");
        valEl.className = "metric-val";
        valEl.textContent = val;
        box.append(l, valEl);
        return box;
      };

      const oaText = v.isOa === null ? "Unknown" : v.isOa ? "Yes" : "No / Hybrid";
      const doajText = v.isInDoaj === null ? "Unknown" : v.isInDoaj ? "Verified" : "No";
      const apcText =
        v.apcUsd === 0
          ? "$0 (Verified)"
          : v.apcUsd !== null
            ? `$${v.apcUsd.toLocaleString("en-US")} USD`
            : v.apcStatus === "UNKNOWN"
              ? "Unknown"
              : "Not reported";
      const citedText = v.twoYearMeanCitedness !== null ? String(v.twoYearMeanCitedness) : "n/a";

      grid.append(
        mkMetric("Open Access", oaText),
        mkMetric("DOAJ Listed", doajText),
        mkMetric("Published APC", apcText),
        mkMetric("2-Yr Citedness", citedText),
      );

      const ul = document.createElement("ul");
      ul.className = "venue-signals";
      for (const s of v.signals || []) {
        const li = document.createElement("li");
        li.textContent = s;
        ul.append(li);
      }

      const actions = document.createElement("div");
      actions.className = "venue-actions";
      const left = document.createElement("span");
      left.textContent = `Publisher: ${v.publisher}`;
      if (v.homepageUrl) {
        left.append(" · ");
        const a = document.createElement("a");
        a.href = v.homepageUrl;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = "Journal Home ↗";
        left.append(a);
      }
      left.append(" · ");
      const cgAnchor = document.createElement("a");
      try {
        cgAnchor.href = new URL(`?query=${encodeURIComponent(v.issn || v.name)}`, cgHref).href;
      } catch {
        cgAnchor.href = `${cgHref}?query=${encodeURIComponent(v.issn || v.name)}`;
      }
      cgAnchor.target = "_blank";
      cgAnchor.rel = "noopener noreferrer";
      cgAnchor.textContent = "Audit Sample / Recent DOIs on CiteGuard Desk ↗";
      left.append(cgAnchor);

      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "btn-remove";
      rm.textContent = "Remove";
      rm.addEventListener("click", () => this.removeVenue(v.issn || v.name));
      actions.append(left, rm);

      card.append(top, grid, ul, actions);
      list.append(card);
    }
  }

  renderChart() {
    const container = document.getElementById("chart-container");
    if (!container) return;
    container.textContent = "";

    if (!this.venues.length || typeof document.createElementNS !== "function") {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = this.venues.length
        ? `${this.venues.length} venue(s) ready in comparison chart.`
        : "Add one or more journals to compare APC USD fees and transparency grades.";
      container.append(empty);
      return;
    }

    const numericValues = this.venues
      .map((v) => v.apcUsd)
      .filter((n) => typeof n === "number" && Number.isFinite(n));
    const maxData = Math.max(
      1000,
      ...numericValues,
      this.grantCapUsd !== null ? this.grantCapUsd : 0,
    );

    const width = 460;
    const labelW = 148;
    const barMaxW = 225;
    const rowH = 38;
    const topPad = 24;
    const bottomPad = 28;
    const height = Math.max(120, topPad + this.venues.length * rowH + bottomPad);

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Journal APC USD comparison bar chart");

    const colorForVenue = (v) => {
      if (v.category === "DIAMOND_OA") return "#047857";
      if (v.category === "VERIFIED_DOAJ_OA" || v.category === "DOAJ_OA_APC_UNREPORTED") return "#1e3a8a";
      if (v.category === "OA_NOT_IN_DOAJ") return "#b45309";
      if (v.category === "CROSSREF_PARTIAL_METADATA" || v.grade === "U") return "#64748b";
      return "#475569";
    };

    if (this.grantCapUsd !== null) {
      const capX = labelW + Math.min(barMaxW, (this.grantCapUsd / maxData) * barMaxW);
      const capLine = document.createElementNS(SVG_NS, "line");
      capLine.setAttribute("x1", String(capX));
      capLine.setAttribute("y1", "12");
      capLine.setAttribute("x2", String(capX));
      capLine.setAttribute("y2", String(height - bottomPad + 4));
      capLine.setAttribute("stroke", "#dc2626");
      capLine.setAttribute("stroke-width", "1.5");
      capLine.setAttribute("stroke-dasharray", "4,3");
      const capLbl = document.createElementNS(SVG_NS, "text");
      capLbl.setAttribute("x", String(Math.min(width - 80, capX + 4)));
      capLbl.setAttribute("y", "14");
      capLbl.setAttribute("font-size", "9.5");
      capLbl.setAttribute("font-weight", "700");
      capLbl.setAttribute("fill", "#dc2626");
      capLbl.textContent = `Local Cap $${this.grantCapUsd.toLocaleString("en-US")}`;
      svg.append(capLine, capLbl);
    }

    this.venues.forEach((v, idx) => {
      const y = topPad + idx * rowH;
      const g = document.createElementNS(SVG_NS, "g");
      g.setAttribute("tabindex", "0");
      g.setAttribute("role", "button");
      g.setAttribute("aria-label", `${v.name}: Grade ${v.grade}, ${v.apcLabel || "APC unreported"}`);
      g.style.cursor = "pointer";

      const titleEl = document.createElementNS(SVG_NS, "title");
      titleEl.textContent = `${v.name} (${v.issn || "no ISSN"}) — Grade ${v.grade} · ${v.apcLabel || "APC unreported"} · ${v.explanation || ""}`;
      g.append(titleEl);

      const label = document.createElementNS(SVG_NS, "text");
      label.setAttribute("x", "6");
      label.setAttribute("y", String(y + 18));
      label.setAttribute("font-size", "10.5");
      label.setAttribute("font-weight", "600");
      label.setAttribute("fill", "#111827");
      label.textContent = v.name.length > 21 ? `${v.name.slice(0, 20)}…` : v.name;
      g.append(label);

      const fill = colorForVenue(v);
      const isZero = v.apcUsd === 0;
      const isNull = v.apcUsd === null;
      const barW = isNull
        ? 92
        : isZero
          ? 8
          : Math.max(12, Math.round((v.apcUsd / maxData) * barMaxW));

      const rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("x", String(labelW));
      rect.setAttribute("y", String(y + 5));
      rect.setAttribute("width", String(barW));
      rect.setAttribute("height", "20");
      rect.setAttribute("rx", "4");
      rect.setAttribute("fill", isNull ? "#e2e8f0" : fill);
      if (isNull) {
        rect.setAttribute("stroke", fill);
        rect.setAttribute("stroke-width", "1.5");
        rect.setAttribute("stroke-dasharray", "3,2");
      }
      g.append(rect);

      const valText = document.createElementNS(SVG_NS, "text");
      valText.setAttribute("x", String(labelW + barW + 6));
      valText.setAttribute("y", String(y + 19));
      valText.setAttribute("font-size", "10");
      valText.setAttribute("font-weight", "700");
      valText.setAttribute("fill", isNull ? "#475569" : "#1e293b");
      valText.textContent =
        isZero
          ? `$0 · ${v.grade}`
          : isNull
            ? `Unreported · ${v.grade}`
            : `$${v.apcUsd.toLocaleString("en-US")} · ${v.grade}`;
      g.append(valText);

      const inspect = () => {
        this.selectedChartKey = v.issn || v.name;
        const noteEl = document.getElementById("chart-inspect-note");
        if (noteEl) {
          noteEl.textContent = `${v.name} (Grade ${v.grade}): ${v.explanation || v.signals?.[0] || ""}`;
        }
      };
      g.addEventListener("click", inspect);
      g.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault?.();
          inspect();
        }
      });

      svg.append(g);
    });

    container.append(svg);

    const legend = document.createElement("div");
    legend.className = "chart-legend";
    const items = [
      ["#047857", "$0 Diamond OA"],
      ["#1e3a8a", "DOAJ OA"],
      ["#b45309", "OA Not in DOAJ"],
      ["#475569", "Sub / Hybrid"],
      ["#cbd5e1", "APC Unreported / U"],
    ];
    for (const [color, text] of items) {
      const span = document.createElement("span");
      span.className = "legend-item";
      const dot = document.createElement("span");
      dot.className = "legend-dot";
      dot.style.background = color;
      span.append(dot, text);
      legend.append(span);
    }
    container.append(legend);
  }

  renderDossiers() {
    const chainBtn = document.getElementById("export-chain-btn");
    if (chainBtn) chainBtn.disabled = this.dossiers.length === 0;

    const list = document.getElementById("dossier-list");
    if (!list) return;
    list.textContent = "";
    if (!this.dossiers.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No dossiers sealed yet.";
      list.append(empty);
      return;
    }

    for (const d of this.dossiers) {
      const card = document.createElement("div");
      card.className = "dossier-card";

      const head = document.createElement("div");
      head.className = "dossier-head";
      const strong = document.createElement("strong");
      strong.textContent = `${d.dossierId} · ${d.shortlistLabel}`;
      const algo = document.createElement("span");
      algo.className = "tag";
      algo.textContent = d.algorithm || "SHA-256";
      head.append(strong, algo);

      const info = document.createElement("div");
      info.textContent = `${d.venueCount} venue(s) · ${d.sealedAt}${d.prevSha256 ? ` · chained to ${d.prevSha256.slice(0, 10)}…` : " · genesis"}`;

      const hash = document.createElement("div");
      hash.className = "receipt-hash";
      hash.textContent = `SHA-256: ${d.sha256}`;

      const actions = document.createElement("div");
      actions.className = "dossier-actions";

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "btn-ghost";
      dlBtn.textContent = "Download JSON";
      dlBtn.addEventListener("click", () => {
        this.downloadJson(`${d.dossierId.toLowerCase()}.json`, d.bundle);
      });

      const verifyBtn = document.createElement("button");
      verifyBtn.type = "button";
      verifyBtn.className = "btn-ghost";
      verifyBtn.textContent = "Verify";
      verifyBtn.addEventListener("click", async () => {
        const text = JSON.stringify(d.bundle, null, 2);
        const input = document.getElementById("dossier-verify-input");
        if (input) input.value = text;
        await this.verifyDossierInput(text);
      });

      const tamperBtn = document.createElement("button");
      tamperBtn.type = "button";
      tamperBtn.className = "btn-ghost";
      tamperBtn.textContent = "1-Byte Tamper Test";
      tamperBtn.addEventListener("click", async () => {
        const text = JSON.stringify(d.bundle, null, 2);
        const input = document.getElementById("dossier-verify-input");
        if (input) input.value = text;
        await this.simulateOneByteTamper();
      });

      actions.append(dlBtn, verifyBtn, tamperBtn);
      card.append(head, info, hash, actions);
      list.append(card);
    }
  }

  renderVerifyResult(res) {
    const el = document.getElementById("dossier-verify-result");
    if (!el) return;
    el.textContent = "";
    if (!res) return;
    el.className = `verify-result ${res.ok ? "verify-pass" : "verify-fail"}`;
    if (res.mode === "chain") {
      el.textContent = res.ok
        ? `PASS — Verified ${res.results.length} chained dossier(s) (${res.signatureStatus}).`
        : `FAIL — Chain broken at index ${res.brokenAtIndex ?? "?"}: ${res.reason || "verification failed"}`;
    } else {
      const sigTxt =
        res.signatureVerified === true
          ? "ECDSA P-256 signature valid"
          : res.signatureVerified === false
            ? "ECDSA signature INVALID"
            : "SHA-256 only";
      el.textContent = res.ok
        ? `PASS — Canonical SHA-256 matched (${sigTxt}).`
        : `FAIL — ${res.reason || "Integrity verification failed"}`;
    }
  }
}

export class App {
  static page = new VenueLedgerPage();
}
