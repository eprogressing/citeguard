# Devpost Submission — CiteGuard Desk & VenueLedger

## Elevator Pitch
Catch retracted citations, 2nd-hop citation contamination, and predatory/unreported APC traps directly in your browser—combining two cross-origin MVP Profile 0.3 agentic websites, ECDSA P-256 / SHA-256 hash-chained receipts, active PII egress guards, and zero-dependency Web Components with zero API keys required.

---

## Inspiration
Retracted studies continue to accumulate citations long after formal retraction notices—silently poisoning literature reviews, meta-analyses, and grant bibliographies through **2nd-hop citation contamination**. At the same time, researchers choosing an Open Access venue face opaque Article Processing Charges (APCs) where missing registry fee fields (`null`) are frequently misread as `$0` Diamond Open Access.

Checking both problems today means pasting unpublished draft bibliographies or private grant budget caps into closed SaaS dashboards. We built **CiteGuard Desk** and **VenueLedger** on the **Worldwide Agentic Web (MVP Profile 0.3)** so verification runs **100% client-side in the visitor's browser**, private notes and budget caps stay locked on the visitor's origin, and deterministic code—not an LLM guess—renders every verdict and cryptographic seal.

---

## What It Does
CiteGuard is a **dual-origin Open Agentic Web ecosystem** plus a reusable community package (`packages/citeguard-badge`):

1. **CiteGuard Desk (`citeguard-desk/`, `citeguard_desk`)**
   - Audits single DOIs, paper titles, and BibTeX bibliographies (balanced-brace parser, up to 8 entries/batch) against live CORS-enabled **OpenAlex** and **Crossref** APIs.
   - Performs chunked **2nd-hop reference scanning** (`45` references/chunk up to `450` references per paper) and renders an interactive **SVG 2nd-Hop Provenance Graph** with node inspection and tooltips.
   - Refuses to mislabel incomplete scans as clean (`REFERENCE_SCAN_INCOMPLETE`, `PARTIAL_SCAN`, `CAUTION_UNVERIFIED_REFS`).
   - Protects unpublished manuscript labels and private reviewer notes with an **Active PII/Private-Notes Egress Guard**, live **Egress Audit Log**, and `allow.to_downstream.sly_data: []`.
   - Seals canonical **SHA-256 + ECDSA P-256** hash-chained Integrity Receipts (`citeguard-integrity-receipt/v2`) behind `expectedVersion` + explicit user confirmation, with Clean BibTeX & Markdown exports and in-browser 1-byte tamper verification.
   - Coordinates a **3-agent Neuro SAN network** (`citeguard_assistant` → `retraction_auditor`, `privacy_receipt_specialist`) and exposes **7 page-local actions** (`4` read, `2` write, `1` irreversible) plus **4 public read-only bridge actions** (`callerOrigins: ["*"]`).

2. **VenueLedger (`venueledger/`, `venueledger_desk`)**
   - Independently verifies journal Open Access status, DOAJ listing, published APC USD fees, 2-year mean citedness, and h-index via OpenAlex Sources (`per-page=5` multi-candidate disambiguation) and Crossref `/journals` fallback.
   - Enforces a strict **6-tier transparency rubric** (`gradeVenueTransparency`) distinguishing verified `$0` Diamond OA (`A+`) from unreported APC (`A-`, never falsely labeled `$0`) and capping non-OA subscription/hybrid journals at `C`.
   - Displays a KPI summary strip and an interactive **SVG APC & Transparency Comparison Chart**, stores grant budget caps and private evaluation notes strictly locally (`venueledger-local-vault-v1`), and seals hash-chained ECDSA P-256 Venue Dossiers (`venueledger-dossier/v2`).
   - Coordinates a **3-agent Neuro SAN network** (`venueledger_assistant` → `oa_compliance_analyst`, `dossier_verifier`) and exposes **6 page-local actions** (`3` read, `2` write, `1` irreversible) plus **3 public read-only bridge actions** (`callerOrigins: ["*"]`).

3. **Bidirectional Cross-Origin Linking**
   - CiteGuard Desk delegates journal transparency questions to VenueLedger after an explicit visitor **Consent Card**, and VenueLedger delegates paper retraction audits back to CiteGuard Desk.
   - Both sites also support instant URL deep-link handoffs (`venueledger/?issn=...` and `citeguard-desk/?query=...`).

4. **Community Tooling (`packages/citeguard-badge/`)**
   - Zero-dependency `<citeguard-badge>` and `<venueledger-badge>` Web Components (`light`/`dark` themes, `compact`/`detailed` modes, `AbortSignal.timeout`, caching/dedup, Crossref fallback, custom events).
   - Zero-dependency `citeguard-verifier.js` (`canonicalizeJson`, SHA-256, ECDSA P-256 `citeguard-attestation-v1`, `verifyArtifact`, `verifyArtifactChain` with mixed-algorithm downgrade protection, `scanTextForSensitivePatterns`) and the `citeguard-verify` CLI (`--file`, `--chain`, `--json`).

