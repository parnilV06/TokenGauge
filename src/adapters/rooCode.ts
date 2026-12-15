import { readdir, readFile, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { clampPercent, parseTimestampMs, pickNumber } from '../core/parser';
import type {
  AdapterContext,
  ProviderSnapshot,
  ProviderStatus,
  QuotaAdapter,
  QuotaBucket,
} from '../core/types';
import { HttpRequestError, describeAdapterError, requestJson } from './base';

const OPENROUTER_KEY_SECRET = 'tokengauge.openRouterApiKey';
const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/auth/key';
const UNCONFIGURED_MESSAGE = 'Configure OpenRouter key or run Roo Code / Cline';
const SCHEMA_CHANGED_MESSAGE = 'Schema changed';
const TASK_EXTENSION_DIRS: readonly string[] = [
  'rooveterinaryinc.roo-cline',
  'saoudrizwan.claude-dev',
];
const TASK_FILES: readonly string[] = [
  'task_metadata.json',
  'history_item.json',
  'ui_messages.json',
  'api_conversation_history.json',
];
const TIMESTAMP_KEYS: readonly string[] = ['ts', 'timestamp', 'createdAt', 'created_at', 'time'];
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TASKS = 40;
const MAX_TASK_FILE_BYTES = 512 * 1024;

interface TaskUsageTotals {
  hasStorage: boolean;
  tokens: number;
  costUsd: number;
  tasksToday: number;
}

export interface ExtractedUsage {
  recognized: boolean;
  tokens: number;
  costUsd: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickRaw(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      return record[key];
    }
  }
  return undefined;
}

function readTimestamp(record: Record<string, unknown>): number | undefined {
  return parseTimestampMs(pickRaw(record, TIMESTAMP_KEYS));
}

async function getApiKey(ctx: AdapterContext): Promise<string | undefined> {
  try {
    const stored = await ctx.secrets.get(OPENROUTER_KEY_SECRET);
    if (typeof stored === 'string' && stored.trim().length > 0) {
      return stored.trim();
    }
  } catch {
    // Secret storage may be unavailable.
  }
  const envKey = process.env.OPENROUTER_API_KEY;
  if (typeof envKey === 'string' && envKey.trim().length > 0) {
    return envKey.trim();
  }
  return undefined;
}

function resolveGlobalStorageRoot(ctx: AdapterContext): string | undefined {
  const uri = ctx.globalStorageUri;
  if (uri !== undefined && typeof uri.fsPath === 'string' && uri.fsPath.length > 0) {
    return path.dirname(uri.fsPath);
  }
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA;
    if (typeof appData === 'string' && appData.length > 0) {
      return path.join(appData, 'Code', 'User', 'globalStorage');
    }
    return path.join(home, 'AppData', 'Roaming', 'Code', 'User', 'globalStorage');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage');
  }
  return path.join(home, '.config', 'Code', 'User', 'globalStorage');
}

const EXTENSION_DIR_MATCHERS: readonly string[] = ['roo-cline', 'claude-dev'];

