#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { verifyArtifact, verifyArtifactChain } from "../citeguard-verifier.js";

function printHelp() {
  console.log(`citeguard-verify — Verify CiteGuard Desk & VenueLedger cryptographic artifacts

Usage:
  citeguard-verify --file <path> [--json]
  citeguard-verify --chain <path> [--json]
  citeguard-verify --help

Options:
  --file <path>    Verify a single signed or SHA-256 artifact bundle JSON file
  --chain <path>   Verify a hash-linked JSON array of artifact bundles
  --json           Output machine-readable JSON result
  -h, --help       Show this help message

Exit codes:
  0  Artifact or chain is cryptographically valid
  1  Tampered, invalid, malformed input, or CLI usage error`);
}

function parseArgs(argv) {
  let mode = null;
  let targetPath = null;
  let jsonOutput = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--file" || arg === "--chain") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing path value for ${arg}`);
      }
      if (mode !== null) {
        throw new Error("Specify either --file or --chain, not both");
      }
      mode = arg === "--file" ? "file" : "chain";
      targetPath = next;
      i++;
    } else if (arg.startsWith("--file=") || arg.startsWith("--chain=")) {
      const eqIdx = arg.indexOf("=");
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (!val) {
        throw new Error(`Missing path value for ${flag}`);
      }
      if (mode !== null) {
        throw new Error("Specify either --file or --chain, not both");
      }
      mode = flag === "--file" ? "file" : "chain";
      targetPath = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { mode, targetPath, jsonOutput, help };
}

async function main() {
  const rawArgv = process.argv.slice(2);
  const wantsJson = rawArgv.includes("--json");

  let parsedArgs;
  try {
    parsedArgs = parseArgs(rawArgv);
  } catch (err) {
    if (wantsJson) {
      console.log(JSON.stringify({ ok: false, reason: err.message }));
    } else {
      console.error(`Error: ${err.message}`);
      printHelp();
    }
    process.exit(1);
  }

  if (parsedArgs.help) {
    printHelp();
    process.exit(0);
  }

  if (!parsedArgs.mode || !parsedArgs.targetPath) {
    const msg = "Must provide --file <path> or --chain <path>.";
    if (wantsJson) {
      console.log(JSON.stringify({ ok: false, reason: msg }));
    } else {
      console.error(`Error: ${msg}`);
      printHelp();
    }
    process.exit(1);
  }

  const resolvedPath = path.resolve(process.cwd(), parsedArgs.targetPath);
  let rawText;
  try {
    rawText = await readFile(resolvedPath, "utf8");
  } catch (err) {
    const msg = `Failed to read ${resolvedPath}: ${err.message}`;
    if (parsedArgs.jsonOutput) {
      console.log(JSON.stringify({ ok: false, mode: parsedArgs.mode, file: resolvedPath, reason: msg }));
    } else {
      console.error(`FAIL: ${msg}`);
    }
    process.exit(1);
  }

  let parsedJson;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    const msg = `Invalid JSON in ${resolvedPath}: ${err.message}`;
    if (parsedArgs.jsonOutput) {
      console.log(JSON.stringify({ ok: false, mode: parsedArgs.mode, file: resolvedPath, reason: msg }));
    } else {
      console.error(`FAIL: ${msg}`);
    }
    process.exit(1);
  }

  const result =
    parsedArgs.mode === "chain"
      ? await verifyArtifactChain(parsedJson)
      : await verifyArtifact(parsedJson);

  if (parsedArgs.jsonOutput) {
    console.log(
      JSON.stringify(
        {
          mode: parsedArgs.mode,
          file: resolvedPath,
          ...result,
        },
        null,
        2,
      ),
    );
  } else if (parsedArgs.mode === "file") {
    if (result.ok) {
      const sigStr =
        result.signatureVerified === null
          ? "unsigned (SHA-256 only)"
          : "ECDSA P-256 signature verified";
      console.log(`PASS: ${resolvedPath}`);
      console.log(`  sha256Match: ${result.sha256Match} (${result.actualSha256})`);
      console.log(`  signature:   ${sigStr}`);
    } else {
      console.error(`FAIL: ${resolvedPath}`);
      console.error(`  sha256Match:       ${result.sha256Match}`);
      console.error(`  signatureVerified: ${result.signatureVerified}`);
      console.error(`  reason:            ${result.reason || "Verification failed"}`);
    }
  } else {
    const sigSummary = result.allSigned
      ? "all nodes ECDSA P-256 signed & verified"
      : result.signatureStatus === "mixed"
        ? "mixed ECDSA P-256 signed & unsigned SHA-256 nodes"
        : result.signatureStatus === "signed_with_failures"
          ? "ECDSA P-256 signature verification failed"
          : result.signatureStatus === "unsigned"
            ? "unsigned (SHA-256 hash chain only)"
            : "invalid";

    if (result.ok) {
      console.log(`PASS: ${resolvedPath} (${result.results.length} artifacts verified in hash chain)`);
      console.log(`  signatures: ${sigSummary}`);
      for (const node of result.results) {
        const nodeSig =
          node.signatureVerified === true
            ? "ECDSA P-256 verified"
            : node.signatureVerified === false
              ? "ECDSA P-256 FAILED"
              : "unsigned (SHA-256 only)";
        console.log(
          `  node[${node.index}]: ok=${node.ok} sha256Match=${node.sha256Match} link=${node.chainLinkValid} signature=${nodeSig}`,
        );
      }
    } else {
      console.error(`FAIL: ${resolvedPath}`);
      console.error(`  brokenAtIndex: ${result.brokenAtIndex}`);
      console.error(`  signatures:    ${sigSummary}`);
      const broken =
        result.brokenAtIndex !== null ? result.results[result.brokenAtIndex] : null;
      console.error(
        `  reason:        ${broken?.reason || result.reason || "Chain verification failed"}`,
      );
      for (const node of result.results || []) {
        const nodeSig =
          node.signatureVerified === true
            ? "ECDSA P-256 verified"
            : node.signatureVerified === false
              ? "ECDSA P-256 FAILED"
              : "unsigned (SHA-256 only)";
        console.error(
          `  node[${node.index}]: ok=${node.ok} sha256Match=${node.sha256Match} link=${node.chainLinkValid} signature=${nodeSig}${node.reason ? ` (${node.reason})` : ""}`,
        );
      }
    }
  }

  process.exit(result.ok ? 0 : 1);
}

main();
