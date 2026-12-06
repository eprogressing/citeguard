// Live HTTP server launchers (serve_site.mjs), deterministic mock scholarly registry server
// (OpenAlex / Crossref), mock OpenAI-compatible SSE LLM router, and fetch isolation router.
// Pure Node 22+ built-ins only.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
  BUILD_NETWORK_SCRIPT,
  ROOT,
  SERVE_SITE_SCRIPT,
  createTempWorkspace,
  runNode,
} from "./helpers.mjs";

const NATIVE_FETCH = globalThis.fetch.bind(globalThis);

/**
 * Spawn ref-agentic-web's serve_site.mjs on an ephemeral port (--port 0).
 */
export async function startServeSite(siteDir, { openAs, host = "127.0.0.1", port = 0, logFile } = {}) {
  const args = [SERVE_SITE_SCRIPT, siteDir, "--host", host, "--port", String(port)];
  if (openAs) args.push("--open-as", openAs);
  if (logFile) args.push("--log", logFile);

  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stderrChunks = [];
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString()));

  const rl = readline.createInterface({ input: child.stdout });
  const startupUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      rl.close();
      child.kill("SIGKILL");
      reject(new Error(`serve_site.mjs timed out starting for ${siteDir}. stderr: ${stderrChunks.join("")}`));
    }, 10000);
    timer.unref();

    child.once("exit", (code) => {
      clearTimeout(timer);
      rl.close();
      reject(new Error(`serve_site.mjs exited early (${code}) for ${siteDir}. stderr: ${stderrChunks.join("")}`));
    });

    rl.on("line", (line) => {
      const m = line.match(/^Open (http:\/\/\S+)$/);
      if (m) {
        clearTimeout(timer);
        rl.close();
        resolve(m[1]);
      }
    });
  });

  const parsed = new URL(startupUrl);
  return {
    proc: child,
    dir: siteDir,
    url: startupUrl,
    origin: parsed.origin,
    port: Number(parsed.port),
    logFile: logFile || null,
    async stop() {
      if (child.exitCode !== null || child.killed) return;
      child.kill("SIGTERM");
      const exited = await Promise.race([
        once(child, "exit").then(() => true),
        new Promise((r) => {
          const t = setTimeout(() => r(false), 2500);
          t.unref();
        }),
      ]);
      if (!exited && child.exitCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit").catch(() => {});
      }
    },
  };
}

/**
 * Start both citeguard-desk (127.0.0.1) and venueledger (localhost) via serve_site.mjs on ephemeral ports.
 */
export async function startDualSiteServers({ repoDir = ROOT, withLogs = false } = {}) {
  const deskLog = withLogs ? path.join(os.tmpdir(), `cg-desk-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`) : undefined;
  const venueLog = withLogs ? path.join(os.tmpdir(), `cg-venue-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`) : undefined;

  const [deskRes, venueRes] = await Promise.allSettled([
    startServeSite(path.join(repoDir, "citeguard-desk"), { openAs: "127.0.0.1", port: 0, logFile: deskLog }),
    startServeSite(path.join(repoDir, "venueledger"), { openAs: "localhost", port: 0, logFile: venueLog }),
  ]);

  if (deskRes.status !== "fulfilled" || venueRes.status !== "fulfilled") {
    await Promise.allSettled([
      deskRes.status === "fulfilled" ? deskRes.value.stop() : Promise.resolve(),
      venueRes.status === "fulfilled" ? venueRes.value.stop() : Promise.resolve(),
    ]);
    for (const f of [deskLog, venueLog]) {
      if (f) rmSync(f, { force: true });
    }
    throw deskRes.status === "rejected" ? deskRes.reason : venueRes.reason;
  }

  const desk = deskRes.value;
  const venue = venueRes.value;

  return {
    desk,
    venue,
    async stopAll() {
      await Promise.allSettled([desk.stop(), venue.stop()]);
      for (const f of [deskLog, venueLog]) {
        if (f) rmSync(f, { force: true });
      }
    },
  };
}

/**
 * Create an isolated temp workspace copy, start live serve_site.mjs servers on 127.0.0.1:0 and localhost:0,
 * rewrite the temp copies to point to each other's live ephemeral ports, and rebuild with build_network.mjs.
 */
