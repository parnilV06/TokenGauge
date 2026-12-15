# Product Specifications: TokenGauge (v1.0)

| Document | Specification Contract (`SPECS.md`) |
| :--- | :--- |
| **Product** | TokenGauge |
| **Version** | 1.0.0 |
| **Purpose** | Strict boundary definition of what TokenGauge **IS**, what it **IS NOT**, and exact v1.0 feature specifications. Nothing below, nothing above. |

---

## 1. Core Definition: What TokenGauge IS vs. IS NOT

### 1.1 What TokenGauge IS
* **A Read-Only Quota & Reset Gauge:** Displays remaining token/credit percentages, per-model breakdowns, and exact window reset countdowns across installed AI coding tools.
* **Cross-IDE Native Extension:** Built on standard VS Code Extension APIs (`^1.85.0`) to run identically in VS Code, Antigravity, Cursor, Windsurf, and VSCodium.
* **Zero-Config Auto-Detector:** Automatically detects active/authenticated AI tools on the local machine and hides unconfigured tools from the primary view.
* **Fault-Isolated:** Every AI tool runs inside an independent adapter. If one tool breaks or changes its schema, only that tool shows a status warning while all others continue functioning normally.
* **100% Local-First:** Reads existing local credentials/processes and queries only localhost or official provider quota endpoints. Zero TokenGauge servers, zero accounts, zero telemetry.

### 1.2 What TokenGauge IS NOT (Out of Scope — Strictly Forbidden in v1)
* **NOT an IDE Automation Tool:** No auto-accept buttons, no DOM/CSS injection, no CDP hooks, no simulated clicks.
* **NOT a System/Cache Cleaner:** Does not delete, modify, or manage IDE cache folders, conversation histories, MCP configs, or workspace files.
* **NOT an AI Client or Proxy:** Does not send prompts, route API requests, manage model switching, or wrap CLIs.
* **NOT an Analytics / Historical Charting Suite:** No 30-day usage graphs, sparklines, CSV exports, or billing dashboards. Only **current remaining capacity** and **next reset time**.
* **NOT a Credential Manager:** Does not create accounts, refresh OAuth login flows in browsers, or write to other extensions' auth files.

---

## 2. Exact v1.0 Feature Specifications

### Feature 1: Supported AI Tools (v1 Scope)
TokenGauge v1.0 supports **exactly these 5 provider integrations**:

| # | Provider | Supported Surfaces | Required Data Points |
| :--- | :--- | :--- | :--- |
| **1** | **Antigravity** | Desktop App & `agy` CLI | Per-model remaining % (Gemini, Claude, GPT), Prompt/Flow credit %, and exact reset countdown per model |
| **2** | **GitHub Copilot** | VS Code / Compatible IDEs | Monthly premium requests remaining %, used/limit count, and monthly reset date |
| **3** | **Claude Code** | VS Code Extension & CLI | 5-hour rolling session remaining %, 7-day weekly remaining %, per-model weekly caps (if applicable), and exact reset countdowns |
| **4** | **OpenAI Codex** | VS Code Extension & `codex` CLI | 5-hour rolling window remaining %, 7-day weekly window remaining %, and exact reset countdowns |
| **5** | **Roo Code / Cline** | VS Code / OpenVSX Extensions | OpenRouter remaining credit % / USD balance (if configured) + local 24h session token/cost summary |

*Any AI tool not listed above is out of scope for v1.0.*

---

### Feature 2: Status Bar Indicator
* **Location:** Bottom-right IDE status bar (`StatusBarAlignment.Right`).
* **Default Display:** `$(dashboard) AG 84% · Copilot 92% · Claude 61%` (only active/detected tools shown).
* **Compact Display Mode (`tokengauge.compactStatusBar: true`):** Shows only the single tool with the lowest remaining percentage: `$(dashboard) Claude 61% · 3h 28m`.
* **Empty State (Zero Tools Detected):** `$(dashboard) TokenGauge`
* **Alert Color States:**
  * `> 20%` remaining: Default theme foreground (no background highlight).
  * `6% – 20%` remaining: Amber warning background (`statusBarItem.warningBackground`).
  * `0% – 5%` remaining: Red error background (`statusBarItem.errorBackground`).
* **Click Action:** Opens the TokenGauge Popover Card.

---

