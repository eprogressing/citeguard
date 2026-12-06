// Public read-only actions shared by CiteGuard Desk with any other Open Agentic Website
// through its action bridge (runs in a hidden frame on this site's origin with zero private visitor state).
import {
  SAMPLE_CASES,
  auditBibtexBatchLive,
  auditPaperLive,
  compactAuditPaperForAction,
  compactBibtexBatchForAction,
} from "../js/openalex-client.js";
import { scanTextForSensitivePatterns, verifyArtifact, verifyArtifactChain } from "../js/verifier.js";
import { trustedHtml } from "../runtime/trusted-types.js";

class BridgeActions {
  static EVERY_SITE = ["*"];
  static PAGE = new URL("../index.html", import.meta.url).href;

  static registerActions(actions) {
    actions.register({
      name: "get_desk_state",
      description: "Read CiteGuard Desk's public capabilities, preset sample DOIs, data sources, and partner links. Never exposes any individual visitor's manuscript notes or workbench session.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: BridgeActions.readPublicDeskInfo,
    });

    actions.register({
      name: "audit_doi",
      description: "Audit a scholarly DOI or paper title live via OpenAlex and Crossref for direct retractions, Open Access PDF availability, and 2nd-hop retracted references. Public read-only verification.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 3,
            maxLength: 240,
            description: "DOI (for example 10.1016/S0140-6736(97)11096-0) or paper title.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const scan = scanTextForSensitivePatterns(args.query, "");
        if (!scan.safe) {
          return {
            ok: false,
            blockedByPrivacyGuard: true,
            reason: "Privacy Guard blocked outbound query containing an email or API key pattern.",
          };
        }
        return compactAuditPaperForAction(await auditPaperLive(args.query));
      },
    });

    actions.register({
      name: "audit_bibtex_batch",
      description: "Parse a BibTeX string and audit up to 8 scholarly references live against OpenAlex and Crossref for retractions and 2nd-hop contamination. Public read-only verification.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {
          bibtex: {
            type: "string",
            minLength: 10,
            maxLength: 12000,
            description: "BibTeX text containing one or more entries with DOIs or titles.",
          },
        },
        required: ["bibtex"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const scan = scanTextForSensitivePatterns(args.bibtex, "");
        if (!scan.safe) {
          return {
            ok: false,
            blockedByPrivacyGuard: true,
            reason: "Privacy Guard blocked outbound BibTeX scan containing an email or API key pattern.",
          };
        }
        return compactBibtexBatchForAction(await auditBibtexBatchLive(args.bibtex));
      },
    });

    actions.register({
      name: "verify_integrity_receipt",
      description: "Cryptographically verify a CiteGuard SHA-256 or ECDSA P-256 integrity receipt JSON (or hash-chained array of receipts) for 1-byte tampering. Public read-only verification.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {
          receiptJson: {
            type: "string",
            minLength: 2,
            maxLength: 55000,
            description: "JSON string of a CiteGuard receipt bundle or array of hash-chained receipt bundles.",
          },
        },
        required: ["receiptJson"],
        additionalProperties: false,
      },
      execute: async (args) => {
        let parsed;
        try {
          parsed = JSON.parse(args.receiptJson);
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
      },
    });
  }

  static async readPublicDeskInfo() {
    let policy = "CiteGuard Desk verifies retraction status, 2nd-hop retracted references, and Open Access links from OpenAlex and Crossref.";
    let venueledger = "";
    try {
      const page = await BridgeActions.readPage(BridgeActions.PAGE);
      policy = page.querySelector("#desk-policy-note")?.textContent?.trim() || policy;
      venueledger = page.querySelector("#venueledger-link")?.href || "";
    } catch {
      // Safe fallback when DOMParser is unavailable in non-browser tests.
    }
    return {
      site: "CiteGuard Desk",
      pageUrl: BridgeActions.PAGE,
      sampleCases: SAMPLE_CASES,
      pageFacts: {
        policy,
        partnerLinks: { venueledger },
        dataSources: ["https://api.openalex.org", "https://api.crossref.org"],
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
