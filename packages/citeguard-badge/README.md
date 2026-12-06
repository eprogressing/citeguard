# `citeguard-badge` — Open Agentic Web Tooling & Verifier

Zero-dependency, browser- and Node 22+-compatible Web Components, cryptographic provenance verifier, and standalone CLI built for the **Worldwide Agentic Web** ecosystem (**CiteGuard Desk** & **VenueLedger**).

- **Zero API keys required**: Queries public, CORS-enabled OpenAlex and Crossref endpoints directly from the visitor's browser or local CLI.
- **No GPU / no backend tracking**: Runs completely on an ordinary laptop or static host with zero external npm dependencies.
- **Cryptographically verifiable**: Deterministic canonical JSON, SHA-256 hash-chain verification, ECDSA P-256 attestation, and 1-byte tamper detection via `globalThis.crypto.subtle`.

---

## Contents

| File / Entrypoint | Purpose | Export Path |
|---|---|---|
| `citeguard-badge.js` | `<citeguard-badge>` Web Component + `cleanDoi`, `lookupDoi`, `explainVerdict` | `citeguard-badge` |
| `venueledger-badge.js` | `<venueledger-badge>` Web Component + `normalizeIssn`, `gradeVenueTransparency`, `fetchVenueMetadata` | `citeguard-badge/venueledger-badge` |
| `citeguard-verifier.js` | Pure ES module for canonical SHA-256, ECDSA P-256 signing/verification, hash chains, and PII egress scanning | `citeguard-badge/verifier` |
| `bin/citeguard-verify.mjs` | Standalone CLI (`citeguard-verify`) to verify exported integrity receipts and venue dossiers offline | `citeguard-verify` |

---

## Installation & Usage

### 1. Drop-In Browser `<script type="module">` (Hosted CDN or Local Copy)

Embed directly on any lab page, preprint blog, documentation portal, or agentic website:

```html
<!-- Hosted or local ES module imports (zero bundler required) -->
<script type="module" src="https://eprogressing.github.io/citeguard/citeguard-badge.js"></script>
<script type="module" src="https://venueledger.pages.dev/venueledger-badge.js"></script>

<!-- Compact citation retraction & 2nd-hop badge -->
<citeguard-badge doi="10.1016/S0140-6736(97)11096-0"></citeguard-badge>

<!-- Detailed citation card in dark theme -->
<citeguard-badge doi="10.1038/nature14539" mode="detailed" theme="dark"></citeguard-badge>

<!-- Compact journal transparency & APC badge -->
<venueledger-badge issn="1932-6203"></venueledger-badge>

<!-- Detailed journal dossier badge -->
<venueledger-badge issn="1932-6203" mode="detailed" theme="light"></venueledger-badge>
```

### 2. ESM Import in Node 22+ or Bundlers

All modules guard `HTMLElement` and `customElements` so they can be imported safely in Node.js without a browser DOM:

```js
import { CiteGuardBadge, cleanDoi, lookupDoi, explainVerdict } from "citeguard-badge";
import { VenueLedgerBadge, normalizeIssn, gradeVenueTransparency } from "citeguard-badge/venueledger-badge";
import {
  canonicalizeJson,
  computeCanonicalSha256,
  generateAttestationKeyPair,
  signArtifact,
  verifyArtifact,
  verifyArtifactChain,
  scanTextForSensitivePatterns,
} from "citeguard-badge/verifier";
```

---

## `<citeguard-badge>` API

### Attributes

| Attribute | Default | Description |
|---|---|---|
| `doi` | *(required)* | Raw DOI, `doi:` URI, or `https://doi.org/...` URL. Unwraps prose-wrapped parentheses (`(10.1038/nature14539)`), preserves internal balanced parentheses (`10.1016/S0140-6736(97)11096-0`) and casing, and strips trailing sentence punctuation (`.,;!?`). |
| `mode` | `"compact"` | `"compact"` renders an inline pill; `"detailed"` renders a verification card with citation count, 2nd-hop reference scan count, source pill (`OpenAlex` / `Crossref`), safe `http(s)` Open Access PDF link, and verdict explanation. |
| `theme` | `"light"` | `"light"` or `"dark"` high-contrast Shadow DOM palette. Changing `mode` or `theme` re-renders immediately without re-fetching. |
| `mailto` | `"citeguard-badge@worldwideagenticweb.org"` | Polite-pool email parameter appended to OpenAlex and Crossref requests. |
| `timeout` | `"10000"` | Request timeout in milliseconds using `AbortSignal.timeout`. |

