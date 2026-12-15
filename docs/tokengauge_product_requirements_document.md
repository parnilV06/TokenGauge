# Product Requirements Document (PRD): TokenGauge

| Metadata | Details |
| :--- | :--- |
| **Product Name** | TokenGauge |
| **Document Version** | 1.0 (v1 Launch Scope) |
| **Target Platforms** | VS Code (`^1.85.0`), Antigravity IDE, Cursor, Windsurf, VSCodium |
| **Distribution** | Visual Studio Marketplace & Open VSX Registry |
| **Status** | Approved for Engineering |

---

## 1. Executive Summary & Problem Statement

### 1.1 The Problem
Developers increasingly rely on multiple AI coding assistants simultaneously—such as Antigravity, GitHub Copilot, Claude Code, OpenAI Codex, and Roo Code/Cline—across IDEs and CLIs. However, visibility into remaining usage limits is fragmented or non-existent:
* **Hidden Quotas:** Antigravity and several CLI-first tools do not natively surface per-model remaining percentages or exact window reset countdowns in the editor status bar.
* **Tool Fragmentation:** Checking remaining limits requires switching between browser billing dashboards, running CLI `/status` commands, or guessing before hitting a mid-task rate limit.
* **Brittle Existing Extensions:** Current IDE quota monitors frequently break when upstream IDEs push updates because they bundle invasive features (UI auto-clickers, DOM scrapers, cache cleaners) and rely on single-path process-flag scraping with no fallback handling.

### 1.2 The Solution
**TokenGauge** is a single-purpose, cross-IDE extension that acts as a precision instrument for AI usage limits. It auto-detects installed/authenticated AI coding tools on the user's machine and displays remaining token/credit percentages, per-model breakdowns, and live reset countdowns in a minimal status bar pill, rich hover tooltip, and compact popover card.

### 1.3 Non-Goals (Strict Scope Boundaries)
To keep TokenGauge fast, reliable, and resilient against upstream IDE updates, v1 explicitly **will not**:
* Automate IDE UI actions (no auto-accept buttons, DOM injection, or CDP hooking).
* Modify, clean, or manage local IDE caches, MCP servers, or workspace settings.
* Act as an AI chat client, model router, or proxy gateway.
* Transmit user credentials, prompts, or usage telemetry to any external TokenGauge server.

---

## 2. Target Users & User Stories

### 2.1 Primary Personas
1. **Multi-Tool Power Developer:** Uses Antigravity or VS Code as a primary editor alongside GitHub Copilot, Claude Code CLI/extension, or Codex, and needs to pace usage across rolling 5-hour and weekly caps.
2. **BYOK / Agentic Builder:** Runs Roo Code or Cline with OpenRouter/API keys alongside subscription tools and wants one unified glance at remaining credits and session burn.

### 2.2 Core User Stories
* **US-01 (Glanceable Status):** *As a developer, I want to see my remaining quota percentages in the IDE status bar without opening a panel, so I know immediately if I am close to hitting a limit.*
* **US-02 (Reset Countdown):** *As a developer, I want to see the exact countdown (`3h 28m`) and local timestamp when my quota resets, so I can plan heavy refactoring tasks around reset windows.*
* **US-03 (Per-Model Breakdown):** *As an Antigravity or Claude Code user, I want to see remaining capacity broken down by individual model or window (e.g., Gemini 3.1 Pro vs. Claude Sonnet 4.6, or 5-hour vs. 7-day cap), because models often have independent limits.*
* **US-04 (Zero-Config Auto-Detection):** *As a first-time user, I want TokenGauge to automatically detect the AI tools already signed in on my system without requiring me to manually copy-paste tokens.*
* **US-05 (Fault Isolation):** *As a user, if Antigravity or another tool updates its internal schema, I want only that specific provider card to show a clean status notice while all my other tools keep displaying accurately.*

---

## 3. Functional Requirements

### 3.1 Provider Support Matrix (v1.0)

| ID | Provider | Supported Surfaces | Primary Data Source | Fallback / Resilience Strategy |
| :--- | :--- | :--- | :--- | :--- |
| **FR-01** | **Antigravity** | Desktop IDE & `agy` CLI | Local language server HTTPS RPC (`RetrieveUserQuotaSummary` / `GetUserStatus`) using `ANTIGRAVITY_SERVER_CSRF_TOKEN` or `--csrf_token` | Cache active `127.0.0.1` port + PID in `globalState`; fall back from `RetrieveUserQuotaSummary` to `GetUserStatus`; isolate schema errors per provider |
| **FR-02** | **GitHub Copilot** | VS Code / Compatible IDEs | Native `vscode.authentication.getSession('github', ...)` + `api.github.com/copilot_internal/user` | Graceful `"Sign in to GitHub"` prompt if no silent session exists; exponential backoff on `429` |
| **FR-03** | **Claude Code** | VS Code Extension & CLI | OS Keychain (`Claude Code-credentials`) or `~/.claude/.credentials.json` + `api.anthropic.com/api/oauth/usage` | Parse local `~/.claude/projects/**/*.jsonl` logs to compute active 5h rolling window countdown and local token burn when offline or rate-limited |
| **FR-04** | **OpenAI Codex** | VS Code Extension & `codex` CLI | `~/.codex/auth.json` + local session rate-limit snapshots (`x-ratelimit-*` / `/status` usage state) | Fall back to `~/.codex/sessions/` log parsing or `OPENAI_API_KEY` tier/session burn mode |
| **FR-05** | **Roo Code / Cline** | VS Code / OpenVSX Extensions | OpenRouter `/api/v1/auth/key` (when configured) + `globalStorage` task metadata (`rooveterinaryinc.roo-cline` / `saoudrizwan.claude-dev`) | Display local daily/session token & cost totals if no OpenRouter key is configured |

