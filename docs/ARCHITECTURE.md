# Architecture — CiteGuard Desk & VenueLedger

**CiteGuard Desk** (`citeguard_desk`) and **VenueLedger** (`venueledger_desk`) form a dual-origin, browser-native scholarly integrity network conforming to **Worldwide Agentic Web MVP Profile 0.3**, paired with a zero-dependency community package (`packages/citeguard-badge/`) and an automated environment switcher (`scripts/switch_env.mjs`).

---

## 1. Dual-Origin System Topology & Loopback Isolation

```text
┌─────────────────────────────────────────────┐       Consent Card (140-char preview)        ┌─────────────────────────────────────────────┐
│  Origin A: CiteGuard Desk                   │ ───────────────────────────────────────────▶ │  Origin B: VenueLedger                      │
│  Local: http://127.0.0.1:8080/              │   bridge/action-bridge.html (hidden iframe)  │  Local: http://localhost:8081/              │
│  Network: citeguard_desk                    │ ◀─────────────────────────────────────────── │  Network: venueledger_desk                  │
│  3 Agents (front: citeguard_assistant)      │       Cross-origin read-only bridge calls    │  3 Agents (front: venueledger_assistant)    │
│  7 page actions | 4 public bridge reads     │                                              │  6 page actions | 3 public bridge reads     │
└──────────────┬──────────────────────────────┘                                              └──────────────┬──────────────────────────────┘
               │                                                                                            │
               │ Direct browser fetch() (HTTPS, CORS, AbortSignal.timeout = 10s, Active Egress Guard)       │
               ▼                                                                                            ▼
┌─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│  Public Scholarly Registries: OpenAlex (api.openalex.org) & Crossref (api.crossref.org)                                                 │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
               ▲
               │ Shared zero-dependency ES modules (synced via scripts/switch_env.mjs)
┌──────────────┴──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│  packages/citeguard-badge/                                                                                                              │
│  • <citeguard-badge> (citeguard-badge.js)     • <venueledger-badge> (venueledger-badge.js)                                              │
│  • citeguard-verifier.js (SHA-256, ECDSA P-256, hash chains, PII egress guard)     • bin/citeguard-verify.mjs CLI                       │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### Distinct-Origin & Loopback Cookie Isolation Invariant
- `runtime/byok.js` mirrors saved BYOK profiles into a host cookie (`nsweb_byok_profiles_v1`) on loopback hosts (`localhost`, `127.0.0.1`, `::1`, `[::1]`).
- Running CiteGuard Desk on `http://127.0.0.1:8080` and VenueLedger on `http://localhost:8081` guarantees separate browser origins and prevents BYOK cookie cross-contamination during iframe bridge execution.
- Both `citeguard-desk/runtime/` and `venueledger/runtime/` remain **byte-for-byte identical** to `/Users/liangjingming/.gemini/antigravity/scratch/ref-agentic-web/skills/agentify-website/runtime/`.

---

## 2. Multi-Agent Neuro SAN Topologies & Verified Budgets

Both `.hocon` networks use `llm_config.model_name: "alibaba/qwen3.8-flash"`, `max_steps: 12`, `cruse.version: 1`, `allow.to_downstream.sly_data: []`, plain `request` specialist delegation, and verbatim `partner_rules` from `templates/network.hocon` (replacing only `website_<read_action>`). All agents remain well within the runtime's `CALL_BUDGET = 16000` character limit:

### `citeguard-desk/citeguard_desk.hocon` (`citeguard_desk`)
| Agent | Role | Tools | Instruction Chars (+CRUSE) | Live Budget (`prompt + tools / 16000`) |
|---|---|---|---|---|
| `citeguard_assistant` | Front-man coordinator | `retraction_auditor`, `privacy_receipt_specialist`, `http://localhost:8081/venueledger_desk` | `4,651` (`+1,612` CRUSE) | `12,421` (`6,700 + 5,721`) |
| `retraction_auditor` | DOI/BibTeX OpenAlex + Crossref specialist | `[]` | `2,225` (`+1,678` CRUSE) | `8,841` |
| `privacy_receipt_specialist` | Desk state, receipt sealing & tamper verify | `[]` | `2,313` (`+1,678` CRUSE) | `8,929` |

