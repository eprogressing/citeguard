# CiteGuard Desk & VenueLedger — Open Agentic Web Citation & Journal Integrity Network

> **Catch retracted papers, 2nd-hop citation contamination, and unreported APC traps before you submit — 100% in your browser, with zero API keys required for the deterministic workbenches, ECDSA P-256 / SHA-256 tamper-evident receipts, active PII egress guards, and bidirectional cross-origin Neuro SAN agents.**

Built for the **Open Agentic Web Challenge** (Cognizant AI Lab × MIT Media Lab NANDA × Mozilla × AWS), strictly conforming to **Worldwide Agentic Web MVP Profile 0.3**.

---

## Documentation Index

| Document | Purpose |
|---|---|
| [`docs/JUDGE_WALKTHROUGH.md`](docs/JUDGE_WALKTHROUGH.md) | 3-minute step-by-step judge demo (zero-key workbenches, recorded walkthroughs, optional BYOK / local Ollama `gemma4:e4b`, cross-site bridge, 1-byte tamper test) |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Dual-origin MVP Profile 0.3 topology, 3-agent Neuro SAN budgets, deterministic engines, `citeguard-verifier.js` schemas, `sly_data` & active egress guard, CORS/CSP `_headers` |
| [`docs/COMPETITIVE_GAP_ANALYSIS.md`](docs/COMPETITIVE_GAP_ANALYSIS.md) | Honest benchmark comparing v1 baseline, upgraded M1–M4 ecosystem, and all 11 top-tier entries in `ref-agentic-web/docs/agentic_websites.md` across Stage 1 & Stage 2 criteria |
| [`docs/DEVPOST_SUBMISSION.md`](docs/DEVPOST_SUBMISSION.md) | Complete Devpost submission copy grounded in verified test counts and code artifacts |
| [`packages/citeguard-badge/README.md`](packages/citeguard-badge/README.md) | Community package docs for `<citeguard-badge>`, `<venueledger-badge>`, `citeguard-verifier.js`, and `citeguard-verify` CLI |

---

## What It Does

1. **CiteGuard Desk (`citeguard-desk/`, `citeguard_desk`)** — Scholarly citation & 2nd-hop retraction auditor:
   - **Code decides, model explains**: Queries live, public, CORS-enabled **OpenAlex** and **Crossref** APIs in-browser to detect direct retractions, scan indexed references in chunks of **45 references per batch up to 450 references per paper** for **2nd-hop retracted citations**, locate Open Access PDFs, and parse nested/single-line **BibTeX** batches (up to 8 entries).
   - **Fail-honest verdicts**: Distinguishes `RETRACTED`, `CONTAMINATED_2ND_HOP`, `REFERENCE_SCAN_INCOMPLETE`, `PARTIAL_SCAN`, `CAUTION_UNVERIFIED_REFS`, and `VERIFIED_CLEAN` — never masking incomplete 2nd-hop scans as clean.
   - **Interactive SVG Provenance Graph & Exports**: Renders click-inspectable 2nd-hop citation graphs, KPI summary strips, and **Clean BibTeX** / **Markdown** exports.
   - **Privacy & Cryptographic Attestation**: Keeps unpublished manuscript labels and private notes browser-local via `allow.to_downstream.sly_data: []` and an **Active PII/Private-Notes Egress Guard**, and seals canonical **SHA-256 + ECDSA P-256** hash-chained receipts (`citeguard-integrity-receipt/v2`) behind an `expectedVersion` check (plus an explicit runtime confirmation `<dialog>` when invoked by the AI assistant).
   - **3-Agent Neuro SAN + Bridge**: Coordinates `citeguard_assistant` → `retraction_auditor` + `privacy_receipt_specialist` + partner `venueledger_desk`, exposing **7 page-local actions** (`4` read, `2` write, `1` irreversible) and **4 public read-only bridge actions** (`callerOrigins: ["*"]`).