### Feature 3: Hover Tooltip (0-Click Inspection)
* **Trigger:** Hovering cursor over the Status Bar item.
* **Contents (Strictly limited to):**
  1. Provider name + plan badge (e.g., `Antigravity · AI Ultra`).
  2. Each model or quota window: Name, remaining `%`, 10-block visual bar (`▓▓▓▓▓▓▓░░░`), and reset countdown (`3h 28m`).
  3. Freshness timestamp (`Updated 12s ago`).

---

### Feature 4: Popover Quota Card (1-Click Breakdown)
* **Trigger:** Clicking the Status Bar item, running command `TokenGauge: Show Quota Breakdown`, or pressing `Ctrl+Shift+G` (`Cmd+Shift+G` on macOS).
* **Visual Rules:**
  * Uses only native `--vscode-*` theme tokens (automatically matches Dark, Light, and High Contrast themes).
  * No circular gauges, no charts, no multi-tab navigation.
* **Layout Structure:**
  1. **Top Bar:** Title (`TokenGauge`), `Refresh` button, `Settings` button.
  2. **Active Provider Cards:** One card per active tool containing:
     * Tool name + Plan tag.
     * Rows for each model/window: Label, thin `5px` horizontal progress bar, exact `remaining%`, optional `(used / limit)`, and live ticking reset countdown (`3h 28m 14s · 03:37 PM`).
  3. **Error / Stale Banner (Per-Card Only):** If a tool fails or rate-limits, its card displays a single-line reason (e.g., `"Antigravity not running"`, `"Rate limited — showing cached data"`, or `"Schema changed"`) without affecting other cards.
  4. **Inactive Tools Footer:** Collapsed single-line summary listing undetected tools (e.g., `Inactive: Codex, Roo Code`) with one-line detection hints when expanded.

---

### Feature 5: Polling & Refresh Behavior
* **Focus-Gated Execution:** Background polling runs **only** while the IDE window is focused (`vscode.window.state.focused === true`). Zero background requests when minimized or unfocused.
* **Polling Cadence:**
  * Local IPC (Antigravity): Every `60 seconds` (configurable, minimum `15 seconds`).
  * Remote APIs (Copilot, Claude, Codex, OpenRouter): Minimum `180 seconds` cache TTL, with automatic exponential backoff (`3m → 6m → 15m`) on HTTP `429`.
* **Reset Boundary Auto-Refresh:** When an active reset countdown reaches `0s`, TokenGauge waits `5 seconds` and executes one automatic fetch to reflect the replenished quota.
* **Manual Refresh:** Clicking `Refresh` in the popover or running `TokenGauge: Refresh Now` bypasses cache TTL and fetches immediately.

---

### Feature 6: Commands & Configuration Settings
TokenGauge exposes **exactly 3 commands** and **5 settings**:

#### Commands
1. `tokengauge.openPopover` — `TokenGauge: Show Quota Breakdown`
2. `tokengauge.refresh` — `TokenGauge: Refresh Now`
3. `tokengauge.setOpenRouterKey` — `TokenGauge: Set OpenRouter API Key` (stored in OS-backed `SecretStorage`)

#### Settings
1. `tokengauge.enabledProviders` (`string[]`, default: all 5 v1 providers) — Enable/disable specific providers.
2. `tokengauge.pollIntervalSeconds` (`number`, default: `60`, min: `15`) — Local polling interval.
3. `tokengauge.compactStatusBar` (`boolean`, default: `false`) — Show only the lowest-quota tool in the status bar.
4. `tokengauge.warningThreshold` (`number`, default: `20`) — Percentage trigger for amber warning color.
5. `tokengauge.criticalThreshold` (`number`, default: `5`) — Percentage trigger for red error color.

---

## 3. Definition of Done (v1.0 Release Gate)

TokenGauge v1.0 is complete and ready to ship **if and only if**:
1. All 5 v1 providers accurately parse remaining percentages and reset timestamps when active on the machine.
2. Uninstalled/unauthenticated providers silently stay hidden from the status bar without throwing errors.
3. Simulating a broken/changed JSON response or `5s` timeout on any single provider degrades only that provider's card while all other providers continue updating normally.
4. Packaged `.vsix` installs and runs cleanly in both **VS Code** and **Antigravity IDE** with `< 250 KB` bundle size and zero external runtime dependencies.