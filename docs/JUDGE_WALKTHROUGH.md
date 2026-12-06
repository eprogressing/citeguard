# 3-Minute Judge Walkthrough — CiteGuard Desk & VenueLedger

**Hardware & Key Requirements:** Runs on an **ordinary laptop** with **Node.js 22+**, **zero API keys**, and **no GPU**. Optional live LLM chat works with BYOK (`Otari`, `OpenRouter`, `Google AI Studio`, `Anthropic`, `OpenAI`, `Groq`) or local **Ollama (`gemma4:e4b`)**.

---

## Step 0: Verify Tests & Spec Conformance (~20s)

From `/Users/liangjingming/.gemini/antigravity/scratch/citeguard`:

```bash
npm test
npm run check
```

Expected: **101/101** unit & integration tests pass (`38` badge package + `32` CiteGuard Desk + `24` VenueLedger + `7` `switch_env`) and `npm run check` (`node scripts/switch_env.mjs local --check`) passes with 0 errors and 0 warnings from `build_network.mjs --check`.

---

## Step 1: Launch Both Sites on Distinct Local Origins (~20s)

Open two terminals and serve both sites with the official CORS-enabled static server (distinct loopback hostnames `127.0.0.1` vs `localhost` isolate BYOK cookies per MVP Profile 0.3):

```bash
# Terminal 1 — CiteGuard Desk (http://127.0.0.1:8080/)
node ../ref-agentic-web/skills/agentify-website/scripts/serve_site.mjs citeguard-desk --port 8080 --open-as 127.0.0.1

# Terminal 2 — VenueLedger (http://localhost:8081/)
node ../ref-agentic-web/skills/agentify-website/scripts/serve_site.mjs venueledger --port 8081 --open-as localhost
```

Verify bidirectional cross-origin partner discovery & bridge readiness in Terminal 3:

```bash
npm run verify:partners
```

---

## Step 2: Zero-Key Deterministic Workbenches & Recorded Walkthroughs (~60s)

### On CiteGuard Desk (`http://127.0.0.1:8080/`)
1. **Live 2nd-Hop Retraction Audit & SVG Graph (Zero Key)**:
   - Click **Load Mixed BibTeX (3 papers)** (or `#sample-2ndhop` for `10.1016/j.socscimed.2019.112552`).
   - Observe the **KPI summary strip** (`#kpi-total`, `#kpi-retracted`, `#kpi-contaminated`, `#kpi-clean`), the interactive **SVG 2nd-Hop Provenance Graph** (`#graph-container` — click any node to inspect details in `#graph-node-detail`), and **Clean BibTeX / Markdown** exports.
2. **Privacy Vault & Active Egress Guard**:
   - Enter text in `#private-notes` and click **Test Guard** (`#test-egress-guard-btn`) to watch `scanTextWithPunctuationOverlap` (extending `scanTextForSensitivePatterns`) block private note overlaps, emails, and API key prefixes in `#egress-log-list` before any `fetch()` or partner call.
3. **Zero-Key Recorded Assistant Walkthrough**:
   - Scroll to **Ask CiteGuard Desk Assistant** (`#assistant`) and click **`▶ Zero-Key Recorded Walkthrough (No API Key)`** (`#walkthrough-toggle-btn`).
   - Note the explicit **`RECORDED REPLAY · NO LIVE LLM`** badge (`#walkthrough-badge`) and step through the 3-agent Neuro SAN delegation, Consent Card (`http://localhost:8081`), and VenueLedger response without an API key.

### On VenueLedger (`http://localhost:8081/`)
1. **Strict `$0` Diamond OA vs Unreported APC Grading (Zero Key)**:
   - Click **PLOS ONE (1932-6203)** (`#sample-plos`) or **Nature (0028-0836)** (`#sample-nature`), or search `"Nature"` to see `per-page=5` candidate disambiguation (`#venue-candidates`).
   - Observe the **KPI strip** (`#venue-kpi-strip`) and interactive **SVG APC & Transparency Comparison Chart** (`#chart-container`) separating `$0` Diamond OA (`A+`) from unreported `null` APC (`A-`) and subscription/hybrid (`C`).
