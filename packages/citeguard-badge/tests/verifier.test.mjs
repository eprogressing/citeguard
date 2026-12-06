import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  canonicalizeJson,
  computeCanonicalSha256,
  generateAttestationKeyPair,
  signArtifact,
  verifyArtifact,
  verifyArtifactChain,
  scanTextForSensitivePatterns,
} from "../citeguard-verifier.js";

describe("canonicalizeJson & computeCanonicalSha256", () => {
  it("produces deterministic sorted-key JSON regardless of key insertion order", async () => {
    const a = { z: 1, a: { d: 4, b: [3, 2, { y: true, x: false }] }, m: "hello" };
    const b = { m: "hello", a: { b: [3, 2, { x: false, y: true }], d: 4 }, z: 1 };

    assert.equal(canonicalizeJson(a), canonicalizeJson(b));
    assert.equal(
      canonicalizeJson(a),
      '{"a":{"b":[3,2,{"x":false,"y":true}],"d":4},"m":"hello","z":1}',
    );
    assert.equal(await computeCanonicalSha256(a), await computeCanonicalSha256(b));
  });

  it("handles -0, NaN, Infinity, undefined props vs array items, boxed primitives, and Date.toJSON", () => {
    const d = new Date("2026-12-05T15:00:00.000Z");
    const input = {
      negZero: -0,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      ninf: Number.NEGATIVE_INFINITY,
      omitUndef: undefined,
      omitFn: () => 1,
      arr: [1, undefined, () => 2, Symbol("s"), 5],
      date: d,
      boxedNum: new Number(42),
      boxedStr: new String("ok"),
      boxedBool: new Boolean(true),
    };
    assert.equal(
      canonicalizeJson(input),
      '{"arr":[1,null,null,null,5],"boxedBool":true,"boxedNum":42,"boxedStr":"ok","date":"2026-12-05T15:00:00.000Z","inf":null,"nan":null,"negZero":0,"ninf":null}',
    );
  });

  it("allows DAG shared object references while rejecting true circular references", () => {
    const shared = { doi: "10.1038/nature14539" };
    const dag = { left: shared, right: [shared, shared] };
    assert.equal(
      canonicalizeJson(dag),
      '{"left":{"doi":"10.1038/nature14539"},"right":[{"doi":"10.1038/nature14539"},{"doi":"10.1038/nature14539"}]}',
    );

    const cyclic = { name: "cycle" };
    cyclic.self = cyclic;
    assert.throws(() => canonicalizeJson(cyclic), TypeError);
  });

  it("rejects BigInt (primitive & boxed), indirect toJSON cycles, and top-level undefined/function/symbol while allowing DAG toJSON", () => {
    assert.throws(() => canonicalizeJson(10n), TypeError);
    assert.throws(() => canonicalizeJson(Object(42n)), TypeError);
    assert.throws(() => canonicalizeJson({ boxed: Object(42n) }), TypeError);
    assert.throws(() => canonicalizeJson(undefined), TypeError);
    assert.throws(() => canonicalizeJson(() => {}), TypeError);
    assert.throws(() => canonicalizeJson(Symbol("x")), TypeError);

    // Indirect toJSON cycle must throw TypeError cleanly (not RangeError stack overflow)
    const indirectSelf = {};
    indirectSelf.toJSON = () => ({ next: indirectSelf });
    assert.throws(() => canonicalizeJson(indirectSelf), TypeError);

    const hopA = {};
    const hopB = { toJSON: () => ({ hopA }) };
    hopA.toJSON = () => ({ hopB });
    assert.throws(() => canonicalizeJson(hopA), TypeError);

    // Shared toJSON object in a DAG must still serialize cleanly
    const sharedDate = new Date("2026-12-05T15:00:00.000Z");
    const sharedCustom = { toJSON: () => ({ v: 1 }) };
    assert.equal(
      canonicalizeJson({ a: sharedDate, b: sharedDate, c: [sharedCustom, sharedCustom] }),
      '{"a":"2026-12-05T15:00:00.000Z","b":"2026-12-05T15:00:00.000Z","c":[{"v":1},{"v":1}]}',
    );
  });

  it("prevents type confusion between stringified JSON and object payloads", async () => {
    const objHash = await computeCanonicalSha256({ a: 1 });
    const strHash = await computeCanonicalSha256('{"a":1}');
    assert.notEqual(objHash, strHash);
  });
});