### Verification Semantics & Crossref Fallback

1. **Primary lookup (OpenAlex `/works/https://doi.org/{doi}`)**: Checks direct retraction (`is_retracted`), Open Access PDF URL (strictly validated `http:`/`https:` via `safeHttpUrl`), and up to 450 referenced works (in 45-reference chunks) in 2nd-hop retraction queries, surfacing `CAUTION` if `>450` references exist or any chunk fails.
2. **Fail-honest 2nd-hop**: If the 2nd-hop OpenAlex reference query fails or times out, the badge reports `status: "CAUTION"` (`retractedRefCount: null`, `riskScore: 25`) rather than falsely claiming `0` retracted references.
3. **Crossref `/works/{doi}` fallback**: If OpenAlex returns 404/error/timeout, the badge queries Crossref (`update-to`, `updated-by`, `relation["is-retracted-by"]`, `is-referenced-by-count`). Direct Crossref retractions report `RETRACTED` (`riskScore: 100`); non-retracted Crossref records report `CAUTION` (`retractedRefCount: null`, `riskScore: 25`) because Crossref does not index 2nd-hop reference retractions.
4. **In-memory caching & deduplication**: Successful lookups are cached in a `WeakMap` scoped by `fetchImpl` (5-minute TTL, 200-entry bound) with concurrent in-flight request deduplication. Call `clearCiteGuardCache()` to reset.

### `citeguard-verified` Event

Dispatched on completion (`bubbles: true, composed: true`):

```js
document.addEventListener("citeguard-verified", (event) => {
  // Success: { doi, status, riskScore, retractedRefCount, title }
  // Error:   { doi, status: "ERROR", riskScore: null, retractedRefCount: null, title, error }
  console.log(event.detail);
});
```

---

## `<venueledger-badge>` API

### Attributes

| Attribute | Default | Description |
|---|---|---|
| `issn` | *(required)* | ISSN (`1932-6203`), unhyphenated (`19326203`), `ISSN:` / `eISSN:` prefix, `urn:issn:`, or `portal.issn.org` URL (with optional trailing `/`). Normalized to `NNNN-NNNX`. |
| `mode` | `"compact"` | `"compact"` renders an inline grade pill; `"detailed"` renders a card with OA/DOAJ status, APC label, 2-year mean citedness, explanation, and source links. |
| `theme` | `"light"` | `"light"` or `"dark"` Shadow DOM palette. |
| `mailto` | `"venueledger@worldwideagenticweb.org"` | Polite-pool email appended to OpenAlex & Crossref requests. |
| `timeout` | `"10000"` | Request timeout in milliseconds via `AbortSignal.timeout`. |

### Strict 6-Tier Transparency Grading (`gradeVenueTransparency`)

| Condition | Grade | Category | APC Handling |
|---|---|---|---|
| Crossref partial metadata fallback (OA/DOAJ unavailable) | `U` | `CROSSREF_PARTIAL_METADATA` | `APC unknown (Crossref only)` |
| `isOa && isInDoaj && apcUsd === 0` | `A+` | `DIAMOND_OA` | `$0 APC (Verified)` |
| `isOa && isInDoaj && apcUsd > 0` | `A` | `VERIFIED_DOAJ_OA` | Published USD amount |
| `isOa && isInDoaj && apcUsd === null` | `A-` | `DOAJ_OA_APC_UNREPORTED` | `APC unreported` — **never** misrepresented as `$0` or `no APC` |
| `isOa && !isInDoaj` | `B` / `B-` / `C` | `OA_NOT_IN_DOAJ` | Flags missing DOAJ listing |
| `!isOa` (Subscription or Hybrid) | `C` | `SUBSCRIPTION_OR_HYBRID` | Capped below verified OA regardless of citation volume |

### `venueledger-verified` Event

