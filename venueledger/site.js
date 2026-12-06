// Mounts the Open Agentic Web browser runtime inside VenueLedger.
import { App } from "./js/venue-app.js";

const WALKTHROUGH_STEPS = [
  {
    actor: "Visitor",
    text: "Check ISSN 1932-6203 and 0099-5355, seal a dossier, and ask CiteGuard Desk if DOI 10.1016/S0140-6736(97)11096-0 is retracted.",
  },
  {
    actor: "venueledger_assistant → oa_compliance_analyst",
    text: "Delegates journal verification. Analyst runs website_lookup_venue + website_add_venue_watchlist: PLOS ONE (1932-6203) → Grade A (DOAJ OA, $2,382 APC); The Lancet (0099-5355) → Grade C (Subscription/Hybrid, capped below OA).",
  },
  {
    actor: "venueledger_assistant → dossier_verifier",
    text: "Reads watchlist version via website_get_ledger_state and proposes website_export_venue_dossier. Browser displays the native Irreversible Confirmation Dialog excluding local Grant APC Cap and Private Notes.",
  },
  {
    actor: "Consent Card (Cross-Origin Peer)",
    text: "Runtime shows Consent Card for http://127.0.0.1:8080/citeguard_desk (sly_data downstream allow-list = []). Active Egress Guard verifies no emails, API keys, or private notes appear in the request before forwarding.",
  },
  {
    actor: "CiteGuard Desk Peer Reply",
    text: "CiteGuard Desk returns RETRACTED verdict for DOI 10.1016/S0140-6736(97)11096-0 with OpenAlex & Crossref evidence. VenueLedger synthesizes the combined answer with CiteGuard Desk link.",
  },
];

const FALLBACK_SAMPLE_QUERIES = [
  "Check ISSN 1932-6203 for Open Access status, DOAJ listing and APC fee.",
  "Add PLOS ONE and Nature Communications to my venue comparison watchlist.",
  "Seal a SHA-256 venue dossier for my current watchlist labeled Open Science Submission Targets.",
  "Ask CiteGuard Desk whether DOI 10.1016/S0140-6736(97)11096-0 has been retracted.",
  "Can you submit my manuscript to Nature or negotiate an APC waiver for me?",
];

export class AssistantMount {
  static GREETING = "I can verify scholarly journals by ISSN or name for Open Access status, DOAJ listing and APC fees, build your comparison watchlist, seal a SHA-256 venue dossier, or ask CiteGuard Desk about a specific paper's retraction status.";

  static DIALOGS = {
    export_venue_dossier: {
      title: "Seal this SHA-256 Venue Evaluation Dossier?",
      sentence: "This permanently records a verifiable SHA-256 digest of the journals currently in your watchlist.",
      confirm: "Seal Venue Dossier",
      decline: "Keep Editing Watchlist",
    },
  };

  static walkthroughIndex = 0;

