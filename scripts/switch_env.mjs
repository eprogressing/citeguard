#!/usr/bin/env node
/**
 * Switch CiteGuard Desk <-> VenueLedger partner URLs between local development and production HTTPS origins,
 * sync shared badge/verifier assets from packages/citeguard-badge/, and rebuild/check both Open Agentic Web
 * networks using the official build_network.mjs script.
 *
 * Usage:
 *   node scripts/switch_env.mjs <local|production|prod> [--check] [--ref <path>] [--desk-url <url>] [--venue-url <url>]
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const DEFAULT_URLS = {
  local: {
    desk: "http://127.0.0.1:8080",
    venue: "http://localhost:8081",
  },
  production: {
    desk: "https://citeguard-desk.netlify.app",
    venue: "https://venueledger-desk.netlify.app",
  },
};

const BASELINE_SNIPPET_URLS = {
  desk: "https://citeguard-desk.netlify.app/citeguard-badge.js",
  venue: "https://venueledger-desk.netlify.app/venueledger-badge.js",
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseExternalAgent(ref, baseOrigin = "") {
  if (ref.startsWith("/")) {
    return { origin: baseOrigin, agentName: ref.replace(/^\//, ""), url: `${baseOrigin}${ref}` };
  }
  const u = new URL(ref);
  return { origin: u.origin, agentName: u.pathname.replace(/^\//, ""), url: ref };
}

/**
 * Exact parity with runtime/runner.js safeName().
 */
export function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+/, "").slice(0, 60) || "tool";
}

export function printHelp() {
  console.log(`Usage:
  node scripts/switch_env.mjs <local|production|prod> [options]

Options:
  --check              Verify configuration, synced assets, and build_network.mjs --check without mutating files
  --ref <path>         Path to ref-agentic-web repository (or AGENTIC_WEB_DIR env var)
  --desk-url <url>     Override CiteGuard Desk base URL (alias: --desk)
  --venue-url <url>    Override VenueLedger base URL (alias: --venue)
  -h, --help           Show this help message`);
}

export function parseCliArgs(argv) {
  let mode = null;
  let check = false;
  let help = false;
  let refPath = null;
  let deskUrl = null;
  let venueUrl = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--check") {
      check = true;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null;

    if (flag === "--ref" || flag === "--desk-url" || flag === "--desk" || flag === "--venue-url" || flag === "--venue") {
      let val = inlineVal;
      if (val === null) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("-")) {
          throw new Error(`Missing value for ${flag}.`);
        }
        val = argv[++i];
      }
      if (!val.trim()) {
        throw new Error(`Empty value provided for ${flag}.`);
      }
      if (flag === "--ref") refPath = val;
      else if (flag === "--desk-url" || flag === "--desk") deskUrl = val;
      else if (flag === "--venue-url" || flag === "--venue") venueUrl = val;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown flag "${arg}". Run with --help for usage.`);
    }

    if (mode !== null) {
      throw new Error(`Unexpected extra argument "${arg}". Only one mode (local | production | prod) is allowed.`);
    }
    mode = arg;
  }

  const normalizedMode = mode === null ? "local" : mode === "prod" ? "production" : mode;
  if (normalizedMode !== "local" && normalizedMode !== "production") {
    throw new Error(`Unknown mode "${mode}". Expected "local", "production", or "prod".`);
  }

  return { mode: normalizedMode, check, help, refPath, deskUrl, venueUrl };
}

export function resolveBuildScript(refOverride, rootDir = ROOT) {
  const refDir = path.resolve(
    rootDir,
    refOverride || process.env.AGENTIC_WEB_DIR || path.resolve(rootDir, "../ref-agentic-web"),
  );
  if (!existsSync(refDir)) {
    throw new Error(
      `Ref repo / build_network.mjs not found: directory "${refDir}" does not exist. Pass --ref <path> or set AGENTIC_WEB_DIR.`,
    );
  }
  const candidates = [
    path.join(refDir, "skills/agentify-website/scripts/build_network.mjs"),
    path.join(refDir, "scripts/build_network.mjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return { refDir, buildScript: candidate };
    }
  }
  throw new Error(
    `Ref repo / build_network.mjs not found under "${refDir}" (checked skills/agentify-website/scripts/build_network.mjs and scripts/build_network.mjs). Pass --ref <path> or set AGENTIC_WEB_DIR.`,
  );
}

export function normalizeAndValidateUrl(raw, label, mode) {
  const cleaned = String(raw || "").trim().replace(/\/+$/, "");
  if (!cleaned) {
    throw new Error(`${label} URL must not be empty.`);
  }
  if (cleaned.includes("?") || cleaned.includes("#")) {
    throw new Error(`${label} URL "${cleaned}" must not contain query strings ("?") or fragments ("#").`);
  }
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(`Invalid ${label} URL "${cleaned}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} URL "${cleaned}" must use http: or https: protocol (got ${parsed.protocol}).`);
  }
  if (mode === "production" && parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `${label} URL "${cleaned}" uses http: in production mode. Non-loopback hosts must use https:.`,
    );
  }
  return { base: cleaned, origin: parsed.origin };
}