2. **VenueLedger (`venueledger/`, `venueledger_desk`)** — Independent journal & DOAJ transparency peer:
   - **Strict 6-tier transparency rubric (`gradeVenueTransparency`)**: Queries OpenAlex Sources (`per-page=5` multi-candidate disambiguation) with Crossref `/journals` fallback, strictly separating verified `$0` Diamond OA (`A+`) from unreported `null` APC (`A-`, never mislabeled `$0`) and capping subscription/hybrid journals at `C`.
   - **KPI Strip, SVG Chart & Local Privacy Vault**: Renders an interactive **SVG APC & Transparency Comparison Chart**, stores local Grant APC Budget Caps & Private Notes in `localStorage` (`venueledger-local-vault-v1`), enforces `sly_data: []` + the **Active Egress Guard**, and seals hash-chained ECDSA P-256 dossiers (`venueledger-dossier/v2`).
   - **3-Agent Neuro SAN + Bridge**: Coordinates `venueledger_assistant` → `oa_compliance_analyst` + `dossier_verifier` + partner `citeguard_desk`, exposing **6 page-local actions** (`3` read, `2` write, `1` irreversible) and **3 public read-only bridge actions** (`callerOrigins: ["*"]`).

3. **Community Open-Source Package (`packages/citeguard-badge/`)** — Zero-dependency reusable tooling:
   - `<citeguard-badge>` (`citeguard-badge.js`) and `<venueledger-badge>` (`venueledger-badge.js`) Shadow DOM Web Components (`compact`/`detailed`, `light`/`dark`, `mailto=`, `AbortSignal.timeout`, caching/dedup, Crossref fallback).
   - `citeguard-verifier.js` (deterministic sorted-key `canonicalizeJson`, SHA-256, ECDSA P-256 `citeguard-attestation-v1`, 1-byte tamper detection, mixed-algorithm hash-chain downgrade protection, PII egress scanner).
   - `citeguard-verify` CLI (`bin/citeguard-verify.mjs`) supporting `--file`, `--chain`, and `--json`.

---

## Repository Layout

```text
citeguard/
├── package.json                       # Root npm test, check, switch:local/prod, verify:partners scripts
├── README.md                          # Project overview, quickstart, and mandatory privacy disclosures
├── LICENSE                            # Apache-2.0
├── docs/
│   ├── ARCHITECTURE.md                # System topology, Neuro SAN budgets, schemas, CORS/CSP rules
│   ├── COMPETITIVE_GAP_ANALYSIS.md    # v1 vs upgraded vs 11 top-tier entries in docs/agentic_websites.md
│   ├── DEVPOST_SUBMISSION.md          # Devpost submission copy
│   └── JUDGE_WALKTHROUGH.md           # 3-minute zero-key & BYOK/Ollama judge walkthrough
├── scripts/
│   ├── switch_env.mjs                 # Multi-agent-safe local/prod switcher, asset sync, --check
│   └── tests/switch_env.test.mjs      # Isolated temp-workspace switcher test suite (7 tests)
├── packages/citeguard-badge/
│   ├── package.json, README.md
│   ├── citeguard-badge.js             # <citeguard-badge> Web Component
│   ├── venueledger-badge.js           # <venueledger-badge> Web Component
│   ├── citeguard-verifier.js          # Canonical SHA-256 / ECDSA P-256 / hash-chain / egress guard
│   ├── bin/citeguard-verify.mjs       # Offline verification CLI
│   └── tests/*.test.mjs               # 38 unit tests
├── citeguard-desk/                    # Site A (http://127.0.0.1:8080 locally)
│   ├── index.html, styles.css, site.js, site-actions.js
│   ├── js/{openalex-client,desk-app,verifier}.js, citeguard-badge.js
│   ├── citeguard_desk.hocon, citeguard_desk.network.json, agent-manifest.json
│   ├── links.json, agent-mcp.json, .well-known/*, _headers
│   ├── bridge/{action-bridge.html,agent-manifest.json,bridge-actions.js}
│   ├── runtime/                       # Unmodified official MVP Profile 0.3 runtime
│   └── tests/*.test.mjs               # 32 integration & conformance tests
├── venueledger/                       # Site B (http://localhost:8081 locally)
│   ├── index.html, styles.css, site.js, site-actions.js
│   ├── js/{venue-client,venue-app,verifier}.js, venueledger-badge.js
│   ├── venueledger_desk.hocon, venueledger_desk.network.json, agent-manifest.json
│   ├── links.json, agent-mcp.json, .well-known/*, _headers
│   ├── bridge/{action-bridge.html,agent-manifest.json,bridge-actions.js}
│   ├── runtime/                       # Unmodified official MVP Profile 0.3 runtime
│   └── tests/*.test.mjs               # 24 integration & conformance tests
└── tests/e2e/                         # 5-tier opaque-box + adversarial E2E test suite (88 tests)
```

---

## Quickstart (Ordinary Laptop · Zero API Keys Required)

