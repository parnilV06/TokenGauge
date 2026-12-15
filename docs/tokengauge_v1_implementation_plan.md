# TokenGauge — v1.0 Implementation Plan

| Document | Execution Roadmap (`v1-implementation-plan.md`) |
| :--- | :--- |
| **Product** | TokenGauge |
| **Target Release** | v1.0.0 (VS Code Marketplace + Open VSX Registry) |
| **Architecture Reference** | `tokengauge_blueprint.md`, `PRD.md`, `TRD.md`, `SPECS.md` |

---

## Phase 1: Project Scaffold, Core Engine & Resilient Scheduler
**Goal:** Establish a zero-dependency, fast-compiling extension skeleton with isolated execution, focus-aware polling, and defensive parsing utilities before touching any provider APIs.

### Chunk 1.1: Repository & Build Pipeline Setup
* **Tasks:**
  * Initialize `tokengauge/` repository with `package.json`, `tsconfig.json` (`strict: true`), and `esbuild.mjs`.
  * Define extension manifest contributions: 3 commands (`openPopover`, `refresh`, `setOpenRouterKey`), 5 configuration settings, `Ctrl+Shift+G` / `Cmd+Shift+G` keybinding, and `onStartupFinished` activation event.
  * Add `.vscodeignore` and verify `npm run build` outputs a clean single-file `dist/extension.js`.
* **Done When:** Extension builds in `< 500ms` and loads cleanly in Extension Development Host (`F5`) with zero errors.

### Chunk 1.2: Unified Types & Defensive Parser Utilities
* **Tasks:**
  * Create `src/core/types.ts` defining `ProviderId`, `ProviderStatus`, `QuotaBucket`, `ProviderSnapshot`, `AdapterContext`, and `QuotaAdapter`.
  * Create `src/core/parser.ts` with multi-key defensive extractors (`pickNumber`, `pickString`, `clampPercent`), timestamp normalizers (ISO-8601, Unix seconds/ms, Protobuf `{ seconds, nanos }`), and countdown formatters (`3h 28m`, `14s`).
* **Done When:** Unit tests validate `parser.ts` against valid, partial, and malformed JSON payloads without throwing exceptions.

### Chunk 1.3: Adapter Registry & Focus-Aware Poller
* **Tasks:**
  * Create `src/adapters/base.ts` with a shared `fetchWithTimeout()` helper supporting `AbortSignal` (`5,000ms` hard cap) and safe JSON parsing.
  * Create `src/core/registry.ts` to auto-detect enabled providers and run `fetch()` concurrently via `Promise.allSettled()`.
  * Create `src/core/poller.ts` implementing the `15s` tick loop, `vscode.window.state.focused` gating, per-provider cache TTLs (`60s` local / `180s` remote), exponential backoff on `429`/`5xx`, and reset-boundary (`resetsAt + 5s`) auto-refresh.
* **Done When:** Mock adapters demonstrate fault isolation (a hanging or throwing adapter does not delay or crash healthy adapters) and background polling pauses when the IDE loses focus.

---

## Phase 2: Native UI Layer (Status Bar, Hover Tooltip & Popover Card)
**Goal:** Build the complete user interface using mock snapshot data so every visual state, theme token, and live timer works smoothly before wiring live providers.

### Chunk 2.1: Status Bar Pill & Rich Markdown Hover
* **Tasks:**
  * Create `src/ui/statusBar.ts` managing a right-aligned `vscode.StatusBarItem`.
  * Implement default pill formatting (`$(dashboard) AG 84% · Copilot 92% · Claude 61%`), `compactStatusBar` mode, empty state (`$(dashboard) TokenGauge`), and threshold background colors (`warningThreshold`, `criticalThreshold`).
  * Build the `MarkdownString` hover generator showing plan badges, 10-block progress bars (`▓▓▓▓▓▓▓░░░`), per-model remaining `%`, reset countdowns, and last-updated freshness.
* **Done When:** Status bar updates reactively on snapshot changes and switches cleanly between default, compact, warning, and critical states.

### Chunk 2.2: Minimal Popover Webview Card
* **Tasks:**
  * Create `src/ui/popoverPanel.ts` using `vscode.WebviewPanel` with strict cryptographic nonce CSP (`default-src 'none'`).
  * Style UI strictly with `--vscode-*` CSS variables (Dark, Light, and High Contrast compatible) featuring thin `5px` horizontal progress bars, `(used / limit)` counters, per-card stale/error banners, and a collapsed `Inactive Tools` footer.
  * Implement client-side `1,000ms` countdown interpolation via `postMessage` state updates so timers tick live without backend polling.
  * Wire `Refresh` button, `Settings` shortcut, and `src/extension.ts` lifecycle entry point.
* **Done When:** Clicking the status bar pill or pressing `Ctrl+Shift+G` opens the popover card in `< 50ms` with live ticking countdowns and safe `textContent` DOM rendering.

---

## Phase 3: Primary IDE Adapters (Antigravity & GitHub Copilot)
**Goal:** Deliver immediate real-world value on your two primary daily environments—Antigravity IDE and VS Code with GitHub Copilot.