async function dirExists(target: string): Promise<boolean> {
  try {
    const stats = await stat(target);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

async function findExtensionDirs(globalStorageRoot: string): Promise<string[]> {
  const found = new Set<string>();
  for (const extensionId of TASK_EXTENSION_DIRS) {
    const dir = path.join(globalStorageRoot, extensionId);
    if (await dirExists(dir)) {
      found.add(dir);
    }
  }
  const entries = await readdir(globalStorageRoot, { withFileTypes: true }).catch(() => undefined);
  if (entries !== undefined) {
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (EXTENSION_DIR_MATCHERS.some((matcher) => lower.includes(matcher))) {
        found.add(path.join(globalStorageRoot, entry.name));
      }
    }
  }
  return [...found];
}

function readTokenFields(record: Record<string, unknown>): number {
  const input = pickNumber(record, ['tokensIn', 'tokens_in', 'inputTokens', 'input_tokens']);
  const output = pickNumber(record, ['tokensOut', 'tokens_out', 'outputTokens', 'output_tokens']);
  const cacheWrites = pickNumber(record, [
    'cacheWrites',
    'cache_writes',
    'cacheCreationInputTokens',
    'cache_creation_input_tokens',
  ]);
  const cacheReads = pickNumber(record, [
    'cacheReads',
    'cache_reads',
    'cacheReadInputTokens',
    'cache_read_input_tokens',
  ]);
  if (
    input !== undefined ||
    output !== undefined ||
    cacheWrites !== undefined ||
    cacheReads !== undefined
  ) {
    return Math.max(
      0,
      (input ?? 0) + (output ?? 0) + (cacheWrites ?? 0) + (cacheReads ?? 0),
    );
  }
  const total = pickNumber(record, ['totalTokens', 'total_tokens', 'tokens']);
  return total !== undefined ? Math.max(0, total) : 0;
}

function readCost(record: Record<string, unknown>): number | undefined {
  return pickNumber(record, ['totalCost', 'total_cost', 'cost', 'costUsd', 'cost_usd']);
}

function inTodayRange(timestamp: number | undefined, start: number, end: number): boolean {
  return timestamp === undefined || (timestamp >= start && timestamp < end);
}

function extractUsageFromRecord(
  record: Record<string, unknown>,
  start: number,
  end: number,
  fallbackTimestamp: number | undefined,
): ExtractedUsage {
  const modelUsageRaw = record['model_usage'] ?? record['modelUsage'];
  if (Array.isArray(modelUsageRaw)) {
    let tokens = 0;
    let costUsd = 0;
    for (const entry of modelUsageRaw) {
      if (!isRecord(entry)) {
        continue;
      }
      const timestamp = readTimestamp(entry) ?? fallbackTimestamp;
      if (!inTodayRange(timestamp, start, end)) {
        continue;
      }
      tokens += readTokenFields(entry);
      costUsd += Math.max(0, readCost(entry) ?? 0);
    }
    return { recognized: true, tokens, costUsd };
  }

  const usageRecord = isRecord(record['usage']) ? record['usage'] : undefined;
  const directTokens = readTokenFields(record);
  const directCost = readCost(record);
  const usageTokens = usageRecord !== undefined ? readTokenFields(usageRecord) : 0;
  const usageCost = usageRecord !== undefined ? readCost(usageRecord) : undefined;
  if (
    directTokens > 0 ||
    directCost !== undefined ||
    usageTokens > 0 ||
    usageCost !== undefined
  ) {
    const timestamp = readTimestamp(record) ?? fallbackTimestamp;
    if (!inTodayRange(timestamp, start, end)) {
      return { recognized: true, tokens: 0, costUsd: 0 };
    }
    return {
      recognized: true,
      tokens: directTokens + usageTokens,
      costUsd: Math.max(0, directCost ?? usageCost ?? 0),
    };
  }
  return { recognized: false, tokens: 0, costUsd: 0 };
}

export function extractRooTaskUsage(
  value: unknown,
  start: number,
  end: number,
  fallbackTimestamp: number | undefined,
): ExtractedUsage {
  if (Array.isArray(value)) {
    let recognized = false;
    let tokens = 0;
    let costUsd = 0;
    for (const item of value) {
      if (!isRecord(item)) {
        continue;
      }
      const result = extractUsageFromRecord(item, start, end, fallbackTimestamp);
      if (result.recognized) {
        recognized = true;
      }
      tokens += result.tokens;
      costUsd += result.costUsd;
    }
    return { recognized, tokens, costUsd };
  }
  if (isRecord(value)) {
    return extractUsageFromRecord(value, start, end, fallbackTimestamp);
  }
  return { recognized: false, tokens: 0, costUsd: 0 };
}

async function readTaskUsage(
  taskDir: string,
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<{ tokens: number; costUsd: number } | undefined> {
  for (const fileName of TASK_FILES) {
    if (signal.aborted) {
      return undefined;
    }
    const filePath = path.join(taskDir, fileName);
    let stats;
    try {
      stats = await stat(filePath);
    } catch {
      continue;
    }
    if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_TASK_FILE_BYTES) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(filePath, 'utf8'));
    } catch {
      continue;
    }
    const result = extractRooTaskUsage(parsed, start, end, stats.mtimeMs);
    if (result.recognized) {
      return { tokens: result.tokens, costUsd: result.costUsd };
    }
  }
  return undefined;
}

