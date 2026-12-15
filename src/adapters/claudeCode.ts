import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { clampPercent, parseTimestampMs, pickNumber, pickString } from '../core/parser';
import type {
  AdapterContext,
  ProviderSnapshot,
  ProviderStatus,
  QuotaAdapter,
  QuotaBucket,
} from '../core/types';
import { HttpRequestError, describeAdapterError, requestJson } from './base';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const CREDENTIALS_PATH = path.join(CLAUDE_DIR, '.credentials.json');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const UNCONFIGURED_MESSAGE = 'Install or sign in to Claude Code CLI/extension';
const SCHEMA_CHANGED_MESSAGE = 'Schema changed';
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const MAX_CREDENTIAL_BYTES = 256 * 1024;
const MAX_TAIL_BYTES = 256 * 1024;
const MAX_SESSION_FILES = 15;
const MAX_FILE_CHECKS = 200;
const MAX_DIR_ENTRIES = 500;
const MAX_DIR_DEPTH = 4;
const COMMAND_TIMEOUT_MS = 2_000;
const RESET_KEYS: readonly string[] = [
  'resets_at',
  'resetsAt',
  'reset_at',
  'resetAt',
  'reset_time',
  'resetTime',
  'expires_at',
  'expiresAt',
];
const TIMESTAMP_KEYS: readonly string[] = [
  'timestamp',
  'time',
  'createdAt',
  'created_at',
  'ts',
];

export interface LocalTelemetry {
  resetAt: number;
  tokens: number;
}

interface SessionFile {
  filePath: string;
  mtimeMs: number;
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

function runCommand(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        [...args],
        {
          timeout: COMMAND_TIMEOUT_MS,
          maxBuffer: 256 * 1024,
          windowsHide: true,
          encoding: 'utf8',
          ...(signal !== undefined ? { signal } : {}),
        },
        (error, stdout) => {
          if (error) {
            resolve(undefined);
            return;
          }
          resolve(String(stdout));
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}

function extractAccessToken(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        return extractAccessToken(JSON.parse(trimmed) as unknown);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  const oauth = raw['claudeAiOauth'];
  if (isRecord(oauth)) {
    const token = pickString(oauth, ['accessToken', 'access_token']);
    if (token !== undefined) {
      return token;
    }
  }
  return pickString(raw, ['accessToken', 'access_token']);
}

async function discoverToken(signal?: AbortSignal): Promise<string | undefined> {
  const envToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (typeof envToken === 'string' && envToken.trim().length > 0) {
    return envToken.trim();
  }
  if (process.platform === 'darwin') {
    const output = await runCommand(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      signal,
    );
    if (output !== undefined) {
      const token = extractAccessToken(output);
      if (token !== undefined) {
        return token;
      }
    }
  }
  try {
    const stats = await stat(CREDENTIALS_PATH);
    if (stats.isFile() && stats.size > 0 && stats.size <= MAX_CREDENTIAL_BYTES) {
      const raw = await readFile(CREDENTIALS_PATH, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      return extractAccessToken(parsed);
    }
  } catch {
    // Missing or unreadable credentials file.
  }
  return undefined;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function collectJsonlFiles(
  root: string,
  cutoff: number,
  signal: AbortSignal,
): Promise<SessionFile[]> {
  const results: SessionFile[] = [];
  let visitedEntries = 0;

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DIR_DEPTH || signal.aborted || results.length >= MAX_FILE_CHECKS) {
      return;
    }
    const entries: Dirent[] | undefined = await readdir(dir, { withFileTypes: true }).catch(
      () => undefined,
    );
    if (entries === undefined) {
      return;
    }
    for (const entry of entries) {
      if (signal.aborted || results.length >= MAX_FILE_CHECKS || visitedEntries >= MAX_DIR_ENTRIES) {
        return;
      }
      visitedEntries += 1;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stats = await stat(fullPath);
          if (stats.mtimeMs >= cutoff) {
            results.push({ filePath: fullPath, mtimeMs: stats.mtimeMs });
          }
        } catch {
          // Ignore files that disappear or cannot be read.
        }
      }
    }
  };

