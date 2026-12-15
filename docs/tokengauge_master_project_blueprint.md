# TokenGauge — Master Project Blueprint & Architecture Docs (v1.0)

## 1. Product Vision & Scope
**TokenGauge** is a single-purpose, cross-IDE extension (VS Code, Antigravity, Cursor, Windsurf, Trae, VSCodium) that displays remaining token/credit limits, per-model quotas, and exact reset countdowns across all major AI coding tools in one lightweight, native-feeling interface.

### Core Principles
* **One Job Only:** Read and display remaining quota, model breakdown, and reset time. Zero UI auto-clickers, zero cache tinkering, zero workspace bloat.
* **Resilient by Design:** Isolated per-provider adapters with multi-path discovery and graceful degradation. If one AI tool updates its internal API or process flags, only that adapter degrades cleanly (`"Schema changed"` / `"Re-auth needed"`) while every other tool keeps working.
* **Zero-Config Auto-Detection:** On startup, TokenGauge silently checks which AI tools exist or are signed in on the machine and renders only active providers.
* **Privacy & Local-First:** Zero telemetry, zero external backend servers. All tokens/credentials stay on the user's machine and talk only to localhost or official provider quota endpoints.

---

## 2. Tech Stack & Tooling

| Layer | Choice | Why |
| :--- | :--- | :--- |
| **Language** | TypeScript (strict mode) | Native VS Code API types, safe schema normalization |
| **Bundler** | `esbuild` | Sub-second builds, single-file `dist/extension.js` bundle (< 150 KB) |
| **Extension API** | `@types/vscode ^1.85.0` | Universal compatibility across VS Code, Antigravity, Cursor, Windsurf |
| **UI Surface 1** | `vscode.StatusBarItem` + `MarkdownString` | Always visible at a glance; zero-click hover breakdown |
| **UI Surface 2** | `vscode.WebviewPanel` / `WebviewView` | Crisp minimal card using `--vscode-*` theme tokens + strict CSP nonce |
| **Networking** | Node built-in `https` / `fetch` + self-signed localhost TLS support | Required for Antigravity's local `127.0.0.1` HTTPS language server |
| **Packaging** | `@vscode/vsce` + `ovsx` | Dual publishing to VS Code Marketplace and OpenVSX |

---

## 3. v1 Supported Providers & Exact Data Collection Blueprint

Every provider in v1 implements a strict **Primary → Fallback** discovery pipeline so updates rarely break quota visibility.

### 3.1 Antigravity (IDE App & `agy` CLI)
* **Why older extensions broke:** They relied solely on hardcoded regexes against `ps aux` / PowerShell `argv` for `--csrf_token`, which broke when newer Antigravity builds moved the token into environment variables (`ANTIGRAVITY_SERVER_CSRF_TOKEN`) or changed RPC method names.
* **Resilient Discovery Pipeline:**
  1. **Process & Socket Discovery:** Locate active `language_server` processes scoped to Antigravity (`antigravity-ide` / `Antigravity.app` / `agy`), resolve listening local ports on `127.0.0.1`, and check both `ANTIGRAVITY_SERVER_CSRF_TOKEN` (env) and `--csrf_token` (argv).
  2. **Primary RPC Endpoint:** `POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary` with `X-Codeium-Csrf-Token` header (accepting self-signed localhost TLS).
  3. **Fallback RPC Endpoint:** `POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/GetUserStatus` to extract model buckets, remaining fractions, Prompt/Flow credits, and reset timestamps.
  4. **Port Caching:** Cache the last working port + PID in `context.globalState` so subsequent polls take `< 10ms` without re-scanning OS processes.

### 3.2 GitHub Copilot (VS Code Extension & Copilot Chat)
* **Auth Method (Zero Manual Setup):** Uses VS Code's native auth API:
  ```ts
  await vscode.authentication.getSession('github', ['read:user'], { silent: true });
  ```
* **Primary Quota Endpoint:**
  `GET https://api.github.com/copilot_internal/user`
  * Headers: `Authorization: Bearer <token>`, `Editor-Plugin-Version: copilot-chat/*`, `Copilot-Integration-Id: vscode-chat`
