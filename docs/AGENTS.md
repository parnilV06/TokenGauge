# AGENTS.md — AI Coding Agent Rules & Context for TokenGauge

> **Purpose:** This file defines non-negotiable architectural invariants, scope boundaries, security rules, and coding conventions for any AI agent working on **TokenGauge**. Read this before modifying or creating any file.

---

## 1. Project Identity & Strict Scope Guardrails

* **Product:** TokenGauge — a single-purpose, cross-IDE extension (VS Code `^1.85.0`, Antigravity, Cursor, Windsurf, VSCodium) that displays remaining token/credit quotas, per-model limits, and exact reset countdowns.
* **Reference Docs:** `SPECS.md` (scope contract), `PRD.md` (user requirements), `TRD.md` (technical architecture), `v1-implementation-plan.md` (phased build plan).

### Strictly Forbidden (Never Implement)
1. **NO UI Automation:** Never add auto-accept buttons, DOM injection, simulated clicks, or CDP hooks.
2. **NO File Mutation on External Tools:** Never write to, delete, or modify `~/.claude`, `~/.codex`, Antigravity cache/brain folders, or other extensions' storage. Access is **100% read-only**.
3. **NO External Backend / Telemetry:** Never add analytics, crash-reporting SDKs, or external servers. Network calls are permitted **only** to `127.0.0.1` (Antigravity local language server) and official provider quota endpoints (`api.github.com`, `api.anthropic.com`, `chatgpt.com`, `openrouter.ai`).
4. **NO Heavy Runtime Dependencies:** Keep `dependencies` in `package.json` empty (`{}`). Use Node.js built-ins (`node:fs/promises`, `node:path`, `node:os`, `node:https`, `node:child_process`, `node:crypto`) and `vscode` APIs only.

---

## 2. Repository Structure & File Ownership

```text
tokengauge/
├── package.json                  # Manifest, commands, settings, keybindings
├── tsconfig.json                 # Strict TypeScript config
├── esbuild.mjs                   # Single-bundle CJS build script
├── AGENTS.md                     # This file
├── SPECS.md / PRD.md / TRD.md    # Product & technical contracts
└── src/
    ├── extension.ts              # Entry point: lifecycle, commands, focus listeners
    ├── core/
    │   ├── types.ts              # Shared TypeScript interfaces
    │   ├── parser.ts             # Defensive JSON extractors & timestamp normalizers
    │   ├── registry.ts           # Auto-detection & Promise.allSettled orchestration
    │   └── poller.ts             # Focus-aware scheduler, TTL cache & 429 backoff
    ├── adapters/
    │   ├── base.ts               # Shared timeout & HTTP helpers
    │   ├── antigravity.ts        # Local process/port discovery + HTTPS RPC
    │   ├── copilot.ts            # VS Code GitHub auth session + /copilot_internal/user
    │   ├── claudeCode.ts         # Keychain/.credentials.json + OAuth + JSONL fallback
    │   ├── codex.ts              # ~/.codex/auth.json + wham/usage + session fallback
    │   └── rooCode.ts            # SecretStorage OpenRouter key + globalStorage tasks
    └── ui/
        ├── statusBar.ts          # StatusBarItem + MarkdownString tooltip
        └── popoverPanel.ts       # WebviewPanel with nonce CSP & live countdowns
```

---

## 3. Architectural Invariants (Must Enforce)

### 3.1 Fault Isolation
* Every adapter **must** implement `QuotaAdapter` (`src/core/types.ts`) and run inside a hard `5,000ms` `AbortSignal.timeout(5000)` boundary via `Promise.allSettled()`.
* An adapter must **never** throw an unhandled exception up to `extension.ts`. Catch all errors internally and return a normalized `ProviderSnapshot` with `status: 'unconfigured' | 'stale' | 'error'` and a concise `errorMessage`.

### 3.2 Defensive Schema Parsing
* Upstream IDEs and CLIs rename JSON fields without notice. Never access nested properties assuming they exist (`res.data.quotas[0].remaining`).
* Always use helpers in `src/core/parser.ts` (`pickNumber`, `pickString`, `clampPercent`, `normalizeTimestamp`) and gracefully return `status: 'error'` with `errorMessage: 'Schema changed'` if zero valid buckets parse.

### 3.3 Focus-Gated Polling & Rate-Limit Respect
* Background polling **must** check `vscode.window.state.focused`. If `false`, skip all network/IPC calls.
* Remote APIs (`copilot`, `claude-code`, `codex`, `roo-code`) must enforce at least a `180,000ms` cache TTL and apply exponential backoff (`3m -> 6m -> 15m`) on HTTP `429` or `5xx`.
* Local IPC (`antigravity`) defaults to `60,000ms` (minimum `15,000ms`) and caches `{ pid, port, csrfToken }` in `context.globalState` to avoid repeated OS process scans.

---

## 4. Security & Privacy Rules

1. **TLS Verification:** Keep TLS certificate verification enabled (`rejectUnauthorized: true`) for all external HTTPS requests. Self-signed TLS (`rejectUnauthorized: false`) is allowed **exclusively** when `hostname === '127.0.0.1'` for Antigravity's local language server.
2. **Secret Storage:** User-supplied API keys (e.g., OpenRouter key) must be stored only in `context.secrets` (`vscode.SecretStorage`), never in `settings.json` or `globalState`.
3. **Log Redaction:** Any message passed to `OutputChannel` (`TokenGauge`) must pass through the redaction filter stripping `Bearer ...`, `sk-...`, and CSRF tokens.
4. **Webview CSP & XSS:**
   * Every Webview HTML document must generate a fresh `crypto.randomBytes(16).toString('hex')` nonce and enforce:
     `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`
   * Never inject dynamic provider strings into raw HTML templates. Pass snapshots via `webview.postMessage(...)` and render using `document.createElement` + `.textContent`.

---

## 5. Coding & UI Conventions

* **TypeScript:** Strict mode (`"strict": true`, `"noUncheckedIndexedAccess": true`). Avoid `any`; narrow `unknown` JSON payloads explicitly.
* **Cross-IDE Compatibility:** Do not import proprietary APIs from Cursor, Windsurf, or Antigravity extension namespaces. Use only standard `vscode` APIs (`^1.85.0`).
* **Theme Compliance:** Webview CSS must use `--vscode-*` CSS variables (`--vscode-editor-background`, `--vscode-foreground`, `--vscode-panel-border`, `--vscode-progressBar-background`, `--vscode-descriptionForeground`). Never hardcode light/dark hex backgrounds.
* **UI Minimalism:** Keep progress bars thin (`5px`), avoid circular gauges or sparkline charts, and collapse unconfigured providers into the single footer row.

---

## 6. Build & Verification Commands

* **Build bundle:** `npm run build` (runs `esbuild.mjs` -> `dist/extension.js`, verify `< 250 KB`)
* **Typecheck:** `npm run typecheck` (`tsc --noEmit`)
* **Package `.vsix`:** `npx @vscode/vsce package`
* **Workflow:** Follow `v1-implementation-plan.md` chunk-by-chunk. Verify `npm run typecheck && npm run build` passes after completing each chunk before moving to the next.