export async function startSwitchedTempServers() {
  const temp = createTempWorkspace({ symlinkRef: true });
  let servers = null;
  try {
    servers = await startDualSiteServers({ repoDir: temp.repoDir, withLogs: true });

    const deskOrigin = servers.desk.origin;
    const venueOrigin = servers.venue.origin;
    const switchScript = path.join(temp.repoDir, "scripts/switch_env.mjs");

    // Try Contract 4 flags first; if v1 switch_env.mjs doesn't rewrite to ephemeral ports, fall back to prod --desk/--venue
    let res = await runNode(switchScript, [
      "local",
      "--ref", temp.refDir,
      "--desk-url", deskOrigin,
      "--venue-url", venueOrigin,
    ], { cwd: temp.repoDir });

    const deskManifestCheck = JSON.parse(await readFile(path.join(temp.repoDir, "citeguard-desk/agent-manifest.json"), "utf8"));
    if (res.code !== 0 || !deskManifestCheck.allowed_peers?.includes(venueOrigin)) {
      res = await runNode(switchScript, [
        "prod",
        "--desk", deskOrigin,
        "--venue", venueOrigin,
      ], { cwd: temp.repoDir });
    }

    // Ensure both temp manifests and HOCONs definitely point to the ephemeral ports even if v1 regex missed anything
    const ensureSiteUrls = async (siteRel, hoconName, partnerUrl, partnerOrigin, partnerLabel, linkId, partnerHref) => {
      const dir = path.join(temp.repoDir, siteRel);
      const manifestPath = path.join(dir, "agent-manifest.json");
      const hoconPath = path.join(dir, hoconName);
      const m = JSON.parse(await readFile(manifestPath, "utf8"));
      if (!m.allowed_peers?.includes(partnerOrigin)) {
        m.allowed_peers = [partnerOrigin];
        await writeFile(manifestPath, `${JSON.stringify(m, null, 2)}\n`, "utf8");
      }
      let hocon = await readFile(hoconPath, "utf8");
      const hasStaleUrl = /http:\/\/127\.0\.0\.1:8080\/citeguard_desk|http:\/\/localhost:8081\/venueledger_desk/.test(hocon);
      const needsRewrite = !hocon.includes(partnerUrl) || hasStaleUrl;
      if (needsRewrite) {
        hocon = hocon
          .replace(/http:\/\/127\.0\.0\.1:8080\/citeguard_desk|http:\/\/localhost:8081\/venueledger_desk/g, partnerUrl);
        await writeFile(hoconPath, hocon, "utf8");
      }
      if (needsRewrite || res.code !== 0) {
        const buildRes = await runNode(BUILD_NETWORK_SCRIPT, [hoconPath, "--manifest", manifestPath], { cwd: dir });
        if (buildRes.code !== 0) {
          throw new Error(`build_network.mjs failed for ${siteRel}: ${buildRes.stdout}\n${buildRes.stderr}`);
        }
      }
      const htmlPath = path.join(dir, "index.html");
      let html = await readFile(htmlPath, "utf8");
      html = html.replace(new RegExp(`(id="${linkId}"[^>]*href=")[^"]+(")`), `$1${partnerHref}$2`);
      await writeFile(htmlPath, html, "utf8");
    };

    await ensureSiteUrls(
      "citeguard-desk",
      "citeguard_desk.hocon",
      `${venueOrigin}/venueledger_desk`,
      venueOrigin,
      "VenueLedger",
      "venueledger-link",
      `${venueOrigin}/`,
    );
    await ensureSiteUrls(
      "venueledger",
      "venueledger_desk.hocon",
      `${deskOrigin}/citeguard_desk`,
      deskOrigin,
      "CiteGuard Desk",
      "citeguard-link",
      `${deskOrigin}/`,
    );

    return {
      ...servers,
      temp,
      async stopAll() {
        try {
          await servers.stopAll();
        } finally {
          temp.cleanup();
        }
      },
    };
  } catch (err) {
    if (servers) {
      await servers.stopAll().catch(() => {});
    }
    temp.cleanup();
    throw err;
  }
}

// =============================================================================
// Deterministic Mock Scholarly Registry Server (OpenAlex + Crossref)
// =============================================================================