2. **Local Grant Vault & Zero-Key Recorded Walkthrough**:
   - Enter a private cap in `#grant-cap-usd` / notes in `#private-notes` (stored only in browser `localStorage` `venueledger-local-vault-v1`, excluded from `getState()`, dossiers, and peer calls).
   - Click **Replay Multi-Agent & Consent Walkthrough** (`#replay-walkthrough-btn`) under `#zero-key-walkthrough` (explicitly badged **`RECORDED WALKTHROUGH · NOT LIVE LLM INFERENCE`**).

---

## Step 3: Live Bidirectional Cross-Site Bridge & URL Handoffs (~30s)

1. **URL Deep-Link Handoffs (Zero Key)**:
   - From any audited paper card on CiteGuard Desk (`http://127.0.0.1:8080/`), click its VenueLedger journal link (`?issn=...`) to open VenueLedger pre-populated and auto-audited.
   - From any VenueLedger card (`http://localhost:8081/`), click its CiteGuard Desk link (`?query=...`) to open CiteGuard Desk and auto-audit.
2. **Optional Live Multi-Agent BYOK / Local Ollama (`gemma4:e4b`)**:
   - Expand **⚙ AI model settings** in either assistant panel and select **Mozilla Otari**, **OpenRouter**, **Google AI Studio**, **Anthropic**, **OpenAI**, or **Groq** — or click **Prefill Ollama gemma4:e4b in Settings** (`#prefill-ollama-btn` on VenueLedger, setting `http://127.0.0.1:11434/v1` / `gemma4:e4b`) for 100% local laptop inference.
   - Click any clickable `sample_queries` chip (for example: *"Ask VenueLedger about the Open Access status, DOAJ listing and APC fee for ISSN 1932-6203."*).
   - Approve the runtime **Consent Card** (showing partner label, host, and first 140 characters of the request) to watch the live cross-origin iframe bridge call execute.
   - When done testing with an API key, click **Delete setup** in Advanced settings and close the tab.

---

## Step 4: 1-Byte Tamper Detection (In-Browser & Offline CLI) (~25s)

1. **In-Browser**:
   - Seal a receipt directly in the CiteGuard Desk workbench via **Seal Verifiable Receipt** (`#seal-receipt-btn` — toggle `#sign-ecdsa-toggle` for ECDSA P-256 + SHA-256) or a dossier in the VenueLedger workbench via **Seal Venue Dossier** (`#seal-dossier-btn`). *(Note: the runtime confirmation `<dialog>` opens when sealing is invoked by the AI assistant via `seal_integrity_receipt` / `export_venue_dossier`; workbench form buttons seal directly.)*
   - First verify the original untampered bundle in-browser by clicking **Load & Verify** on the sealed receipt card in CiteGuard Desk (or **Load Latest Chain** `#load-chain-verify-btn` / **Verify Dossier** `#verify-dossier-btn` on VenueLedger) to confirm `VERIFIED PASS` / `VERIFIED CHAIN` on CiteGuard Desk and `PASS — Canonical SHA-256 matched` / `PASS — Verified N chained dossier(s)` on VenueLedger.
   - Then click **Simulate 1-Byte Tamper** (`#tamper-test-btn` on either site), which immediately mutates 1 byte of the label (`manuscriptLabel` / `shortlistLabel`) and runs verification so it immediately **fails closed**.
2. **Offline CLI (`citeguard-verify`)**:
   - Export a receipt/dossier JSON (or hash-chain array via `#export-receipt-chain-btn` / `#export-chain-btn`) and verify offline:
     ```bash
     node packages/citeguard-badge/bin/citeguard-verify.mjs --file ./receipt.json
     node packages/citeguard-badge/bin/citeguard-verify.mjs --chain ./audit-chain.json --json
     ```

---

## Step 5: Community Web Components (`<citeguard-badge>` & `<venueledger-badge>`) (~15s)

- Scroll to **Community Open-Source Add-on** on `citeguard-desk` (`#badge-panel`) and `venueledger` (`#badge-panel`) to inspect live `<citeguard-badge>` (including **Toggle Dark Theme**) and `<venueledger-badge>` widgets rendered via Shadow DOM with zero external dependencies.
- See `packages/citeguard-badge/README.md` for copy-paste `<script type="module">` snippets, events (`citeguard-verified`, `venueledger-verified`), and ESM exports.
