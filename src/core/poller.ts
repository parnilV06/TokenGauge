import * as vscode from 'vscode';
import type { AdapterFetchResult, AdapterRegistry } from './registry';
import type { ProviderId, ProviderSnapshot, QuotaAdapter } from './types';

const TICK_INTERVAL_MS = 15_000;
const LOCAL_DEFAULT_TTL_MS = 60_000;
const LOCAL_MIN_TTL_MS = 15_000;
const REMOTE_MIN_TTL_MS = 180_000;
const RESET_GRACE_MS = 5_000;
const BACKOFF_STEPS_MS: readonly number[] = [3 * 60_000, 6 * 60_000, 15 * 60_000];
const MAX_BACKOFF_MS = 15 * 60_000;

interface ProviderRuntimeState {
  snapshot: ProviderSnapshot | undefined;
  lastAttemptAt: number;
  consecutiveFailures: number;
  nextAllowedAt: number;
  resetTimer: ReturnType<typeof setTimeout> | undefined;
  pendingResetRefresh: boolean;
}

export interface QuotaPollerOptions {
  log?: ((level: 'info' | 'warn' | 'error', message: string) => void) | undefined;
  onUpdate?: ((snapshots: ProviderSnapshot[]) => void) | undefined;
}

function backoffMs(consecutiveFailures: number): number {
  const index = Math.min(Math.max(consecutiveFailures - 1, 0), BACKOFF_STEPS_MS.length - 1);
  return BACKOFF_STEPS_MS[index] ?? MAX_BACKOFF_MS;
}

function errorToMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error.length > 0) {
    return error;
  }
  return 'Unknown error';
}

export class QuotaPoller {
  private readonly registry: AdapterRegistry;
  private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;
  private readonly onUpdate: ((snapshots: ProviderSnapshot[]) => void) | undefined;
  private readonly states = new Map<ProviderId, ProviderRuntimeState>();
  private readonly inFlight = new Set<ProviderId>();
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  private focusSubscription: vscode.Disposable | undefined;
  private disposed = false;

  constructor(registry: AdapterRegistry, options: QuotaPollerOptions = {}) {
    this.registry = registry;
    this.log = options.log ?? (() => undefined);
    this.onUpdate = options.onUpdate;
  }