  await visit(root, 0);
  results.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return results.slice(0, MAX_SESSION_FILES);
}

async function readTail(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(filePath, 'r');
  try {
    const stats = await handle.stat();
    const size = stats.size;
    if (size <= 0) {
      return '';
    }
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }
    return text;
  } finally {
    await handle.close();
  }
}

function readRecordTimestamp(record: Record<string, unknown>): number | undefined {
  const direct = parseTimestampMs(pickRaw(record, TIMESTAMP_KEYS));
  if (direct !== undefined) {
    return direct;
  }
  const message = record['message'];
  if (isRecord(message)) {
    return parseTimestampMs(pickRaw(message, TIMESTAMP_KEYS));
  }
  return undefined;
}

function readRecordTokens(record: Record<string, unknown>): number {
  let usage: Record<string, unknown> | undefined;
  const message = record['message'];
  if (isRecord(message) && isRecord(message['usage'])) {
    usage = message['usage'];
  } else if (isRecord(record['usage'])) {
    usage = record['usage'];
  }
  if (usage === undefined) {
    return 0;
  }
  const input = pickNumber(usage, ['input_tokens', 'inputTokens']);
  const output = pickNumber(usage, ['output_tokens', 'outputTokens']);
  const cacheCreate = pickNumber(usage, [
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
  ]);
  const cacheRead = pickNumber(usage, ['cache_read_input_tokens', 'cacheReadInputTokens']);
  if (input !== undefined || output !== undefined || cacheCreate !== undefined || cacheRead !== undefined) {
    return Math.max(0, (input ?? 0) + (output ?? 0) + (cacheCreate ?? 0) + (cacheRead ?? 0));
  }
  const total = pickNumber(usage, ['total_tokens', 'totalTokens']);
  return total !== undefined ? Math.max(0, total) : 0;
}

export function parseClaudeLocalJsonl(
  content: string,
  now: number = Date.now(),
): LocalTelemetry | undefined {
  const cutoff = now - FIVE_HOURS_MS;
  let earliest: number | undefined;
  let tokens = 0;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    const timestamp = readRecordTimestamp(parsed);
    if (timestamp === undefined || timestamp < cutoff || timestamp > now + 300_000) {
      continue;
    }
    if (earliest === undefined || timestamp < earliest) {
      earliest = timestamp;
    }
    tokens += readRecordTokens(parsed);
  }
  if (earliest === undefined) {
    return undefined;
  }
  return { resetAt: earliest + FIVE_HOURS_MS, tokens: Math.round(tokens) };
}

async function scanLocalTelemetry(signal: AbortSignal): Promise<LocalTelemetry | undefined> {
  const now = Date.now();
  const cutoff = now - FIVE_HOURS_MS;
  const files = await collectJsonlFiles(PROJECTS_DIR, cutoff, signal);
  if (files.length === 0) {
    return undefined;
  }
  let earliestReset: number | undefined;
  let tokens = 0;
  for (const file of files) {
    if (signal.aborted) {
      break;
    }
    let text: string;
    try {
      text = await readTail(file.filePath, MAX_TAIL_BYTES);
    } catch {
      continue;
    }
    const local = parseClaudeLocalJsonl(text, now);
    if (local === undefined) {
      continue;
    }
    if (earliestReset === undefined || local.resetAt < earliestReset) {
      earliestReset = local.resetAt;
    }
    tokens += local.tokens;
  }
  if (earliestReset === undefined) {
    return undefined;
  }
  return { resetAt: earliestReset, tokens: Math.round(tokens) };
}

