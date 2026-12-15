import * as vscode from 'vscode';
import { AntigravityAdapter } from './adapters/antigravity';
import { ClaudeCodeAdapter } from './adapters/claudeCode';
import { CodexAdapter } from './adapters/codex';
import { CopilotAdapter } from './adapters/copilot';
import { RooCodeAdapter } from './adapters/rooCode';
import { Logger } from './core/logger';
import { QuotaPoller } from './core/poller';
import { AdapterRegistry } from './core/registry';
import type { AdapterContext } from './core/types';
import { TokenGaugePopover } from './ui/popoverPanel';
import { TokenGaugeStatusBar } from './ui/statusBar';

const OPENROUTER_KEY_SECRET = 'tokengauge.openRouterApiKey';

export function activate(context: vscode.ExtensionContext): void {
  const logger = new Logger();
  const adapterContext: AdapterContext = {
    globalState: context.globalState,
    secrets: context.secrets,
    globalStorageUri: context.globalStorageUri,
    log: (level, message) => logger.log(level, message),
  };
  const registry = new AdapterRegistry(adapterContext);
  registry.register(new AntigravityAdapter());
  registry.register(new CopilotAdapter());
  registry.register(new ClaudeCodeAdapter());
  registry.register(new CodexAdapter());
  registry.register(new RooCodeAdapter());
  const statusBar = new TokenGaugeStatusBar();
  const popover = new TokenGaugePopover({
    onRefresh: () => {
      void poller.refreshNow();
    },
    onOpenSettings: () => {
      void vscode.commands.executeCommand('workbench.action.openSettings', 'tokengauge');
    },
    onConnectGitHub: () => {
      void connectGitHub();
    },
  });
  const poller = new QuotaPoller(registry, {
    log: (level, message) => logger.log(level, message),
    onUpdate: (snapshots) => {
      statusBar.update(snapshots);
      popover.update(snapshots);
    },
  });

  statusBar.update(poller.getSnapshots());

  const openPopover = vscode.commands.registerCommand('tokengauge.openPopover', () => {
    popover.show(poller.getSnapshots());
  });

  const refresh = vscode.commands.registerCommand('tokengauge.refresh', async () => {
    await poller.refreshNow();
  });

  const setOpenRouterKey = vscode.commands.registerCommand(
    'tokengauge.setOpenRouterKey',
    async () => {
      const value = await vscode.window.showInputBox({
        prompt: 'Enter your OpenRouter API key',
        placeHolder: 'sk-or-...',
        password: true,
        ignoreFocusOut: true,
      });
      if (value === undefined) {
        return;
      }
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        await context.secrets.delete(OPENROUTER_KEY_SECRET);
        void vscode.window.showInformationMessage('TokenGauge: OpenRouter API key cleared.');
        return;
      }
      await context.secrets.store(OPENROUTER_KEY_SECRET, trimmed);
      logger.info('OpenRouter API key updated in SecretStorage');
      void vscode.window.showInformationMessage('TokenGauge: OpenRouter API key saved.');
      void poller.refreshNow();
    },
  );

  async function connectGitHub(): Promise<void> {
    try {
      let session = await vscode.authentication.getSession('github', ['read:user'], {
        createIfNone: true,
      });
      if (session === undefined) {
        session = await vscode.authentication.getSession('github', ['user:email'], {
          createIfNone: true,
        });
      }
      if (session === undefined) {
        void vscode.window.showWarningMessage(
          'TokenGauge: GitHub sign-in was not completed. Try again to connect Copilot.',
        );
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`GitHub sign-in failed: ${message}`);
      void vscode.window.showWarningMessage(
        'TokenGauge: GitHub sign-in was not completed. Try again to connect Copilot.',
      );
      return;
    }
    await poller.refreshNow();
  }

  const connectGitHubCommand = vscode.commands.registerCommand(
    'tokengauge.connectGitHub',
    async () => {
      await connectGitHub();
    },
  );

  const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration('tokengauge')) {
      return;
    }
    const snapshots = poller.getSnapshots();
    statusBar.update(snapshots);
    popover.update(snapshots);
    poller.onConfigurationChanged();
  });

  context.subscriptions.push(
    logger,
    poller,
    statusBar,
    popover,
    openPopover,
    refresh,
    setOpenRouterKey,
    connectGitHubCommand,
    configListener,
  );

  poller.start();
  void poller.refreshNow();
}

export function deactivate(): void {
  // Resources are cleaned up through context.subscriptions.
}