function buildMockWorksCatalog() {
  const manyRefs = [];
  for (let i = 1; i <= 94; i += 1) {
    manyRefs.push(`https://openalex.org/W900000${String(i).padStart(3, "0")}`);
  }
  // Put retracted Wakefield work at index 79 (80th reference, well past 45-ref truncation!)
  manyRefs.splice(79, 0, "https://openalex.org/W2117847125");

  const worksByDoi = {
    "10.1016/s0140-6736(97)11096-0": {
      id: "https://openalex.org/W2117847125",
      doi: "https://doi.org/10.1016/S0140-6736(97)11096-0",
      title: "RETRACTED: Ileal-lymphoid-nodular hyperplasia, non-specific colitis, and pervasive developmental disorder in children",
      publication_year: 1998,
      is_retracted: true,
      cited_by_count: 3558,
      open_access: { is_oa: false, oa_status: "closed", oa_url: null },
      primary_location: { source: { display_name: "The Lancet", issn_l: "0099-5355", issn: ["0099-5355"] } },
      authorships: [{ author: { display_name: "Andrew J. Wakefield" } }],
      referenced_works: [],
    },
    "10.1016/j.socscimed.2019.112552": {
      id: "https://openalex.org/W2974087526",
      doi: "https://doi.org/10.1016/j.socscimed.2019.112552",
      title: "Systematic Literature Review on the Spread of Health-related Misinformation on Social Media",
      publication_year: 2019,
      is_retracted: false,
      cited_by_count: 2246,
      open_access: { is_oa: true, oa_status: "hybrid", oa_url: "https://example.org/misinfo.pdf" },
      primary_location: { source: { display_name: "Social Science & Medicine", issn_l: "0277-9536", issn: ["0277-9536"] } },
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
      primary_location: { source: { display_name: "Nature", issn_l: "0028-0836", issn: ["0028-0836"] } },
      authorships: [
        { author: { display_name: "Yann LeCun" } },
        { author: { display_name: "Yoshua Bengio" } },
        { author: { display_name: "Geoffrey Hinton" } },
      ],
      referenced_works: ["https://openalex.org/W1000000001", "https://openalex.org/W1000000002"],
    },
    "10.9999/many-refs-contaminated": {
      id: "https://openalex.org/W888888001",
      doi: "https://doi.org/10.9999/many-refs-contaminated",
      title: "Large-Scale Meta-Analysis With 95 References",
      publication_year: 2023,
      is_retracted: false,
      cited_by_count: 42,
      open_access: { is_oa: true, oa_status: "gold", oa_url: "https://example.org/meta95.pdf" },
      primary_location: { source: { display_name: "Diamond Open Science Quarterly", issn_l: "2000-0000" } },
      authorships: [{ author: { display_name: "Ada Lovelace" } }],
      referenced_works: manyRefs,
    },
    "10.9999/scan-429": {
      id: "https://openalex.org/W888888002",
      doi: "https://doi.org/10.9999/scan-429",
      title: "Paper Whose 2nd-Hop Scan Hits HTTP 429",
      publication_year: 2024,
      is_retracted: false,
      cited_by_count: 5,
      open_access: { is_oa: false, oa_status: "closed", oa_url: null },
      primary_location: { source: { display_name: "PLOS ONE", issn_l: "1932-6203" } },
      authorships: [{ author: { display_name: "Grace Hopper" } }],
      referenced_works: ["https://openalex.org/W4290000001", "https://openalex.org/W4290000002"],
    },
    "10.9999/scan-500": {
      id: "https://openalex.org/W888888003",
      doi: "https://doi.org/10.9999/scan-500",
      title: "Paper Whose 2nd-Hop Scan Hits HTTP 500",
      publication_year: 2024,
      is_retracted: false,
      cited_by_count: 5,
      open_access: { is_oa: false, oa_status: "closed", oa_url: null },
      primary_location: { source: { display_name: "PLOS ONE", issn_l: "1932-6203" } },
      authorships: [{ author: { display_name: "Alan Turing" } }],
      referenced_works: ["https://openalex.org/W5000000001", "https://openalex.org/W5000000002"],
    },
    "10.9999/crossref-only-retracted": {
      id: "https://openalex.org/W888888004",
      doi: "https://doi.org/10.9999/crossref-only-retracted",
      title: "Paper Flagged Retracted Only in Crossref",
      publication_year: 2022,
      is_retracted: false,
      cited_by_count: 10,
      open_access: { is_oa: false, oa_status: "closed", oa_url: null },
      primary_location: { source: { display_name: "PLOS ONE", issn_l: "1932-6203" } },
      authorships: [{ author: { display_name: "C. Darwin" } }],
      referenced_works: ["https://openalex.org/W1000000001"],
    },
    "10.1/a": {
      id: "https://openalex.org/W888888005",
      doi: "https://doi.org/10.1/a",
      title: "A Nested Braces Study",
      publication_year: 2021,
      is_retracted: false,
      cited_by_count: 15,
      open_access: { is_oa: true, oa_status: "gold", oa_url: "https://example.org/a.pdf" },
      primary_location: { source: { display_name: "Diamond Open Science Quarterly", issn_l: "2000-0000" } },
      authorships: [{ author: { display_name: "M. Curie" } }],
      referenced_works: ["https://openalex.org/W1000000001"],
    },
    "10.1/b": {
      id: "https://openalex.org/W888888006",
      doi: "https://doi.org/10.1/b",
      title: "Two",
      publication_year: 2022,
      is_retracted: false,
      cited_by_count: 8,
      open_access: { is_oa: false, oa_status: "closed", oa_url: null },
      primary_location: { source: { display_name: "Nature", issn_l: "0028-0836" } },
      authorships: [{ author: { display_name: "R. Franklin" } }],
      referenced_works: ["https://openalex.org/W1000000001"],
    },
  };

  for (let i = 1; i <= 10; i += 1) {
    const doi = `10.1/batch-${i}`;
    worksByDoi[doi] = {
      id: `https://openalex.org/W8888890${String(i).padStart(2, "0")}`,
      doi: `https://doi.org/${doi}`,
      title: `Batch Paper ${i}`,
      publication_year: 2020 + (i % 4),
      is_retracted: i === 1,
      cited_by_count: 10 + i,
      open_access: { is_oa: i % 2 === 0, oa_status: i % 2 === 0 ? "gold" : "closed", oa_url: null },
      primary_location: { source: { display_name: "PLOS ONE", issn_l: "1932-6203" } },
      authorships: [{ author: { display_name: `Author ${i}` } }],
      referenced_works: ["https://openalex.org/W1000000001"],
    };
  }

  return worksByDoi;
}