* **Data Extracted:**
  * Premium requests `entitlement`, `remaining`, `percent_remaining`, and `quota_reset_date`.
  * Chat & completion quota status (`unlimited` vs metered) plus pace indicator (ahead/behind monthly daily budget).

### 3.3 Claude Code (VS Code Extension & CLI)
* **Credential Discovery Chain (Read-Only):**
  1. **macOS:** OS Keychain (`security find-generic-password -s "Claude Code-credentials" -w`)
  2. **Windows / Linux:** `~/.claude/.credentials.json` (`claudeAiOauth.accessToken`)
  3. **Env Override:** `process.env.CLAUDE_CODE_OAUTH_TOKEN`
* **Primary Quota Endpoint:**
  `GET https://api.anthropic.com/api/oauth/usage`
  * Critical Header: `User-Agent: claude-code/<version>` (required to avoid aggressive 429 rate-limit buckets).
  * Response fields: `five_hour` (rolling session % + `resets_at`), `seven_day` (weekly cap % + `resets_at`), and per-model weekly buckets (`seven_day_sonnet`, `seven_day_opus`).
* **Fallback Mode (Local JSONL Telemetry):**
  * If offline or rate-limited (`429`), parse recent timestamps and token counts from `~/.claude/projects/**/*.jsonl` to compute active 5-hour rolling window countdowns and local token burn.

### 3.4 OpenAI Codex (VS Code Extension & `codex` CLI)
* **Credential & State Discovery:**
  1. Read `~/.codex/auth.json` for active ChatGPT/Codex session tokens (for Plus/Pro/Team subscription plans).
  2. Inspect local `~/.codex/sessions/` logs for captured rate-limit snapshot headers (`x-ratelimit-remaining-*`, `x-ratelimit-reset-*`) and Codex `/status` quota state.
* **Data Extracted:**
  * **5-Hour Rolling Window:** Remaining % and exact reset time.
  * **7-Day Weekly Cap:** Remaining % and weekly reset timestamp.
  * **API Key Mode Fallback:** If user uses `OPENAI_API_KEY` instead of ChatGPT subscription, display active session token burn and current tier status.

### 3.5 Roo Code / Cline / OpenRouter (BYOK & Agent Extensions)
* **Why include this in v1:** Many developers run Roo Code or Cline alongside Copilot/Antigravity using OpenRouter or direct API keys.
* **Discovery & Data Sources:**
  1. **OpenRouter Credit Check (if OpenRouter key configured):** `GET https://openrouter.ai/api/v1/auth/key` → returns exact `limit`, `limit_remaining`, `usage_daily`, and `usage_weekly`.
  2. **Local Task Storage:** Read VS Code `globalStorage/rooveterinaryinc.roo-cline/tasks/` (and `saoudrizwan.claude-dev`) metadata files to show active session/daily token consumption and cost without making extra API calls.

### 3.6 Cursor / Windsurf (Bonus Native Host Detection)
* When TokenGauge is installed inside **Cursor** or **Windsurf**, automatically detect the host IDE (`vscode.env.appName`) and read local state DB (`state.vscdb` SQLite / local auth storage) for fast-request / flow credit balances where exposed locally.

---

