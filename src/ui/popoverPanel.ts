import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { ProviderSnapshot } from '../core/types';

export interface PopoverCallbacks {
  onRefresh: () => void;
  onOpenSettings: () => void;
  onConnectGitHub: () => void;
}

function readThreshold(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.min(100, Math.max(0, raw));
}

export class TokenGaugePopover {
  private readonly callbacks: PopoverCallbacks;
  private panel: vscode.WebviewPanel | undefined;
  private panelDisposables: vscode.Disposable[] = [];
  private latestSnapshots: ProviderSnapshot[] = [];

  constructor(callbacks: PopoverCallbacks) {
    this.callbacks = callbacks;
  }

  show(snapshots: readonly ProviderSnapshot[]): void {
    this.latestSnapshots = [...snapshots];
    if (this.panel !== undefined) {
      this.panel.reveal(vscode.ViewColumn.One);
      this.postState();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'tokengauge.popover',
      'TokenGauge',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        localResourceRoots: [],
        retainContextWhenHidden: false,
      },
    );
    this.panel = panel;
    panel.webview.html = this.buildHtml();

    const messageDisposable = panel.webview.onDidReceiveMessage((message: unknown) => {
      this.handleMessage(message);
    });
    const disposeDisposable = panel.onDidDispose(() => {
      for (const disposable of [...this.panelDisposables]) {
        disposable.dispose();
      }
      this.panelDisposables = [];
      if (this.panel === panel) {
        this.panel = undefined;
      }
    });
    this.panelDisposables = [messageDisposable, disposeDisposable];
  }

  update(snapshots: readonly ProviderSnapshot[]): void {
    this.latestSnapshots = [...snapshots];
    if (this.panel !== undefined) {
      this.postState();
    }
  }

  dispose(): void {
    const panel = this.panel;
    this.panel = undefined;
    for (const disposable of [...this.panelDisposables]) {
      disposable.dispose();
    }
    this.panelDisposables = [];
    panel?.dispose();
  }

  private handleMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) {
      return;
    }
    const type = (message as { type?: unknown }).type;
    if (type === 'ready') {
      this.postState();
      return;
    }
    if (type === 'refresh') {
      try {
        this.callbacks.onRefresh();
      } catch {
        // Keep webview message handling isolated from extension errors.
      }
      return;
    }
    if (type === 'openSettings') {
      try {
        this.callbacks.onOpenSettings();
      } catch {
        // Keep webview message handling isolated from extension errors.
      }
      return;
    }
    if (type === 'connectProvider') {
      const provider = (message as { provider?: unknown }).provider;
      if (provider === 'copilot') {
        try {
          this.callbacks.onConnectGitHub();
        } catch {
          // Keep webview message handling isolated from extension errors.
        }
      }
    }
  }

  private postState(): void {
    if (this.panel === undefined) {
      return;
    }
    const config = vscode.workspace.getConfiguration('tokengauge');
    const warningThreshold = readThreshold(config.get<unknown>('warningThreshold'), 20);
    const criticalThreshold = readThreshold(config.get<unknown>('criticalThreshold'), 5);
    void this.panel.webview.postMessage({
      type: 'state',
      snapshots: this.latestSnapshots,
      warningThreshold,
      criticalThreshold,
    });
  }

  private buildHtml(): string {
    const nonce = randomBytes(16).toString('hex');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>TokenGauge</title>
<style nonce="${nonce}">
  html, body {
    margin: 0;
    padding: 0;
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
  }
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px;
    background: var(--vscode-sideBar-background);
    border-bottom: 1px solid var(--vscode-panel-border);
    position: sticky;
    top: 0;
    z-index: 1;
  }
  .topbar h1 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
  }
  .actions {
    display: flex;
    gap: 8px;
  }
  .actions button {
    padding: 4px 10px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 2px;
    background: transparent;
    color: var(--vscode-foreground);
    font-family: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  .actions button:hover {
    border-color: var(--vscode-progressBar-background);
  }
  .actions button:focus-visible {
    outline: 1px solid var(--vscode-progressBar-background);
    outline-offset: 1px;
  }
  .cards {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 16px;
  }
  .card {
    background: var(--vscode-editor-background);
    border: 1px solid var(--vscode-panel-border);
    border-radius: 4px;
    padding: 12px 14px;
  }
  .card-header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
  }
  .card-title {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    min-width: 0;
  }
  .provider-name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .plan-badge {
    padding: 1px 6px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 10px;
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
  }
  .card-reset {
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .banner {
    margin-top: 8px;
    font-size: 12px;
  }
  .banner-warning {
    color: var(--vscode-editorWarning-foreground);
  }
  .banner-error {
    color: var(--vscode-editorError-foreground);
  }
  .bucket {
    margin-top: 10px;
  }
  .bucket-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    font-size: 13px;
  }
  .bucket-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bucket-meta {
    display: flex;
    align-items: baseline;
    justify-content: flex-end;
    gap: 8px;
    margin-left: auto;
    white-space: nowrap;
  }
  .bucket-count {
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
  }
  .bucket-percent {
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .bar {
    height: 5px;
    margin-top: 4px;
    border-radius: 3px;
    background: var(--vscode-panel-border);
    overflow: hidden;
  }
  .bar-fill {
    height: 100%;
    width: 0;
    border-radius: 3px;
    background: var(--vscode-progressBar-background);
    transition: width 150ms ease;
  }
  .bar-fill.warning {
    background: var(--vscode-editorWarning-foreground);
  }
  .bar-fill.critical {
    background: var(--vscode-editorError-foreground);
  }
  .bucket-reset {
    margin-top: 4px;
    color: var(--vscode-descriptionForeground);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .resetting {
    color: var(--vscode-editorError-foreground);
  }
  .empty {
    margin: 16px;
    padding: 12px 14px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 4px;
    color: var(--vscode-descriptionForeground);
    font-size: 13px;
  }
  .footer {
    margin: 0 16px 16px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 4px;
    background: var(--vscode-sideBar-background);
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
  }
  .inactive-summary {
    padding: 8px 12px;
    cursor: pointer;
  }
  .inactive-list {
    padding: 0 12px 10px;
  }
  .inactive-item {
    margin: 4px 0;
    color: var(--vscode-descriptionForeground);
  }
  .inactive-item strong {
    color: var(--vscode-foreground);
  }
  .connect-btn {
    margin-left: 8px;
    padding: 2px 8px;
    border: 1px solid var(--vscode-panel-border);
    border-radius: 2px;
    background: transparent;
    color: var(--vscode-foreground);
    font-family: inherit;
    font-size: 11px;
    cursor: pointer;
  }
  .connect-btn:hover {
    border-color: var(--vscode-progressBar-background);
  }
  .connect-btn:focus-visible {
    outline: 1px solid var(--vscode-progressBar-background);
    outline-offset: 1px;
  }
  [hidden] {
    display: none;
  }
</style>
</head>
<body>
<header class="topbar">
  <h1>TokenGauge</h1>
  <div class="actions">
    <button id="refresh-btn" type="button">Refresh Now</button>
    <button id="settings-btn" type="button">Settings</button>
  </div>
</header>
<main id="cards" class="cards"></main>
<div id="empty" class="empty" hidden>No active quota providers detected.</div>
<footer id="inactive-footer" class="footer" hidden></footer>
<script nonce="${nonce}">
(function () {
  'use strict';

  var vscode = acquireVsCodeApi();
  var cardsRoot = document.getElementById('cards');
  var emptyEl = document.getElementById('empty');
  var inactiveFooter = document.getElementById('inactive-footer');
  var warningThreshold = 20;
  var criticalThreshold = 5;

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
  }

  function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function clampPercent(value) {
    if (!isFiniteNumber(value)) {
      return 0;
    }
    return Math.min(100, Math.max(0, value));
  }

  function makeEl(tag, className, text) {
    var el = document.createElement(tag);
    if (className) {
      el.className = className;
    }
    if (text !== undefined) {
      el.textContent = text;
    }
    return el;
  }

  function formatDuration(ms) {
    var totalSeconds = Math.floor(ms / 1000);
    var days = Math.floor(totalSeconds / 86400);
    var hours = Math.floor((totalSeconds % 86400) / 3600);
    var minutes = Math.floor((totalSeconds % 3600) / 60);
    var seconds = totalSeconds % 60;
    if (days > 0) {
      return days + 'd ' + hours + 'h';
    }
    if (hours > 0) {
      return hours + 'h ' + minutes + 'm ' + seconds + 's';
    }
    if (minutes > 0) {
      return minutes + 'm ' + seconds + 's';
    }
    return seconds + 's';
  }

  function formatAmount(value, unit) {
    if (unit === 'usd') {
      return '$' + value.toFixed(2);
    }
    if (Number.isInteger(value)) {
      return String(value);
    }
    return value.toFixed(2);
  }

  function setupHint(providerId) {
    switch (providerId) {
      case 'antigravity':
        return 'Open Antigravity IDE or run the agy CLI to start its local quota server.';
      case 'copilot':
        return 'Sign in to GitHub in your IDE to enable Copilot quota tracking.';
      case 'claude-code':
        return 'Sign in with Claude Code or set CLAUDE_CODE_OAUTH_TOKEN.';
      case 'codex':
        return 'Sign in with the codex CLI or create ~/.codex/auth.json.';
      case 'roo-code':
        return 'Run "TokenGauge: Set OpenRouter API Key" or install Roo Code / Cline.';
      default:
        return 'Not configured.';
    }
  }

  function updateCountdowns() {
    var nodes = document.querySelectorAll('[data-resets-at]');
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      var ts = Number(node.getAttribute('data-resets-at'));
      if (!Number.isFinite(ts)) {
        node.textContent = '—';
        continue;
      }
      var remaining = ts - Date.now();
      if (node.classList.contains('reset-clock')) {
        node.textContent =
          remaining > 0
            ? ' · ' + new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            : '';
      } else if (remaining <= 0) {
        node.textContent = 'Resetting...';
        node.classList.add('resetting');
      } else {
        node.classList.remove('resetting');
        node.textContent = formatDuration(remaining);
      }
    }
  }

  function buildBucket(bucket) {
    var row = makeEl('div', 'bucket');
    var head = makeEl('div', 'bucket-head');
    var labelText = isNonEmptyString(bucket.label)
      ? bucket.label
      : isNonEmptyString(bucket.id)
        ? bucket.id
        : 'Quota';
    head.appendChild(makeEl('span', 'bucket-label', labelText));

    var meta = makeEl('div', 'bucket-meta');
    if (isFiniteNumber(bucket.used) && isFiniteNumber(bucket.limit)) {
      meta.appendChild(
        makeEl(
          'span',
          'bucket-count',
          '(' +
            formatAmount(bucket.used, bucket.unit) +
            ' / ' +
            formatAmount(bucket.limit, bucket.unit) +
            ')',
        ),
      );
    }
    var percent = clampPercent(bucket.remainingPercent);
    meta.appendChild(makeEl('span', 'bucket-percent', Math.round(percent) + '%'));
    head.appendChild(meta);
    row.appendChild(head);

    var bar = makeEl('div', 'bar');
    var fill = makeEl('div', 'bar-fill');
    fill.style.width = percent + '%';
    if (percent <= criticalThreshold) {
      fill.classList.add('critical');
    } else if (percent <= warningThreshold) {
      fill.classList.add('warning');
    }
    bar.appendChild(fill);
    row.appendChild(bar);

    if (isFiniteNumber(bucket.resetsAt)) {
      var resetLine = makeEl('div', 'bucket-reset');
      resetLine.appendChild(makeEl('span', 'reset-prefix', 'Resets in '));
      var countdown = makeEl('span', 'countdown', '');
      countdown.setAttribute('data-resets-at', String(bucket.resetsAt));
      resetLine.appendChild(countdown);
      var clock = makeEl('span', 'reset-clock', '');
      clock.setAttribute('data-resets-at', String(bucket.resetsAt));
      resetLine.appendChild(clock);
      row.appendChild(resetLine);
    }

    return row;
  }

  function buildCard(snapshot) {
    var card = makeEl('article', 'card');
    var header = makeEl('div', 'card-header');
    var titleWrap = makeEl('div', 'card-title');
    var name = isNonEmptyString(snapshot.name)
      ? snapshot.name
      : isNonEmptyString(snapshot.id)
        ? snapshot.id
        : 'Provider';
    titleWrap.appendChild(makeEl('span', 'provider-name', name));
    if (isNonEmptyString(snapshot.planLabel)) {
      titleWrap.appendChild(makeEl('span', 'plan-badge', snapshot.planLabel));
    }
    header.appendChild(titleWrap);

    if (isFiniteNumber(snapshot.primaryResetAt)) {
      var cardReset = makeEl('div', 'card-reset');
      cardReset.appendChild(makeEl('span', 'reset-prefix', 'Resets in '));
      var cardCountdown = makeEl('span', 'countdown', '');
      cardCountdown.setAttribute('data-resets-at', String(snapshot.primaryResetAt));
      cardReset.appendChild(cardCountdown);
      header.appendChild(cardReset);
    }
    card.appendChild(header);

    if (
      isNonEmptyString(snapshot.errorMessage) &&
      (snapshot.status === 'stale' || snapshot.status === 'error')
    ) {
      var isError = snapshot.status === 'error';
      card.appendChild(
        makeEl(
          'div',
          'banner ' + (isError ? 'banner-error' : 'banner-warning'),
          snapshot.errorMessage,
        ),
      );
    }

    var buckets = Array.isArray(snapshot.buckets) ? snapshot.buckets : [];
    for (var i = 0; i < buckets.length; i += 1) {
      var bucket = buckets[i];
      if (bucket && typeof bucket === 'object') {
        card.appendChild(buildBucket(bucket));
      }
    }
    return card;
  }

  function buildInactiveFooter(inactive) {
    inactiveFooter.textContent = '';
    if (inactive.length === 0) {
      inactiveFooter.hidden = true;
      return;
    }
    inactiveFooter.hidden = false;
    var details = makeEl('details', 'inactive-details');
    var names = [];
    for (var i = 0; i < inactive.length; i += 1) {
      var snapshot = inactive[i];
      names.push(isNonEmptyString(snapshot.name) ? snapshot.name : 'Unknown');
    }
    details.appendChild(makeEl('summary', 'inactive-summary', 'Inactive: ' + names.join(', ')));

    var list = makeEl('div', 'inactive-list');
    for (var j = 0; j < inactive.length; j += 1) {
      var item = inactive[j];
      var providerName = isNonEmptyString(item.name) ? item.name : 'Unknown';
      var hint = isNonEmptyString(item.errorMessage)
        ? item.errorMessage
        : setupHint(item.id);
      var line = makeEl('p', 'inactive-item');
      line.appendChild(makeEl('strong', '', providerName + ': '));
      line.appendChild(document.createTextNode(hint));
      if (item.id === 'copilot' && item.status === 'unconfigured') {
        var connectBtn = makeEl('button', 'connect-btn', 'Connect GitHub');
        connectBtn.type = 'button';
        connectBtn.addEventListener('click', function () {
          vscode.postMessage({ type: 'connectProvider', provider: 'copilot' });
        });
        line.appendChild(connectBtn);
      }
      list.appendChild(line);
    }
    details.appendChild(list);
    inactiveFooter.appendChild(details);
  }

  function render(message) {
    warningThreshold = isFiniteNumber(message.warningThreshold) ? message.warningThreshold : 20;
    criticalThreshold = isFiniteNumber(message.criticalThreshold) ? message.criticalThreshold : 5;

    var snapshots = Array.isArray(message.snapshots) ? message.snapshots : [];
    var cards = [];
    var inactive = [];
    for (var i = 0; i < snapshots.length; i += 1) {
      var snapshot = snapshots[i];
      if (!snapshot || typeof snapshot !== 'object') {
        continue;
      }
      if (snapshot.status === 'unconfigured') {
        inactive.push(snapshot);
      } else if (
        snapshot.status === 'ok' ||
        snapshot.status === 'stale' ||
        snapshot.status === 'error'
      ) {
        cards.push(snapshot);
      }
    }

    cardsRoot.textContent = '';
    for (var j = 0; j < cards.length; j += 1) {
      cardsRoot.appendChild(buildCard(cards[j]));
    }
    emptyEl.hidden = cards.length > 0;
    buildInactiveFooter(inactive);
    updateCountdowns();
  }

  window.addEventListener('message', function (event) {
    var message = event.data;
    if (!message || typeof message !== 'object') {
      return;
    }
    if (message.type === 'state') {
      render(message);
    }
  });

  document.getElementById('refresh-btn').addEventListener('click', function () {
    vscode.postMessage({ type: 'refresh' });
  });

  document.getElementById('settings-btn').addEventListener('click', function () {
    vscode.postMessage({ type: 'openSettings' });
  });

  window.setInterval(updateCountdowns, 1000);
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
  }
}
