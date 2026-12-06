// Public read-only actions shared by VenueLedger with any Open Agentic Website via its action bridge.
import { SAMPLE_VENUES, lookupVenueLive } from "../js/venue-client.js";
import { verifyArtifact, verifyArtifactChain } from "../js/verifier.js";
import { trustedHtml } from "../runtime/trusted-types.js";

class BridgeActions {
  static EVERY_SITE = ["*"];
  static PAGE = new URL("../index.html", import.meta.url).href;

  static registerActions(actions) {
    actions.register({
      name: "get_ledger_state",
      description: "Read VenueLedger's public capabilities, sample ISSNs, data source, and partner links. Never exposes individual visitor watchlists.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: BridgeActions.readPublicLedgerInfo,
    });

    actions.register({
      name: "lookup_venue",
      description: "Look up a scholarly journal by ISSN or name via live OpenAlex Sources (with Crossref fallback) to check Open Access status, DOAJ membership, APC USD fee, 2-year mean citedness, h-index, and transparency grade. Public read-only verification.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 2,
            maxLength: 180,
            description: "Journal ISSN (for example 1932-6203) or journal title.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args) => lookupVenueLive(args.query),
    });

    actions.register({
      name: "verify_venue_dossier",
      description: "Verify a sealed VenueLedger dossier JSON bundle (or array of chained dossiers) using canonical SHA-256 and optional ECDSA P-256 signature verification. Public read-only verification.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {
          dossierJson: {
            type: "string",
            minLength: 2,
            maxLength: 60000,
            description: "JSON string of a sealed VenueLedger dossier bundle or array of chained bundles.",
          },
        },
        required: ["dossierJson"],
        additionalProperties: false,
      },
      execute: async (args) => BridgeActions.verifyDossierJson(args.dossierJson),
    });
  }

  static async verifyDossierJson(rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(String(rawJson || ""));
    } catch (err) {
      return {
        ok: false,
        sha256Match: false,
        reason: `Invalid dossier JSON: ${err?.message || "parse error"}`,
      };
    }

    if (Array.isArray(parsed)) {
      const bundles = parsed.map((item) =>
        item && typeof item === "object" && item.bundle ? item.bundle : item,
      );
      return {
        mode: "chain",
        ...(await verifyArtifactChain(bundles)),
      };
    }

    if (parsed && typeof parsed === "object") {
      const bundle = parsed.bundle && typeof parsed.bundle === "object" ? parsed.bundle : parsed;
      return {
        mode: "single",
        ...(await verifyArtifact(bundle)),
      };
    }

    return {
      ok: false,
      sha256Match: false,
      reason: "Dossier JSON must be a bundle object or non-empty array of bundles.",
    };
  }

  static async readPublicLedgerInfo() {
    let policy = "VenueLedger verifies public journal metadata from OpenAlex Sources with Crossref fallback.";
    let citeguard = "";
    try {
      const page = await BridgeActions.readPage(BridgeActions.PAGE);
      policy = page.querySelector("#venue-policy-note")?.textContent?.trim() || policy;
      citeguard = page.querySelector("#citeguard-link")?.href || "";
    } catch {
      // Safe fallback outside browser.
    }
    return {
      site: "VenueLedger",
      pageUrl: BridgeActions.PAGE,
      sampleVenues: SAMPLE_VENUES,
      pageFacts: {
        policy,
        partnerLinks: { citeguard },
        dataSources: ["https://api.openalex.org/sources", "https://api.crossref.org/journals"],
      },
    };
  }

  static async readPage(url) {
    if (typeof DOMParser === "undefined") {
      throw new Error("Reading the site's page needs a browser.");
    }
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`The site's page answered ${response.status}.`);
    }
    const page = new DOMParser().parseFromString(trustedHtml(await response.text()), "text/html");
    const base = page.createElement("base");
    base.href = url;
    page.head.prepend(base);
    return page;
  }
}

export const registerActions = BridgeActions.registerActions;