Dispatched on completion (`bubbles: true, composed: true`):

```js
document.addEventListener("venueledger-verified", (event) => {
  // Success: { issn, name, grade, category, isOa, isInDoaj, apcUsd }
  // Error:   { issn, name: null, grade: null, category: null, isOa: null, isInDoaj: null, apcUsd: null, error }
  console.log(event.detail);
});
```

---

## `citeguard-verifier.js` & 1-Byte Tamper Detection

Pure ES module (zero imports) implementing:

- **`canonicalizeJson(value)`**: Deterministic sorted-key JSON with zero whitespace. Normalizes `-0` to `0`, `NaN`/`Infinity` to `null`, omits `undefined`/function/symbol object properties (serializes as `null` in arrays), invokes `toJSON()`, allows DAG shared references, and throws `TypeError` on cycles, `BigInt`, or top-level `undefined`.
- **`computeCanonicalSha256(value)`**: Canonicalizes `value` via `canonicalizeJson` and returns lowercase 64-char SHA-256 hex.
- **`generateAttestationKeyPair()`**: Generates an ephemeral Web Crypto ECDSA P-256 / SHA-256 key pair (`{ publicKeyJwk, privateKey }`).
- **`signArtifact(payload, { keyPair?, prevSha256? })`**: Produces `{ payload, canonicalJson, sha256, prevSha256, algorithm, signature?, publicKeyJwk? }`. Signs domain-separated canonical input `{ domain: "citeguard-attestation-v1", sha256, prevSha256 }`.
- **`verifyArtifact(bundle)`**: Fail-closed verification catching **1-byte tampering** in any of `payload`, `canonicalJson`, `sha256`, `prevSha256`, `signature`, or `publicKeyJwk`, as well as mismatched/missing `algorithm` (must be `"SHA-256"` or `"ECDSA-P256-SHA256"`) or malformed bundle fields.
- **`verifyArtifactChain(bundles, { allowMixedAlgorithms = false } = {})`**: Fail-closed verification of ordered hash-linked bundles (`prevSha256 === null` at index `0`, `bundles[i].prevSha256 === bundles[i - 1].sha256` thereafter). Rejects empty/non-array inputs and, by default (`allowMixedAlgorithms: false`), fails closed on mixed signed (`ECDSA-P256-SHA256`) and unsigned (`SHA-256`) chains to prevent unsigned-tail / downgrade attacks.
- **`scanTextForSensitivePatterns(text, privateNotesText = "")`**: Active egress guard detecting emails, API key prefixes (`sk-`, `otk_`, `AIza`, `gsk_`, `ghp_`, `xox[baprs]-`), and normalized `>= 18`-char phrase overlaps with local private notes — returning redacted `matchPreview` strings that never leak raw secrets.

---

## `citeguard-verify` CLI

Verify exported CiteGuard Desk receipts or VenueLedger dossiers offline:

```bash
# Verify a single receipt or dossier JSON file
npx citeguard-verify --file ./integrity-receipt.json

# Verify an ordered hash-chain JSON array
npx citeguard-verify --chain ./audit-chain.json --json

# Or run directly with Node 22+
node ./bin/citeguard-verify.mjs --help
```

Exit codes: `0` when cryptographically valid; `1` on any tamper, broken chain link, mixed-algorithm downgrade, unreadable/invalid JSON, or invalid CLI flags. In `--chain` mode, both text and `--json` output report overall and per-node signature verification status. When `--json` is passed alongside invalid CLI flags, structured `{ "ok": false, "reason": "..." }` JSON is emitted to `stdout`.

---

## CSP & Hosting Guidance

- **Static hosting**: Serve `citeguard-badge.js`, `venueledger-badge.js`, and `citeguard-verifier.js` with `Access-Control-Allow-Origin: *`.
- **Content-Security-Policy (CSP)**: Badges inject Shadow DOM `<style>` elements (no `innerHTML` and no inline `script` or `eval`), and require `connect-src https://api.openalex.org https://api.crossref.org`.

---

## Running Tests

Requires Node.js `>= 22.0.0` with zero external dependencies:

```bash
cd packages/citeguard-badge
npm test
```
