/**
 * citeguard-verifier.js — Zero-dependency cryptographic attestation & egress guard
 * for the Open Agentic Web.
 *
 * Works identically in modern browsers and Node.js 22+ via globalThis.crypto.subtle
 * with zero external or node:* imports.
 */

const ATTESTATION_DOMAIN = "citeguard-attestation-v1";
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const MIN_PRIVATE_NOTE_OVERLAP = 18;

function getSubtleCrypto() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto API (globalThis.crypto.subtle) is unavailable in this environment");
  }
  return subtle;
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64Url(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(str) {
  if (typeof str !== "string" || !str.length) {
    throw new Error("Empty signature string");
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(str)) {
    throw new Error("Invalid base64/base64url characters");
  }
  let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = base64.length % 4;
  if (pad === 1) {
    throw new Error("Invalid base64 length");
  }
  if (pad > 0) {
    base64 += "=".repeat(4 - pad);
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function serializeCanonical(
  rawValue,
  key,
  ancestors,
  isTopLevel = false,
  toJsonAncestors = new Set(),
) {
  let value = rawValue;
  let addedToJsonAncestor = false;
  if (rawValue !== null && typeof rawValue === "object" && typeof rawValue.toJSON === "function") {
    if (toJsonAncestors.has(rawValue) || ancestors.has(rawValue)) {
      throw new TypeError("Cannot canonicalize circular structure to JSON");
    }
    toJsonAncestors.add(rawValue);
    addedToJsonAncestor = true;
    try {
      value = rawValue.toJSON(key);
      if (value === rawValue) {
        throw new TypeError("Cannot canonicalize circular toJSON value");
      }
    } catch (err) {
      toJsonAncestors.delete(rawValue);
      throw err;
    }
  }

  try {
    if (value === null) {
      return "null";
    }

    let val = value;
    if (val instanceof Number || val instanceof String || val instanceof Boolean) {
      val = val.valueOf();
    } else if (
      typeof BigInt !== "undefined" &&
      (val instanceof BigInt ||
        (typeof val === "object" &&
          typeof val.valueOf === "function" &&
          typeof val.valueOf() === "bigint"))
    ) {
      throw new TypeError("Do not know how to serialize a BigInt");
    }

    const t = typeof val;
    if (t === "bigint") {
      throw new TypeError("Do not know how to serialize a BigInt");
    }
    if (t === "undefined" || t === "function" || t === "symbol") {
      if (isTopLevel) {
        throw new TypeError("Top-level value is not JSON-serializable");
      }
      return undefined;
    }
    if (t === "boolean") {
      return val ? "true" : "false";
    }
    if (t === "number") {
      if (Object.is(val, -0)) return "0";
      if (!Number.isFinite(val)) return "null";
      return String(val);
    }
    if (t === "string") {
      return JSON.stringify(val);
    }

    // Object or Array (DAG-safe active-ancestor circular guard)
    if (ancestors.has(val)) {
      throw new TypeError("Cannot canonicalize circular structure to JSON");
    }

    ancestors.add(val);
    try {
      if (Array.isArray(val)) {
        const items = new Array(val.length);
        for (let i = 0; i < val.length; i++) {
          const serialized = serializeCanonical(val[i], String(i), ancestors, false, toJsonAncestors);
          items[i] = serialized === undefined ? "null" : serialized;
        }
        return `[${items.join(",")}]`;
      }

      const keys = Object.keys(val).sort();
      const parts = [];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const serialized = serializeCanonical(val[k], k, ancestors, false, toJsonAncestors);
        if (serialized !== undefined) {
          parts.push(`${JSON.stringify(k)}:${serialized}`);
        }
      }
      return `{${parts.join(",")}}`;
    } finally {
      ancestors.delete(val);
    }
  } finally {
    if (addedToJsonAncestor) {
      toJsonAncestors.delete(rawValue);
    }
  }
}

/**
 * Deterministic sorted-key canonical JSON serializer (RFC-style, zero whitespace).
 */
export function canonicalizeJson(value) {
  return serializeCanonical(value, "", new Set(), true, new Set());
}

async function sha256Utf8Hex(text) {
  const subtle = getSubtleCrypto();
  const bytes = new TextEncoder().encode(text);
  const digest = await subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Canonicalize any JSON-serializable value and return its lowercase 64-char SHA-256 hex digest.
 */
export async function computeCanonicalSha256(value) {
  const canonical = canonicalizeJson(value);
  return sha256Utf8Hex(canonical);
}

/**
 * Generate an ECDSA P-256 / SHA-256 attestation key pair via Web Crypto.
 */
export async function generateAttestationKeyPair() {
  const subtle = getSubtleCrypto();
  const keyPair = await subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicKeyJwk = await subtle.exportKey("jwk", keyPair.publicKey);
  return {
    publicKeyJwk,
    privateKey: keyPair.privateKey,
  };
}

function normalizePrevSha256(prevSha256) {
  if (prevSha256 === undefined || prevSha256 === null) {
    return null;
  }
  if (typeof prevSha256 !== "string" || !HEX_SHA256_RE.test(prevSha256)) {
    throw new TypeError("prevSha256 must be null or a 64-character lowercase hex SHA-256 string");
  }
  return prevSha256;
}

/**
 * Produce a canonical SHA-256 (and optionally ECDSA P-256 signed) attestation bundle.
 */
export async function signArtifact(payload, options = {}) {
  const { keyPair = null, prevSha256 = null } = options || {};
  const canonicalJson = canonicalizeJson(payload);
  const sha256 = await sha256Utf8Hex(canonicalJson);
  const normalizedPrev = normalizePrevSha256(prevSha256);

  if (keyPair == null) {
    return {
      payload,
      canonicalJson,
      sha256,
      prevSha256: normalizedPrev,
      algorithm: "SHA-256",
    };
  }

  const subtle = getSubtleCrypto();
  if (!keyPair.privateKey) {
    throw new TypeError("keyPair.privateKey is required when signing an artifact");
  }

  let publicKeyJwk = keyPair.publicKeyJwk;
  if (!publicKeyJwk && keyPair.publicKey) {
    publicKeyJwk = await subtle.exportKey("jwk", keyPair.publicKey);
  }
  if (!publicKeyJwk || typeof publicKeyJwk !== "object") {
    throw new TypeError("keyPair.publicKeyJwk (or keyPair.publicKey) is required when signing");
  }

  const signingInput = canonicalizeJson({
    domain: ATTESTATION_DOMAIN,
    sha256,
    prevSha256: normalizedPrev,
  });
  const sigBuffer = await subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    keyPair.privateKey,
    new TextEncoder().encode(signingInput),
  );
  const signature = bytesToBase64Url(new Uint8Array(sigBuffer));

  return {
    payload,
    canonicalJson,
    sha256,
    prevSha256: normalizedPrev,
    signature,
    publicKeyJwk,
    algorithm: "ECDSA-P256-SHA256",
  };
}

/**
 * Fail-closed cryptographic verification of an artifact bundle.
 * Catches 1-byte tampering in payload, canonicalJson, sha256, prevSha256, signature, or publicKeyJwk.
 */
export async function verifyArtifact(bundle) {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    return {
      ok: false,
      sha256Match: false,
      expectedSha256: "",
      actualSha256: "",
      signatureVerified: null,
      reason: "Artifact bundle must be a non-null plain object",
    };
  }

  const expectedSha256 = typeof bundle.sha256 === "string" ? bundle.sha256 : "";

  if (!Object.hasOwn(bundle, "payload") || bundle.payload === undefined) {
    return {
      ok: false,
      sha256Match: false,
      expectedSha256,
      actualSha256: "",
      signatureVerified: null,
      reason: "Artifact bundle is missing payload",
    };
  }

  let recomputedCanonical;
  let actualSha256;
  try {
    recomputedCanonical = canonicalizeJson(bundle.payload);
    actualSha256 = await sha256Utf8Hex(recomputedCanonical);
  } catch (err) {
    return {
      ok: false,
      sha256Match: false,
      expectedSha256,
      actualSha256: "",
      signatureVerified: null,
      reason: `Payload canonicalization failed: ${err?.message || "invalid payload"}`,
    };
  }

  const expectedHashFormatValid = HEX_SHA256_RE.test(expectedSha256);
  let canonicalJsonMatch = true;
  if (Object.hasOwn(bundle, "canonicalJson") && bundle.canonicalJson !== undefined) {
    canonicalJsonMatch =
      typeof bundle.canonicalJson === "string" && bundle.canonicalJson === recomputedCanonical;
  }

  const sha256Match =
    expectedHashFormatValid && actualSha256 === expectedSha256 && canonicalJsonMatch;

  const prevValid =
    bundle.prevSha256 === undefined ||
    bundle.prevSha256 === null ||
    (typeof bundle.prevSha256 === "string" && HEX_SHA256_RE.test(bundle.prevSha256));

  const algorithm = bundle.algorithm;
  if (algorithm !== "SHA-256" && algorithm !== "ECDSA-P256-SHA256") {
    return {
      ok: false,
      sha256Match,
      expectedSha256,
      actualSha256,
      signatureVerified: null,
      reason:
        algorithm === undefined || algorithm === null || algorithm === ""
          ? "Missing bundle algorithm (expected SHA-256 or ECDSA-P256-SHA256)"
          : `Unsupported algorithm: ${String(algorithm)}`,
    };
  }

  const hasSig = bundle.signature !== undefined && bundle.signature !== null;
  const hasJwk = bundle.publicKeyJwk !== undefined && bundle.publicKeyJwk !== null;

  if (algorithm === "ECDSA-P256-SHA256" && (!hasSig || !hasJwk)) {
    return {
      ok: false,
      sha256Match,
      expectedSha256,
      actualSha256,
      signatureVerified: false,
      reason: "ECDSA-P256-SHA256 bundle requires both signature and publicKeyJwk",
    };
  }
  if (hasSig !== hasJwk) {
    return {
      ok: false,
      sha256Match,
      expectedSha256,
      actualSha256,
      signatureVerified: false,
      reason: "Signature and publicKeyJwk must both be present or both omitted",
    };
  }
  if (algorithm === "SHA-256" && (hasSig || hasJwk)) {
    return {
      ok: false,
      sha256Match,
      expectedSha256,
      actualSha256,
      signatureVerified: false,
      reason: "Algorithm SHA-256 cannot carry ECDSA signature fields",
    };
  }

  let signatureVerified = null;
  let signatureFailureReason = "";

  if (hasSig && hasJwk) {
    signatureVerified = false;
    try {
      const jwk = bundle.publicKeyJwk;
      if (
        !jwk ||
        typeof jwk !== "object" ||
        jwk.kty !== "EC" ||
        jwk.crv !== "P-256" ||
        typeof jwk.x !== "string" ||
        typeof jwk.y !== "string"
      ) {
        throw new Error("Malformed ECDSA P-256 publicKeyJwk");
      }

      const sigBytes = base64UrlToBytes(bundle.signature);
      if (sigBytes.length !== 64) {
        throw new Error("ECDSA P-256 signature must be 64 bytes");
      }

      const subtle = getSubtleCrypto();
      const sanitizedJwk = {
        kty: "EC",
        crv: "P-256",
        x: jwk.x,
        y: jwk.y,
        ext: true,
        key_ops: ["verify"],
      };
      const publicKey = await subtle.importKey(
        "jwk",
        sanitizedJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );

      const signingInput = canonicalizeJson({
        domain: ATTESTATION_DOMAIN,
        sha256: expectedSha256,
        prevSha256: bundle.prevSha256 ?? null,
      });
      const verified = await subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        publicKey,
        sigBytes,
        new TextEncoder().encode(signingInput),
      );
      signatureVerified = Boolean(verified);
      if (!signatureVerified) {
        signatureFailureReason = "ECDSA P-256 signature verification failed";
      }
    } catch (err) {
      signatureVerified = false;
      signatureFailureReason = `Signature verification error: ${err?.message || "invalid signature"}`;
    }
  }

  const reasons = [];
  if (!expectedHashFormatValid) {
    reasons.push("Missing or malformed sha256 digest");
  } else if (!canonicalJsonMatch) {
    reasons.push("canonicalJson does not match recomputed canonical payload");
  } else if (actualSha256 !== expectedSha256) {
    reasons.push("Payload SHA-256 digest mismatch");
  }
  if (!prevValid) {
    reasons.push("Malformed prevSha256 hash");
  }
  if (signatureVerified === false && signatureFailureReason) {
    reasons.push(signatureFailureReason);
  }

  const ok =
    sha256Match &&
    prevValid &&
    (signatureVerified === null || signatureVerified === true);

  return {
    ok,
    sha256Match,
    expectedSha256,
    actualSha256,
    signatureVerified,
    ...(ok ? {} : { reason: reasons.join("; ") || "Verification failed" }),
  };
}