describe("signArtifact & verifyArtifact (1-byte tamper detection)", () => {
  it("signs and verifies an unsigned SHA-256 artifact", async () => {
    const bundle = await signArtifact({ schema: "test/v1", count: 3 });
    assert.equal(bundle.algorithm, "SHA-256");
    assert.equal(bundle.prevSha256, null);
    assert.match(bundle.sha256, /^[0-9a-f]{64}$/);

    const res = await verifyArtifact(bundle);
    assert.equal(res.ok, true);
    assert.equal(res.sha256Match, true);
    assert.equal(res.signatureVerified, null);
  });

  it("signs and verifies an ECDSA P-256 artifact and catches 1-byte tampering on every field", async () => {
    const keyPair = await generateAttestationKeyPair();
    const bundle = await signArtifact(
      { schema: "citeguard-integrity-receipt/v1", label: "Paper A", retracted: 0 },
      { keyPair },
    );
    assert.equal(bundle.algorithm, "ECDSA-P256-SHA256");
    assert.ok(bundle.signature);
    assert.equal(bundle.publicKeyJwk.kty, "EC");
    assert.equal(bundle.publicKeyJwk.crv, "P-256");

    const validRes = await verifyArtifact(bundle);
    assert.equal(validRes.ok, true);
    assert.equal(validRes.sha256Match, true);
    assert.equal(validRes.signatureVerified, true);

    // 1. 1-byte tamper in payload
    const tamperPayload = structuredClone(bundle);
    tamperPayload.payload.retracted = 1;
    const rPayload = await verifyArtifact(tamperPayload);
    assert.equal(rPayload.ok, false);
    assert.equal(rPayload.sha256Match, false);

    // 2. 1-byte tamper in canonicalJson
    const tamperCanon = structuredClone(bundle);
    tamperCanon.canonicalJson = tamperCanon.canonicalJson.replace("Paper A", "Paper B");
    const rCanon = await verifyArtifact(tamperCanon);
    assert.equal(rCanon.ok, false);
    assert.equal(rCanon.sha256Match, false);

    // 3. 1-byte tamper in sha256
    const tamperSha = structuredClone(bundle);
    const flippedHex = tamperSha.sha256[0] === "0" ? "1" : "0";
    tamperSha.sha256 = flippedHex + tamperSha.sha256.slice(1);
    const rSha = await verifyArtifact(tamperSha);
    assert.equal(rSha.ok, false);
    assert.equal(rSha.sha256Match, false);
    assert.equal(rSha.signatureVerified, false);

    // 4. 1-byte tamper in prevSha256
    const tamperPrev = structuredClone(bundle);
    tamperPrev.prevSha256 = "0".repeat(63) + "1";
    const rPrev = await verifyArtifact(tamperPrev);
    assert.equal(rPrev.ok, false);
    assert.equal(rPrev.signatureVerified, false);

    // 5. 1-byte tamper in signature
    const tamperSig = structuredClone(bundle);
    const mid = Math.floor(tamperSig.signature.length / 2);
    const replacementChar = tamperSig.signature[mid] === "A" ? "B" : "A";
    tamperSig.signature =
      tamperSig.signature.slice(0, mid) + replacementChar + tamperSig.signature.slice(mid + 1);
    const rSig = await verifyArtifact(tamperSig);
    assert.equal(rSig.ok, false);
    assert.equal(rSig.signatureVerified, false);

    // 6. 1-byte tamper in publicKeyJwk (wrong key)
    const otherKeyPair = await generateAttestationKeyPair();
    const tamperKey = structuredClone(bundle);
    tamperKey.publicKeyJwk = otherKeyPair.publicKeyJwk;
    const rKey = await verifyArtifact(tamperKey);
    assert.equal(rKey.ok, false);
    assert.equal(rKey.signatureVerified, false);
  });

  it("fails closed on malformed bundles and algorithm/signature mismatches", async () => {
    assert.equal((await verifyArtifact(null)).ok, false);
    assert.equal((await verifyArtifact([])).ok, false);
    assert.equal((await verifyArtifact({})).ok, false);

    const keyPair = await generateAttestationKeyPair();
    const signed = await signArtifact({ a: 1 }, { keyPair });

    const downgraded = { ...signed, algorithm: "SHA-256" };
    assert.equal((await verifyArtifact(downgraded)).ok, false);

    const strippedSig = { ...signed, signature: undefined };
    assert.equal((await verifyArtifact(strippedSig)).ok, false);

    const unknownAlg = { ...signed, algorithm: "NONE" };
    assert.equal((await verifyArtifact(unknownAlg)).ok, false);

    // Missing / null / empty algorithm must fail closed for both signed and unsigned bundles
    const missingAlgSigned = { ...signed };
    delete missingAlgSigned.algorithm;
    const missingAlgSignedRes = await verifyArtifact(missingAlgSigned);
    assert.equal(missingAlgSignedRes.ok, false);
    assert.match(missingAlgSignedRes.reason, /algorithm/i);

    const unsigned = await signArtifact({ a: 1 });
    const missingAlgUnsigned = { ...unsigned };
    delete missingAlgUnsigned.algorithm;
    const missingAlgUnsignedRes = await verifyArtifact(missingAlgUnsigned);
    assert.equal(missingAlgUnsignedRes.ok, false);
    assert.match(missingAlgUnsignedRes.reason, /algorithm/i);

    assert.equal((await verifyArtifact({ ...unsigned, algorithm: null })).ok, false);
    assert.equal((await verifyArtifact({ ...unsigned, algorithm: "" })).ok, false);
  });
});