### `venueledger/venueledger_desk.hocon` (`venueledger_desk`)
| Agent | Role | Tools | Instruction Chars (+CRUSE) | Live Budget (`prompt + tools / 16000`) |
|---|---|---|---|---|
| `venueledger_assistant` | Front-man coordinator | `oa_compliance_analyst`, `dossier_verifier`, `http://127.0.0.1:8080/citeguard_desk` | `4,471` (`+1,612` CRUSE) | `11,560` (`6,520 + 5,040`) |
| `oa_compliance_analyst` | Journal OA/DOAJ/APC grading & watchlist | `[]` | `2,249` (`+1,678` CRUSE) | `8,301` |
| `dossier_verifier` | Watchlist readiness, dossier sealing & verify | `[]` | `2,115` (`+1,678` CRUSE) | `8,167` |

---

## 3. Deterministic Domain Engines ("Code Decides, Model Explains")

### 3.1 CiteGuard Desk (`citeguard-desk/js/openalex-client.js`)
- **Chunked 2nd-Hop Reference Scan**: Queries OpenAlex `/works/https://doi.org/{doi}` and scans referenced works in chunks of `REF_BATCH_SIZE = 45` up to `DEFAULT_MAX_REF_SCAN = 450` (with `DEFAULT_TIMEOUT_MS = 10000` via `AbortSignal.timeout` and `Retry-After` handling on `429`/`503`).
- **Balanced-Brace BibTeX Parser (`parseBibtex`)**: Handles nested braces, parenthesis-delimited entries, escaped braces, and single-line multi-entry blocks while skipping `@comment`, `@string`, and `@preamble`. Processes up to `limit = 8` entries per batch and surfaces explicit truncation counts (`truncatedCount`).
- **Parallel Crossref Retraction Cross-Check & Title Similarity**: After OpenAlex returns the primary work (returning `{ ok: false }` if the OpenAlex primary lookup fails or 404s, whereas true Crossref-only fallback on OpenAlex failure is implemented in `<citeguard-badge>` and `venueledger/js/venue-client.js`), `auditPaperLive()` runs `fetchCrossrefCheck()` in parallel (`Promise.all`) with `fetchRetractedReferences()` against Crossref `/works/{doi}`—checking `update-to`, `updated-by`, and `relation["is-retracted-by"]`—and computes `computeTitleSimilarity` to warn on fuzzy title-search mismatches.
- **Fail-Honest Risk Verdicts (`classifyPaperRisk`)**:
  - `RETRACTED` (`score: 0`) — direct retraction detected via OpenAlex or Crossref.
  - `CONTAMINATED_2ND_HOP` (`score: 42`) — at least one 2nd-hop referenced work is retracted.
  - `REFERENCE_SCAN_INCOMPLETE` (`score: 58`) — indexed references exist, but 2nd-hop OpenAlex fetch failed/timed out (never mislabeled clean).
  - `PARTIAL_SCAN` (`score: 68`) — some chunks succeeded while others failed or exceeded scan limit.
  - `CAUTION_UNVERIFIED_REFS` (`score: 74`) — OpenAlex reports zero indexed references (`referencesTotal === 0`) for 2nd-hop scanning.
  - `VERIFIED_CLEAN` (`score: 98` Open Access / `92` non-OA) — complete scan with zero direct or 2nd-hop retractions.

### 3.2 VenueLedger (`venueledger/js/venue-client.js` & `venueledger-badge.js`)
- **Multi-Candidate Lookup**: Normalizes ISSNs (`NNNN-NNNX`, supporting `ISSN:`, `eISSN:`, `urn:issn:`, `portal.issn.org`, Unicode dashes) or searches OpenAlex `/sources?search=...&per-page=5` (returning up to 5 disambiguation `candidates[]` with exact title match promoted to index `0`) with Crossref `/journals/{issn}` fallback.
- **Strict 6-Tier Transparency Rubric (`gradeVenueTransparency`)**:
  1. `U` (`CROSSREF_PARTIAL_METADATA` / `UNKNOWN_OA_STATUS`): Crossref fallback or missing boolean `isOa`.
  2. `A+` (`DIAMOND_OA`, `NO_APC_VERIFIED`): `isOa && isInDoaj && apcUsd === 0`.
  3. `A` (`VERIFIED_DOAJ_OA`, `PUBLISHED`): `isOa && isInDoaj && apcUsd > 0`.
  4. `A-` (`DOAJ_OA_APC_UNREPORTED`, `UNREPORTED`): `isOa && isInDoaj && apcUsd === null` — explicitly reports `APC unreported` and **never** claims `$0` or `no APC`.
  5. `B` / `B-` / `C` (`OA_NOT_IN_DOAJ`): `isOa && !isInDoaj` (`B` if `apcUsd !== null`; `B-` if `twoYearMeanCitedness >= 1.5 && worksCount >= 200`; else `C`).
  6. `C` (`SUBSCRIPTION_OR_HYBRID`): `!isOa` — capped below verified OA regardless of citation metrics.

---

