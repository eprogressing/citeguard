// Registers VenueLedger's page-local actions for the Open Agentic Web browser runtime.
import { App } from "./js/venue-app.js";

class VenueLedgerActions {
  static registerActions(actions) {
    actions.register({
      name: "get_ledger_state",
      description: "Read VenueLedger's current journal watchlist, version, sealed dossiers, sample ISSNs, and page policy/partner links. Changes nothing. Call this before answering about the watchlist or sealing a dossier.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: () => App.page.getState(),
    });

    actions.register({
      name: "lookup_venue",
      description: "Look up a scholarly journal by ISSN or name via live OpenAlex Sources (with Crossref fallback) to check Open Access status, DOAJ membership, APC USD fee, 2-year mean citedness, h-index, and deterministic transparency grade. Read-only: changes nothing on the page.",
      effect: "read",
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
      execute: async (args) => App.page.readLookupVenue(args.query),
    });

    actions.register({
      name: "add_venue_watchlist",
      description: "Look up a journal by ISSN or name and add it to the visible comparison watchlist on this page. Returns the updated version. Call only when the visitor asks to add or compare a journal on the page.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 2,
            maxLength: 180,
            description: "Journal ISSN or name to add to the watchlist.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: async (args) => App.page.addVenueByQuery(args.query),
    });

    actions.register({
      name: "remove_venue_watchlist",
      description: "Remove a scholarly journal from the visible comparison watchlist by ISSN, name, or OpenAlex ID. Returns the updated version. Call only when the visitor asks to remove a journal.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 2,
            maxLength: 180,
            description: "ISSN, journal name, or OpenAlex ID of the venue to remove.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      execute: (args) => App.page.removeVenue(args.query),
    });

    actions.register({
      name: "export_venue_dossier",
      description: "Seal a permanent Web Crypto SHA-256 Venue Evaluation Dossier for the current journal watchlist. Irreversible: the browser asks the visitor to confirm first. Call get_ledger_state in this same turn (or use the latest version from a write in this turn) and pass expectedVersion.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        properties: {
          shortlistLabel: {
            type: "string",
            minLength: 1,
            maxLength: 120,
            description: "Short label for the target journal shortlist.",
          },
          expectedVersion: {
            type: "integer",
            minimum: 0,
            description: "Current watchlist version from get_ledger_state or the latest write in this turn.",
          },
        },
        required: ["shortlistLabel", "expectedVersion"],
        additionalProperties: false,
      },
      execute: async (args) => App.page.exportVenueDossier(args),
    });

    actions.register({
      name: "verify_venue_dossier",
      description: "Verify a sealed VenueLedger dossier JSON bundle (or array of chained dossiers) using canonical SHA-256 and optional ECDSA P-256 signature verification. Read-only: changes nothing on the page.",
      effect: "read",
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
      execute: async (args) => App.page.verifyDossierJson(args.dossierJson),
    });
  }
}

export const registerActions = VenueLedgerActions.registerActions;