/**
 * Verify an ordered hash-linked chain of artifact bundles (fail-closed on empty/non-array
 * and, by default, on mixed signed ECDSA-P256-SHA256 / unsigned SHA-256 algorithms).
 */
export async function verifyArtifactChain(bundles, options = {}) {
  const { allowMixedAlgorithms = false } = options || {};

  if (!Array.isArray(bundles) || bundles.length === 0) {
    return {
      ok: false,
      brokenAtIndex: null,
      allSigned: false,
      signatureStatus: "invalid",
      algorithms: [],
      results: [],
      reason: "Artifact chain must be a non-empty array",
    };
  }

  const results = [];
  let brokenAtIndex = null;
  let expectedAlgorithm = null;

  for (let i = 0; i < bundles.length; i++) {
    const bundle = bundles[i];
    const itemResult = await verifyArtifact(bundle);
    const algorithm =
      bundle && typeof bundle === "object" && typeof bundle.algorithm === "string"
        ? bundle.algorithm
        : null;

    let chainLinkValid = false;
    let linkReason = "";

    if (i === 0) {
      chainLinkValid = bundle?.prevSha256 === null || bundle?.prevSha256 === undefined;
      if (!chainLinkValid) {
        linkReason = "Genesis artifact must have prevSha256 === null";
      }
    } else {
      const prevHash = bundles[i - 1]?.sha256;
      chainLinkValid =
        typeof bundle?.prevSha256 === "string" &&
        HEX_SHA256_RE.test(bundle.prevSha256) &&
        typeof prevHash === "string" &&
        bundle.prevSha256 === prevHash;
      if (!chainLinkValid) {
        linkReason = `Broken prevSha256 link at index ${i}`;
      }
    }

    let algorithmConsistent = true;
    let algorithmReason = "";
    if (algorithm === "SHA-256" || algorithm === "ECDSA-P256-SHA256") {
      if (expectedAlgorithm === null) {
        expectedAlgorithm = algorithm;
      } else if (!allowMixedAlgorithms && algorithm !== expectedAlgorithm) {
        algorithmConsistent = false;
        algorithmReason =
          "Mixed-algorithm downgrade: cannot mix signed ECDSA-P256-SHA256 and unsigned SHA-256 artifacts in chain";
      }
    }

    const nodeOk = itemResult.ok && chainLinkValid && algorithmConsistent;
    if (!nodeOk && brokenAtIndex === null) {
      brokenAtIndex = i;
    }

    const combinedReason = [itemResult.reason, linkReason, algorithmReason]
      .filter(Boolean)
      .join("; ");
    results.push({
      index: i,
      algorithm,
      ...itemResult,
      chainLinkValid,
      ok: nodeOk,
      ...(nodeOk ? {} : { reason: combinedReason || "Chain node verification failed" }),
    });
  }

  const algorithms = results.map((r) => r.algorithm);
  const allSigned = results.every((r) => r.signatureVerified === true);
  const anyEcdsa = results.some((r) => r.algorithm === "ECDSA-P256-SHA256");
  const anySha256 = results.some((r) => r.algorithm === "SHA-256");
  const signatureStatus = allSigned
    ? "all_signed"
    : anyEcdsa && anySha256
      ? "mixed"
      : anyEcdsa
        ? "signed_with_failures"
        : "unsigned";
  const overallReason =
    brokenAtIndex !== null
      ? results[brokenAtIndex]?.reason || "Chain verification failed"
      : undefined;

  return {
    ok: brokenAtIndex === null,
    brokenAtIndex,
    allSigned,
    signatureStatus,
    algorithms,
    results,
    ...(overallReason ? { reason: overallReason } : {}),
  };
}