Requires **Node.js 22+**.

1. **Run all unit & integration tests + switcher/network conformance check**:
   ```bash
   npm test       # Runs test:badge (38) + test:desk (32) + test:venue (24) + test:scripts (7) = 101 tests
   npm run check  # Non-mutating local --check + build_network.mjs --check on both sites
   ```

2. **Serve both sites on two distinct local origins** (two terminals, using the official CORS-enabled server from `../ref-agentic-web`):
   ```bash
   # Terminal 1 — CiteGuard Desk (http://127.0.0.1:8080/)
   node ../ref-agentic-web/skills/agentify-website/scripts/serve_site.mjs citeguard-desk --port 8080 --open-as 127.0.0.1

   # Terminal 2 — VenueLedger (http://localhost:8081/)
   node ../ref-agentic-web/skills/agentify-website/scripts/serve_site.mjs venueledger --port 8081 --open-as localhost
   ```
   *(Serving on `127.0.0.1` vs `localhost` is required by MVP Profile 0.3 because `runtime/byok.js` mirrors saved BYOK profiles into a host cookie `nsweb_byok_profiles_v1` on loopback hosts; distinct hostnames keep both origins and cookies strictly isolated.)*

3. **Verify bidirectional cross-origin partner linking** (with both servers running):
   ```bash
   npm run verify:partners
   # Or run directly:
   node ../ref-agentic-web/skills/agentify-website/scripts/check_partner.mjs http://localhost:8081/venueledger_desk --origin http://127.0.0.1:8080
   node ../ref-agentic-web/skills/agentify-website/scripts/check_partner.mjs http://127.0.0.1:8080/citeguard_desk --origin http://localhost:8081
   ```

4. **Try it in your browser (Zero-Key or Optional BYOK / Local Ollama)**:
   - Open `http://127.0.0.1:8080/` and click **Load Mixed BibTeX (3 papers)** or **`▶ Zero-Key Recorded Walkthrough (No API Key)`** (`RECORDED REPLAY · NO LIVE LLM`).
   - Open `http://localhost:8081/` and click **PLOS ONE (1932-6203)** or **Replay Multi-Agent & Consent Walkthrough** (`RECORDED WALKTHROUGH · NOT LIVE LLM INFERENCE`).
   - *(Optional)* Expand **⚙ AI model settings** to connect **Mozilla Otari**, **OpenRouter**, **Google AI Studio**, **Anthropic**, **OpenAI**, **Groq**, or local laptop **Ollama (`gemma4:e4b`)** (1-click **Prefill Ollama gemma4:e4b in Settings** on VenueLedger sets `http://127.0.0.1:11434/v1`).

---

## Community Adoption (`packages/citeguard-badge`)

Embed live citation retraction and OA transparency badges on any static HTML page with one script tag:

```html
<script type="module" src="https://eprogressing.github.io/citeguard/citeguard-badge.js"></script>
<script type="module" src="https://venueledger.pages.dev/venueledger-badge.js"></script>

<citeguard-badge doi="10.1016/S0140-6736(97)11096-0" mode="detailed"></citeguard-badge>
<venueledger-badge issn="1932-6203" mode="detailed"></venueledger-badge>
```

Verify exported receipts or hash-chained dossiers offline:

```bash
node packages/citeguard-badge/bin/citeguard-verify.mjs --file ./integrity-receipt.json
node packages/citeguard-badge/bin/citeguard-verify.mjs --chain ./audit-chain.json --json
```

---

## Production Switching & Hosting Guidance

Switch both sites cleanly between local dual-origin URLs and production HTTPS origins (`scripts/switch_env.mjs` preserves multi-agent specialist tools, matches exact runtime `safeName()`, updates HTML links & badge snippets, syncs `packages/citeguard-badge/*`, and runs `build_network.mjs`):

```bash
# Switch to production origins
node scripts/switch_env.mjs production \
  --desk-url https://eprogressing.github.io/citeguard \
  --venue-url https://venueledger.pages.dev

# Verify without mutating files
node scripts/switch_env.mjs production --check \
  --desk-url https://eprogressing.github.io/citeguard \
  --venue-url https://venueledger.pages.dev

# Switch back to local development
npm run switch:local
```