describe("verifyArtifactChain", () => {
  it("verifies a valid ECDSA-signed hash chain and detects broken links or tampered nodes", async () => {
    const keyPair = await generateAttestationKeyPair();
    const b0 = await signArtifact({ step: 0, msg: "genesis" }, { keyPair });
    const b1 = await signArtifact({ step: 1, msg: "second" }, { keyPair, prevSha256: b0.sha256 });
    const b2 = await signArtifact({ step: 2, msg: "third" }, { keyPair, prevSha256: b1.sha256 });

    const okRes = await verifyArtifactChain([b0, b1, b2]);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.brokenAtIndex, null);
    assert.equal(okRes.results.length, 3);

    // Tamper node 1 payload
    const tamperedNode = structuredClone([b0, b1, b2]);
    tamperedNode[1].payload.msg = "tampered";
    const r1 = await verifyArtifactChain(tamperedNode);
    assert.equal(r1.ok, false);
    assert.equal(r1.brokenAtIndex, 1);

    // Break link at index 2 (re-sign b2 with wrong prevSha256)
    const badLinkB2 = await signArtifact(
      { step: 2, msg: "third" },
      { keyPair, prevSha256: b0.sha256 },
    );
    const r2 = await verifyArtifactChain([b0, b1, badLinkB2]);
    assert.equal(r2.ok, false);
    assert.equal(r2.brokenAtIndex, 2);

    // Invalid genesis prevSha256
    const badGenesis = await signArtifact(
      { step: 0, msg: "genesis" },
      { keyPair, prevSha256: "a".repeat(64) },
    );
    const r0 = await verifyArtifactChain([badGenesis]);
    assert.equal(r0.ok, false);
    assert.equal(r0.brokenAtIndex, 0);

    // Fail-closed on empty/non-array
    assert.equal((await verifyArtifactChain([])).ok, false);
    assert.equal((await verifyArtifactChain(null)).ok, false);
  });

  it("prevents silent mixed-algorithm / unsigned-tail downgrade by default while supporting homogeneous SHA-256 and opt-in allowMixedAlgorithms", async () => {
    const keyPair = await generateAttestationKeyPair();
    const s0 = await signArtifact({ step: 0 }, { keyPair });
    const s1 = await signArtifact({ step: 1 }, { keyPair, prevSha256: s0.sha256 });
    const forgedUnsignedTail = await signArtifact(
      { step: 2, forged: true },
      { prevSha256: s1.sha256 },
    );

    const mixedTailRes = await verifyArtifactChain([s0, s1, forgedUnsignedTail]);
    assert.equal(mixedTailRes.ok, false);
    assert.equal(mixedTailRes.brokenAtIndex, 2);
    assert.equal(mixedTailRes.allSigned, false);
    assert.equal(mixedTailRes.signatureStatus, "mixed");
    assert.match(mixedTailRes.reason, /Mixed-algorithm downgrade/i);

    // Unsigned genesis followed by signed node also fails closed by default
    const u0 = await signArtifact({ step: 0 });
    const sAfterU = await signArtifact({ step: 1 }, { keyPair, prevSha256: u0.sha256 });
    const mixedHeadRes = await verifyArtifactChain([u0, sAfterU]);
    assert.equal(mixedHeadRes.ok, false);
    assert.equal(mixedHeadRes.brokenAtIndex, 1);
    assert.equal(mixedHeadRes.signatureStatus, "mixed");

    // Explicit opt-in allowMixedAlgorithms allows valid mixed chain while reporting signatureStatus: "mixed"
    const optInRes = await verifyArtifactChain([s0, s1, forgedUnsignedTail], {
      allowMixedAlgorithms: true,
    });
    assert.equal(optInRes.ok, true);
    assert.equal(optInRes.brokenAtIndex, null);
    assert.equal(optInRes.allSigned, false);
    assert.equal(optInRes.signatureStatus, "mixed");

    // Homogeneous unsigned SHA-256 chain passes
    const u1 = await signArtifact({ step: 1 }, { prevSha256: u0.sha256 });
    const unsignedChainRes = await verifyArtifactChain([u0, u1]);
    assert.equal(unsignedChainRes.ok, true);
    assert.equal(unsignedChainRes.allSigned, false);
    assert.equal(unsignedChainRes.signatureStatus, "unsigned");
  });
});