## 4. System Architecture & Data Flow

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                         TokenGauge Extension Host                       │
│                                                                         │
│  ┌────────────────┐     ┌────────────────────────────────────────────┐  │
│  │ Focus-Aware    │────▶│              Adapter Registry              │  │
│  │ Poller Engine  │     │  • Runs adapters in Promise.allSettled()   │  │
│  │ (60s-180s TTL) │     │  • Per-provider 429 exponential backoff    │  │
│  └────────────────┘     └──────┬──────┬──────────┬──────────┬────────┘  │
│                                │      │          │          │           │
│                         ┌──────▼─┐ ┌──▼─────┐ ┌──▼─────┐ ┌──▼─────┐     │
│                         │Antigrav│ │Copilot │ │Claude  │ │Codex / │     │
│                         │Adapter │ │Adapter │ │Adapter │ │Roo     │     │
│                         └───┬────┘ └───┬────┘ └───┬────┘ └───┬────┘     │
│                             └──────────┴──────────┴──────────┘          │
│                                            │                            │
│                                            ▼                            │
│                             ┌─────────────────────────────┐             │
│                             │  Normalized QuotaSnapshot[] │             │
│                             └──────────────┬──────────────┘             │
│                                            │                            │
│                         ┌──────────────────┴──────────────────┐         │
│                         ▼                                     ▼         │
│           ┌──────────────────────────┐         ┌──────────────────────┐ │
│           │   Status Bar Pill +      │         │   Minimal Popover    │ │
│           │   Rich Markdown Hover    │         │   Webview Card       │ │
│           └──────────────────────────┘         └──────────────────────┘ │
└─────────────────────────────────────────────────────────────────────────┘
```

### Anti-Breakage Safeguards
1. **`Promise.allSettled()` Isolation:** Every adapter runs inside a strict `5000ms` `AbortController` timeout. One failing adapter never blocks or crashes the status bar.
2. **Per-Provider Cache & Backoff:**
   * Antigravity polls every `60s` (local IPC, zero network cost).
   * Remote endpoints (Copilot, Claude OAuth, OpenRouter) cache responses for `180s` and apply exponential backoff (`3m → 6m → 15m`) on HTTP `429`.
   * Window-focus gating: Background polling pauses automatically when `vscode.window.state.focused === false` and refreshes immediately when the user returns to the editor.
3. **Version-Resilient Field Extractors:** JSON parsers use defensive multi-key lookup helpers (`pickNumber(obj, ['remainingFraction', 'remaining_fraction', 'percentRemaining'])`) so minor field renames upstream don't break rendering.

---

## 5. Unified Data Schema (`src/core/types.ts`)

```ts
export type ProviderId =
  | 'antigravity'
  | 'copilot'
  | 'claude-code'
  | 'codex'
  | 'roo-code';

export type ProviderStatus = 'ok' | 'unconfigured' | 'stale' | 'error';

export interface QuotaBucket {
  id: string;                 // e.g. "gemini-3.1-pro", "five_hour", "premium_requests"
  label: string;              // Display name: "Gemini 3.1 Pro", "5h Session", "Premium Requests"
  group?: string;             // Optional grouping: "Models" | "Credits" | "Windows"
  remainingPercent: number;   // Clamped 0–100
  used?: number;              // e.g. 120
  limit?: number;             // e.g. 300
  unit?: 'credits' | 'tokens' | 'requests' | 'usd';
  resetsAt?: number;          // Epoch ms
}