function startOfToday(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

async function aggregateTaskUsage(
  roots: readonly string[],
  signal: AbortSignal,
): Promise<TaskUsageTotals> {
  const now = Date.now();
  const start = startOfToday(now);
  const end = start + DAY_MS;
  let hasStorage = false;
  let tokens = 0;
  let costUsd = 0;
  let tasksToday = 0;
  let checkedTasks = 0;

  for (const root of roots) {
    if (signal.aborted) {
      break;
    }
    const entries = await readdir(root, { withFileTypes: true }).catch(() => undefined);
    if (entries === undefined) {
      continue;
    }
    hasStorage = true;
    for (const entry of entries) {
      if (signal.aborted || checkedTasks >= MAX_TASKS) {
        break;
      }
      if (!entry.isDirectory()) {
        continue;
      }
      const taskDir = path.join(root, entry.name);
      let dirStats;
      try {
        dirStats = await stat(taskDir);
      } catch {
        continue;
      }
      if (dirStats.mtimeMs < start) {
        continue;
      }
      checkedTasks += 1;
      const usage = await readTaskUsage(taskDir, start, end, signal);
      if (usage === undefined) {
        continue;
      }
      tokens += usage.tokens;
      costUsd += usage.costUsd;
      if (usage.tokens > 0 || usage.costUsd > 0) {
        tasksToday += 1;
      }
    }
  }

  return { hasStorage, tokens: Math.round(tokens), costUsd, tasksToday };
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.max(0, Math.round(value));
  if (rounded >= 1_000_000) {
    return `${(rounded / 1_000_000).toFixed(1)}M`;
  }
  if (rounded >= 10_000) {
    return `${(rounded / 1_000).toFixed(1)}k`;
  }
  return rounded.toLocaleString('en-US');
}

function baseSnapshot(
  status: ProviderStatus,
  buckets: QuotaBucket[],
  errorMessage?: string,
): ProviderSnapshot {
  const snapshot: ProviderSnapshot = {
    id: 'roo-code',
    name: 'Roo Code / Cline',
    shortName: 'Roo',
    status,
    buckets,
    fetchedAt: Date.now(),
  };
  if (errorMessage !== undefined) {
    snapshot.errorMessage = errorMessage;
  }
  return snapshot;
}

export function parseRooOpenRouterPayload(payload: unknown): ProviderSnapshot {
  if (!isRecord(payload)) {
    return baseSnapshot('error', [], SCHEMA_CHANGED_MESSAGE);
  }
  const data = isRecord(payload['data']) ? payload['data'] : payload;
  const limit = pickNumber(data, ['limit']);
  const remaining = pickNumber(data, ['limit_remaining', 'limitRemaining', 'remaining']);
  const usage = pickNumber(data, ['usage']);
  const usageDaily = pickNumber(data, ['usage_daily', 'usageDaily']);
  const usageWeekly = pickNumber(data, ['usage_weekly', 'usageWeekly']);

  if (
    limit === undefined &&
    remaining === undefined &&
    usage === undefined &&
    usageDaily === undefined &&
    usageWeekly === undefined
  ) {
    return baseSnapshot('error', [], SCHEMA_CHANGED_MESSAGE);
  }

  const hasLimit = limit !== undefined && Number.isFinite(limit) && limit > 0;
  let effectiveRemaining = remaining;
  if (effectiveRemaining === undefined && hasLimit && limit !== undefined && usage !== undefined) {
    effectiveRemaining = Math.max(0, limit - usage);
  }

  const buckets: QuotaBucket[] = [];
  if (hasLimit && limit !== undefined && effectiveRemaining !== undefined) {
    const used = usage ?? Math.max(0, limit - effectiveRemaining);
    buckets.push({
      id: 'credits',
      label: 'OpenRouter Credits',
      group: 'Credits',
      remainingPercent: clampPercent((effectiveRemaining / limit) * 100),
      used,
      limit,
      unit: 'usd',
    });
  } else if (effectiveRemaining !== undefined) {
    buckets.push({
      id: 'credits',
      label: `OpenRouter Credit: $${effectiveRemaining.toFixed(2)}`,
      group: 'Credits',
      remainingPercent: 100,
      used: effectiveRemaining,
      unit: 'usd',
    });
  } else if (usage !== undefined) {
    buckets.push({
      id: 'credits',
      label: `OpenRouter Usage: $${usage.toFixed(2)}`,
      group: 'Credits',
      remainingPercent: 100,
      used: usage,
      unit: 'usd',
    });
  }

  if (usageDaily !== undefined) {
    if (hasLimit && limit !== undefined) {
      buckets.push({
        id: 'usage_daily',
        label: 'Daily Spend',
        group: 'Credits',
        remainingPercent: clampPercent(100 - (usageDaily / limit) * 100),
        used: usageDaily,
        limit,
        unit: 'usd',
      });
    } else {
      buckets.push({
        id: 'usage_daily',
        label: `Daily Spend: $${usageDaily.toFixed(2)}`,
        group: 'Credits',
        remainingPercent: 100,
        used: usageDaily,
        unit: 'usd',
      });
    }
  }
  if (usageWeekly !== undefined) {
    if (hasLimit && limit !== undefined) {
      buckets.push({
        id: 'usage_weekly',
        label: 'Weekly Spend',
        group: 'Credits',
        remainingPercent: clampPercent(100 - (usageWeekly / limit) * 100),
        used: usageWeekly,
        limit,
        unit: 'usd',
      });
    } else {
      buckets.push({
        id: 'usage_weekly',
        label: `Weekly Spend: $${usageWeekly.toFixed(2)}`,
        group: 'Credits',
        remainingPercent: 100,
        used: usageWeekly,
        unit: 'usd',
      });
    }
  }

  if (buckets.length === 0) {
    return baseSnapshot('error', [], SCHEMA_CHANGED_MESSAGE);
  }
  let primaryPercent: number | undefined;
  for (const bucket of buckets) {
    const percent = clampPercent(bucket.remainingPercent);
    if (primaryPercent === undefined || percent < primaryPercent) {
      primaryPercent = percent;
    }
  }
  const snapshot = baseSnapshot('ok', buckets);
  if (primaryPercent !== undefined) {
    snapshot.primaryPercent = primaryPercent;
  }
  return snapshot;
}

function buildLocalSnapshot(usage: TaskUsageTotals): ProviderSnapshot {
  const hasUsage = usage.tokens > 0 || usage.costUsd > 0;
  const buckets: QuotaBucket[] = [
    {
      id: 'local_tokens',
      label: hasUsage
        ? `Today Tokens: ${formatNumber(usage.tokens)}`
        : '0 tokens ($0.00 today)',
      group: 'Credits',
      remainingPercent: 100,
      used: usage.tokens,
      unit: 'tokens',
    },
  ];
  if (usage.costUsd > 0) {
    buckets.push({
      id: 'local_cost',
      label: `Today Cost: $${usage.costUsd.toFixed(2)}`,
      group: 'Credits',
      remainingPercent: 100,
      used: usage.costUsd,
      unit: 'usd',
    });
  }
  const snapshot = baseSnapshot('ok', buckets);
  snapshot.primaryPercent = 100;
  return snapshot;
}

export class RooCodeAdapter implements QuotaAdapter {
  readonly id = 'roo-code' as const;
  readonly name = 'Roo Code / Cline';
  readonly shortName = 'Roo';
  readonly isLocalIpc = false;

  async detect(ctx: AdapterContext): Promise<boolean> {
    try {
      if ((await getApiKey(ctx)) !== undefined) {
        return true;
      }
      const root = resolveGlobalStorageRoot(ctx);
      if (root === undefined) {
        return false;
      }
      return (await findExtensionDirs(root)).length > 0;
    } catch (error) {
      ctx.log('warn', `Roo Code detection failed: ${describeAdapterError(error)}`);
      return false;
    }
  }

  async fetch(ctx: AdapterContext, signal: AbortSignal): Promise<ProviderSnapshot> {
    try {
      const key = await getApiKey(ctx);
      if (key !== undefined) {
        try {
          const payload = await requestJson<unknown>(OPENROUTER_KEY_URL, {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${key}`,
              Accept: 'application/json',
              'User-Agent': 'TokenGauge/1.0.0',
            },
            signal,
            timeoutMs: 4_500,
          });
          return parseRooOpenRouterPayload(payload);
        } catch (error) {
          if (error instanceof HttpRequestError) {
            if (error.isAuthError || error.statusCode === 401 || error.statusCode === 403) {
              return baseSnapshot('error', [], 'OpenRouter API key is invalid — set a new key');
            }
            if (error.isRateLimited || error.statusCode === 429) {
              return baseSnapshot('error', [], 'OpenRouter rate limit reached — showing cached data');
            }
            if (error.isTimeout) {
              return baseSnapshot('error', [], 'OpenRouter request timed out');
            }
            if (error.statusCode !== undefined) {
              return baseSnapshot('error', [], `OpenRouter request failed (HTTP ${error.statusCode})`);
            }
            return baseSnapshot('error', [], 'OpenRouter is unreachable');
          }
          return baseSnapshot('error', [], describeAdapterError(error));
        }
      }

      const root = resolveGlobalStorageRoot(ctx);
      if (root === undefined) {
        return baseSnapshot('unconfigured', [], UNCONFIGURED_MESSAGE);
      }
      const extensionDirs = await findExtensionDirs(root);
      if (extensionDirs.length === 0) {
        return baseSnapshot('unconfigured', [], UNCONFIGURED_MESSAGE);
      }
      const roots = extensionDirs.map((dir) => path.join(dir, 'tasks'));
      const usage = await aggregateTaskUsage(roots, signal);
      return buildLocalSnapshot(usage);
    } catch (error) {
      return baseSnapshot('error', [], describeAdapterError(error));
    }
  }
}
