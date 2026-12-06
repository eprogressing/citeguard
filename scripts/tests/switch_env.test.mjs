import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { safeName, rewriteAnchorHrefById, parseExternalAgent } from "../switch_env.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const REF_DIR = path.resolve(REPO_ROOT, "../ref-agentic-web");

function createIsolatedWorkspace() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "switch-env-test-"));
  for (const item of ["citeguard-desk", "venueledger", "packages", "scripts"]) {
    cpSync(path.join(REPO_ROOT, item), path.join(tmpDir, item), {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}node_modules`),
    });
  }
  return tmpDir;
}

async function runSwitch(workspaceDir, args, envExtra = {}) {
  const scriptPath = path.join(workspaceDir, "scripts/switch_env.mjs");
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      cwd: workspaceDir,
      env: { ...process.env, ...envExtra },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout || "",
      stderr: err.stderr || "",
    };
  }
}

describe("scripts/switch_env.mjs", () => {
  it("passes --check for the current repo mode on clean isolated workspace copy without mutating files", async (t) => {
    const tmp = createIsolatedWorkspace();
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const manifest = JSON.parse(readFileSync(path.join(tmp, "citeguard-desk/agent-manifest.json"), "utf8"));
    const isProd = String(manifest.allowed_peers?.[0] || "").startsWith("https://");
    const activeMode = isProd ? "production" : "local";

    const beforeHtml = readFileSync(path.join(tmp, "citeguard-desk/index.html"), "utf8");
    const res = await runSwitch(tmp, [activeMode, "--check", "--ref", REF_DIR]);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, new RegExp(`Check passed \\(${activeMode}\\)`));
    const afterHtml = readFileSync(path.join(tmp, "citeguard-desk/index.html"), "utf8");
    assert.equal(afterHtml, beforeHtml);
  });

  it("matches runtime/runner.js safeName() parity for long, hyphenated, and underscore paths", () => {
    const longUrl = "https://venue.example.org/org-sub/very-long-network-name-that-exceeds-sixty-characters-1234567/venueledger_desk";
    const { agentName } = parseExternalAgent(longUrl, "https://desk.example.org");
    const computed = safeName(agentName);
    assert.equal(computed.length, 60);
    assert.equal(computed, "org_sub_very_long_network_name_that_exceeds_sixty_characters");
    assert.equal(safeName("___leading_underscores"), "leading_underscores");
    assert.equal(safeName("---"), "tool");
  });

  it("rewrites multi-agent HOCON cleanly, preserves custom specialists, normalizes trailing slashes, and roundtrips production <-> local", async (t) => {
    const tmp = createIsolatedWorkspace();
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const deskHoconPath = path.join(tmp, "citeguard-desk/citeguard_desk.hocon");
    let deskHocon = readFileSync(deskHoconPath, "utf8");
    deskHocon = deskHocon.replace(
      `"retraction_auditor",`,
      `"retraction_auditor",\n                "custom_local_specialist",`,
    );
    const lastBracket = deskHocon.lastIndexOf("]");
    deskHocon = `${deskHocon.slice(0, lastBracket)},\n        {\n            "name": "custom_local_specialist",\n            "function": {\n                "description": "Custom local specialist agent.",\n                "parameters": {\n                    "type": "object",\n                    "properties": { "request": { "type": "string", "description": "Request" } },\n                    "required": ["request"]\n                }\n            },\n            "instructions": "Support custom local checks. {grounding_rules}",\n            "tools": []\n        }\n    ]\n}`;
    writeFileSync(deskHoconPath, deskHocon, "utf8");

    const longSubpath = "/dept-alpha/subpath-with-many-characters-exceeding-sixty-limit-xyz";
    const prodArgs = [
      "production",
      "--ref", REF_DIR,
      "--desk-url=https://desk.example.org/citeguard///",
      `--venue-url=https://venue.example.org${longSubpath}//`,
    ];

    const prod1 = await runSwitch(tmp, prodArgs);
    assert.equal(prod1.code, 0, `${prod1.stdout}\n${prod1.stderr}`);

    // Idempotent second run in production
    const prod2 = await runSwitch(tmp, prodArgs);
    assert.equal(prod2.code, 0, `${prod2.stdout}\n${prod2.stderr}`);

    const updatedHocon = readFileSync(deskHoconPath, "utf8");
    assert.ok(updatedHocon.includes(`"retraction_auditor"`));
    assert.ok(updatedHocon.includes(`"privacy_receipt_specialist"`));
    assert.ok(updatedHocon.includes(`"custom_local_specialist"`));
    assert.ok(updatedHocon.includes(`"https://venue.example.org${longSubpath}/venueledger_desk"`));
    assert.ok(!updatedHocon.includes(`"http://localhost:8081/venueledger_desk"`));

    const expectedVenueTool = safeName(
      parseExternalAgent(`https://venue.example.org${longSubpath}/venueledger_desk`).agentName,
    );
    assert.ok(updatedHocon.includes(`ask ${expectedVenueTool} with the journal name`));

    // production --check passes
    const prodCheck = await runSwitch(tmp, [
      "production",
      "--check",
      "--ref", REF_DIR,
      "--desk-url", "https://desk.example.org/citeguard",
      "--venue-url", `https://venue.example.org${longSubpath}`,
    ]);
    assert.equal(prodCheck.code, 0, `${prodCheck.stdout}\n${prodCheck.stderr}`);

    // Roundtrip back to local
    const backLocal = await runSwitch(tmp, ["local", "--ref", REF_DIR]);
    assert.equal(backLocal.code, 0, `${backLocal.stdout}\n${backLocal.stderr}`);

    const localHocon = readFileSync(deskHoconPath, "utf8");
    assert.ok(localHocon.includes(`"custom_local_specialist"`));
    assert.ok(localHocon.includes(`"http://localhost:8081/venueledger_desk"`));
    assert.ok(localHocon.includes(`ask venueledger_desk with the journal name`));

    const localCheck = await runSwitch(tmp, ["local", "--check", "--ref", REF_DIR]);
    assert.equal(localCheck.code, 0, `${localCheck.stdout}\n${localCheck.stderr}`);
  });

  it("handles attribute-order-independent HTML link rewriting and syncs badge/verifier assets", async (t) => {
    const tmp = createIsolatedWorkspace();
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    // Flip attribute order and quote style in citeguard-desk/index.html
    const deskHtmlPath = path.join(tmp, "citeguard-desk/index.html");
    let deskHtml = readFileSync(deskHtmlPath, "utf8");
    deskHtml = deskHtml.replace(
      /<a\s+id="venueledger-link"\s+href="[^"]+">VenueLedger<\/a>/,
      `<a class="peer" href='http://localhost:8081/' id='venueledger-link'>VenueLedger</a>`,
    );
    writeFileSync(deskHtmlPath, deskHtml, "utf8");

    // Mutate package source files to verify sync
    const marker = "// TEST_SYNC_MARKER_M4";
    const pkgVerifier = path.join(tmp, "packages/citeguard-badge/citeguard-verifier.js");
    writeFileSync(pkgVerifier, `${readFileSync(pkgVerifier, "utf8")}\n${marker}\n`, "utf8");

    const res = await runSwitch(tmp, [
      "prod",
      "--ref", REF_DIR,
      "--desk-url", "https://desk.example.org/cg",
      "--venue-url", "https://venue.example.org/vl",
    ]);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);

    const updatedHtml = readFileSync(deskHtmlPath, "utf8");
    assert.ok(updatedHtml.includes(`href='https://venue.example.org/vl/' id='venueledger-link'`));
    assert.ok(updatedHtml.includes(`https://desk.example.org/cg/citeguard-badge.js`));

    const deskApp = readFileSync(path.join(tmp, "citeguard-desk/js/desk-app.js"), "utf8");
    assert.ok(deskApp.includes(`https://desk.example.org/cg/citeguard-badge.js`));

    assert.ok(readFileSync(path.join(tmp, "citeguard-desk/js/verifier.js"), "utf8").includes(marker));
    assert.ok(readFileSync(path.join(tmp, "venueledger/js/verifier.js"), "utf8").includes(marker));

    // Also unit-test rewriteAnchorHrefById helper directly
    const helperOut = rewriteAnchorHrefById(`<a data-x="1" href="https://old.org/" id="citeguard-link">CG</a>`, "citeguard-link", "https://new.org/");
    assert.equal(helperOut.matched, true);
    assert.ok(helperOut.html.includes(`href="https://new.org/"`));
  });

  it("supports AGENTIC_WEB_DIR env var and local --desk-url / --venue-url overrides", async (t) => {
    const tmp = createIsolatedWorkspace();
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const res = await runSwitch(
      tmp,
      ["local", "--desk-url", "http://127.0.0.1:9080", "--venue-url", "http://localhost:9081"],
      { AGENTIC_WEB_DIR: REF_DIR },
    );
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);

    const deskManifest = JSON.parse(readFileSync(path.join(tmp, "citeguard-desk/agent-manifest.json"), "utf8"));
    assert.deepEqual(deskManifest.allowed_peers, ["http://localhost:9081"]);

    const checkRes = await runSwitch(
      tmp,
      ["local", "--check", "--desk-url", "http://127.0.0.1:9080", "--venue-url", "http://localhost:9081"],
      { AGENTIC_WEB_DIR: REF_DIR },
    );
    assert.equal(checkRes.code, 0, `${checkRes.stdout}\n${checkRes.stderr}`);
  });

  it("detects stale manifest, HOCON, HTML snippet, and unsynced assets in --check without mutating files", async (t) => {
    const tmp = createIsolatedWorkspace();
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    // 1. Stale manifest
    const manifestPath = path.join(tmp, "citeguard-desk/agent-manifest.json");
    const m = JSON.parse(readFileSync(manifestPath, "utf8"));
    m.allowed_peers = ["https://stale.example.org"];
    const staleManifestRaw = JSON.stringify(m, null, 2);
    writeFileSync(manifestPath, staleManifestRaw, "utf8");

    const resManifest = await runSwitch(tmp, ["local", "--check", "--ref", REF_DIR]);
    assert.equal(resManifest.code, 1);
    assert.match(resManifest.stderr, /stale|mismatch/i);
    assert.equal(readFileSync(manifestPath, "utf8"), staleManifestRaw);

    // 2. Stale snippet URL in local --check
    const htmlPath = path.join(tmp, "citeguard-desk/index.html");
    const origHtml = readFileSync(htmlPath, "utf8");
    const staleHtml = origHtml.replace(
      "https://eprogressing.github.io/citeguard/citeguard-badge.js",
      "https://stale-other.example.org/citeguard-badge.js",
    );
    writeFileSync(htmlPath, staleHtml, "utf8");
    const resHtml = await runSwitch(tmp, ["local", "--check", "--ref", REF_DIR]);
    assert.equal(resHtml.code, 1);
    assert.match(resHtml.stderr, /stale|mismatch/i);
    assert.equal(readFileSync(htmlPath, "utf8"), staleHtml);

    // 3. Unsynced asset in --check
    const deskVerifierPath = path.join(tmp, "citeguard-desk/js/verifier.js");
    const staleVerifier = `${readFileSync(deskVerifierPath, "utf8")}\n// drift\n`;
    writeFileSync(deskVerifierPath, staleVerifier, "utf8");
    const resAsset = await runSwitch(tmp, ["local", "--check", "--ref", REF_DIR]);
    assert.equal(resAsset.code, 1);
    assert.match(resAsset.stderr, /stale|mismatch/i);
    assert.equal(readFileSync(deskVerifierPath, "utf8"), staleVerifier);
  });

  it("rejects identical origins, missing --ref, invalid URLs, http in production, and unknown modes/flags", async (t) => {
    const tmp = createIsolatedWorkspace();
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const sameOrigin = await runSwitch(tmp, [
      "production",
      "--ref", REF_DIR,
      "--desk-url", "https://same.example.org/desk",
      "--venue-url", "https://same.example.org/venue",
    ]);
    assert.equal(sameOrigin.code, 1);
    assert.match(sameOrigin.stderr, /distinct origins/i);

    const missingRef = await runSwitch(tmp, ["local", "--ref", "/nonexistent/ref-agentic-web"]);
    assert.equal(missingRef.code, 1);
    assert.doesNotMatch(missingRef.stderr, /MODULE_NOT_FOUND/);
    assert.match(missingRef.stderr, /not found/i);

    const queryUrl = await runSwitch(tmp, [
      "production",
      "--ref", REF_DIR,
      "--desk-url", "https://desk.example.org/?foo=1",
    ]);
    assert.equal(queryUrl.code, 1);
    assert.match(queryUrl.stderr, /query strings/i);

    const httpProd = await runSwitch(tmp, [
      "production",
      "--ref", REF_DIR,
      "--desk-url", "http://desk.example.org",
    ]);
    assert.equal(httpProd.code, 1);
    assert.match(httpProd.stderr, /https:/i);

    const badMode = await runSwitch(tmp, ["staging", "--ref", REF_DIR]);
    assert.equal(badMode.code, 1);
    assert.match(badMode.stderr, /unknown mode/i);

    const badFlag = await runSwitch(tmp, ["local", "--bogus", "--ref", REF_DIR]);
    assert.equal(badFlag.code, 1);
    assert.match(badFlag.stderr, /unknown flag/i);
  });
});
