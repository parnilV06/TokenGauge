import * as vscode from 'vscode';
import type { AdapterContext, ProviderId, ProviderSnapshot, QuotaAdapter } from './types';
import { PROVIDER_IDS } from './types';

export const ADAPTER_TIMEOUT_MS = 5_000;

export type AdapterFetchResult =
  | { adapter: QuotaAdapter; ok: true; snapshot: ProviderSnapshot }
  | { adapter: QuotaAdapter; ok: false; error: string; timedOut: boolean };

function errorToMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error.length > 0) {
    return error;
  }
  return 'Unknown error';
}

export class AdapterRegistry {
  private readonly context: AdapterContext;
  private readonly adapters = new Map<ProviderId, QuotaAdapter>();

  constructor(context: AdapterContext) {
    this.context = context;
  }

  register(adapter: QuotaAdapter): void {
    if (this.adapters.has(adapter.id)) {
      this.context.log('warn', `Registry: replacing adapter for ${adapter.id}`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  registerAll(adapters: readonly QuotaAdapter[]): void {
    for (const adapter of adapters) {
      this.register(adapter);
    }
  }

  getAdapters(): QuotaAdapter[] {
    return Array.from(this.adapters.values());
  }

  getAdapter(id: ProviderId): QuotaAdapter | undefined {
    return this.adapters.get(id);
  }

  private getEnabledIds(): Set<ProviderId> {
    const raw = vscode.workspace.getConfiguration('tokengauge').get<unknown>('enabledProviders');
    if (!Array.isArray(raw)) {
      return new Set(PROVIDER_IDS);
    }
    const configured = new Set<string>();
    for (const value of raw) {
      if (typeof value === 'string') {
        configured.add(value);
      }
    }
    return new Set(PROVIDER_IDS.filter((id) => configured.has(id)));
  }

  isProviderEnabled(id: ProviderId): boolean {
    return this.getEnabledIds().has(id);
  }

  getEnabledAdapters(): QuotaAdapter[] {
    const enabled = this.getEnabledIds();
    return this.getAdapters().filter((adapter) => enabled.has(adapter.id));
  }

  async detectAll(
    adapters: readonly QuotaAdapter[] = this.getEnabledAdapters(),
  ): Promise<Map<ProviderId, boolean>> {
    const tasks = adapters.map(async (adapter): Promise<{ adapter: QuotaAdapter; detected: boolean }> => {
      try {
        return { adapter, detected: await this.detectOne(adapter) };
      } catch (error) {
        this.context.log('warn', `${adapter.name}: detection failed (${errorToMessage(error)})`);
        return { adapter, detected: false };
      }
    });
    const settled = await Promise.allSettled(tasks);
    const results = new Map<ProviderId, boolean>();
    settled.forEach((entry, index) => {
      const adapter = adapters[index];
      if (adapter === undefined) {
        return;
      }
      results.set(adapter.id, entry.status === 'fulfilled' ? entry.value.detected : false);
    });
    return results;
  }

  async detectEnabled(): Promise<ProviderId[]> {
    const detected = await this.detectAll();
    const ids: ProviderId[] = [];
    for (const [id, isDetected] of detected) {
      if (isDetected) {
        ids.push(id);
      }
    }
    return ids;
  }

  async fetchAll(
    adapters: readonly QuotaAdapter[] = this.getEnabledAdapters(),
  ): Promise<AdapterFetchResult[]> {
    const tasks = adapters.map(async (adapter): Promise<AdapterFetchResult> => {
      try {
        return await this.fetchOne(adapter);
      } catch (error) {
        return { adapter, ok: false, error: errorToMessage(error), timedOut: false };
      }
    });
    const settled = await Promise.allSettled(tasks);
    const results: AdapterFetchResult[] = [];
    settled.forEach((entry, index) => {
      const adapter = adapters[index];
      if (adapter === undefined) {
        return;
      }
      if (entry.status === 'fulfilled') {
        results.push(entry.value);
      } else {
        results.push({ adapter, ok: false, error: errorToMessage(entry.reason), timedOut: false });
      }
    });
    return results;
  }

  private async detectOne(adapter: QuotaAdapter): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`Timed out after ${ADAPTER_TIMEOUT_MS}ms`));
      }, ADAPTER_TIMEOUT_MS);
    });
    try {
      const detected = await Promise.race([adapter.detect(this.context), timeoutPromise]);
      return detected === true;
    } catch (error) {
      const message = timedOut ? `Timed out after ${ADAPTER_TIMEOUT_MS}ms` : errorToMessage(error);
      this.context.log('warn', `${adapter.name}: detection error (${message})`);
      return false;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async fetchOne(adapter: QuotaAdapter): Promise<AdapterFetchResult> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(`Timed out after ${ADAPTER_TIMEOUT_MS}ms`));
      }, ADAPTER_TIMEOUT_MS);
    });
    try {
      const snapshot = await Promise.race([
        adapter.fetch(this.context, controller.signal),
        timeoutPromise,
      ]);
      return { adapter, ok: true, snapshot };
    } catch (error) {
      const message = timedOut ? `Timed out after ${ADAPTER_TIMEOUT_MS}ms` : errorToMessage(error);
      this.context.log('warn', `${adapter.name}: fetch error (${message})`);
      return { adapter, ok: false, error: message, timedOut };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