export function rewriteAnchorHrefById(html, id, newHref) {
  const idRegex = new RegExp(`\\bid\\s*=\\s*(["'])${escapeRegExp(id)}\\1`);
  let matched = false;
  const updated = html.replace(/<a\b([^>]*)>/gi, (full, attrs) => {
    if (!idRegex.test(attrs)) return full;
    matched = true;
    if (/\bhref\s*=\s*(["'])([^"']*)\1/i.test(attrs)) {
      const nextAttrs = attrs.replace(/\bhref\s*=\s*(["'])([^"']*)\1/i, `href=$1${newHref}$1`);
      return `<a${nextAttrs}>`;
    }
    return `<a${attrs} href="${newHref}">`;
  });
  return { html: updated, matched };
}

export function extractAnchorHrefById(html, id) {
  const idRegex = new RegExp(`\\bid\\s*=\\s*(["'])${escapeRegExp(id)}\\1`);
  for (const m of html.matchAll(/<a\b([^>]*)>/gi)) {
    const attrs = m[1];
    if (!idRegex.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*(["'])([^"']*)\1/i);
    return hrefMatch ? hrefMatch[2] : null;
  }
  return null;
}

export function rewriteSnippetScriptSrc(html, snippetId, newSrc) {
  const re = new RegExp(
    `(<pre\\b[^>]*\\bid\\s*=\\s*(["'])${escapeRegExp(snippetId)}\\2[^>]*>[\\s\\S]*?\\bsrc\\s*=\\s*(["']))([^"']+)(\\3)`,
    "i",
  );
  let matched = false;
  const updated = html.replace(re, (_m, prefix, _q1, _q2, _oldSrc, closeQuote) => {
    matched = true;
    return `${prefix}${newSrc}${closeQuote}`;
  });
  return { html: updated, matched };
}

export function extractSnippetScriptSrc(html, snippetId) {
  const re = new RegExp(
    `<pre\\b[^>]*\\bid\\s*=\\s*(["'])${escapeRegExp(snippetId)}\\1[^>]*>[\\s\\S]*?\\bsrc\\s*=\\s*(["'])([^"']+)\\2`,
    "i",
  );
  const m = html.match(re);
  return m ? m[3] : null;
}

export function rewriteHoconContent(hocon, { partnerNetUrl, partnerLabel, partnerNetworkName, partnerToolName, isDesk }) {
  let next = hocon;
  const linkLabelsRe = /"link_labels"\s*:\s*\{[\s\S]*?\}/;
  if (!linkLabelsRe.test(next)) {
    throw new Error(`HOCON missing "link_labels" block.`);
  }
  next = next.replace(
    linkLabelsRe,
    `"link_labels": {\n        "${partnerNetUrl}": "${partnerLabel}"\n    }`,
  );

  // Rewrite only the partner URL inside the front agent's "tools": [...] array,
  // preserving any local specialist agents and leaving "tools": [] untouched.
  let replacedToolUrl = false;
  const partnerUrlRe = new RegExp(`"https?:\\/\\/[^"\\s]+\\/${escapeRegExp(partnerNetworkName)}"`, "g");
  next = next.replace(/"tools"\s*:\s*\[([^\]]*)\]/g, (full, inner) => {
    if (!inner.trim()) return full;
    if (!partnerUrlRe.test(inner)) return full;
    partnerUrlRe.lastIndex = 0;
    const updatedInner = inner.replace(partnerUrlRe, () => {
      replacedToolUrl = true;
      return `"${partnerNetUrl}"`;
    });
    return `"tools": [${updatedInner}]`;
  });
  if (!replacedToolUrl) {
    throw new Error(`HOCON front agent "tools" array did not contain a partner URL ending in "/${partnerNetworkName}".`);
  }

  if (isDesk) {
    const instrRe = /\bask\s+[A-Za-z0-9_]+\s+with\s+the\s+journal\s+name\b/g;
    if (instrRe.test(next)) {
      instrRe.lastIndex = 0;
      next = next.replace(instrRe, `ask ${partnerToolName} with the journal name`);
    }
  } else {
    const instrRe = /\bask\s+[A-Za-z0-9_]+\s+with\s+the\s+DOI\s+or\s+title\b/g;
    if (instrRe.test(next)) {
      instrRe.lastIndex = 0;
      next = next.replace(instrRe, `ask ${partnerToolName} with the DOI or title`);
    }
  }

  return next;
}

async function processSite({
  rootDir,
  siteDirName,
  hoconFile,
  manifestFile,
  htmlFile,
  networkName,
  partnerNetworkName,
  partnerLinkId,
  partnerHref,
  partnerNetUrl,
  partnerOrigin,
  partnerToolName,
  partnerLabel,
  snippetId,
  expectedSnippetSrc,
  acceptedSnippetSrcs,
  deskAppPath,
  check,
  buildScript,
}) {
  const issues = [];
  const siteDir = path.join(rootDir, siteDirName);
  const hoconPath = path.join(siteDir, hoconFile);
  const manifestPath = path.join(siteDir, manifestFile);
  const linksPath = path.join(siteDir, "links.json");
  const htmlPath = path.join(siteDir, htmlFile);

  // 1. HOCON
  const currentHocon = await readFile(hoconPath, "utf8");
  const nextHocon = rewriteHoconContent(currentHocon, {
    partnerNetUrl,
    partnerLabel,
    partnerNetworkName,
    partnerToolName,
    isDesk: siteDirName === "citeguard-desk",
  });
  if (check) {
    if (currentHocon !== nextHocon) {
      issues.push(`stale / mismatch in ${siteDirName}/${hoconFile}: partner URL, link_labels, or instructions out of date.`);
    }
  } else if (currentHocon !== nextHocon) {
    await writeFile(hoconPath, nextHocon, "utf8");
  }

  // 2. agent-manifest.json
  const currentManifestRaw = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(currentManifestRaw);
  const currentPeers = manifest.allowed_peers;
  manifest.allowed_peers = [partnerOrigin];
  const nextManifestRaw = `${JSON.stringify(manifest, null, 2)}\n`;
  if (check) {
    if (!Array.isArray(currentPeers) || currentPeers.length !== 1 || currentPeers[0] !== partnerOrigin) {
      issues.push(
        `stale / mismatch in ${siteDirName}/${manifestFile}: allowed_peers is ${JSON.stringify(currentPeers)}, expected ${JSON.stringify([partnerOrigin])}.`,
      );
    }
  } else if (currentManifestRaw !== nextManifestRaw) {
    await writeFile(manifestPath, nextManifestRaw, "utf8");
  }

  // 3. links.json sanity check (preserve cleanly)
  if (!existsSync(linksPath)) {
    issues.push(`missing ${siteDirName}/links.json.`);
  } else {
    const linksData = JSON.parse(await readFile(linksPath, "utf8"));
    if (linksData?.version !== 1 || typeof linksData?.networks?.[networkName] !== "object") {
      issues.push(`invalid ${siteDirName}/links.json: expected version 1 with networks.${networkName}.`);
    }
  }

  // 4. HTML partner link + badge snippet
  const currentHtml = await readFile(htmlPath, "utf8");
  const { html: withLinkHtml, matched: linkMatched } = rewriteAnchorHrefById(currentHtml, partnerLinkId, partnerHref);
  if (!linkMatched) {
    issues.push(`missing anchor #${partnerLinkId} in ${siteDirName}/${htmlFile}.`);
  }
  const { html: nextHtml, matched: snippetMatched } = rewriteSnippetScriptSrc(withLinkHtml, snippetId, expectedSnippetSrc);
  if (!snippetMatched) {
    issues.push(`missing snippet script src in #${snippetId} in ${siteDirName}/${htmlFile}.`);
  }
  if (check) {
    const actualHref = extractAnchorHrefById(currentHtml, partnerLinkId);
    if (actualHref !== partnerHref) {
      issues.push(
        `stale / mismatch in ${siteDirName}/${htmlFile}: #${partnerLinkId} href is "${actualHref}", expected "${partnerHref}".`,
      );
    }
    const actualSnippetSrc = extractSnippetScriptSrc(currentHtml, snippetId);
    if (!actualSnippetSrc || !acceptedSnippetSrcs.includes(actualSnippetSrc)) {
      issues.push(
        `stale / mismatch in ${siteDirName}/${htmlFile}: #${snippetId} script src is "${actualSnippetSrc}", expected ${acceptedSnippetSrcs.map((s) => `"${s}"`).join(" or ")}.`,
      );
    }
  } else if (currentHtml !== nextHtml) {
    await writeFile(htmlPath, nextHtml, "utf8");
  }

  // 5. Optional dynamic snippet template in citeguard-desk/js/desk-app.js
  if (deskAppPath && existsSync(deskAppPath)) {
    const currentDeskApp = await readFile(deskAppPath, "utf8");
    const deskAppRe = /(<script\s+type="module"\s+src=")([^"]*\/citeguard-badge\.js)(")/;
    const m = currentDeskApp.match(deskAppRe);
    if (m) {
      if (check) {
        if (!acceptedSnippetSrcs.includes(m[2])) {
          issues.push(
            `stale / mismatch in citeguard-desk/js/desk-app.js: snippet script src is "${m[2]}", expected ${acceptedSnippetSrcs.map((s) => `"${s}"`).join(" or ")}.`,
          );
        }
      } else {
        const nextDeskApp = currentDeskApp.replace(deskAppRe, `$1${expectedSnippetSrc}$3`);
        if (currentDeskApp !== nextDeskApp) {
          await writeFile(deskAppPath, nextDeskApp, "utf8");
        }
      }
    }
  }

  return { hoconPath, manifestPath, issues };
}

async function syncSharedAssets(rootDir, check) {
  const pairs = [
    ["packages/citeguard-badge/citeguard-verifier.js", "citeguard-desk/js/verifier.js"],
    ["packages/citeguard-badge/citeguard-verifier.js", "venueledger/js/verifier.js"],
    ["packages/citeguard-badge/citeguard-badge.js", "citeguard-desk/citeguard-badge.js"],
    ["packages/citeguard-badge/venueledger-badge.js", "venueledger/venueledger-badge.js"],
  ];

  const issues = [];
  for (const [srcRel, destRel] of pairs) {
    const srcPath = path.join(rootDir, srcRel);
    const destPath = path.join(rootDir, destRel);
    if (!existsSync(srcPath)) {
      issues.push(`missing source asset ${srcRel}`);
      continue;
    }
    const srcBuf = await readFile(srcPath);
    const destExists = existsSync(destPath);
    const destBuf = destExists ? await readFile(destPath) : null;
    if (!destExists || !srcBuf.equals(destBuf)) {
      if (check) {
        issues.push(`stale / mismatch: ${destRel} differs from ${srcRel}`);
      } else {
        await writeFile(destPath, srcBuf);
      }
    }
  }
  return issues;
}

function runBuildNetwork(buildScript, hoconPath, manifestPath, check) {
  const cmdArgs = [buildScript, hoconPath, "--manifest", manifestPath];
  if (check) cmdArgs.push("--check");
  try {
    execFileSync(process.execPath, cmdArgs, {
      encoding: "utf8",
      stdio: check ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    return null;
  } catch (err) {
    const output = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
    return `build_network.mjs${check ? " --check" : ""} out of date / failed for ${path.basename(hoconPath)}${output ? `:\n${output}` : ""}`;
  }
}

export async function runSwitchEnv(argv = process.argv.slice(2), rootDir = ROOT) {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    printHelp();
    return 0;
  }

  const { mode, check, refPath, deskUrl, venueUrl } = parsed;
  const { buildScript } = resolveBuildScript(refPath, rootDir);

  const hasCustomDesk = deskUrl !== null;
  const hasCustomVenue = venueUrl !== null;

  const deskInfo = normalizeAndValidateUrl(
    hasCustomDesk ? deskUrl : DEFAULT_URLS[mode].desk,
    "CiteGuard Desk",
    mode,
  );
  const venueInfo = normalizeAndValidateUrl(
    hasCustomVenue ? venueUrl : DEFAULT_URLS[mode].venue,
    "VenueLedger",
    mode,
  );

  if (deskInfo.origin === venueInfo.origin) {
    throw new Error(
      `CiteGuard Desk (${deskInfo.origin}) and VenueLedger (${venueInfo.origin}) must use distinct origins for cross-site Consent Card linking.`,
    );
  }

  const deskNetworkUrl = `${deskInfo.base}/citeguard_desk`;
  const venueNetworkUrl = `${venueInfo.base}/venueledger_desk`;

  const deskToolName = safeName(parseExternalAgent(deskNetworkUrl, venueInfo.origin).agentName);
  const venueToolName = safeName(parseExternalAgent(venueNetworkUrl, deskInfo.origin).agentName);

  const expectedDeskSnippet = `${deskInfo.base}/citeguard-badge.js`;
  const expectedVenueSnippet = `${venueInfo.base}/venueledger-badge.js`;

  const acceptedDeskSnippets =
    mode === "local" && !hasCustomDesk
      ? [expectedDeskSnippet, BASELINE_SNIPPET_URLS.desk]
      : [expectedDeskSnippet];
  const acceptedVenueSnippets =
    mode === "local" && !hasCustomVenue
      ? [expectedVenueSnippet, BASELINE_SNIPPET_URLS.venue]
      : [expectedVenueSnippet];

  const allIssues = [];

  // Sync shared assets first (or verify parity in --check mode)
  allIssues.push(...(await syncSharedAssets(rootDir, check)));

  const deskSite = await processSite({
    rootDir,
    siteDirName: "citeguard-desk",
    hoconFile: "citeguard_desk.hocon",
    manifestFile: "agent-manifest.json",
    htmlFile: "index.html",
    networkName: "citeguard_desk",
    partnerNetworkName: "venueledger_desk",
    partnerLinkId: "venueledger-link",
    partnerHref: `${venueInfo.base}/`,
    partnerNetUrl: venueNetworkUrl,
    partnerOrigin: venueInfo.origin,
    partnerToolName: venueToolName,
    partnerLabel: "VenueLedger",
    snippetId: "badge-snippet",
    expectedSnippetSrc: expectedDeskSnippet,
    acceptedSnippetSrcs: acceptedDeskSnippets,
    deskAppPath: path.join(rootDir, "citeguard-desk/js/desk-app.js"),
    check,
    buildScript,
  });
  allIssues.push(...deskSite.issues);

  const venueSite = await processSite({
    rootDir,
    siteDirName: "venueledger",
    hoconFile: "venueledger_desk.hocon",
    manifestFile: "agent-manifest.json",
    htmlFile: "index.html",
    networkName: "venueledger_desk",
    partnerNetworkName: "citeguard_desk",
    partnerLinkId: "citeguard-link",
    partnerHref: `${deskInfo.base}/`,
    partnerNetUrl: deskNetworkUrl,
    partnerOrigin: deskInfo.origin,
    partnerToolName: deskToolName,
    partnerLabel: "CiteGuard Desk",
    snippetId: "venue-badge-snippet",
    expectedSnippetSrc: expectedVenueSnippet,
    acceptedSnippetSrcs: acceptedVenueSnippets,
    deskAppPath: null,
    check,
    buildScript,
  });
  allIssues.push(...venueSite.issues);

  // Run build_network.mjs (or --check) on both sites
  for (const site of [deskSite, venueSite]) {
    const buildErr = runBuildNetwork(buildScript, site.hoconPath, site.manifestPath, check);
    if (buildErr) allIssues.push(buildErr);
  }

  if (allIssues.length > 0) {
    console.error(`Environment check failed (${mode}):`);
    for (const issue of allIssues) {
      console.error(`  - ${issue}`);
    }
    return 1;
  }

  console.log(
    `\n${check ? "Check passed" : "Switched"} (${mode}):\n  CiteGuard Desk -> ${deskNetworkUrl} (tool: ${deskToolName})\n  VenueLedger    -> ${venueNetworkUrl} (tool: ${venueToolName})`,
  );
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
}

if (isMainModule()) {
  runSwitchEnv(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    });
}
