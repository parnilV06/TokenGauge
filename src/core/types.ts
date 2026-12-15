export type ProviderId =
  | 'antigravity'
  | 'copilot'
  | 'claude-code'
  | 'codex'
  | 'roo-code';

export const PROVIDER_IDS: readonly ProviderId[] = [
  'antigravity',
  'copilot',
  'claude-code',
  'codex',
  'roo-code',
];

export type ProviderStatus = 'ok' | 'unconfigured' | 'stale' | 'error';

export interface QuotaBucket {
  id: string;
  label: string;
  group?: 'Models' | 'Credits' | 'Windows' | undefined;
  remainingPercent: number;
  used?: number | undefined;
  limit?: number | undefined;
  unit?: 'credits' | 'tokens' | 'requests' | 'usd' | undefined;
  resetsAt?: number | undefined;
}

export interface ProviderSnapshot {
  id: ProviderId;
  name: string;
  shortName: string;
  status: ProviderStatus;
  primaryPercent?: number | undefined;
  primaryResetAt?: number | undefined;
  planLabel?: string | undefined;
  buckets: QuotaBucket[];
  errorMessage?: string | undefined;
  fetchedAt: number;
}

export interface AdapterContext {
  globalState: import('vscode').Memento;
  secrets: import('vscode').SecretStorage;
  globalStorageUri?: import('vscode').Uri | undefined;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

export interface QuotaAdapter {
  readonly id: ProviderId;
  readonly name: string;
  readonly shortName: string;
  readonly isLocalIpc: boolean;
  detect(ctx: AdapterContext): Promise<boolean>;
  fetch(ctx: AdapterContext, signal: AbortSignal): Promise<ProviderSnapshot>;
}
