import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("packages/citeguard-badge package metadata & zero-dependency hygiene", () => {
  it("validates package.json fields, zero dependencies, exports, and bin", async () => {
    const pkg = JSON.parse(await readFile(path.join(PKG_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.name, "citeguard-badge");
    assert.equal(pkg.type, "module");
    assert.equal(pkg.license, "Apache-2.0");
    assert.equal(pkg.engines?.node, ">=22.0.0");
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.devDependencies, undefined);
    assert.equal(pkg.exports["."], "./citeguard-badge.js");
    assert.equal(pkg.exports["./venueledger-badge"], "./venueledger-badge.js");
    assert.equal(pkg.exports["./verifier"], "./citeguard-verifier.js");
    assert.equal(pkg.bin["citeguard-verify"], "./bin/citeguard-verify.mjs");

    // Verify every exported entrypoint imports cleanly
    const mainMod = await import(path.join(PKG_ROOT, pkg.exports["."]));
    assert.equal(typeof mainMod.CiteGuardBadge, "function");
    assert.equal(typeof mainMod.cleanDoi, "function");

    const venueMod = await import(path.join(PKG_ROOT, pkg.exports["./venueledger-badge"]));
    assert.equal(typeof venueMod.VenueLedgerBadge, "function");
    assert.equal(typeof venueMod.normalizeIssn, "function");

    const verifierMod = await import(path.join(PKG_ROOT, pkg.exports["./verifier"]));
    assert.equal(typeof verifierMod.verifyArtifact, "function");
    assert.equal(typeof verifierMod.canonicalizeJson, "function");
  });

  it("ensures browser-facing modules contain zero node:* or external imports", async () => {
    for (const file of ["citeguard-badge.js", "venueledger-badge.js", "citeguard-verifier.js"]) {
      const src = await readFile(path.join(PKG_ROOT, file), "utf8");
      assert.equal(/\bfrom\s+["']node:/.test(src), false, `${file} must not import node:*`);
      assert.equal(/\bimport\s+/.test(src), false, `${file} must have zero imports`);
    }
  });

  it("ensures README.md documents both badges, verifier, CLI, and zero-key operation", async () => {
    const readme = await readFile(path.join(PKG_ROOT, "README.md"), "utf8");
    assert.match(readme, /<citeguard-badge>/);
    assert.match(readme, /<venueledger-badge>/);
    assert.match(readme, /citeguard-verifier\.js/);
    assert.match(readme, /citeguard-verify/);
    assert.match(readme, /citeguard-verified/);
    assert.match(readme, /venueledger-verified/);
    assert.match(readme, /Zero API keys/i);
  });
});