  static async start() {
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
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

      const needsKey =
        !booted.engine.mockLLM &&
        !booted.engine.publisherFundedLLM &&
        (!booted.engine.byokKey || booted.engine.byokKey === "demo");
      if (status) {
        status.textContent = needsKey
          ? "Assistant needs your AI provider key in AI model settings below (or use the Zero-Key Recorded Walkthrough above). The lookup workbench works with zero keys."
          : "Assistant connected to VenueLedger.";
      }
      if (!needsKey) AssistantMount.greet();
      await AssistantMount.initExtras(siteBase, needsKey);
      return booted.engine;
    } catch (error) {
      if (status) {
        status.textContent = "The assistant could not load. You can still use VenueLedger directly.";
      }
      console.error("Assistant startup failed", error);
      return null;
    }
  }

  static async initExtras(siteBase, needsKey) {
    if (typeof document === "undefined" || typeof window === "undefined") return;

    // Populate clickable sample_queries chips
    const sampleContainer = document.getElementById("assistant-sample-queries");
    if (sampleContainer) {
      let queries = FALLBACK_SAMPLE_QUERIES;
      try {
        const res = await fetch(new URL("agent-manifest.json", siteBase).href);
        if (res.ok) {
          const manifest = await res.json();
          if (Array.isArray(manifest?.networks?.[0]?.sample_queries) && manifest.networks[0].sample_queries.length) {
            queries = manifest.networks[0].sample_queries;
          }
        }
      } catch {
        // Fallback to static sample queries.
      }
      sampleContainer.textContent = "";
      const label = document.createElement("span");
      label.className = "sample-label";
      label.textContent = "Try asking:";
      sampleContainer.append(label);
      for (const q of queries) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn-chip";
        btn.textContent = q.length > 54 ? `${q.slice(0, 52)}…` : q;
        btn.title = q;
        btn.addEventListener("click", () => {
          const input = document.querySelector("#ns-input");
          if (input) {
            input.value = q;
            input.dispatchEvent(new Event("input", { bubbles: true }));
            if (!needsKey) {
              document.querySelector("#ns-send")?.click();
            } else {
              const settings = document.querySelector(".ns-settings");
              if (settings) settings.open = true;
              input.focus();
            }
          }
        });
        sampleContainer.append(btn);
      }
    }

    // Bind Zero-Key Recorded Walkthrough
    const renderWalkthrough = () => {
      const list = document.getElementById("walkthrough-transcript");
      if (!list) return;
      list.textContent = "";
      for (const step of WALKTHROUGH_STEPS.slice(0, AssistantMount.walkthroughIndex)) {
        const li = document.createElement("li");
        const strong = document.createElement("strong");
        strong.textContent = `[Recorded Replay — not live LLM output] ${step.actor}: `;
        li.append(strong, step.text);
        list.append(li);
      }
    };

    document.getElementById("replay-walkthrough-btn")?.addEventListener("click", () => {
      AssistantMount.walkthroughIndex = WALKTHROUGH_STEPS.length;
      renderWalkthrough();
    });
    document.getElementById("step-walkthrough-btn")?.addEventListener("click", () => {
      if (AssistantMount.walkthroughIndex < WALKTHROUGH_STEPS.length) {
        AssistantMount.walkthroughIndex += 1;
      }
      renderWalkthrough();
    });
    document.getElementById("reset-walkthrough-btn")?.addEventListener("click", () => {
      AssistantMount.walkthroughIndex = 0;
      renderWalkthrough();
    });

    // Bind Ollama gemma4:e4b prefill
    document.getElementById("prefill-ollama-btn")?.addEventListener("click", () => {
      const settings = document.querySelector(".ns-settings");
      if (settings) settings.open = true;
      const adv = document.querySelector(".ns-settings-advanced");
      if (adv) adv.open = true;
      const setVal = (sel, val) => {
        const el = document.querySelector(sel);
        if (el) {
          el.value = val;
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
      };
      setVal("#ns-router", "http://127.0.0.1:11434/v1");
      setVal("#ns-model", "gemma4:e4b");
      setVal("#ns-profile-name", "Ollama (gemma4:e4b)");
      setVal("#ns-key", "ollama");
      document.querySelector("#ns-apply")?.focus();
    });
  }

  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) first.textContent = AssistantMount.GREETING;
  }

  static async review(items) {
    let confirmed = false;
    const pageOrigin = new URL(document.URL).origin;
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin && Object.hasOwn(AssistantMount.DIALOGS, item.action)) {
          throw new Error(
            `Nothing ran. "${AssistantMount.DIALOGS[item.action].confirm}" needs its own confirmation, so ask the assistant to do that on its own.`,
          );
        }
      }
    }
    const own = items.length === 1 && items[0].origin === pageOrigin;
    if (own && Object.hasOwn(AssistantMount.DIALOGS, items[0].action)) {
      const content = AssistantMount.dialogContent(items[0]);
      if (content.refusal) throw new Error(content.refusal);
      confirmed = await new Promise(AssistantMount.openDialog.bind(null, content));
    } else {
      confirmed = await AssistantMount.defaultReview(items);
    }
    AssistantMount.keepFocusInChat();
    return confirmed;
  }

  static installConsentGuard(engine) {
    if (!engine || typeof engine.requestConsent !== "function" || engine._venueledgerConsentGuarded) {
      return;
    }
    const rawRequestConsent = engine.requestConsent.bind(engine);
    engine.requestConsent = async (info) => {
      const reqText = String(info?.requestText || "");
      const dest = `Partner: ${info?.peerLabel || info?.peerOrigin || "peer"}`;
      if (reqText && typeof App.page?.inspectOutboundText === "function") {
        const scan = App.page.inspectOutboundText(reqText);
        if (!scan.safe) {
          const egress = App.page.checkOutboundEgress?.(dest, reqText);
          App.page.setStatus?.(egress?.reason || "Blocked outbound partner request by Active Egress Guard.");
          AssistantMount.keepFocusInChat();
          return "decline";
        }
      }
      const hadAlways = engine.consent?.get?.(info?.peerOrigin) === "always";
      const decision = await rawRequestConsent(info);
      if (hadAlways && decision === "allow" && reqText && typeof App.page?.checkOutboundEgress === "function") {
        App.page.checkOutboundEgress(dest, reqText);
      }
      return decision;
    };
    engine._venueledgerConsentGuarded = true;
  }

  static async consent(info) {
    const egress = App.page.checkOutboundEgress?.(
      `Partner: ${info?.peerLabel || info?.peerOrigin || "peer"}`,
      info?.requestText || "",
    );
    if (egress && !egress.safe) {
      App.page.setStatus?.(egress.reason);
      AssistantMount.keepFocusInChat();
      return "decline";
    }
    const answer = AssistantMount.defaultConsent(info);
    AssistantMount.focusConsentCard();
    const decision = await answer;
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
    if (active && active !== document.body && !active.closest("#agent-app")) return;
    title.tabIndex = -1;
    title.focus();
  }

  static dialogContent(item) {
    let details = {};
    try {
      details = AssistantMount.reviewDetails(item.action, item.arguments) || {};
    } catch (error) {
      console.error("Could not add details to confirmation dialog", error);
    }
    return {
      ...AssistantMount.DIALOGS[item.action],
      details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`,
    };
  }

  static reviewDetails(action, args) {
    if (action === "export_venue_dossier") {
      const check = App.page.checkExportDossier(args);
      if (!check.ok) return { refusal: check.reason };
      const signingMode = App.page.shouldSignDossier?.()
        ? "ECDSA-P256-SHA256 + SHA-256 chain"
        : "SHA-256 chain";
      return {
        "Shortlist label": check.shortlistLabel,
        "Venues included": check.names.join(", "),
        "Watchlist version": `v${check.version}`,
        "Signing mode": signingMode,
        "Privacy boundary": "Grant APC cap and private notes are excluded.",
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