describe("scanTextForSensitivePatterns", () => {
  it("passes clean scholarly queries and DOIs", () => {
    const res = scanTextForSensitivePatterns(
      "Audit DOI 10.1016/S0140-6736(97)11096-0 and journal ISSN 1932-6203",
      "Unpublished confidential grant ID XYZ-99887766",
    );
    assert.equal(res.safe, true);
    assert.deepEqual(res.findings, []);
  });

  it("detects emails and API key prefixes with strictly redacted previews", () => {
    const secret = "sk-proj-abc123456789xyz";
    const text = `Contact researcher@university.edu with key ${secret}, otk_123456789, AIzaSyD123456789, gsk_123456789, ghp_123456789, xoxb-123456789`;
    const res = scanTextForSensitivePatterns(text);
    assert.equal(res.safe, false);
    assert.equal(res.findings.filter((f) => f.type === "email").length, 1);
    assert.equal(res.findings.filter((f) => f.type === "api_key").length, 6);

    for (const f of res.findings) {
      assert.equal(f.matchPreview.includes("abc123456789xyz"), false);
      assert.equal(f.matchPreview.includes("researcher@university.edu"), false);
    }
  });

  it("detects >= 18-char normalized private note overlaps and ignores shorter overlaps", () => {
    const notes = "Confidential NIH Grant   R01-GM123456 on CRISPR off-target screening";
    const leak = "Please summarize confidential nih grant r01-gm123456 findings";
    const res = scanTextForSensitivePatterns(leak, notes);
    assert.equal(res.safe, false);
    assert.equal(res.findings.some((f) => f.type === "private_note_overlap"), true);
    assert.equal(
      res.findings[0].matchPreview.includes("nih grant r01-gm123456"),
      false,
    );

    const shortNote = "short note 12345"; // 16 chars (< 18)
    const clean = scanTextForSensitivePatterns("Contains short note 12345 inside", shortNote);
    assert.equal(clean.safe, true);
  });

  it("handles long multi-dot strings without a TLD in linear time without backtracking explosion", () => {
    const pathological = `${"x".repeat(5000)}@${"a1.".repeat(5000)}1`;
    const start = Date.now();
    const res = scanTextForSensitivePatterns(pathological);
    const elapsedMs = Date.now() - start;
    assert.equal(res.safe, true);
    assert.equal(elapsedMs < 500, true, `Expected fast linear scan, got ${elapsedMs}ms`);
  });

  it("detects URL-encoded, underscore-prefixed, space-collapsed, and non-ASCII punctuation-substituted leaks", () => {
    const notes = "Confidential clinical finding: biomarker XR-99 predicts early relapse";
    assert.equal(scanTextForSensitivePatterns("Check paper for alice%40university.edu", notes).safe, false);
    assert.equal(scanTextForSensitivePatterns("Check 100% legit alice%40university.edu", notes).safe, false);
    assert.equal(scanTextForSensitivePatterns("Check%20Confidential%20clinical%20finding%20biomarker%20XR-99", notes).safe, false);
    assert.equal(scanTextForSensitivePatterns("Check token_sk-proj1234567890abcdef", notes).safe, false);
    assert.equal(scanTextForSensitivePatterns("ConfidentialclinicalfindingbiomarkerXR99", notes).safe, false);

    const cjkNotes = "機密研究計画書：未公開バイオ：マーカーXR99：臨床試験データ";
    const cjkLeak = "機密研究計画書 未公開バイオ マーカーXR99 臨床試験データ";
    assert.equal(scanTextForSensitivePatterns(cjkLeak, cjkNotes).safe, false);
  });

  it("detects uppercase/mixed-case API keys and double/triple percent-encoded leaks without false positives on DOIs or words", () => {
    const notes = "Confidential clinical finding: biomarker XR-99 predicts early relapse";

    // Case-insensitive API key prefixes
    for (const keyVec of [
      "Check SK-proj1234567890abcdef",
      "Check Sk-proj1234567890abcdef",
      "Check OTK_1234567890abcdef",
      "Check aiza1234567890abcdef",
      "Check GSK_1234567890abcdef",
      "Check GHP_1234567890abcdef",
      "Check XOXB-1234567890abcdef",
      "Check token_SK-proj1234567890abcdef",
    ]) {
      const res = scanTextForSensitivePatterns(keyVec, notes);
      assert.equal(res.safe, false, `Expected unsafe for ${keyVec}`);
      assert.equal(res.findings[0].type, "api_key");
    }

    // Double and triple URL percent-encoding
    for (const encVec of [
      "Check alice%2540university.edu",
      "Check alice%252540university.edu",
      "Check%2520Confidential%2520clinical%2520finding%2520biomarker%2520XR-99",
      "Check%2520SK-proj1234567890abcdef",
    ]) {
      const res = scanTextForSensitivePatterns(encVec, notes);
      assert.equal(res.safe, false, `Expected unsafe for ${encVec}`);
    }

    // Preserves leading boundary so DOIs/words containing substring prefixes remain safe
    for (const safeVec of [
      "10.1000/desk-123456",
      "Audit task-123456 and MASK-123456",
      "Researcher note on desk-987654",
    ]) {
      const res = scanTextForSensitivePatterns(safeVec, notes);
      assert.equal(res.safe, true, `Expected safe for ${safeVec}`);
      assert.deepEqual(res.findings, []);
    }
  });
});