**Static Hosting Caveat (`_headers`):** Both `citeguard-desk/_headers` and `venueledger/_headers` configure `Access-Control-Allow-Origin: *` for discovery/badge/verifier files and the mandatory `Content-Security-Policy` on `/runtime/sandbox-worker.js` (with no `X-Frame-Options` on `bridge/action-bridge.html`). **Cloudflare Pages / Netlify / Vercel** honor `_headers` (add subpath prefixes such as `/citeguard/...` when deploying to a subpath), whereas **GitHub Pages ignores `_headers`**—so Cloudflare Pages or Netlify is recommended whenever `/runtime/sandbox-worker.js` CSP compliance is required.

---

## Linked Sites & Privacy Disclosure (MVP Profile 0.3)

- **Partner Network URLs & Local Testing**:
  - **CiteGuard Desk** (`http://127.0.0.1:8080/citeguard_desk`) links to **VenueLedger** (`http://localhost:8081/venueledger_desk`).
  - **VenueLedger** links back to **CiteGuard Desk**.
  - Locally, the two sites MUST be served on distinct loopback hostnames (`127.0.0.1` vs `localhost`) so `nsweb_byok_profiles_v1` BYOK cookies stay isolated by host.
- **Consent Card & `"Always allow"` Scope**:
  - Before any cross-site call leaves the page, the browser runtime presents a **Consent Card** showing the partner's label, host (without scheme), and the **first 140 characters** of the outgoing request.
  - Choosing **"Always allow"** skips the Consent Card for **every partner on that host** until the page is reloaded.
- **Request Contents & Filtering Boundary**:
  - Partner requests are instructed to contain only public journal names/ISSNs (to VenueLedger) or public paper DOIs/titles (to CiteGuard Desk).
  - **Important**: The underlying MVP 0.3 `runtime/` does **not** automatically filter `requestText`, so visitors should always inspect the Consent Card. On top of the runtime, both apps share the hardened `scanTextForSensitivePatterns` (`packages/citeguard-badge/citeguard-verifier.js` — active across `venueledger/js/venue-app.js`, `venueledger/site.js`, `citeguard-desk/bridge/bridge-actions.js`, `citeguard-desk/js/desk-app.js`, `citeguard-desk/site-actions.js`, and `citeguard-desk/site.js`), blocking emails, API key prefixes (`sk-`, `otk_`, `AIza`, `gsk_`, `ghp_`, `xox[baprs]-`, including underscore-prefixed tokens), and `>= 18`-character excerpts of local private notes across raw, URL-decoded, Unicode punctuation-normalized, and whitespace-collapsed variants before `fetch()` or `engine.requestConsent()` (even when `"always"` consent is cached; `venueledger/bridge/bridge-actions.js` exposes `lookup_venue` directly as a public read-only lookup with zero local vault state).
- **Browser Execution, Bridge Scope & Partner Token Cost**:
  - A called partner's network runs inside **the visitor's own browser** using **the visitor's selected LLM key/router**, and receives **only** the read-only actions shared in its `bridge/bridge-actions.js` (`get_ledger_state`, `lookup_venue`, `verify_venue_dossier` on VenueLedger; `get_desk_state`, `audit_doi`, `audit_bibtex_batch`, `verify_integrity_receipt` on CiteGuard Desk)—never the caller's page actions, chat history, or BYOK key.
  - **Token cost disclosure**: A cross-site partner call costs significantly more than the Consent Card's request-only token estimate — **~2,500 tokens per partner call** in reference tests, because the partner runs its own multi-step agent loop.
- **What External Peers Receive & Downstream Calls**:
  - External websites calling CiteGuard Desk or VenueLedger via `bridge/action-bridge.html` (`callerOrigins: ["*"]`) can access **only** those public read-only bridge actions, never `site-actions.js` writes/irreversible actions or browser-local vaults. If a called network invokes a downstream partner, the visitor receives a Consent Card for that downstream partner too.
- **`sly_data` Deny-by-Default Boundary**:
  - Both front agents configure `allow.to_downstream.sly_data: []`, keeping private context separated from chat text and never forwarded across agent or origin boundaries.
- **LLM Provider Disclosure & Local Key Hygiene**:
  - When you enable live assistant chat, your messages and public desk/watchlist state are sent to **the LLM provider you configure** in **⚙ AI model settings** (or to your local laptop Ollama server if you use `http://127.0.0.1:11434/v1`).
  - After testing locally with a low-limit API key, open **⚙ AI model settings → Advanced**, click **Delete setup**, and **close the tab** so your key is cleared from browser storage and cookies.

---

## License

[Apache-2.0](LICENSE)