function buildMockSourcesCatalog() {
  return {
    "1932-6203": {
      id: "https://openalex.org/S202381698",
      display_name: "PLOS ONE",
      issn_l: "1932-6203",
      issn: ["1932-6203"],
      is_oa: true,
      is_in_doaj: true,
      apc_usd: 2382,
      works_count: 310000,
      cited_by_count: 9500000,
      summary_stats: { "2yr_mean_citedness": 3.45, h_index: 412 },
      host_organization_name: "Public Library of Science",
      homepage_url: "https://journals.plos.org/plosone/",
      type: "journal",
      country_code: "US",
    },
    "0099-5355": {
      id: "https://openalex.org/S49861241",
      display_name: "The Lancet",
      issn_l: "0099-5355",
      issn: ["0099-5355", "1474-547X"],
      is_oa: false,
      is_in_doaj: false,
      apc_usd: 6830,
      works_count: 150000,
      cited_by_count: 6800000,
      summary_stats: { "2yr_mean_citedness": 18.2, h_index: 890 },
      host_organization_name: "Elsevier",
      homepage_url: "https://www.thelancet.com/",
      type: "journal",
      country_code: "GB",
    },
    "0028-0836": {
      id: "https://openalex.org/S137773608",
      display_name: "Nature",
      issn_l: "0028-0836",
      issn: ["0028-0836", "1476-4687"],
      is_oa: false,
      is_in_doaj: false,
      apc_usd: 11690,
      works_count: 200000,
      cited_by_count: 18500000,
      summary_stats: { "2yr_mean_citedness": 24.5, h_index: 1320 },
      host_organization_name: "Nature Portfolio",
      homepage_url: "https://www.nature.com/nature/",
      type: "journal",
      country_code: "GB",
    },
    "2041-1723": {
      id: "https://openalex.org/S64187185",
      display_name: "Nature Communications",
      issn_l: "2041-1723",
      issn: ["2041-1723"],
      is_oa: true,
      is_in_doaj: true,
      apc_usd: 6490,
      works_count: 95000,
      cited_by_count: 4200000,
      summary_stats: { "2yr_mean_citedness": 14.1, h_index: 510 },
      host_organization_name: "Nature Portfolio",
      homepage_url: "https://www.nature.com/ncomms/",
      type: "journal",
      country_code: "GB",
    },
    "2000-0000": {
      id: "https://openalex.org/S900000001",
      display_name: "Diamond Open Science Quarterly",
      issn_l: "2000-0000",
      issn: ["2000-0000"],
      is_oa: true,
      is_in_doaj: true,
      apc_usd: 0,
      works_count: 1200,
      cited_by_count: 14000,
      summary_stats: { "2yr_mean_citedness": 4.1, h_index: 48 },
      host_organization_name: "Open Academic Commons",
      homepage_url: "https://diamond-osq.example.org/",
      type: "journal",
      country_code: "CH",
    },
    "2000-0001": {
      id: "https://openalex.org/S900000002",
      display_name: "Journal of Unreported Fees",
      issn_l: "2000-0001",
      issn: ["2000-0001"],
      is_oa: true,
      is_in_doaj: true,
      apc_usd: null,
      works_count: 600,
      cited_by_count: 2500,
      summary_stats: { "2yr_mean_citedness": 2.2, h_index: 25 },
      host_organization_name: "Independent Society Press",
      homepage_url: "https://unreported-fee.example.org/",
      type: "journal",
      country_code: "DE",
    },
    "2000-0002": {
      id: "https://openalex.org/S900000003",
      display_name: "International Journal of Rapid Everything",
      issn_l: "2000-0002",
      issn: ["2000-0002"],
      is_oa: true,
      is_in_doaj: false,
      apc_usd: null,
      works_count: 45,
      cited_by_count: 30,
      summary_stats: { "2yr_mean_citedness": 0.4, h_index: 4 },
      host_organization_name: "Unknown Publisher Ltd",
      homepage_url: "https://rapid-everything.example.org/",
      type: "journal",
      country_code: "XX",
    },
  };
}