---

## How We Built It
- **MVP Profile 0.3 Conformance**: Built against unmodified `runtime/` modules (`diff -qr` byte-identical to `ref-agentic-web`), with `closed` `peer_policy`, distinct local loopback hostnames (`http://127.0.0.1:8080` and `http://localhost:8081`) for BYOK cookie isolation, CORS/CSP `_headers`, and automated multi-agent switching via `scripts/switch_env.mjs`.
- **"Code Decides, Model Explains"**: All risk classification, BibTeX parsing, 6-tier OA grading, canonical JSON serialization, Web Crypto signing, and PII egress detection execute deterministically in pure ES modules—never delegated to an LLM.
- **Zero-Key Default + Optional BYOK**: All deterministic workbenches, tamper tests, SVG visualizations, CLI checks, and clearly labeled recorded walkthrough replays run with **zero API keys and no GPU**. Optional live assistant chat supports `Otari`, `OpenRouter`, `Google AI Studio`, `Anthropic`, `OpenAI`, `Groq`, or local **Ollama (`gemma4:e4b`)** on an ordinary laptop.

---

## Challenges We Ran Into
1. **Silent False Negatives in 2nd-Hop Reference Checks & APC Nulls**: Early prototypes treated failed 2nd-hop OpenAlex fetches as `0` retracted references and null APC fields as `$0`. Replacing those with explicit fail-honest states (`REFERENCE_SCAN_INCOMPLETE`, `PARTIAL_SCAN`, `A-` unreported APC) eliminated silent misinformation.
2. **Staying Inside `CALL_BUDGET = 16000` Across 3-Agent Topologies**: Splitting each site into a front-man coordinator + two focused specialists kept every agent well below `16,000` live characters (`12,421` max on CiteGuard Desk; `11,560` max on VenueLedger) while maintaining verbatim `partner_rules`.
3. **Unfiltered `requestText` in Browser Runtime**: Because MVP 0.3 runtime does not filter `requestText` before showing a Consent Card (or when `"always"` consent is cached), we built an active application-level egress guard sharing the hardened `scanTextForSensitivePatterns` across both apps (`venueledger/js/venue-app.js`, `venueledger/site.js`, `citeguard-desk/js/desk-app.js`, `citeguard-desk/site-actions.js`, `citeguard-desk/site.js`, and `citeguard-desk/bridge/bridge-actions.js`) and wrapping `engine.requestConsent` via `AssistantMount.installConsentGuard` to catch emails, API key prefixes (including underscore-prefixed tokens), and `>= 18`-char vault note overlaps across URL-decoded, Unicode punctuation-normalized, and whitespace-collapsed variants before outbound lookups or partner calls.
4. **Multi-Agent Environment Switching**: Upgrading `scripts/switch_env.mjs` to rewrite partner URLs inside multi-agent `tools` arrays without clobbering local specialists, match exact `runtime/runner.js` `safeName()` truncation, sync shared package modules, and verify everything cleanly in `--check` mode.

---

## Accomplishments That We're Proud Of
- **101 passing unit & integration tests** with zero external npm dependencies (`38` in `packages/citeguard-badge`, `32` in `citeguard-desk`, `24` in `venueledger`, `7` in `scripts/tests`), plus a comprehensive **5-tier E2E & adversarial test suite (`88` tests)** in `tests/e2e/`.
- **1-byte tamper detection** across both UIs, public cross-origin bridges (`verify_integrity_receipt`, `verify_venue_dossier`), and the standalone `citeguard-verify` CLI, including protection against mixed-algorithm hash-chain downgrades.
- **0 errors and 0 warnings** on `build_network.mjs --check` for both 3-agent networks against unmodified `runtime/`.

---

## What We Learned
- Separating **epistemic/economic verification in deterministic JS** from **natural-language orchestration in Neuro SAN** makes agentic websites predictable, testable, and usable even with zero API keys.
- Static hosts differ in header support: **Cloudflare Pages / Netlify / Vercel** honor `_headers` (giving `/runtime/sandbox-worker.js` its required CSP), whereas **GitHub Pages** ignores `_headers`—a critical operational distinction to document honestly.

---

## What's Next
- Add optional persistent publisher attestation (WebAuthn/DID or append-only transparency log anchoring) alongside ephemeral browser-session ECDSA P-256 keys.
- Expose an optional hosted Streamable HTTP JSON-RPC 2.0 `/mcp` facade (`agent_mcp.available: true`) for server-side MCP clients alongside the zero-infrastructure static browser bridges.
- Publish `packages/citeguard-badge` to npm so external labs, preprint servers, and university portals can install `<citeguard-badge>`, `<venueledger-badge>`, and `citeguard-verify` directly.
