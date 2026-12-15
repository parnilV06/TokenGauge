# TokenGauge

TokenGauge is a single-purpose, cross-IDE extension for VS Code, Antigravity, Cursor, Windsurf, and VSCodium. It displays remaining AI token and credit quotas, per-model limits, and exact reset countdowns in one read-only status bar item, hover tooltip, and popover card.

## Supported tools (v1.0 scope)

| Tool | What TokenGauge shows |
| :--- | :--- |
| **Antigravity** | Per-model remaining percentages (Gemini, Claude, GPT), Prompt/Flow credits, and reset countdowns from the local language server. |
| **GitHub Copilot** | Monthly premium request remaining percentage, used/limit counts, chat and completion quotas, and the monthly reset date. |
| **Claude Code** | 5-hour session remaining percentage, weekly cap, per-model weekly buckets, and reset countdowns. Falls back to local `~/.claude` session logs when offline or rate-limited. |
| **OpenAI Codex** | 5-hour rolling window and 7-day weekly window remaining percentages with reset countdowns. Falls back to local session rate-limit snapshots and token usage. |
| **Roo Code / Cline** | OpenRouter credit percentage, USD balance, and daily/weekly spend when an OpenRouter key is set. Without a key, shows today's local token and cost totals from Roo/Cline task storage. |

TokenGauge supports only these five providers in v1.0. It does not automate IDE interfaces, modify caches or history files, route API traffic, or collect usage history.

## Features

- **Status bar pill** on the right side of the status bar. Click it to open the popover. Default mode shows active providers, for example `AG 84% · Copilot 92% · Claude 61%`. Compact mode shows only the lowest provider and its reset countdown.
- **Threshold colors**: amber warning background at or below the warning threshold (default 20%), red error background at or below the critical threshold (default 5%).
- **Hover tooltip** with plan labels, 10-block progress bars, remaining percentages, reset countdowns, and freshness.
- **Popover card** with stacked provider cards, 5px progress bars, `(used / limit)` counts, live 1-second reset countdowns, per-card error/stale banners, and a collapsed inactive-tools footer.
- **Zero-config detection** of installed and signed-in tools. Unconfigured tools stay hidden from the status bar.
- **Fault isolation**: each adapter runs separately with a 5-second limit. A broken provider shows a card message while the others keep working.

## Privacy and local-first guarantee

- **Read-only**: TokenGauge only reads existing local credentials, processes, and session files. It never writes to `~/.claude`, `~/.codex`, Antigravity files, or other extensions' storage.
- **No TokenGauge servers or telemetry**: there is no backend, analytics, or crash reporting. Network requests go only to `127.0.0.1` (Antigravity local language server) and official provider quota endpoints: `api.github.com`, `api.anthropic.com`, `chatgpt.com`, and `openrouter.ai`.
- **Secure key storage**: the optional OpenRouter API key is stored only in the OS-backed VS Code `SecretStorage`, never in `settings.json`.
- **TLS verification** stays enabled for external endpoints. Self-signed certificates are accepted only for Antigravity's local `127.0.0.1` language server.
- **Log redaction**: diagnostic output strips bearer tokens, CSRF tokens, and API keys.
- **Strict webview isolation**: every popover uses a fresh nonce CSP (`default-src 'none'`), no external assets, and renders provider data with `textContent` instead of raw HTML.
- **Focus-aware polling**: background polls run only while the IDE window is focused. Remote APIs use a 180-second cache and exponential backoff on errors or HTTP 429.

## Commands

| Command | Title | Default keybinding |
| :--- | :--- | :--- |
| `tokengauge.openPopover` | TokenGauge: Show Quota Breakdown | `Ctrl+Shift+G` (`Cmd+Shift+G` on macOS) |
| `tokengauge.refresh` | TokenGauge: Refresh Now | — |
| `tokengauge.setOpenRouterKey` | TokenGauge: Set OpenRouter API Key | — |

## Configuration

| Setting | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `tokengauge.enabledProviders` | `string[]` | All 5 providers | Enable or disable specific providers. |
| `tokengauge.pollIntervalSeconds` | `number` (min `15`) | `60` | Local polling interval in seconds. |
| `tokengauge.compactStatusBar` | `boolean` | `false` | Show only the lowest provider and countdown in the status bar. |
| `tokengauge.warningThreshold` | `number` | `20` | Percentage trigger for the amber warning color. |
| `tokengauge.criticalThreshold` | `number` | `5` | Percentage trigger for the red error color. |

## Install

From a local package:

```sh
code --install-extension tokengauge-0.1.0.vsix
antigravity --install-extension tokengauge-0.1.0.vsix
```

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
npm run build:prod
```

## License

MIT