/**
 * Start a deterministic local HTTP mock scholarly registry server (OpenAlex + Crossref + DOAJ-style).
 */
export async function startMockRegistryServer() {
  const worksByDoi = buildMockWorksCatalog();
  const sourcesByIssn = buildMockSourcesCatalog();
  const requests = [];
  const pendingHangResponses = new Set();

  const sendJson = (res, status, data) => {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
    });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    requests.push({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      headers: { ...req.headers },
    });

    // Hanging endpoints for AbortSignal.timeout verification (decode %2F-encoded DOIs first!)
    let decodedPath = url.pathname;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {}
    if (
      decodedPath.includes("10.9999/hang-timeout") ||
      decodedPath.includes("issn:9999-9999") ||
      decodedPath.includes("/journals/9999-9999")
    ) {
      pendingHangResponses.add(res);
      req.on("close", () => pendingHangResponses.delete(res));
      return;
    }

    // Crossref routes: /crossref/works/<doi>
    if (url.pathname.startsWith("/crossref/works/")) {
      const doi = decodeURIComponent(url.pathname.slice("/crossref/works/".length)).toLowerCase();
      if (doi === "10.9999/crossref-only-retracted" || doi === "10.1016/s0140-6736(97)11096-0") {
        return sendJson(res, 200, {
          status: "ok",
          message: {
            DOI: doi,
            title: [worksByDoi[doi]?.title || "Retracted Paper"],
            "update-to": [{ type: "retraction", label: "Retraction", DOI: `${doi}.retraction` }],
          },
        });
      }
      if (doi === "10.9999/crossref-fallback-badge") {
        return sendJson(res, 200, {
          status: "ok",
          message: {
            DOI: "10.9999/crossref-fallback-badge",
            title: ["Crossref Fallback Verified Paper"],
            issued: { "date-parts": [[2023, 5, 1]] },
            "update-to": [],
          },
        });
      }
      if (worksByDoi[doi]) {
        return sendJson(res, 200, {
          status: "ok",
          message: {
            DOI: doi,
            title: [worksByDoi[doi].title],
            "update-to": [],
          },
        });
      }
      return sendJson(res, 404, { status: "failed", message: "Resource not found." });
    }

    // OpenAlex Works filter (2nd-hop reference scan)
    if (url.pathname === "/works" && url.searchParams.has("filter")) {
      const filter = url.searchParams.get("filter") || "";
      if (filter.includes("W4290000001")) {
        return sendJson(res, 429, { error: "Too Many Requests" });
      }
      if (filter.includes("W5000000001")) {
        return sendJson(res, 500, { error: "Internal Server Error" });
      }
      if (filter.includes("W2117847125")) {
        return sendJson(res, 200, {
          results: [
            {
              id: "https://openalex.org/W2117847125",
              doi: "https://doi.org/10.1016/S0140-6736(97)11096-0",
              title: "RETRACTED: Ileal-lymphoid-nodular hyperplasia, non-specific colitis, and pervasive developmental disorder in children",
              publication_year: 1998,
              cited_by_count: 3558,
            },
          ],
        });
      }
      return sendJson(res, 200, { results: [] });
    }

    // OpenAlex Works search (?search=...)
    if (url.pathname === "/works" && url.searchParams.has("search")) {
      const q = (url.searchParams.get("search") || "").toLowerCase();
      if (q.includes("mismatched") || q.includes("unrelated")) {
        return sendJson(res, 200, {
          results: [
            {
              id: "https://openalex.org/W777777001",
              doi: "https://doi.org/10.9999/unrelated-match",
              title: "Quantum Topology of Glacial Basalt Formations",
              publication_year: 2018,
              is_retracted: false,
              cited_by_count: 3,
              open_access: { is_oa: false, oa_status: "closed", oa_url: null },
              primary_location: { source: { display_name: "Geology", issn_l: "0091-7613" } },
              authorships: [{ author: { display_name: "J. Hutton" } }],
              referenced_works: ["https://openalex.org/W1000000001"],
            },
          ],
        });
      }
      const matched = Object.values(worksByDoi).filter(
        (w) => w.title.toLowerCase().includes(q) || w.doi.toLowerCase().includes(q),
      );
      return sendJson(res, 200, { results: matched.slice(0, 5) });
    }

    // OpenAlex Works single DOI (/works/https://doi.org/<doi> or /works/doi:<doi>)
    if (url.pathname.startsWith("/works/")) {
      const rest = decodeURIComponent(url.pathname.slice("/works/".length));
      const doi = rest
        .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
        .replace(/^doi:/i, "")
        .toLowerCase();
      const found = worksByDoi[doi];
      if (found) return sendJson(res, 200, found);
      return sendJson(res, 404, { error: "Not found" });
    }

    // OpenAlex Sources single ISSN (/sources/issn:<issn>)
    if (url.pathname.startsWith("/sources/issn:")) {
      const issn = decodeURIComponent(url.pathname.slice("/sources/issn:".length)).toUpperCase();
      const found = sourcesByIssn[issn];
      if (found) return sendJson(res, 200, found);
      return sendJson(res, 404, { error: "Source not found" });
    }

    // OpenAlex Sources search (/sources?search=...)
    if (url.pathname === "/sources" && url.searchParams.has("search")) {
      const q = (url.searchParams.get("search") || "").toLowerCase();
      const perPage = Number(url.searchParams.get("per-page") || 5);
      if (q.includes("ambiguous") || q.includes("journal")) {
        const list = [
          sourcesByIssn["2000-0002"],
          sourcesByIssn["2000-0001"],
          sourcesByIssn["2000-0000"],
          sourcesByIssn["1932-6203"],
        ];
        return sendJson(res, 200, { results: list.slice(0, perPage) });
      }
      const matched = Object.values(sourcesByIssn).filter(
        (s) => s.display_name.toLowerCase().includes(q) || (s.issn_l && s.issn_l.toLowerCase() === q),
      );
      return sendJson(res, 200, { results: matched.slice(0, perPage) });
    }

    // DOAJ mock (/doaj/api/search/journals/...)
    if (url.pathname.startsWith("/doaj/")) {
      const q = decodeURIComponent(url.pathname.slice("/doaj/".length));
      const matched = Object.values(sourcesByIssn).filter(
        (s) => s.is_in_doaj && (q.includes(s.issn_l) || q.toLowerCase().includes(s.display_name.toLowerCase())),
      );
      return sendJson(res, 200, {
        results: matched.map((s) => ({
          bibjson: {
            title: s.display_name,
            pissn: s.issn_l,
            apc: { has_apc: (s.apc_usd || 0) > 0, max: s.apc_usd !== null ? [{ price: s.apc_usd, currency: "USD" }] : [] },
          },
        })),
      });
    }

    return sendJson(res, 404, { error: `Unmocked registry route: ${url.pathname}` });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    port: addr.port,
    requests,
    async stop() {
      for (const r of pendingHangResponses) {
        try {
          r.destroy();
        } catch {}
      }
      pendingHangResponses.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Install a global fetch router that:
 *  - Routes api.openalex.org, api.crossref.org, and doaj.org to the local mock registry server
 *  - Passes loopback (127.0.0.1 / localhost) traffic to real native TCP fetch
 *  - Optionally strips `actions` on specific caller origin /agent-manifest.json calls during Engine.loadTop()
 *  - Fails closed on any unexpected external internet host (network isolation invariant)
 */
export function installFetchRouter({ registryBaseUrl, stripActionsOrigins = new Set() } = {}) {
  const prevFetch = globalThis.fetch;
  const externalBlocked = [];

  const routedFetch = async (input, init = {}) => {
    const rawUrl = typeof input === "string" ? input : input?.url || String(input);
    const parsed = new URL(rawUrl);

    if (parsed.hostname === "api.openalex.org") {
      const target = `${registryBaseUrl}${parsed.pathname}${parsed.search}`;
      return NATIVE_FETCH(target, init);
    }
    if (parsed.hostname === "api.crossref.org") {
      const target = `${registryBaseUrl}/crossref${parsed.pathname}${parsed.search}`;
      return NATIVE_FETCH(target, init);
    }
    if (parsed.hostname === "doaj.org") {
      const target = `${registryBaseUrl}/doaj${parsed.pathname}${parsed.search}`;
      return NATIVE_FETCH(target, init);
    }

    if (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]"
    ) {
      const res = await NATIVE_FETCH(rawUrl, init);
      if (
        stripActionsOrigins.has(parsed.origin) &&
        parsed.pathname === "/agent-manifest.json" &&
        res.ok
      ) {
        const json = await res.json();
        delete json.actions;
        return new Response(JSON.stringify(json), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }
      return res;
    }

    externalBlocked.push(rawUrl);
    throw new Error(`E2E network isolation violation: unexpected external fetch to ${rawUrl}`);
  };

  globalThis.fetch = routedFetch;
  return {
    fetch: routedFetch,
    externalBlocked,
    stripActionsFor(origin) {
      stripActionsOrigins.add(origin);
    },
    unstripActionsFor(origin) {
      stripActionsOrigins.delete(origin);
    },
    restore() {
      globalThis.fetch = prevFetch;
    },
  };
}

// =============================================================================
// Mock OpenAI-Compatible SSE LLM Router Server
// =============================================================================

/**
 * Start a local OpenAI-compatible SSE server (GET /v1/models, POST /v1/chat/completions)
 * that records every request's headers and JSON body for budget, auth, and sly_data assertions.
 */
export async function startMockLlmServer(responderFn, { models = ["alibaba/qwen3.8-flash", "gpt-4o-mini"] } = {}) {
  const captured = [];
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const jsonBody = rawBody ? JSON.parse(rawBody) : null;

      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(JSON.stringify({ data: models.map((id) => ({ id, object: "model" })) }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const idx = seq++;
        const entry = {
          index: idx,
          method: req.method,
          path: url.pathname,
          headers: { ...req.headers },
          body: jsonBody,
        };
        captured.push(entry);

        const decision = await responderFn(jsonBody, idx, entry);
        if (decision?.status && decision.status >= 400) {
          res.writeHead(decision.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: decision.error || "Mock error" } }));
          return;
        }

        const model = jsonBody?.model || models[0];
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          "Access-Control-Allow-Origin": "*",
        });

        if (Array.isArray(decision?.toolCalls) && decision.toolCalls.length > 0) {
          const deltaCalls = decision.toolCalls.map((tc, i) => ({
            index: i,
            id: tc.id || `call_${idx}_${i}`,
            type: "function",
            function: {
              name: tc.name,
              arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments || {}),
            },
          }));
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-${idx}`,
              model,
              choices: [{ index: 0, delta: { tool_calls: deltaCalls }, finish_reason: "tool_calls" }],
            })}\n\n`,
          );
        } else {
          const text = decision?.content ?? "Mock assistant response.";
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-${idx}`,
              model,
              choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
            })}\n\n`,
          );
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
        });
      }
      res.end(JSON.stringify({ error: { message: err?.message || String(err) } }));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    origin: `http://127.0.0.1:${addr.port}`,
    captured,
    async stop() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
