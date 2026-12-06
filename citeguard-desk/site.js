// Mounts the Open Agentic Web browser runtime inside CiteGuard Desk.
import { App } from "./js/desk-app.js";

const WALKTHROUGH_STEPS = [
  {
    title: "1. Multi-Agent Triage (citeguard_assistant -> retraction_auditor)",
    summary: "Visitor asks to audit DOI 10.1016/j.socscimed.2019.112552. The front agent delegates to retraction_auditor via plain request text with empty sly_data forwarding.",
    trace: `delegate -> retraction_auditor(request="Audit DOI 10.1016/j.socscimed.2019.112552")\nwebsite_audit_doi -> OpenAlex + Crossref (2nd-hop batch scan: 45 refs/chunk)`,
  },
  {
    title: "2. Active Egress Privacy Guard & 2nd-Hop Detection",
    summary: "Private notes in #private-notes remain strictly local. Any query containing emails, API keys, or >=18 chars overlapping private notes is blocked before fetch().",
    trace: `verdict: CONTAMINATED_2ND_HOP (score 42/100)\ndetected_retracted_ref: 10.1016/S0140-6736(97)11096-0\negress_guard: PASS (0 private tokens leaked)`,
  },
  {
    title: "3. Cross-Origin Consent Card (CiteGuard Desk -> VenueLedger)",
    summary: "Before contacting partner VenueLedger for journal DOAJ/APC economics (ISSN 0277-9536), the browser pauses on an accessible Consent Card showing the first 140 chars.",
    trace: `consent_request -> peer="VenueLedger" origin="http://localhost:8081"\nrequest="What is the DOAJ, Open Access, and APC status for ISSN 0277-9536?"`,
  },
  {
    title: "4. Partner Bridge Read Execution",
    summary: "After visitor approval, VenueLedger's bridge runs read-only lookup_venue and returns verified DOAJ / APC facts (explicitly separating $0 Diamond OA from unreported APC).",
    trace: `venueledger_desk -> bridge.lookup_venue(issn="0277-9536")\nreply: Hybrid subscription venue (Grade C) · Link included from website_get_desk_state`,
  },
  {
    title: "5. Irreversible Seal Dialog & 1-Byte Tamper Verification",
    summary: "privacy_receipt_specialist calls website_seal_integrity_receipt, opening the site's native <dialog> confirmation. Sealing produces a hash-chained ECDSA P-256 / SHA-256 receipt.",
    trace: `algorithm: ECDSA-P256-SHA256\nprevSha256: null (Genesis)\nverify_integrity_receipt(tampered) -> { ok: false, sha256Match: false }`,
  },
];

export class AssistantMount {
  static GREETING = "I coordinate CiteGuard Desk's multi-agent team to audit scholarly DOIs or BibTeX lists for retractions and 2nd-hop contamination, ask VenueLedger about journal Open Access and DOAJ transparency, add or remove papers on this desk, and seal or tamper-verify SHA-256 / ECDSA citation integrity receipts.";

  static DIALOGS = {
    seal_integrity_receipt: {
      title: "Seal this SHA-256 / ECDSA Citation Integrity Receipt?",
      sentence: "This permanently records a verifiable hash-chained SHA-256 / ECDSA integrity receipt for the papers currently on your desk.",
      confirm: "Seal Integrity Receipt",
      decline: "Keep Editing List",
    },
  };

  static walkthroughIndex = 0;
  static walkthroughTimer = null;

