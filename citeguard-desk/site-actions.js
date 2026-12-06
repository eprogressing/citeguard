// Registers CiteGuard Desk's page-local actions for the Open Agentic Web browser runtime.
// Must import ./js/desk-app.js by the exact URL index.html loads so both share App.page.
import { App } from "./js/desk-app.js";
import { compactAuditPaperForAction, compactBibtexBatchForAction } from "./js/openalex-client.js";

class CiteGuardActions {
  static registerActions(actions) {
    actions.register({
      name: "get_desk_state",
      description: "Read the current audited papers list, summary counts, list version, sealed receipts, preset examples, and page policy/partner links. Changes nothing. Call this before answering about what is currently on the desk or before sealing a receipt.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: () => App.page.getState(),
    });

    actions.register({
      name: "audit_doi",
      description: "Look up a single scholarly DOI or paper title live in OpenAlex and Crossref to check direct retraction status, Open Access PDF availability, and 2nd-hop retracted references. Read-only: changes nothing on the page.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 3,
            maxLength: 240,
            description: "DOI (for example 10.1016/j.socscimed.2019.112552) or paper title.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args) => compactAuditPaperForAction(await App.page.readAuditPaper(args.query)),
    });

    actions.register({
      name: "audit_bibtex_batch",
      description: "Parse a BibTeX bibliography string and audit up to 8 entries live against OpenAlex and Crossref for retractions and 2nd-hop contamination. Read-only: changes nothing on the page.",
      effect: "read",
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
      execute: async (args) => compactBibtexBatchForAction(await App.page.readAuditBibtex(args.bibtex)),
    });

    actions.register({
      name: "add_paper_to_audit",
      description: "Audit a DOI or paper title and add it to the visible workbench list and 2nd-hop provenance graph. Returns the updated version. Call only when the visitor asks to add or track a paper on the desk.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 3,
            maxLength: 240,
            description: "DOI or paper title to audit and add to the desk.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args) => App.page.addPaperByQuery(args.query),
    });

    actions.register({
      name: "remove_paper_from_audit",
      description: "Remove a paper from the visible workbench audit list by its DOI. Returns the updated version. Call only when the visitor asks to remove a paper.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          doi: {
            type: "string",
            minLength: 3,
            maxLength: 180,
            description: "Exact DOI of the paper currently in the audit list to remove.",
          },
        },
        required: ["doi"],
        additionalProperties: false,
      },
      execute: (args) => App.page.removePaper(args.doi),
    });

    actions.register({
      name: "seal_integrity_receipt",
      description: "Seal a permanent canonical SHA-256 / ECDSA P-256 hash-chained Citation Integrity Receipt for the current audit list. Irreversible: the browser asks the visitor to confirm first. Call get_desk_state in this same turn (or use the latest version returned by a write in this turn) and pass expectedVersion.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        properties: {
          manuscriptLabel: {
            type: "string",
            minLength: 1,
            maxLength: 120,
            description: "Short label for the manuscript or bibliography audit (ask visitor or use current label from get_desk_state).",
          },
          expectedVersion: {
            type: "integer",
            minimum: 0,
            description: "Current audit list version from get_desk_state or the latest write in this turn.",
          },
        },
        required: ["manuscriptLabel", "expectedVersion"],
        additionalProperties: false,
      },
      execute: async (args) => App.page.sealIntegrityReceipt(args),
    });

    actions.register({
      name: "verify_integrity_receipt",
      description: "Cryptographically verify a CiteGuard SHA-256 or ECDSA P-256 integrity receipt JSON (or hash-chained array of receipts) to detect any 1-byte tampering. Read-only: changes nothing on the page.",
      effect: "read",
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
      execute: async (args) => App.page.verifyIntegrityReceipt(args.receiptJson),
    });
  }
}

export const registerActions = CiteGuardActions.registerActions;
