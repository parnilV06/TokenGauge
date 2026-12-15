# Technical Requirements Document (TRD): TokenGauge

| Metadata | Details |
| :--- | :--- |
| **Product Name** | TokenGauge |
| **Document Version** | 1.0 (v1 Launch Architecture) |
| **Related Documents** | `PRD.md`, `tokengauge_blueprint.md` |
| **Target Runtime** | Node.js (VS Code Extension Host `>= 18.x`) |
| **Extension Engine** | `vscode ^1.85.0` (Compatible with VS Code, Antigravity, Cursor, Windsurf, VSCodium) |

---

## 1. System Architecture Overview

TokenGauge is designed as a **zero-backend, single-bundle VS Code extension** built around an isolated **Provider Adapter Pattern**. All network I/O, OS process probing, and file-system reads occur inside the Extension Host process, while the UI layer remains strictly declarative and theme-native.

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                         VS Code / Antigravity Host                        │
│                                                                           │
│  ┌─────────────────────┐      ┌────────────────────────────────────────┐  │
│  │  Extension Lifecycle│─────▶│          FocusAwarePoller              │  │
│  │  (extension.ts)     │      │  • Window focus state gating           │  │
│  └─────────────────────┘      │  • Per-provider TTL & 429 backoff      │  │
│                               └───────────────────┬────────────────────┘  │
│                                                   │                       │
│                                                   ▼                       │
│                               ┌────────────────────────────────────────┐  │
│                               │           AdapterRegistry              │  │
│                               │  • Auto-discovery & capability check   │  │
│                               │  • Promise.allSettled() + 5s timeout   │  │
│                               └───┬────────┬────────┬────────┬─────────┘  │
│                                   │        │        │        │            │
│                        ┌──────────▼┐  ┌────▼────┐ ┌─▼──────┐ ┌▼────────┐  │
│                        │Antigravity│  │ Copilot │ │ Claude │ │Codex/Roo│  │
│                        │  Adapter  │  │ Adapter │ │Adapter │ │Adapters │  │
│                        └─────┬─────┘  └────┬────┘ └─┬──────┘ └┬────────┘  │
│                              └─────────────┴────────┴─────────┘           │
│                                            │                              │
│                                            ▼                              │
│                               ┌────────────────────────┐                  │
│                               │   StateStore (Memory)  │                  │
│                               │   + SecretStorage      │                  │
│                               └──────┬──────────┬──────┘                  │
│                                      │          │                         │
│                        ┌─────────────▼─┐      ┌─▼──────────────┐          │
│                        │ StatusBarUI   │      │ PopoverWebview │          │
│                        │ (Pill+Tooltip)│      │ (HTML/CSS/JS)  │          │
│                        └───────────────┘      └────────────────┘          │
└───────────────────────────────────────────────────────────────────────────┘
```

### 1.1 Architectural Invariants
1. **Strict Fault Isolation:** Every adapter runs inside a `5,000ms` `AbortSignal.timeout(5000)` boundary via `Promise.allSettled()`. Uncaught exceptions or malformed JSON in one adapter never propagate to the extension host or affect other adapters.
2. **Read-Only Credential Posture:** TokenGauge never writes to `~/.claude`, `~/.codex`, or Antigravity state files. Optional user-supplied keys (e.g., OpenRouter) are stored exclusively in `vscode.ExtensionContext.secrets`.
3. **Zero UI Polling Overhead:** The Webview receives raw `resetsAt` epoch millisecond timestamps and interpolates countdown strings (`3h 28m 14s`) locally via a `1,000ms` `setInterval`.

---

## 2. Build System & Bundle Specifications

* **Language:** TypeScript `5.x` (`strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`).
* **Bundler:** `esbuild` targeting `node18`, format `cjs`, externalizing only `vscode`.
* **Target Bundle Footprint:** `< 150 KB` minified (`dist/extension.js`), zero third-party runtime `node_modules` dependencies (relies strictly on Node built-ins: `fs/promises`, `path`, `os`, `https`, `child_process`, `crypto`).

### `tsconfig.json` Specification
```json
{
  "compilerOptions": {
    "module": "Node16",
    "target": "ES2022",
    "lib": ["ES2022"],
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "esModuleInterop": true,
    "skipLibCheck": true
  },
  "include": ["src"]
}
```

---

## 3. Core Data Contracts (`src/core/types.ts`)

```ts
export type ProviderId =
  | 'antigravity'
  | 'copilot'
  | 'claude-code'
  | 'codex'
  | 'roo-code';

export type ProviderStatus = 'ok' | 'unconfigured' | 'stale' | 'error';

export interface QuotaBucket {
  id: string;
  label: string;
  group?: 'Models' | 'Credits' | 'Windows';
  remainingPercent: number; // Clamped integer/float [0, 100]
  used?: number;
  limit?: number;
  unit?: 'credits' | 'tokens' | 'requests' | 'usd';
  resetsAt?: number;        // Unix epoch milliseconds
}