  static async start() {
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    AssistantMount.initWalkthrough();

    try {
      const { boot } = await import("./runtime/index.js");
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      AssistantMount.engine = booted.engine;
      AssistantMount.defaultReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = AssistantMount.review;
      AssistantMount.defaultConsent = booted.engine.onConsent;
      booted.engine.onConsent = AssistantMount.consent;
      AssistantMount.installConsentGuard(booted.engine);

      booted.engine.trace?.addEventListener?.("event", (ev) => {
        const d = ev?.detail;
        if (!d || d.kind !== "model_call" || d.phase !== "end") return;
        if (typeof App.page?.recordEgressEvent !== "function") return;
        const isLocal = Boolean(d.mock || d.routeKind === "browser-mock");
        App.page.recordEgressEvent({
          scope: isLocal ? "local-only" : "cross-origin",
          status: isLocal ? "local" : "allowed",
          destination: isLocal
            ? "Browser Mock LLM (Local)"
            : `LLM Provider (${d.routerHost || "BYOK"})`,
          action: "Assistant model turn",
          dataShared: isLocal
            ? "None — local browser simulation"
            : `Chat turn + public desk state (model: ${d.model || "configured"})`,
          localOnlyKept: "Private notes excluded; API key stays browser-local",
        });
      });

      const manifest = booted.engine?.top?.manifest;
      AssistantMount.renderSampleQueries(manifest);

      const needsKey = !booted.engine.mockLLM
        && (!booted.engine.byokKey || booted.engine.byokKey === "demo");
      if (status) {
        status.textContent = needsKey
          ? "Assistant ready for BYOK or local Ollama (click AI model settings below, or open the Zero-Key Recorded Walkthrough above). The audit workbench works immediately with zero keys."
          : "Assistant connected to CiteGuard Desk.";
      }
      if (!needsKey) {
        AssistantMount.greet();
      }
      return booted.engine;
    } catch (error) {
      if (status) {
        status.textContent = "The assistant could not load. You can still use the audit workbench and Zero-Key Recorded Walkthrough above directly.";
      }
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  static renderSampleQueries(manifest) {
    const bar = document.getElementById("assistant-sample-queries");
    if (!bar) return;
    const queries = manifest?.networks?.[0]?.sample_queries;
    if (!Array.isArray(queries) || !queries.length) return;
    bar.textContent = "";
    for (const query of queries) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sample-query-chip";
      btn.textContent = query;
      btn.addEventListener("click", () => {
        const input = document.querySelector("#ns-input");
        if (input) {
          input.value = query;
          input.focus();
        }
      });
      bar.append(btn);
    }
  }

  static renderWalkthroughStep() {
    const stage = document.getElementById("walkthrough-stage");
    const label = document.getElementById("walkthrough-step-label");
    if (!stage || !label) return;
    const step = WALKTHROUGH_STEPS[AssistantMount.walkthroughIndex] || WALKTHROUGH_STEPS[0];
    label.textContent = `Step ${AssistantMount.walkthroughIndex + 1} of ${WALKTHROUGH_STEPS.length}`;
    stage.textContent = "";
    const h4 = document.createElement("h4");
    h4.textContent = step.title;
    const p = document.createElement("p");
    p.textContent = step.summary;
    const pre = document.createElement("pre");
    pre.textContent = step.trace;
    stage.append(h4, p, pre);
  }

  static stopWalkthroughTimer() {
    if (AssistantMount.walkthroughTimer !== null) {
      clearInterval(AssistantMount.walkthroughTimer);
      AssistantMount.walkthroughTimer = null;
    }
    const playBtn = document.getElementById("walkthrough-play-btn");
    if (playBtn) playBtn.textContent = "Auto-Play";
  }

  static initWalkthrough() {
    const toggleBtn = document.getElementById("walkthrough-toggle-btn");
    const drawer = document.getElementById("walkthrough-drawer");
    const prevBtn = document.getElementById("walkthrough-prev-btn");
    const nextBtn = document.getElementById("walkthrough-next-btn");
    const playBtn = document.getElementById("walkthrough-play-btn");
    const resetBtn = document.getElementById("walkthrough-reset-btn");

    AssistantMount.renderWalkthroughStep();

    if (toggleBtn && drawer) {
      toggleBtn.setAttribute("aria-controls", "walkthrough-drawer");
      toggleBtn.setAttribute("aria-expanded", String(!drawer.hidden));
      toggleBtn.addEventListener("click", () => {
        drawer.hidden = !drawer.hidden;
        toggleBtn.setAttribute("aria-expanded", String(!drawer.hidden));
        if (drawer.hidden) {
          AssistantMount.stopWalkthroughTimer();
        }
      });
    }
    if (prevBtn) {
      prevBtn.addEventListener("click", () => {
        AssistantMount.stopWalkthroughTimer();
        AssistantMount.walkthroughIndex =
          (AssistantMount.walkthroughIndex - 1 + WALKTHROUGH_STEPS.length) % WALKTHROUGH_STEPS.length;
        AssistantMount.renderWalkthroughStep();
      });
    }
    if (nextBtn) {
      nextBtn.addEventListener("click", () => {
        AssistantMount.stopWalkthroughTimer();
        AssistantMount.walkthroughIndex = (AssistantMount.walkthroughIndex + 1) % WALKTHROUGH_STEPS.length;
        AssistantMount.renderWalkthroughStep();
      });
    }
    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        AssistantMount.stopWalkthroughTimer();
        AssistantMount.walkthroughIndex = 0;
        AssistantMount.renderWalkthroughStep();
      });
    }
    if (playBtn) {
      playBtn.addEventListener("click", () => {
        if (AssistantMount.walkthroughTimer !== null) {
          AssistantMount.stopWalkthroughTimer();
          return;
        }
        playBtn.textContent = "Pause Replay";
        AssistantMount.walkthroughTimer = setInterval(() => {
          AssistantMount.walkthroughIndex = (AssistantMount.walkthroughIndex + 1) % WALKTHROUGH_STEPS.length;
          AssistantMount.renderWalkthroughStep();
        }, 2800);
      });
    }
  }

  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) {
      first.textContent = AssistantMount.GREETING;
    }
  }

  static async review(items) {
    let confirmed = false;
    const pageOrigin = new URL(document.URL).origin;
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin && Object.hasOwn(AssistantMount.DIALOGS, item.action)) {
          throw new Error(`Nothing ran. "${AssistantMount.DIALOGS[item.action].confirm}" needs its own confirmation, so ask the assistant to do that on its own.`);
        }
      }
    }
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action)) {
      const content = AssistantMount.dialogContent(items[0]);
      if (content.refusal) {
        throw new Error(content.refusal);
      }
      confirmed = await new Promise(AssistantMount.openDialog.bind(null, content));
    } else {
      confirmed = await AssistantMount.defaultReview(items);
    }
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  static installConsentGuard(engine) {
    if (!engine || typeof engine.requestConsent !== "function" || engine._citeguardConsentGuarded) {
      return;
    }
    const rawRequestConsent = engine.requestConsent.bind(engine);
    engine.requestConsent = async (info) => {
      const reqText = String(info?.requestText || "");
      if (reqText && typeof App.page?.checkOutboundEgress === "function") {
        const guard = App.page.checkOutboundEgress(reqText, {
          destination: info?.peerLabel || info?.peerOrigin || "Partner Site",
          action: "Partner consent request",
          scope: "cross-origin",
          mutateDom: true,
          recordLog: true,
        });
        if (!guard.ok) {
          return "decline";
        }
      }
      const hadAlways = engine.consent?.get?.(info?.peerOrigin) === "always";
      const decision = await rawRequestConsent(info);
      if (hadAlways && decision === "allow" && typeof App.page?.recordEgressEvent === "function") {
        App.page.recordEgressEvent({
          scope: "cross-origin",
          status: "allowed",
          destination: info?.peerLabel || info?.peerOrigin || "Partner Site",
          action: "Partner delegation (always-allowed)",
          dataShared: `Approved via cached "always" consent (${reqText.slice(0, 80)})`,
          localOnlyKept: "Private notes & sly_data withheld",
        });
      }
      return decision;
    };
    engine._citeguardConsentGuarded = true;
  }

  static async consent(info) {
    if (info?.requestText && typeof App.page?.checkOutboundEgress === "function") {
      const guard = App.page.checkOutboundEgress(info.requestText, {
        destination: info.peerLabel || info.peerOrigin || "Partner Site",
        action: "Partner consent request",
        scope: "cross-origin",
        mutateDom: true,
        recordLog: true,
      });
      if (!guard.ok) {
        return "decline";
      }
    }

    const answer = AssistantMount.defaultConsent(info);
    AssistantMount.focusConsentCard();
    const decision = await answer;
    if (typeof App.page?.recordEgressEvent === "function") {
      const allowed = decision === "allow" || decision === "always";
      App.page.recordEgressEvent({
        scope: "cross-origin",
        status: allowed ? "allowed" : "blocked",
        destination: info?.peerLabel || info?.peerOrigin || "Partner Site",
        action: "Partner delegation",
        dataShared: allowed
          ? `Approved via Consent Card (${String(info?.requestText || "").slice(0, 80)})`
          : "Declined by visitor on Consent Card",
        localOnlyKept: "Private notes & sly_data withheld",
      });
    }
    AssistantMount.keepFocusInChat();
    return decision;
  }

  static focusConsentCard() {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    const title = card ? card.querySelector(".ns-consent-title") : null;
    if (!title) return;
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", title.textContent);
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("#agent-app")) {
      return;
    }
    title.tabIndex = -1;
    title.focus();
  }

  static dialogContent(item) {
    let details = {};
    try {
      details = AssistantMount.reviewDetails(item.action, item.arguments) || {};
    } catch (error) {
      console.error("Could not add details to the confirmation dialog", error);
    }
    return {
      ...AssistantMount.DIALOGS[item.action],
      details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`,
    };
  }

  static reviewDetails(action, args) {
    if (action === "seal_integrity_receipt") {
      const check = App.page.checkSealReceipt(args);
      if (!check.ok) {
        return { refusal: check.reason };
      }
      return {
        "Manuscript label": check.manuscriptLabel,
        "Audited papers": `${check.paperCount} total (${check.retractedCount} retracted, ${check.contaminatedCount} 2nd-hop risk, ${check.cleanCount} clean)`,
        "DOIs included": check.dois.join(", "),
        "Audit list version": `v${check.version}`,
        "Signing mode": check.signingMode,
        "Hash chain": check.prevSha256 ? `Links to ${check.prevSha256.slice(0, 16)}…` : "Genesis receipt (null)",
        "Privacy boundary": "Private reviewer notes are excluded from the receipt.",
      };
    }
    return {};
  }

  static openDialog(content, resolve) {
    const dialog = document.createElement("dialog");
    dialog.className = "assistant-review";
    dialog.setAttribute("aria-labelledby", "assistant-review-title");
    const heading = document.createElement("h2");
    heading.id = "assistant-review-title";
    heading.textContent = content.title;
    heading.tabIndex = -1;
    heading.autofocus = true;
    const sentence = document.createElement("p");
    sentence.textContent = content.sentence;
    dialog.append(heading, sentence);

    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);

    const entries = Object.entries(content.details);
    if (entries.length) {
      const list = document.createElement("dl");
      for (const [label, value] of entries) {
        const term = document.createElement("dt");
        term.textContent = label;
        const desc = document.createElement("dd");
        desc.textContent = String(value);
        list.append(term, desc);
      }
      dialog.append(list);
    } else {
      exact.open = true;
    }

    const confirmButton = document.createElement("button");
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", dialog.close.bind(dialog, "confirm"));
    const declineButton = document.createElement("button");
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", dialog.close.bind(dialog, "decline"));
    dialog.addEventListener("close", AssistantMount.finishDialog.bind(null, dialog, resolve));
    dialog.append(exact, confirmButton, declineButton);
    document.body.append(dialog);
    dialog.showModal();
  }

  static finishDialog(dialog, resolve) {
    dialog.remove();
    resolve(dialog.returnValue === "confirm");
  }

  static keepFocusInChat() {
    if (document.activeElement === document.body || document.activeElement === null) {
      document.querySelector("#ns-input")?.focus();
    }
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined" && document.querySelector("#agent-app")) {
  void AssistantMount.start();
}