function redactEmail(local, domain) {
  const localPrefix = local.length <= 2 ? `${local[0] || "*"}***` : `${local.slice(0, 2)}***`;
  const dotIdx = domain.lastIndexOf(".");
  if (dotIdx > 0) {
    const host = domain.slice(0, dotIdx);
    const tld = domain.slice(dotIdx);
    const hostPrefix = host.length <= 2 ? `${host[0] || "*"}***` : `${host.slice(0, 2)}***`;
    return `${localPrefix}@${hostPrefix}${tld}`;
  }
  return `${localPrefix}@***`;
}

function extractApiKeyPrefix(token) {
  const lower = String(token ?? "").toLowerCase();
  const prefixes = ["sk-", "otk_", "aiza", "gsk_", "ghp_"];
  for (const p of prefixes) {
    if (lower.startsWith(p)) return p;
  }
  const xoxMatch = lower.match(/^xox[baprs]-/);
  return xoxMatch ? xoxMatch[0] : lower.slice(0, 4);
}

function normalizeForOverlap(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function normalizePunctuationUnicode(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizeCollapsedUnicode(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function safeDecodePercent(str) {
  const safeInput = str.replace(/%(?![0-9A-Fa-f]{2})/g, "%25");
  try {
    return decodeURIComponent(safeInput);
  } catch {
    return str.replace(/%[0-9A-Fa-f]{2}/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function collectTextVariants(rawText) {
  const variants = [rawText];
  const seen = new Set(variants);
  const addDecodedPasses = (startStr) => {
    let cur = startStr;
    for (let pass = 0; pass < 3; pass++) {
      if (!cur.includes("%")) break;
      const next = safeDecodePercent(cur);
      if (next === cur) break;
      if (!seen.has(next)) {
        seen.add(next);
        variants.push(next);
      }
      cur = next;
    }
  };
  addDecodedPasses(rawText);
  if (rawText.includes("+")) {
    const plusReplaced = rawText.replace(/\+/g, " ");
    if (!seen.has(plusReplaced)) {
      seen.add(plusReplaced);
      variants.push(plusReplaced);
    }
    addDecodedPasses(plusReplaced);
  }
  return variants;
}

function findOverlapFinding(normText, normNotes) {
  if (
    normNotes.length < MIN_PRIVATE_NOTE_OVERLAP ||
    normText.length < MIN_PRIVATE_NOTE_OVERLAP
  ) {
    return null;
  }
  for (let i = 0; i <= normNotes.length - MIN_PRIVATE_NOTE_OVERLAP; i++) {
    const seed = normNotes.slice(i, i + MIN_PRIVATE_NOTE_OVERLAP);
    if (normText.includes(seed)) {
      let end = i + MIN_PRIVATE_NOTE_OVERLAP;
      while (end < normNotes.length && normText.includes(normNotes.slice(i, end + 1))) {
        end++;
      }
      const len = end - i;
      return {
        type: "private_note_overlap",
        matchPreview: `${seed.slice(0, 4)}…***[${len} chars overlap]`,
      };
    }
  }
  return null;
}

/**
 * Scan outbound text for emails, API key prefixes, and >= 18-char overlaps with local private notes.
 * Inspects URL-decoded, Unicode punctuation-normalized, and whitespace-collapsed variants.
 * Never returns unredacted secrets or private note text in findings[].matchPreview.
 */
export function scanTextForSensitivePatterns(text, privateNotesText = "") {
  const rawText = String(text ?? "");
  const rawNotes = String(privateNotesText ?? "");
  const variants = collectTextVariants(rawText);
  const findings = [];
  const seenEmails = new Set();
  const seenKeys = new Set();

  const emailRe = /([A-Za-z0-9._%+-]{1,64})@((?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,63})/g;
  const keyRe = /(?:^|[^A-Za-z0-9]|_)((?:sk-|otk_|AIza|gsk_|ghp_|xox[baprs]-)[A-Za-z0-9_-]{6,})/gi;

  for (const variant of variants) {
    emailRe.lastIndex = 0;
    for (const match of variant.matchAll(emailRe)) {
      const dedupKey = `${match[1].toLowerCase()}@${match[2].toLowerCase()}`;
      if (seenEmails.has(dedupKey)) continue;
      seenEmails.add(dedupKey);
      findings.push({
        type: "email",
        matchPreview: redactEmail(match[1], match[2]),
      });
    }

    keyRe.lastIndex = 0;
    for (const match of variant.matchAll(keyRe)) {
      const token = match[1];
      const dedupKey = token.toLowerCase();
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      const prefix = extractApiKeyPrefix(token);
      findings.push({
        type: "api_key",
        matchPreview: `${prefix}***[redacted, ${token.length} chars]`,
      });
    }
  }

  if (rawNotes) {
    const spaceNotes = normalizeForOverlap(rawNotes);
    const punctNotes = normalizePunctuationUnicode(rawNotes);
    const collapsedNotes = normalizeCollapsedUnicode(rawNotes);
    let overlapFound = null;

    for (const variant of variants) {
      overlapFound =
        findOverlapFinding(normalizeForOverlap(variant), spaceNotes) ||
        findOverlapFinding(normalizePunctuationUnicode(variant), punctNotes) ||
        findOverlapFinding(normalizeCollapsedUnicode(variant), collapsedNotes);
      if (overlapFound) break;
    }

    if (overlapFound) {
      findings.push(overlapFound);
    }
  }

  return {
    safe: findings.length === 0,
    findings,
  };
}