### Chunk 3.1: Antigravity Local Language Server Adapter
* **Tasks:**
  * Create `src/adapters/antigravity.ts`.
  * Implement cross-platform process discovery (macOS/Linux `ps` + `lsof`; Windows PowerShell `Win32_Process` + `netstat`) scoped to Antigravity `language_server` processes.
  * Extract CSRF token from `ANTIGRAVITY_SERVER_CSRF_TOKEN` env var or `--csrf_token` CLI flag, and cache working `{ pid, port, csrfToken }` in `context.globalState`.
  * Implement localhost HTTPS RPC (`rejectUnauthorized: false` restricted to `127.0.0.1`) hitting `RetrieveUserQuotaSummary` first and falling back to `GetUserStatus`.
  * Map model quotas (Gemini, Claude, GPT), Prompt/Flow credits, and reset timestamps into `QuotaBucket[]`.
* **Done When:** Running inside Antigravity IDE accurately displays all model percentages and reset timers, and gracefully shows `"Schema changed"` or `"Antigravity not running"` when closed or altered.

### Chunk 3.2: GitHub Copilot Adapter
* **Tasks:**
  * Create `src/adapters/copilot.ts`.
  * Authenticate silently via `vscode.authentication.getSession('github', ['read:user'], { silent: true })`.
  * Query `GET https://api.github.com/copilot_internal/user` with required Copilot integration headers.
  * Parse `premium_interactions` (`percent_remaining`, `remaining`, `entitlement`), `quota_reset_date`, and `copilot_plan`.
* **Done When:** Signed-in Copilot users see exact monthly premium request remaining `%`, `(used / limit)`, and reset countdown with zero manual token configuration.

---

## Phase 4: CLI & Agent Adapters (Claude Code, OpenAI Codex & Roo Code)
**Goal:** Complete full v1 provider coverage across terminal CLIs and agentic VS Code extensions.

### Chunk 4.1: Claude Code Adapter (OAuth + JSONL Fallback)
* **Tasks:**
  * Create `src/adapters/claudeCode.ts`.
  * Implement read-only credential discovery: `CLAUDE_CODE_OAUTH_TOKEN` env → macOS Keychain (`Claude Code-credentials`) → `~/.claude/.credentials.json`.
  * Query `GET https://api.anthropic.com/api/oauth/usage` with `User-Agent: claude-code/1.0.0` and `anthropic-beta: oauth-2025-04-20`.
  * Parse `five_hour` session window, `seven_day` weekly cap, and per-model weekly buckets (`seven_day_sonnet`, `seven_day_opus`).
  * Implement offline/`429` fallback by scanning `~/.claude/projects/**/*.jsonl` timestamps to preserve the active 5-hour rolling reset countdown.
* **Done When:** Both active OAuth polling and simulated `429` JSONL fallback accurately display remaining percentages and 5h/7d reset timers.

### Chunk 4.2: OpenAI Codex Adapter
* **Tasks:**
  * Create `src/adapters/codex.ts`.
  * Read `~/.codex/auth.json` (or `CODEX_HOME/auth.json`) to detect active Codex CLI/extension sessions.
  * Query `GET https://chatgpt.com/backend-api/wham/usage` using the local OAuth token and fall back to parsing recent rate-limit snapshots in `~/.codex/sessions/`.
  * Map 5-hour rolling window and 7-day weekly cap percentages and reset timestamps.
* **Done When:** Active Codex CLI or VS Code extension sessions surface both 5h and 7d limits and reset countdowns.

### Chunk 4.3: Roo Code / Cline & OpenRouter Adapter
* **Tasks:**
  * Create `src/adapters/rooCode.ts`.
  * Implement `tokengauge.setOpenRouterKey` command storing the optional key in `vscode.SecretStorage` (plus `OPENROUTER_API_KEY` env check).
  * Query `GET https://openrouter.ai/api/v1/auth/key` to extract remaining credit limit (`limit_remaining / limit`) and daily/weekly spend.
  * Scan `globalStorage/rooveterinaryinc.roo-cline/tasks` and `saoudrizwan.claude-dev/tasks` for 24-hour local token and cost totals when no OpenRouter key is set.
* **Done When:** Roo Code / Cline users see OpenRouter remaining credit % (if configured) and local 24h token usage summary.

---

## Phase 5: Hardening, Diagnostics & Marketplace Release
**Goal:** Verify v1 release gates, harden security/privacy guarantees, and publish `.vsix` packages to both marketplaces.

### Chunk 5.1: Diagnostic Output Channel & Secret Redaction
* **Tasks:**
  * Wire `vscode.window.createOutputChannel('TokenGauge')` for clean opt-in troubleshooting logs.
  * Implement strict regex redaction stripping `Bearer` tokens, `sk-*` keys, and CSRF tokens from all log lines.
* **Done When:** Simulated errors log clear diagnostic context with zero sensitive tokens exposed.

### Chunk 5.2: Cross-IDE Verification & Packaging
* **Tasks:**
  * Run full Release Gate checklist from `SPECS.md`: bundle size check (`< 250 KB`), memory audit (`< 25 MB`), fault-isolation simulation, and theme verification (Dark/Light/High Contrast).
  * Install and smoke-test `.vsix` inside both **VS Code** and **Antigravity IDE**.
  * Create `README.md`, `CHANGELOG.md`, and monochrome/mint `media/icon.png` (`128x128`).
  * Publish v1.0.0 via `vsce publish` (Visual Studio Marketplace) and `ovsx publish` (Open VSX Registry).
* **Done When:** TokenGauge v1.0.0 is live and installable directly from the Extensions view in both VS Code and Antigravity.