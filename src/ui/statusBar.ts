import * as vscode from 'vscode';
import { clampPercent, formatCountdown } from '../core/parser';
import type { ProviderSnapshot } from '../core/types';

interface ActiveEntry {
  snapshot: ProviderSnapshot;
  percent: number;
}

function escapeMarkdown(value: string): string {
  return value
    .replace(/\r?\n/g, ' ')
    .replace(/[\\`*_{}[\]()#+\-.!|>~<&$]/g, '\\$&');
}

function readThreshold(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.min(100, Math.max(0, raw));
}

function primaryPercentFor(snapshot: ProviderSnapshot): number | undefined {
  if (typeof snapshot.primaryPercent === 'number' && Number.isFinite(snapshot.primaryPercent)) {
    return clampPercent(snapshot.primaryPercent);
  }
  if (!Array.isArray(snapshot.buckets) || snapshot.buckets.length === 0) {
    return undefined;
  }
  let lowest: number | undefined;
  for (const bucket of snapshot.buckets) {
    if (typeof bucket.remainingPercent !== 'number' || !Number.isFinite(bucket.remainingPercent)) {
      continue;
    }
    const value = clampPercent(bucket.remainingPercent);
    if (lowest === undefined || value < lowest) {
      lowest = value;
    }
  }
  return lowest;
}

function progressBar(percent: number): string {
  const filled = Math.min(10, Math.max(0, Math.round(clampPercent(percent) / 10)));
  return '▓'.repeat(filled) + '░'.repeat(10 - filled);
}

function formatAgo(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) {
    return `${seconds}s ago`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  return `${Math.floor(minutes / 60)}h ago`;
}

export class TokenGaugeStatusBar {
  private readonly item: vscode.StatusBarItem;
  private snapshots: ProviderSnapshot[] = [];

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.name = 'TokenGauge';
    this.item.command = 'tokengauge.openPopover';
  }

  update(snapshots: readonly ProviderSnapshot[]): void {
    this.snapshots = [...snapshots];
    this.render();
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
  }

  private render(): void {
    const config = vscode.workspace.getConfiguration('tokengauge');
    const compact = config.get<boolean>('compactStatusBar', false) === true;
    const warning = readThreshold(config.get<unknown>('warningThreshold'), 20);
    const critical = readThreshold(config.get<unknown>('criticalThreshold'), 5);

    const active: ActiveEntry[] = [];
    for (const snapshot of this.snapshots) {
      if (snapshot.status !== 'ok' && snapshot.status !== 'stale') {
        continue;
      }
      const percent = primaryPercentFor(snapshot);
      if (percent === undefined) {
        continue;
      }
      active.push({ snapshot, percent });
    }

    if (active.length === 0) {
      this.item.text = '$(gauge) TokenGauge';
      this.item.backgroundColor = undefined;
      this.item.tooltip = this.buildTooltip([]);
      return;
    }

    let lowest = active[0];
    if (lowest === undefined) {
      return;
    }
    for (let index = 1; index < active.length; index += 1) {
      const entry = active[index];
      if (entry !== undefined && entry.percent < lowest.percent) {
        lowest = entry;
      }
    }

    if (compact) {
      let text = `$(gauge) ${lowest.snapshot.shortName} ${Math.round(lowest.percent)}%`;
      if (
        typeof lowest.snapshot.primaryResetAt === 'number' &&
        Number.isFinite(lowest.snapshot.primaryResetAt)
      ) {
        const countdown = formatCountdown(lowest.snapshot.primaryResetAt);
        if (countdown !== '—') {
          text += ` · ${countdown}`;
        }
      }
      this.item.text = text;
    } else {
      const parts = active.map(
        (entry) => `${entry.snapshot.shortName} ${Math.round(entry.percent)}%`,
      );
      this.item.text = `$(gauge) ${parts.join(' · ')}`;
    }

    if (lowest.percent <= critical) {
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    } else if (lowest.percent <= warning) {
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      this.item.backgroundColor = undefined;
    }

    this.item.tooltip = this.buildTooltip(active);
  }

  private copilotNeedsConnection(): boolean {
    return this.snapshots.some(
      (snapshot) => snapshot.id === 'copilot' && snapshot.status === 'unconfigured',
    );
  }

  private buildTooltip(active: readonly ActiveEntry[]): vscode.MarkdownString {
    const markdown = new vscode.MarkdownString();
    markdown.isTrusted = true;

    if (active.length === 0) {
      markdown.appendMarkdown('**TokenGauge**\n\nNo active quota providers detected.');
      if (this.copilotNeedsConnection()) {
        markdown.appendMarkdown(
          '\n\nGitHub Copilot is not connected. [Connect GitHub](command:tokengauge.connectGitHub)',
        );
      }
      return markdown;
    }

    let latestFetchedAt = 0;
    active.forEach((entry, index) => {
      const snapshot = entry.snapshot;
      if (index > 0) {
        markdown.appendMarkdown('\n\n');
      }

      let header = `**${escapeMarkdown(snapshot.name)}**`;
      if (snapshot.planLabel !== undefined && snapshot.planLabel.length > 0) {
        header += ` · ${escapeMarkdown(snapshot.planLabel)}`;
      }
      if (snapshot.status === 'stale') {
        header += ' · stale';
      }
      markdown.appendMarkdown(`${header}\n\n`);

      if (snapshot.status === 'stale' && snapshot.errorMessage !== undefined) {
        markdown.appendMarkdown(`${escapeMarkdown(snapshot.errorMessage)}\n\n`);
      }

      const buckets = Array.isArray(snapshot.buckets) ? snapshot.buckets : [];
      if (buckets.length > 0) {
        for (const bucket of buckets) {
          const percent = clampPercent(bucket.remainingPercent);
          let line = `${escapeMarkdown(bucket.label)}: ${Math.round(percent)}% ${progressBar(percent)}`;
          if (typeof bucket.resetsAt === 'number' && Number.isFinite(bucket.resetsAt)) {
            line += ` · ${escapeMarkdown(formatCountdown(bucket.resetsAt))}`;
          }
          markdown.appendMarkdown(`${line}\n\n`);
        }
      } else {
        markdown.appendMarkdown(`${Math.round(entry.percent)}% ${progressBar(entry.percent)}\n\n`);
      }

      if (typeof snapshot.fetchedAt === 'number' && Number.isFinite(snapshot.fetchedAt)) {
        latestFetchedAt = Math.max(latestFetchedAt, snapshot.fetchedAt);
      }
    });

    if (this.copilotNeedsConnection()) {
      markdown.appendMarkdown(
        '\n\nGitHub Copilot is not connected. [Connect GitHub](command:tokengauge.connectGitHub)\n\n',
      );
    }

    if (latestFetchedAt > 0) {
      markdown.appendMarkdown(`Updated ${formatAgo(latestFetchedAt, Date.now())}\n\n`);
    }
    markdown.appendMarkdown('Click to open TokenGauge');
    return markdown;
  }
}
