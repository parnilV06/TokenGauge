# TokenGauge

[![GitHub Release](https://img.shields.io/github/v/release/parnilV06/TokenGauge?label=Release&color=blue)](https://github.com/parnilV06/TokenGauge/releases)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/ParnilVyawahare.tokengauge?style=flat&label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=ParnilVyawahare.tokengauge)
[![Open VSX](https://img.shields.io/open-vsx/v/ParnilVyawahare/tokengauge?label=Open%20VSX)](https://open-vsx.org/extension/ParnilVyawahare/tokengauge)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)


**See your AI coding quotas and reset times at a glance.** TokenGauge brings usage from five coding assistants into one live status bar and dashboard for VS Code and compatible editors.

## Supported providers

| Provider | Where TokenGauge reads usage |
| --- | --- |
| **Antigravity** | Calls the local daemon RPC discovered from `hub_*.json` files to show model quotas, credits, and resets. |
| **GitHub Copilot** | Uses VS Code's GitHub authentication session. Select **Connect GitHub** once to sign in and view Copilot quota. |
| **OpenAI Codex** | Reads remote usage and, when needed, local session data from `~/.codex/sessions`. |
| **Roo Code / Cline** | Shows OpenRouter usage with an API key, or reads local task logs for token and cost totals. |
| **Claude Code** | Reads local credentials and CLI session data; fetches quota usage directly from Anthropic when available. |

## Features

- **Live status bar gauge** with a compact readout such as `AG 90% · Copilot 100% · Codex 100%`.
- **Unified dashboard** with provider details, usage bars, freshness, and live reset countdowns. Open it with `Ctrl+Shift+G` (`Cmd+Shift+G` on macOS).
- **One-click GitHub connection** for Copilot through VS Code's built-in authentication.
- **Local-first and no telemetry:** no TokenGauge backend, analytics, or usage logs. Provider credentials are accessed through VS Code authentication or read-only local files; the optional OpenRouter key is stored in VS Code `SecretStorage`. Quota requests go directly to provider endpoints.
- **Read-only provider access:** TokenGauge does not modify provider credential files, session history, or caches.

## Install

- **VS Code:** [Install from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=ParnilVyawahare.tokengauge).
- **OpenVSX:** [Install from Open VSX](https://open-vsx.org/extension/ParnilVyawahare/tokengauge). OpenVSX is also used by editors such as Antigravity, Cursor, and Windsurf; find TokenGauge in each editor's extension view.
- **From a VSIX:** download the `.vsix` from a [GitHub Release](https://github.com/parnilV06/TokenGauge/releases), then run:

  ```sh
  code --install-extension tokengauge-1.0.0.vsix
  ```

  In Antigravity, Cursor, or Windsurf, use the editor's **Install from VSIX** command if available.

## Commands and shortcuts

| Command | Action | Shortcut |
| --- | --- | --- |
| `tokengauge.openPopover` | Show Quota Breakdown | `Ctrl+Shift+G` / `Cmd+Shift+G` |
| `tokengauge.refresh` | Refresh Now | — |
| `tokengauge.connectGitHub` | Connect GitHub Copilot | — |
| `tokengauge.setOpenRouterKey` | Set OpenRouter API Key | — |

## Settings

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `tokengauge.enabledProviders` | `string[]` | All providers | Enable or disable individual providers. |
| `tokengauge.pollIntervalSeconds` | `number` (minimum `15`) | `60` | Local polling interval in seconds. |
| `tokengauge.compactStatusBar` | `boolean` | `false` | Show only the provider with the lowest remaining quota. |
| `tokengauge.warningThreshold` | `number` | `20` | Remaining percentage at which the warning color appears. |
| `tokengauge.criticalThreshold` | `number` | `5` | Remaining percentage at which the critical color appears. |

## Development

```sh
npm ci
npm run typecheck
npm test
npm run build:prod
npm run package
```

## License

MIT. See [LICENSE](LICENSE).

##
Release

OpenVSX : [https://open-vsx.org/extension/ParnilVyawahare/tokengauge](https://open-vsx.org/extension/ParnilVyawahare/tokengauge)

VS Code Marketplace : [https://marketplace.visualstudio.com/items?itemName=ParnilVyawahare.tokengauge](https://marketplace.visualstudio.com/items?itemName=ParnilVyawahare.tokengauge)