### 3.2 Core Engine & Polling Requirements
* **FR-06 (Auto-Discovery):** On extension activation (`onStartupFinished`), scan for installed extensions, active local processes, and standard credential paths (`~/.claude`, `~/.codex`, VS Code GitHub auth) to enable only relevant adapters.
* **FR-07 (Isolated Execution):** Execute all provider fetches concurrently via `Promise.allSettled()` with a hard `5,000ms` timeout per provider.
* **FR-08 (Focus-Aware Polling):**
  * Local IPC adapters (Antigravity) poll every `60s` (configurable, minimum `15s`) while `vscode.window.state.focused === true`.
  * Remote API adapters (Copilot, Claude OAuth, OpenRouter) enforce a minimum `180s` cache TTL and apply exponential backoff (`3m → 6m → 15m`) on HTTP `429` or `5xx` responses.
  * Background polling pauses when the IDE window loses focus and triggers an immediate refresh when focus returns (if cache TTL has expired).
* **FR-09 (Live Countdown Interpolation):** Reset countdown timers in the UI must tick smoothly every `1s` (or `1m` in status bar) using stored `resetsAt` epoch timestamps without triggering network requests.

### 3.3 User Interface Requirements
* **FR-10 (Status Bar Pill):**
  * Positioned on the right side of the status bar (`StatusBarAlignment.Right`).
  * Default format: `$(dashboard) AG 84% · Copilot 92% · Claude 61%` (showing active providers).
  * Optional compact mode (`tokengauge.compactStatusBar`): displays only the most constrained provider (`$(dashboard) Claude 61% · 3h 28m`).
  * Dynamic warning states:
    * `21% – 100%`: Standard status bar foreground.
    * `6% – 20%`: `statusBarItem.warningBackground`.
    * `0% – 5%`: `statusBarItem.errorBackground`.
* **FR-11 (Hover Tooltip):**
  * Hovering over the status bar item renders a formatted `vscode.MarkdownString` showing each active provider, plan tier badge, per-model/window percentages, text progress bars, and reset countdowns.
* **FR-12 (Popover Webview Card):**
  * Clicking the status bar item (or running `TokenGauge: Show Quota Breakdown` / `Ctrl+Shift+G`) opens a lightweight, theme-native Webview card (`--vscode-*` CSS variables).
  * Displays provider cards with thin `5px` horizontal progress bars, exact `(used / limit)` counts when exposed by the provider, and live reset timers.
  * Includes a manual **Refresh Now** button and a collapsed footer listing unconfigured/inactive providers with one-line setup guidance.
* **FR-13 (Extension Settings):**
  * `tokengauge.enabledProviders` (`string[]`): Toggle specific providers on/off.
  * `tokengauge.pollIntervalSeconds` (`number`, default `60`): Local polling cadence.
  * `tokengauge.compactStatusBar` (`boolean`, default `false`): Show single lowest provider in status bar.
  * `tokengauge.warningThreshold` (`number`, default `20`): Percentage threshold for amber warning state.
  * `tokengauge.criticalThreshold` (`number`, default `5`): Percentage threshold for red critical state.
  * Command `TokenGauge: Set OpenRouter API Key` storing optional key securely in `vscode.SecretStorage`.

---

## 4. Non-Functional Requirements

| Category | Requirement | Target Metric |
| :--- | :--- | :--- |
| **Performance** | Extension activation overhead | `< 30ms` on startup (async initialization after `onStartupFinished`) |
| **Memory** | Steady-state extension host footprint | `< 25 MB` RAM |
| **Bundle Size** | Packaged `.vsix` archive size | `< 250 KB` (single `esbuild` bundle, zero heavy runtime dependencies) |
| **Security & Privacy** | Credential handling | Strictly read-only access to existing local auth files/keychain; tokens never logged to Output Channel or persisted to disk by TokenGauge |
| **Webview Security** | Content Security Policy (CSP) | Strict `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-<random>'` with zero external network calls from the Webview |
| **Compatibility** | Cross-IDE support | Runs identically on VS Code `>=1.85.0`, Antigravity, Cursor, Windsurf, and VSCodium without proprietary API dependencies |

---

## 5. Edge Cases & Error Handling Matrix

| Scenario | Expected System Behavior |
| :--- | :--- |
| **Antigravity app is closed while VS Code is open** | Antigravity adapter returns `status: 'unconfigured'` (hidden from status bar pill, listed quietly under collapsed "Inactive Tools" in popover). |
| **Antigravity updates and changes RPC field names** | Defensive parser extracts any recognized fields; if zero buckets parse, card displays `"Antigravity schema changed — check for TokenGauge update"` without affecting Copilot/Claude/Codex. |
| **Anthropic OAuth endpoint returns HTTP 429** | Adapter serves last cached snapshot marked `stale` (`"Cached · 4m ago"`), falls back to local `~/.claude` JSONL 5h window timer, and backs off polling for 5 minutes. |
| **Multiple IDE windows open simultaneously** | Each window polls independently only while focused (`vscode.window.state.focused`), preventing duplicate bursts from background windows. |
| **Quota hits 0% and reset timestamp passes** | Countdown displays `"Resetting..."` and triggers a single automatic refresh `5s` after `resetsAt` to pick up the replenished quota. |

---

## 6. Success Metrics (v1.0 Launch)
* **Reliability:** Zero unhandled promise rejections or extension host crashes across IDE updates.
* **Adoption:** Seamless dual-registry availability on both Visual Studio Marketplace and Open VSX Registry (`ovsx`).
* **UX Speed:** Users can check exact remaining model percentages and reset timers in **0 clicks** (status bar + hover) or **1 click** (popover card).