## 4. Cryptographic Provenance (`packages/citeguard-badge/citeguard-verifier.js`)

Pure ES module (zero external or `node:*` imports; works in browsers and Node 22+ via `globalThis.crypto.subtle`):

- **Canonical Serialization (`canonicalizeJson`)**: Recursively sorts object keys lexicographically, emits zero-whitespace JSON, normalizes `-0` to `0` and `NaN`/`Infinity` to `null`, omits `undefined`/function/symbol object properties (serializes as `null` in arrays), invokes `toJSON()`, supports DAG shared references, and throws `TypeError` on cycles, `BigInt`, or top-level `undefined`.
- **SHA-256 Digest & ECDSA P-256 Attestation**:
  - `computeCanonicalSha256(value)` computes lowercase 64-char SHA-256 hex over `canonicalizeJson(value)`.
  - `generateAttestationKeyPair()` generates an ephemeral browser-session ECDSA P-256 / SHA-256 keypair.
  - `signArtifact(payload, { keyPair, prevSha256 })` produces `{ payload, canonicalJson, sha256, prevSha256, algorithm, signature?, publicKeyJwk? }`, signing the domain-separated canonical envelope `{ domain: "citeguard-attestation-v1", sha256, prevSha256 }`.
- **1-Byte Tamper Detection & Downgrade Protection**:
  - `verifyArtifact(bundle)` fails closed on 1-byte tampering in `payload`, `canonicalJson`, `sha256`, `prevSha256`, `signature`, `publicKeyJwk`, or `algorithm`.
  - `verifyArtifactChain(bundles, { allowMixedAlgorithms = false })` checks `prevSha256 === null` at index `0` and `bundles[i].prevSha256 === bundles[i - 1].sha256` thereafter, rejecting mixed `ECDSA-P256-SHA256` + `SHA-256` chains by default to defeat unsigned-tail downgrade attacks.
- **Artifact Schemas**:
  - **CiteGuard Desk (`citeguard-integrity-receipt/v2`)**: `{ schema, chainIndex, manuscriptLabel, sealedAt, summary, papers: [{ doi, verdict, score, isRetracted, crossrefChecked, referencesTotal, referencesScanned, referencesScanComplete, retractedReferences }] }`.
  - **VenueLedger (`venueledger-dossier/v2`)**: `{ schema, shortlistLabel, sealedAt, watchlistVersion, venueCount, prevDossierSha256, venues: [{ openalexId, name, issn, publisher, isOa, isInDoaj, apcUsd, apcStatus, apcLabel, grade, category, hIndex, twoYearMeanCitedness, worksCount, source, sourceUrl, sourceApiUrl, signals }] }`.
- **Offline CLI (`packages/citeguard-badge/bin/citeguard-verify.mjs`)**: Supports `--file <path>`, `--chain <path>`, `--json`, and `--help`, exiting `0` on valid bundles/chains and `1` on tampering, broken chains, mixed-algorithm downgrades, or malformed inputs.

---

## 5. Privacy Boundary, `sly_data` & Active Egress Guard

1. **`sly_data: []` Deny-by-Default Policy**: Both front agents specify `"allow": { "to_downstream": { "sly_data": [] } }` so private context is structurally excluded from downstream agents and cross-origin peers.
2. **Browser-Local Vaults**:
   - **CiteGuard Desk**: `#manuscript-label` and `#private-notes` stay in local state and are excluded from OpenAlex/Crossref requests and sealed receipt payloads.
   - **VenueLedger**: `localStorage` key `venueledger-local-vault-v1` (`#grant-cap-usd`, `#private-notes`) is excluded from `getState()`, `exportVenueDossier()`, registry fetches, and peer calls.
3. **Active PII & Private-Notes Egress Guard**:
   - `scanTextForSensitivePatterns(text, privateNotesText)` (`packages/citeguard-badge/citeguard-verifier.js`) detects email addresses (linear-time bounded matcher), API key prefixes (`sk-`, `otk_`, `AIza`, `gsk_`, `ghp_`, `xox[baprs]-`, including underscore-prefixed tokens like `token_sk-...`), and `>= 18`-char overlaps with local private notes across raw, safely `decodeURIComponent`-decoded, Unicode punctuation-normalized (`/[^\p{L}\p{N}]+/gu`), and whitespace-collapsed variants, returning redacted `matchPreview` strings. It is enforced identically across both apps: `venueledger/js/venue-app.js` (outbound lookups and dossier export labels), `venueledger/site.js` (`AssistantMount.installConsentGuard` + `AssistantMount.consent`), `citeguard-desk/bridge/bridge-actions.js` (`audit_doi` and `audit_bibtex_batch`), `citeguard-desk/js/desk-app.js`, `citeguard-desk/site-actions.js` (via `App.page`), and `citeguard-desk/site.js` (`AssistantMount.installConsentGuard` + `AssistantMount.consent`).
   - Wrapping `booted.engine.requestConsent` via `AssistantMount.installConsentGuard(booted.engine)` in both `citeguard-desk/site.js` and `venueledger/site.js` ensures outbound partner `requestText` is always scanned even on Turn 2+ after a visitor caches `"always"` consent for a partner origin. Both apps record blocked and allowed events in an on-page **Egress Audit Log** (`venueledger/bridge/bridge-actions.js` exposes `lookup_venue` directly as a public read-only lookup with zero local vault state).

