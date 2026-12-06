// Shared test harness for CiteGuard Desk Node tests.
// Never name this file *.test.mjs so node --test does not execute it twice.
import { readFile } from "node:fs/promises";
import { ActionRegistry } from "../runtime/actions.js";
import { AgentNetwork } from "../runtime/kernel.js";
import { TraceBus } from "../runtime/trace.js";
import { StubDocument } from "./stub_document.mjs";
import { StubOption } from "./stub_option.mjs";
import { ScriptedModel } from "./scripted_model.mjs";

export const NETWORK_NAME = "citeguard_desk";
export const BASE = "http://127.0.0.1:8080";
export const CALL_BUDGET = 16000;

globalThis.document = StubDocument.fromHtml(
  await readFile(new URL("../index.html", import.meta.url), "utf8"),
  `${BASE}/`,
);
globalThis.Option = StubOption;

const { App, sanitizeBibtexFieldValue } = await import("../js/desk-app.js");
const { registerActions } = await import("../site-actions.js");
const { registerActions: registerBridgeActions } = await import("../bridge/bridge-actions.js");
const { AssistantMount } = await import("../site.js");
const openalex = await import("../js/openalex-client.js");
const verifier = await import("../js/verifier.js");

export {
  App,
  AssistantMount,
  openalex,
  registerActions,
  registerBridgeActions,
  sanitizeBibtexFieldValue,
  verifier,
};

export const DEFAULT_WORKS_BY_DOI = {
  "10.1016/s0140-6736(97)11096-0": {
    id: "https://openalex.org/W2117847125",
    doi: "https://doi.org/10.1016/S0140-6736(97)11096-0",
    title: "RETRACTED: Ileal-lymphoid-nodular hyperplasia",
    publication_year: 1998,
    is_retracted: true,
    cited_by_count: 3558,
    open_access: { is_oa: false, oa_status: "closed", oa_url: null },
    primary_location: { source: { display_name: "The Lancet", issn_l: "0099-5355" } },
    authorships: [{ author: { display_name: "A. J. Wakefield" } }],
    referenced_works: [],
  },
  "10.1016/j.socscimed.2019.112552": {
    id: "https://openalex.org/W2974087526",
    doi: "https://doi.org/10.1016/j.socscimed.2019.112552",
    title: "Systematic Literature Review on Health-related Misinformation",
    publication_year: 2019,
    is_retracted: false,
    cited_by_count: 2246,
    open_access: { is_oa: true, oa_status: "hybrid", oa_url: "https://example.org/misinfo.pdf" },
    primary_location: { source: { display_name: "Social Science & Medicine", issn_l: "0277-9536" } },
    authorships: [{ author: { display_name: "Yuxi Wang" } }],
    referenced_works: ["https://openalex.org/W2117847125", "https://openalex.org/W1000000001"],
  },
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
    referenced_works: ["https://openalex.org/W1000000001"],
  },
};

export function createMockFetch(overrides = {}) {
  const works = { ...DEFAULT_WORKS_BY_DOI, ...(overrides.worksByDoi || {}) };
  const calls = [];

  const fn = async (url, options) => {
    const s = String(url);
    calls.push({ url: s, options });

    if (typeof overrides.onRequest === "function") {
      const custom = await overrides.onRequest(s, options, calls);
      if (custom !== undefined) return custom;
    }

    if (s.includes("api.crossref.org")) {
      if (typeof overrides.onCrossref === "function") {
        return overrides.onCrossref(s, options);
      }
      return { ok: true, status: 200, json: async () => ({ message: {} }) };
    }

    if (s.includes("is_retracted%3Atrue") || s.includes("is_retracted:true")) {
      if (typeof overrides.onRefScan === "function") {
        return overrides.onRefScan(s, options);
      }
      const hasWakefield = s.includes("W2117847125");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: hasWakefield
            ? [
                {
                  id: "https://openalex.org/W2117847125",
                  doi: "https://doi.org/10.1016/S0140-6736(97)11096-0",
                  title: "RETRACTED: Ileal-lymphoid-nodular hyperplasia",
                  publication_year: 1998,
                  cited_by_count: 3558,
                },
              ]
            : [],
        }),
      };
    }

    if (s.includes("/works?search=")) {
      if (typeof overrides.onSearch === "function") {
        return overrides.onSearch(s, options);
      }
      const q = decodeURIComponent(s.split("search=")[1].split("&")[0]).toLowerCase();
      const matched = Object.values(works).filter((w) => w.title.toLowerCase().includes(q));
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: matched }),
      };
    }

    for (const [doi, work] of Object.entries(works)) {
      if (decodeURIComponent(s).toLowerCase().includes(doi)) {
        return { ok: true, status: 200, json: async () => work };
      }
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  fn.calls = calls;
  return fn;
}

export function installFetch(fn) {
  App.page.setFetch(fn);
  globalThis.fetch = fn;
  return fn;
}

export async function loadNetwork() {
  const config = JSON.parse(await readFile(new URL(`../${NETWORK_NAME}.network.json`, import.meta.url), "utf8"));
  const manifest = JSON.parse(await readFile(new URL("../agent-manifest.json", import.meta.url), "utf8"));
  return { config, manifest, network: new AgentNetwork(config, NETWORK_NAME) };
}

export async function buildRegistry() {
  const registry = new ActionRegistry();
  const scope = { base: BASE, network: NETWORK_NAME };
  await registerActions({ register: registry.register.bind(registry, scope) });
  return { registry, scope };
}

export function makeContext(loaded, registry, model = new ScriptedModel([]), confirm) {
  return {
    network: loaded.network,
    manifest: loaded.manifest,
    actions: registry,
    baseOrigin: BASE,
    displayOrigin: new URL(BASE).host,
    trace: new TraceBus(),
    isTop: true,
    frontMan: loaded.network.findFrontMan(),
    history: [],
    llm: model,
    confirmWebsiteActions: confirm,
  };
}