function formatTokenCount(value: number): string {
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
    id: 'claude-code',
    name: 'Claude Code',
    shortName: 'Claude',
    status,
    buckets,
    fetchedAt: Date.now(),
  };
  if (errorMessage !== undefined) {
    snapshot.errorMessage = errorMessage;
  }
  return snapshot;
}

function parseWindowBucket(
  root: Record<string, unknown>,
  keys: readonly string[],
  id: string,
  label: string,
  group: 'Models' | 'Windows',
): QuotaBucket | undefined {
  const raw = pickRaw(root, keys);
  if (!isRecord(raw)) {
    return undefined;
  }
  let remainingPercent: number | undefined;
  const utilization = pickNumber(raw, [
    'utilization',
    'utilization_percent',
    'utilizationPercent',
    'used_percent',
    'usedPercent',
    'percent_used',
    'percentUsed',
  ]);
  if (utilization !== undefined) {
    remainingPercent = clampPercent(100 - utilization);
  } else {
    const remaining = pickNumber(raw, [
      'remaining_percent',
      'remainingPercent',
      'percent_remaining',
      'percentRemaining',
    ]);
    if (remaining !== undefined) {
      remainingPercent = clampPercent(remaining);
    }
  }
  if (remainingPercent === undefined) {
    return undefined;
  }
  const bucket: QuotaBucket = { id, label, group, remainingPercent };
  const resetsAt = parseTimestampMs(pickRaw(raw, RESET_KEYS));
  if (resetsAt !== undefined) {
    bucket.resetsAt = resetsAt;
  }
  const used = pickNumber(raw, ['used', 'used_count', 'usedCount']);
  const limit = pickNumber(raw, ['limit', 'total', 'entitlement']);
  if (used !== undefined) {
    bucket.used = used;
  }
  if (limit !== undefined) {
    bucket.limit = limit;
  }
  return bucket;
}

export function parseClaudeUsagePayload(payload: unknown): ProviderSnapshot {
  if (!isRecord(payload)) {
    return baseSnapshot('error', [], SCHEMA_CHANGED_MESSAGE);
  }
  const buckets: QuotaBucket[] = [];
  const definitions: ReadonlyArray<{
    keys: readonly string[];
    id: string;
    label: string;
    group: 'Models' | 'Windows';
  }> = [
    { keys: ['five_hour', 'fiveHour'], id: 'five_hour', label: '5h Session', group: 'Windows' },
    { keys: ['seven_day', 'sevenDay'], id: 'seven_day', label: 'Weekly Cap', group: 'Windows' },
    {
      keys: ['seven_day_sonnet', 'sevenDaySonnet'],
      id: 'seven_day_sonnet',
      label: 'Sonnet (Weekly)',
      group: 'Models',
    },
    {
      keys: ['seven_day_opus', 'sevenDayOpus'],
      id: 'seven_day_opus',
      label: 'Opus (Weekly)',
      group: 'Models',
    },
  ];
  for (const definition of definitions) {
    const bucket = parseWindowBucket(
      payload,
      definition.keys,
      definition.id,
      definition.label,
      definition.group,
    );
    if (bucket !== undefined) {
      buckets.push(bucket);
    }
  }
  if (buckets.length === 0) {
    return baseSnapshot('error', [], SCHEMA_CHANGED_MESSAGE);
  }

  let primaryPercent: number | undefined;
  let primaryResetAt: number | undefined;
  for (const bucket of buckets) {
    const percent = clampPercent(bucket.remainingPercent);
    if (primaryPercent === undefined || percent < primaryPercent) {
      primaryPercent = percent;
    }
    if (typeof bucket.resetsAt === 'number' && Number.isFinite(bucket.resetsAt)) {
      if (primaryResetAt === undefined || bucket.resetsAt < primaryResetAt) {
        primaryResetAt = bucket.resetsAt;
      }
    }
  }

  const snapshot = baseSnapshot('ok', buckets);
  if (primaryPercent !== undefined) {
    snapshot.primaryPercent = primaryPercent;
  }
  if (primaryResetAt !== undefined) {
    snapshot.primaryResetAt = primaryResetAt;
  }
  const planLabel = pickString(payload, [
    'plan',
    'planLabel',
    'plan_label',
    'subscription_type',
    'subscriptionType',
    'tier',
  ]);
  if (planLabel !== undefined) {
    snapshot.planLabel = planLabel;
  }
  return snapshot;
}

