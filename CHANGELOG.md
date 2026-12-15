# Changelog

## 0.1.0 - 2026-12-15

### Added

- Initial release of TokenGauge.
- Status bar quota pill with default and compact modes, warning/critical colors, and a Markdown hover tooltip.
- Popover webview card with live 1-second countdowns, thin progress bars, per-card stale/error banners, and a collapsed inactive-tools footer.
- Focus-aware polling with per-provider cache TTLs, exponential backoff, and reset-boundary auto-refresh.
- Provider adapters for Antigravity, GitHub Copilot, Claude Code, OpenAI Codex, and Roo Code / Cline (OpenRouter + local task usage).
- Secure OpenRouter API key command backed by VS Code `SecretStorage`.
- Redacted diagnostic logging and strict nonce-based webview Content Security Policy.
- Commands: Show Quota Breakdown, Refresh Now, Set OpenRouter API Key.
- Settings: enabled providers, polling interval, compact status bar, warning threshold, and critical threshold.
- Unit tests for parser helpers and all five adapter parsers using Node's built-in test runner.