export interface ProviderSnapshot {
  id: ProviderId;
  name: string;               // Full name: "Claude Code"
  shortName: string;          // Status bar pill label: "AG", "Copilot", "Claude", "Codex", "Roo"
  status: ProviderStatus;
  primaryPercent?: number;    // Most constrained or headline % shown in Status Bar
  primaryResetAt?: number;    // Earliest reset timestamp (epoch ms)
  planLabel?: string;         // e.g. "AI Ultra", "Pro+", "Max"
  buckets: QuotaBucket[];
  errorMessage?: string;      // Actionable message if status !== 'ok'
  fetchedAt: number;          // Epoch ms
}
```

---

## 6. UI & UX Specification

### Surface 1: Status Bar Pill (Always-On)
* **Default Format:** `$(gauge) AG 84% · Copilot 92% · Claude 61% · Codex 78%`
* **Compact Mode Setting (`tokengauge.compactStatusBar`):** Shows only the lowest remaining tool (`$(gauge) Claude 61% (3h 28m)`) for ultra-minimal setups.
* **Threshold Coloring:**
  * `> 20%`: Default subtle status bar text
  * `6% – 20%`: `statusBarItem.warningBackground` (amber)
  * `≤ 5%`: `statusBarItem.errorBackground` (red)

### Surface 2: Native Hover Tooltip (Zero-Click Inspection)
Hovering over the status bar pill renders a clean Markdown table with:
* Provider name + plan badge (`Antigravity · AI Ultra`)
* Per-model/window remaining `%`, unicode progress bar (`▓▓▓▓▓▓▓░░░`), and reset countdown (`3h 28m`)
* `Last updated 14s ago · Click for full gauge`

### Surface 3: Minimal Popover Webview (On Click)
Clicking the status bar pill (or pressing `Ctrl+Shift+G` / `Cmd+Shift+G`) opens a sleek, distraction-free card styled strictly with `--vscode-editor-background`, `--vscode-panel-border`, and `--vscode-progressBar-background`:
* **Header:** `TokenGauge` + `Refresh All` icon button + `Settings` gear icon.
* **Provider Cards (Stacked cleanly):**
  * Provider title, plan tag, and live countdown timer (`Resets in 3h 28m · 03:37 PM`).
  * Thin `5px` horizontal gauge bars per model/window with right-aligned `remaining%` and `(used / limit)` when available.
* **Collapsed Unconfigured Footer:** Tools not detected on the machine sit quietly in a single collapsed `"2 inactive tools (Codex, Roo Code)"` row with quick setup hints—never cluttering the main view.

---

## 7. Complete Repository File Tree

```text
tokengauge/
├── package.json                  # Commands, settings, keybindings, activationEvents
├── tsconfig.json                 # Strict ES2022 + Node16 module config
├── esbuild.mjs                   # Fast production & watch bundler
├── README.md                     # Marketplace docs, privacy guarantee, screenshots
├── media/
│   └── icon.png                  # Clean monochrome/mint gauge icon (128x128)
└── src/
    ├── extension.ts              # Entry point: lifecycle, focus listener, commands
    ├── core/
    │   ├── types.ts              # ProviderSnapshot, QuotaBucket, Adapter interface
    │   ├── registry.ts           # Auto-discovery + Promise.allSettled orchestration
    │   ├── poller.ts             # Focus-aware scheduler + per-provider TTL/backoff
    │   └── parser.ts             # Safe JSON extractors, clamping, countdown formatters
    ├── adapters/
    │   ├── base.ts               # BaseAdapter with timeout + HTTP helper
    │   ├── antigravity.ts        # Local process/port probe + RPC quota fetcher
    │   ├── copilot.ts            # VS Code GitHub auth + /copilot_internal/user
    │   ├── claudeCode.ts         # Keychain/.credentials.json OAuth + JSONL fallback
    │   ├── codex.ts              # ~/.codex/auth.json + session rate-limit parser
    │   └── rooCode.ts            # OpenRouter key check + Roo/Cline task log reader
    └── ui/
        ├── statusBar.ts          # StatusBarItem + Markdown hover generator
        └── popoverPanel.ts       # Webview panel + live countdown ticker
```

---

## 8. Phased Implementation Roadmap

### Phase 1: Core Engine & UI Shell (Days 1–2)
* Initialize `tokengauge` repo with `esbuild`, `types.ts`, `poller.ts`, and `registry.ts`.
* Build `statusBar.ts` (pill + Markdown hover) and `popoverPanel.ts` (webview with live 1-second countdown interpolation on the client side so timers tick smoothly without polling APIs).

### Phase 2: Primary Adapters — Antigravity & GitHub Copilot (Days 3–4)
* Implement `antigravity.ts` with multi-strategy discovery (env CSRF + argv CSRF + port caching + `RetrieveUserQuotaSummary` / `GetUserStatus` fallback).
* Implement `copilot.ts` using `vscode.authentication.getSession('github', ...)` + `/copilot_internal/user`.
* Test `.vsix` live inside both Antigravity IDE and VS Code.

### Phase 3: CLI & Agent Adapters — Claude Code, Codex & Roo Code (Days 5–6)
* Implement `claudeCode.ts` (cross-platform credential reader + `/api/oauth/usage` with proper `User-Agent` + `~/.claude/projects` JSONL fallback).
* Implement `codex.ts` (`~/.codex/auth.json` + 5h/7d window parser).
* Implement `rooCode.ts` (OpenRouter `/api/v1/auth/key` + local `globalStorage` task token counter).

### Phase 4: Hardening, Settings & Marketplace Release (Day 7)
* Add user settings (`enabledProviders`, `compactStatusBar`, `warningThreshold`, `pollIntervalSeconds`, optional `openRouterApiKey` stored in `context.secrets`).
* Add an Output Channel (`TokenGauge`) for clean, opt-in diagnostic logs (with all tokens/CSRF strings masked).
* Package `.vsix` and publish to **OpenVSX** (for Antigravity/Cursor/Windsurf) and **VS Code Marketplace**.