---

## 6. Actions, Bidirectional Bridge & Cross-Site Deep Links

| Site | Page-Local Actions (`site-actions.js`) | Public Bridge Reads (`bridge/bridge-actions.js`, `callerOrigins: ["*"]`) | Inbound URL Params |
|---|---|---|---|
| **CiteGuard Desk** (`citeguard-desk`) | **7 total** — **4 read**: `get_desk_state`, `audit_doi`, `audit_bibtex_batch`, `verify_integrity_receipt`; **2 write**: `add_paper_to_audit`, `remove_paper_from_audit`; **1 irreversible** (`expectedVersion` + dialog): `seal_integrity_receipt` | **4 reads**: `get_desk_state`, `audit_doi`, `audit_bibtex_batch`, `verify_integrity_receipt` | `?query=<doi_or_title>` / `?doi=<doi>` |
| **VenueLedger** (`venueledger`) | **6 total** — **3 read**: `get_ledger_state`, `lookup_venue`, `verify_venue_dossier`; **2 write**: `add_venue_watchlist`, `remove_venue_watchlist`; **1 irreversible** (`expectedVersion` + dialog): `export_venue_dossier` | **3 reads**: `get_ledger_state`, `lookup_venue`, `verify_venue_dossier` | `?issn=<issn_or_name>` |

---

## 7. CORS, CSP, `_headers` & Static Hosting Rules

Both `citeguard-desk/_headers` and `venueledger/_headers` define:
- `Access-Control-Allow-Origin: *` for `/agent-manifest.json`, `/<network>.network.json`, `/links.json`, `/agent-mcp.json`, `/.well-known/nsdeploy.json`, `/.well-known/nsdeploy-agent.json`, `/<badge>.js`, and `/js/verifier.js`.
- `Content-Security-Policy: default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'` on `/runtime/sandbox-worker.js`.
- **No `X-Frame-Options` or blocking `frame-ancestors`** on `/bridge/action-bridge.html` (loaded inside callers' hidden `<iframe>`).
- **Hosting platform caveat**: **Cloudflare Pages / Netlify / Vercel** honor `_headers` (prepend subpath prefixes such as `/citeguard/...` when hosting under a subpath). **GitHub Pages** serves public repos with `Access-Control-Allow-Origin: *` and allows iframe framing, **but ignores `_headers`**—so `/runtime/sandbox-worker.js` will lack the HTTP CSP header there (requiring Cloudflare Pages/Netlify if third-party `coded_tools` are used).
- **Trusted Types**: Main pages import `./runtime/trusted-types.js` via a single canonical relative path (no `?v=` cache-busters) to avoid duplicate `agentify-website` policy registration.

---

## 8. Environment Switching & Ordinary-Laptop / Zero-Key Design

- **`scripts/switch_env.mjs`**:
  - Switches `local` (`http://127.0.0.1:8080` ↔ `http://localhost:8081`) and `production` (`https://...` ↔ `https://...`) configurations, preserving multi-agent local specialists inside front agent `tools`, computing exact `runtime/runner.js` `safeName()` tool names, performing attribute-order-independent HTML link and badge snippet updates, syncing `packages/citeguard-badge/{citeguard-verifier,citeguard-badge,venueledger-badge}.js` into both sites, and running `build_network.mjs` (or `--check` without mutations).
- **Zero-Key & Ordinary Laptop Guarantee**:
  - Every deterministic workbench workflow, SVG visualization, cryptographic seal/tamper check, CLI verification, and labeled recorded walkthrough executes with **zero API keys and no GPU**.
  - Optional live chat works with cloud BYOK providers (`Otari`, `Otari EU`, `OpenRouter`, `Google AI Studio`, `Anthropic`, `OpenAI`, `Groq`) or a local **Ollama (`gemma4:e4b`)** instance (`http://127.0.0.1:11434/v1` / `http://localhost:11434/v1`) on an ordinary laptop.