function buildLocalSnapshot(
  local: LocalTelemetry,
  stale: boolean,
  errorMessage?: string,
): ProviderSnapshot {
  const buckets: QuotaBucket[] = [
    {
      id: 'five_hour_local',
      label: '5h Session (local)',
      group: 'Windows',
      remainingPercent: 100,
      resetsAt: local.resetAt,
    },
    {
      id: 'local_tokens',
      label: `Local tokens (5h): ${formatTokenCount(local.tokens)}`,
      group: 'Windows',
      remainingPercent: 100,
      used: local.tokens,
      unit: 'tokens',
    },
  ];
  const snapshot = baseSnapshot(stale ? 'stale' : 'ok', buckets, errorMessage);
  snapshot.primaryPercent = 100;
  snapshot.primaryResetAt = local.resetAt;
  return snapshot;
}

export class ClaudeCodeAdapter implements QuotaAdapter {
  readonly id = 'claude-code' as const;
  readonly name = 'Claude Code';
  readonly shortName = 'Claude';
  readonly isLocalIpc = false;

  async detect(ctx: AdapterContext): Promise<boolean> {
    try {
      const token = await discoverToken();
      if (token !== undefined) {
        return true;
      }
      return await pathExists(CLAUDE_DIR);
    } catch (error) {
      ctx.log('warn', `Claude Code detection failed: ${describeAdapterError(error)}`);
      return false;
    }
  }

  async fetch(ctx: AdapterContext, signal: AbortSignal): Promise<ProviderSnapshot> {
    try {
      const token = await discoverToken(signal);
      if (token !== undefined) {
        try {
          const payload = await requestJson<unknown>(USAGE_URL, {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              'anthropic-beta': 'oauth-2025-04-20',
              'User-Agent': 'claude-code/1.0.0',
              Accept: 'application/json',
            },
            signal,
            timeoutMs: 4_500,
          });
          return parseClaudeUsagePayload(payload);
        } catch (error) {
          if (error instanceof HttpRequestError) {
            if (error.isAuthError || error.statusCode === 401 || error.statusCode === 403) {
              return baseSnapshot('error', [], 'Claude Code session expired — sign in again');
            }
            const isRateLimited =
              error.isRateLimited || error.statusCode === 429;
            const isTransient =
              isRateLimited ||
              error.statusCode === undefined ||
              (error.statusCode !== undefined && error.statusCode >= 500);
            if (isTransient) {
              const local = await scanLocalTelemetry(signal);
              if (local !== undefined) {
                const message = isRateLimited
                  ? 'Rate limited — showing local session data'
                  : 'Claude Code unreachable — showing local session data';
                return buildLocalSnapshot(local, true, message);
              }
              if (isRateLimited) {
                return baseSnapshot('error', [], 'Rate limited — showing cached data');
              }
              if (error.isTimeout) {
                return baseSnapshot('error', [], 'Claude Code request timed out');
              }
              return baseSnapshot('error', [], 'Claude Code is unreachable');
            }
            return baseSnapshot('error', [], `Claude Code request failed (HTTP ${error.statusCode})`);
          }
          return baseSnapshot('error', [], describeAdapterError(error));
        }
      }

      const local = await scanLocalTelemetry(signal);
      if (local !== undefined) {
        return buildLocalSnapshot(local, false);
      }
      return baseSnapshot('unconfigured', [], UNCONFIGURED_MESSAGE);
    } catch (error) {
      return baseSnapshot('error', [], describeAdapterError(error));
    }
  }
}
