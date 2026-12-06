import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateAttestationKeyPair, signArtifact } from "../citeguard-verifier.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../bin/citeguard-verify.mjs");

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args]);
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout || "",
      stderr: err.stderr || "",
    };
  }
}

describe("citeguard-verify CLI", () => {
  it("prints usage and exits 0 on --help", async () => {
    const res = await runCli(["--help"]);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /--file/);
    assert.match(res.stdout, /--chain/);
    assert.match(res.stdout, /--json/);
  });

  it("verifies valid and tampered single artifact files (--file & --json)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "citeguard-cli-"));
    try {
      const keyPair = await generateAttestationKeyPair();
      const valid = await signArtifact({ doi: "10.1038/nature14539", clean: true }, { keyPair });
      const validFile = path.join(tmpDir, "valid.json");
      await writeFile(validFile, JSON.stringify(valid), "utf8");

      const okRes = await runCli(["--file", validFile, "--json"]);
      assert.equal(okRes.code, 0);
      const okJson = JSON.parse(okRes.stdout);
      assert.equal(okJson.ok, true);
      assert.equal(okJson.sha256Match, true);
      assert.equal(okJson.signatureVerified, true);

      const tampered = structuredClone(valid);
      tampered.payload.clean = false;
      const tamperedFile = path.join(tmpDir, "tampered.json");
      await writeFile(tamperedFile, JSON.stringify(tampered), "utf8");

      const failRes = await runCli(["--file", tamperedFile, "--json"]);
      assert.equal(failRes.code, 1);
      const failJson = JSON.parse(failRes.stdout);
      assert.equal(failJson.ok, false);
      assert.equal(failJson.sha256Match, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies valid and broken hash chains (--chain)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "citeguard-chain-"));
    try {
      const keyPair = await generateAttestationKeyPair();
      const b0 = await signArtifact({ seq: 0 }, { keyPair });
      const b1 = await signArtifact({ seq: 1 }, { keyPair, prevSha256: b0.sha256 });
      const chainFile = path.join(tmpDir, "chain.json");
      await writeFile(chainFile, JSON.stringify([b0, b1]), "utf8");

      const okRes = await runCli(["--chain", chainFile]);
      assert.equal(okRes.code, 0);
      assert.match(okRes.stdout, /PASS/);
      assert.match(okRes.stdout, /all nodes ECDSA P-256 signed & verified/i);
      assert.match(okRes.stdout, /node\[0\]:.*ECDSA P-256 verified/);
      assert.match(okRes.stdout, /node\[1\]:.*ECDSA P-256 verified/);

      const okJsonRes = await runCli(["--chain", chainFile, "--json"]);
      assert.equal(okJsonRes.code, 0);
      const okJson = JSON.parse(okJsonRes.stdout);
      assert.equal(okJson.ok, true);
      assert.equal(okJson.allSigned, true);
      assert.equal(okJson.signatureStatus, "all_signed");
      assert.equal(okJson.results[0].signatureVerified, true);
      assert.equal(okJson.results[1].signatureVerified, true);

      // Mixed signed + unsigned tail must fail closed in CLI --chain (text and --json)
      const unsignedTail = await signArtifact({ seq: 2, forged: true }, { prevSha256: b1.sha256 });
      const mixedFile = path.join(tmpDir, "mixed.json");
      await writeFile(mixedFile, JSON.stringify([b0, b1, unsignedTail]), "utf8");

      const mixedTextRes = await runCli(["--chain", mixedFile]);
      assert.equal(mixedTextRes.code, 1);
      assert.match(mixedTextRes.stderr, /FAIL/);
      assert.match(mixedTextRes.stderr, /Mixed-algorithm downgrade/i);
      assert.match(mixedTextRes.stderr, /node\[2\]:.*unsigned \(SHA-256 only\)/);

      const mixedJsonRes = await runCli(["--chain", mixedFile, "--json"]);
      assert.equal(mixedJsonRes.code, 1);
      const mixedJson = JSON.parse(mixedJsonRes.stdout);
      assert.equal(mixedJson.ok, false);
      assert.equal(mixedJson.brokenAtIndex, 2);
      assert.equal(mixedJson.allSigned, false);
      assert.equal(mixedJson.signatureStatus, "mixed");

      const brokenFile = path.join(tmpDir, "broken.json");
      const broken = structuredClone([b0, b1]);
      broken[1].prevSha256 = "f".repeat(64);
      await writeFile(brokenFile, JSON.stringify(broken), "utf8");

      const failRes = await runCli(["--chain", brokenFile, "--json"]);
      assert.equal(failRes.code, 1);
      const failJson = JSON.parse(failRes.stdout);
      assert.equal(failJson.ok, false);
      assert.equal(failJson.brokenAtIndex, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits valid { ok: false, reason } JSON on CLI usage errors when --json is passed", async () => {
    for (const args of [
      ["--json"],
      ["--file", "a.json", "--chain", "b.json", "--json"],
      ["--unknown", "--json"],
      ["--file", "--json"],
    ]) {
      const res = await runCli(args);
      assert.equal(res.code, 1);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(typeof parsed.reason, "string");
      assert.ok(parsed.reason.length > 0);
    }
  });

  it("exits 1 on invalid CLI flags, missing files, or invalid JSON", async () => {
    const noArgs = await runCli([]);
    assert.equal(noArgs.code, 1);

    const bothFlags = await runCli(["--file", "a.json", "--chain", "b.json"]);
    assert.equal(bothFlags.code, 1);

    const missingFile = await runCli(["--file", "/nonexistent/path/artifact.json"]);
    assert.equal(missingFile.code, 1);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "citeguard-badjson-"));
    try {
      const badJsonFile = path.join(tmpDir, "bad.json");
      await writeFile(badJsonFile, "{not valid json", "utf8");
      const badRes = await runCli(["--file", badJsonFile]);
      assert.equal(badRes.code, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