  start(): void {
    if (this.disposed || this.tickTimer !== undefined) {
      return;
    }
    this.focusSubscription = vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        this.log('info', 'Window focused; refreshing expired quotas');
        void this.runDueAdapters(false);
      }
    });
    this.tickTimer = setInterval(() => {
      void this.runDueAdapters(false);
    }, TICK_INTERVAL_MS);
    void this.runDueAdapters(false);
  }

  /**
   * Bypass cache TTL and backoff for an explicit user refresh.
   */
  async refreshNow(): Promise<void> {
    if (this.disposed) {
      return;
    }
    await this.runAdapters(this.registry.getEnabledAdapters(), true);
  }

  getSnapshots(): ProviderSnapshot[] {
    const snapshots: ProviderSnapshot[] = [];
    for (const adapter of this.registry.getEnabledAdapters()) {
      const snapshot = this.states.get(adapter.id)?.snapshot;
      if (snapshot !== undefined) {
        snapshots.push(snapshot);
      }
    }
    return snapshots;
  }

  /**
   * Apply setting changes immediately: recompute local TTLs, clear timers for
   * disabled providers, and fetch newly due providers when the window is focused.
   */
  onConfigurationChanged(): void {
    if (this.disposed) {
      return;
    }
    const enabled = this.registry.getEnabledAdapters();
    const enabledIds = new Set<ProviderId>();
    for (const adapter of enabled) {
      enabledIds.add(adapter.id);
      const state = this.states.get(adapter.id);
      if (state === undefined || state.consecutiveFailures > 0) {
        continue;
      }
      state.nextAllowedAt = state.lastAttemptAt + this.ttlFor(adapter);
    }
    for (const [id, state] of this.states) {
      if (!enabledIds.has(id) && state.resetTimer !== undefined) {
        clearTimeout(state.resetTimer);
        state.resetTimer = undefined;
        state.pendingResetRefresh = false;
      }
    }
    void this.runDueAdapters(false);
  }

  dispose(): void {
    this.disposed = true;
    if (this.tickTimer !== undefined) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
    this.focusSubscription?.dispose();
    this.focusSubscription = undefined;
    for (const state of this.states.values()) {
      if (state.resetTimer !== undefined) {
        clearTimeout(state.resetTimer);
        state.resetTimer = undefined;
      }
    }
    this.inFlight.clear();
  }

  private async runDueAdapters(force: boolean): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (!force && !vscode.window.state.focused) {
      return;
    }
    await this.runAdapters(this.registry.getEnabledAdapters(), force);
  }

  private async runAdapters(adapters: readonly QuotaAdapter[], force: boolean): Promise<void> {
    if (this.disposed) {
      return;
    }
    const now = Date.now();
    const due: QuotaAdapter[] = [];
    for (const adapter of adapters) {
      if (this.inFlight.has(adapter.id)) {
        continue;
      }
      const state = this.stateFor(adapter);
      if (force || state.pendingResetRefresh || now >= state.nextAllowedAt) {
        due.push(adapter);
      }
    }
    if (due.length === 0) {
      return;
    }

    for (const adapter of due) {
      const state = this.stateFor(adapter);
      state.pendingResetRefresh = false;
      state.lastAttemptAt = now;
      this.inFlight.add(adapter.id);
    }

    let results: AdapterFetchResult[];
    try {
      results = await this.registry.fetchAll(due);
    } catch (error) {
      const message = errorToMessage(error);
      results = due.map((adapter): AdapterFetchResult => ({
        adapter,
        ok: false,
        error: message,
        timedOut: false,
      }));
    } finally {
      for (const adapter of due) {
        this.inFlight.delete(adapter.id);
      }
    }

    const completedAt = Date.now();
    for (const result of results) {
      this.applyResult(result, completedAt);
    }
    this.emitUpdate();
  }

  private applyResult(result: AdapterFetchResult, completedAt: number): void {
    const adapter = result.adapter;
    const state = this.stateFor(adapter);
    state.lastAttemptAt = completedAt;

    if (!result.ok) {
      this.applyFailure(adapter, result.error, completedAt);
      this.scheduleResetRefresh(adapter);
      return;
    }

    const normalized: ProviderSnapshot = {
      ...result.snapshot,
      fetchedAt: Number.isFinite(result.snapshot.fetchedAt) ? result.snapshot.fetchedAt : completedAt,
    };

    if (normalized.status === 'ok') {
      state.consecutiveFailures = 0;
      state.snapshot = normalized;
      state.nextAllowedAt = completedAt + this.ttlFor(adapter);
      this.log('info', `${adapter.name}: updated (${normalized.buckets.length} buckets)`);
    } else if (normalized.status === 'unconfigured') {
      state.consecutiveFailures = 0;
      state.snapshot = normalized;
      state.nextAllowedAt = completedAt + this.ttlFor(adapter);
    } else if (normalized.status === 'stale') {
      state.consecutiveFailures += 1;
      state.snapshot = normalized;
      state.nextAllowedAt = completedAt + backoffMs(state.consecutiveFailures);
      this.log('warn', `${adapter.name}: ${normalized.errorMessage ?? 'Cached data is stale'}`);
    } else {
      this.applyFailure(adapter, normalized.errorMessage ?? 'Unknown error', completedAt);
    }

    this.scheduleResetRefresh(adapter);
  }

  private applyFailure(adapter: QuotaAdapter, message: string, completedAt: number): void {
    const state = this.stateFor(adapter);
    state.consecutiveFailures += 1;
    state.nextAllowedAt = completedAt + backoffMs(state.consecutiveFailures);
    const cached = state.snapshot;
    if (cached !== undefined && (cached.status === 'ok' || cached.status === 'stale')) {
      state.snapshot = { ...cached, status: 'stale', errorMessage: message };
    } else {
      state.snapshot = {
        id: adapter.id,
        name: adapter.name,
        shortName: adapter.shortName,
        status: 'error',
        buckets: [],
        errorMessage: message,
        fetchedAt: completedAt,
      };
    }
    this.log('warn', `${adapter.name}: ${message}`);
  }

  private scheduleResetRefresh(adapter: QuotaAdapter): void {
    const state = this.stateFor(adapter);
    if (state.resetTimer !== undefined) {
      clearTimeout(state.resetTimer);
      state.resetTimer = undefined;
    }
    const snapshot = state.snapshot;
    if (
      snapshot === undefined ||
      snapshot.status === 'unconfigured' ||
      snapshot.status === 'error'
    ) {
      return;
    }
    const resetAt = snapshot.primaryResetAt;
    const primaryPercent = snapshot.primaryPercent;
    if (typeof resetAt !== 'number' || !Number.isFinite(resetAt)) {
      return;
    }
    if (typeof primaryPercent !== 'number' || primaryPercent > 0) {
      return;
    }
    if (state.lastAttemptAt >= resetAt) {
      return;
    }
    const delay = Math.max(0, resetAt + RESET_GRACE_MS - Date.now());
    state.resetTimer = setTimeout(() => {
      state.resetTimer = undefined;
      if (this.disposed || !this.registry.isProviderEnabled(adapter.id)) {
        return;
      }
      if (!vscode.window.state.focused) {
        state.pendingResetRefresh = true;
        return;
      }
      void this.runAdapters([adapter], true);
    }, delay);
  }

  private ttlFor(adapter: QuotaAdapter): number {
    if (!adapter.isLocalIpc) {
      return REMOTE_MIN_TTL_MS;
    }
    const configured = vscode.workspace.getConfiguration('tokengauge').get<unknown>('pollIntervalSeconds');
    const seconds =
      typeof configured === 'number' && Number.isFinite(configured)
        ? configured
        : LOCAL_DEFAULT_TTL_MS / 1000;
    return Math.max(LOCAL_MIN_TTL_MS, Math.max(15, seconds) * 1000);
  }

  private stateFor(adapter: QuotaAdapter): ProviderRuntimeState {
    let state = this.states.get(adapter.id);
    if (state === undefined) {
      state = {
        snapshot: undefined,
        lastAttemptAt: 0,
        consecutiveFailures: 0,
        nextAllowedAt: 0,
        resetTimer: undefined,
        pendingResetRefresh: false,
      };
      this.states.set(adapter.id, state);
    }
    return state;
  }

  private emitUpdate(): void {
    if (this.onUpdate === undefined) {
      return;
    }
    try {
      this.onUpdate(this.getSnapshots());
    } catch (error) {
      this.log('error', `Snapshot listener failed: ${errorToMessage(error)}`);
    }
  }
}