export interface ProviderSnapshot {
  id: ProviderId;
  name: string;
  shortName: string;
  status: ProviderStatus;
  primaryPercent?: number;
  primaryResetAt?: number;
  planLabel?: string;
  buckets: QuotaBucket[];
  errorMessage?: string;
  fetchedAt: number;
}

export interface AdapterContext {
  globalState: import('vscode').Memento;
  secrets: import('vscode').SecretStorage;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

export interface QuotaAdapter {
  readonly id: ProviderId;
  readonly name: string;
  readonly shortName: string;
  readonly cacheTtlMs: number;
  detect(ctx: AdapterContext): Promise<boolean>;
  fetch(ctx: AdapterContext, signal: AbortSignal): Promise<ProviderSnapshot>;
}
```

---

## 4. Provider Adapter Technical Specifications

### 4.1 Antigravity Adapter (`src/adapters/antigravity.ts`)
* **Cache TTL:** `60,000ms` (local loopback IPC).
* **Discovery & Handshake Sequence:**
  1. **Fast-Path Cache Check:** Read `{ pid, port, csrfToken }` from `ctx.globalState.get('ag.endpoint')`. Verify PID liveness (`process.kill(pid, 0)`) and send a lightweight probe.
  2. **OS Process Enumeration (Cache Miss):**
     * **macOS / Linux:** Execute `ps -ax -o pid=,command=` (and inspect `/proc/<pid>/environ` on Linux or `ps eww` on macOS) filtering for `language_server` processes belonging to Antigravity (`antigravity` / `agy`).
     * **Windows:** Execute PowerShell `Get-CimInstance Win32_Process -Filter "Name LIKE '%language_server%'"` to read `ProcessId` and `CommandLine`.
     * Extract CSRF token from `ANTIGRAVITY_SERVER_CSRF_TOKEN` environment variable or `--csrf_token[=\s]+([a-zA-Z0-9_-]+)` argument.
  3. **Listening Port Resolution:**
     * Resolve TCP `LISTEN` ports on `127.0.0.1` owned by the target PID (`lsof -nP -a -p <pid> -iTCP -sTCP:LISTEN` on Unix; `netstat -ano -p TCP` on Windows).
  4. **Local HTTPS RPC Execution:**
     * Use `node:https` with `rejectUnauthorized: false` restricted strictly to hostname `127.0.0.1`.
     * **Primary RPC:** `POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`
       * Headers: `Content-Type: application/json`, `X-Codeium-Csrf-Token: <csrfToken>`, `Connect-Protocol-Version: 1`.
       * Body: `{}`.
     * **Fallback RPC:** `POST https://127.0.0.1:<port>/exa.language_server_pb.LanguageServerService/GetUserStatus`.
  5. **Defensive Response Mapping:**
     * Recursively inspect response payload for quota arrays (`userModelQuotas`, `modelConfigs`, `quotaInfo`, `promptCredits`, `flowCredits`).
     * Normalize `remainingFraction` (`0.0–1.0` → `0–100%`) and parse ISO-8601 or protobuf `{ seconds, nanos }` reset timestamps into epoch milliseconds.

### 4.2 GitHub Copilot Adapter (`src/adapters/copilot.ts`)
* **Cache TTL:** `180,000ms`.
* **Authentication:**
  * Call `vscode.authentication.getSession('github', ['read:user'], { silent: true })`.
  * If `undefined`, return `{ status: 'unconfigured', errorMessage: 'Sign in to GitHub in IDE' }`.
* **HTTP Request:**
  * `GET https://api.github.com/copilot_internal/user`
  * Headers:
    * `Authorization: Bearer ${session.accessToken}`
    * `Accept: application/json`
    * `Editor-Plugin-Version: copilot-chat/0.24.0`
    * `Copilot-Integration-Id: vscode-chat`
* **Response Mapping:**
  * Extract `quota_snapshots.premium_interactions` (`percent_remaining`, `entitlement`, `remaining`) and `quota_reset_date` (`resetsAt`).
  * Map `copilot_plan` (`individual`, `business`, `enterprise`, `pro_plus`) to `planLabel`.

### 4.3 Claude Code Adapter (`src/adapters/claudeCode.ts`)
* **Cache TTL:** `180,000ms` (with automatic `300,000ms` backoff on HTTP `429`).
* **Credential Discovery Chain:**
  1. `process.env.CLAUDE_CODE_OAUTH_TOKEN`
  2. **macOS:** `execFile('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'])` → parse JSON `claudeAiOauth.accessToken`.
  3. **Linux / Windows:** Read `path.join(os.homedir(), '.claude', '.credentials.json')` → extract `claudeAiOauth.accessToken`.
* **Primary HTTP Request:**
  * `GET https://api.anthropic.com/api/oauth/usage`
  * Headers:
    * `Authorization: Bearer ${token}`
    * `anthropic-beta: oauth-2025-04-20`
    * `User-Agent: claude-code/1.0.0`
* **Response Mapping:**
  * Map `five_hour.utilization` (`remainingPercent = 100 - utilization`) and `five_hour.resets_at`.
  * Map `seven_day.utilization` and model-specific weekly buckets (`seven_day_sonnet`, `seven_day_opus`) if present.
* **Offline / 429 Fallback (JSONL Log Tailer):**
  * Scan recent `.jsonl` files modified within the last 5 hours under `~/.claude/projects/`.
  * Identify earliest message timestamp in the active 5-hour sliding window (`windowStart + 5 * 3600_000`) to display accurate session reset time and local token usage even when rate-limited.

### 4.4 OpenAI Codex Adapter (`src/adapters/codex.ts`)
* **Cache TTL:** `180,000ms`.
* **Discovery & Parsing:**
  1. Check `~/.codex/auth.json` (or `CODEX_HOME/auth.json`).
  2. Inspect the most recent session event files in `~/.codex/sessions/` for `token_count` / `rate_limits` records (`primary` 5h window and `secondary` 7d window `used_percent` and `resets_at`).
  3. If ChatGPT OAuth session token is present in `auth.json`, query `GET https://chatgpt.com/backend-api/wham/usage` with `Authorization: Bearer <access_token>` to fetch live 5-hour and 7-day quota percentages.

### 4.5 Roo Code / Cline / OpenRouter Adapter (`src/adapters/rooCode.ts`)
* **Cache TTL:** `180,000ms`.
* **Discovery & Parsing:**
  1. **OpenRouter API Key:** Check `await ctx.secrets.get('tokengauge.openrouterKey')` or `process.env.OPENROUTER_API_KEY`.
     * If present, call `GET https://openrouter.ai/api/v1/auth/key` (`Authorization: Bearer <key>`).
     * Compute `remainingPercent = (limit_remaining / limit) * 100` (if `limit !== null`), or display remaining USD credit balance.
  2. **Local Task Telemetry:** Locate `globalStorage/rooveterinaryinc.roo-cline/tasks` (and `saoudrizwan.claude-dev/tasks`) relative to `ExtensionContext.globalStorageUri`. Sum `tokensIn`, `tokensOut`, and `totalCost` across tasks created in the last 24 hours.

---

## 5. Polling Scheduler & Backoff Algorithm (`src/core/poller.ts`)

```ts
interface ProviderRuntimeState {
  snapshot?: ProviderSnapshot;
  lastAttemptAt: number;
  consecutiveFailures: number;
  nextAllowedAt: number;
}
```

### Scheduling Rules
1. **Tick Loop:** Master scheduler runs a lightweight check every `15,000ms`.
2. **Focus Gate:** If `!vscode.window.state.focused`, skip network/IPC execution immediately.
3. **Eligibility Check per Adapter:**
   * Skip if `now < state.nextAllowedAt` (enforces TTL and exponential backoff).
   * Backoff formula on error/429:
     $$\text{backoffMs} = \min\left(15 \times 60\,000,\; \text{cacheTtlMs} \times 2^{\text{consecutiveFailures}}\right)$$
4. **Reset Boundary Trigger:** If any active bucket has `resetsAt <= now` and `state.lastAttemptAt < resetsAt`, bypass TTL once (`+5,000ms` grace buffer) to fetch fresh post-reset quotas.

---

## 6. Security, Privacy & Diagnostic Logging

1. **Redaction Filter:** All diagnostic logs written to `vscode.window.createOutputChannel('TokenGauge')` pass through a regex sanitizer stripping `Bearer [A-Za-z0-9._-]+`, `sk-[A-Za-z0-9_-]+`, and `csrf_token` values before output.
2. **Webview Isolation:**
   * `enableScripts: true`, `localResourceRoots: []` (zero external assets).
   * Cryptographic `16-byte` hex nonce generated via `crypto.randomBytes(16).toString('hex')` on every render.
   * CSP Header:
     ```html
     <meta http-equiv="Content-Security-Policy"
           content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
     ```
3. **XSS Prevention:** All provider labels, plan names, and error messages rendered in the Webview are passed via `webview.postMessage({ type: 'state', snapshots })` and inserted via `textContent` DOM APIs—never via raw string HTML interpolation.

---

## 7. Testing & Verification Plan

| Test Layer | Scope | Verification Method |
| :--- | :--- | :--- |
| **Unit Tests** | `src/core/parser.ts` | Fixture JSON payloads for Antigravity (`RetrieveUserQuotaSummary` & `GetUserStatus`), Copilot, Claude OAuth, Codex, and OpenRouter—including malformed/partial schemas |
| **Fault Isolation** | `src/core/registry.ts` | Simulate hanging adapter (`> 5s` timeout) and `HTTP 429` error; verify remaining adapters update Status Bar within `< 200ms` |
| **Cross-IDE Smoke Test** | Packaged `.vsix` | Install `.vsix` in VS Code (`1.85+`) and Antigravity IDE; verify Status Bar pill, Hover Markdown, Popover Webview, and Theme switching (Dark/Light/High Contrast) |
| **Memory & CPU Audit** | Extension Host | Profile 30-minute idle + active coding session; confirm `< 25 MB` heap delta and `0` background polls when window is unfocused |