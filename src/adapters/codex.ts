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

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const UNCONFIGURED_MESSAGE = 'Sign in to Codex CLI/extension to track quota';
const SCHEMA_CHANGED_MESSAGE = 'Schema changed';
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_FILE_WINDOW_MS = 14 * DAY_MS;
const MAX_CREDENTIAL_BYTES = 256 * 1024;
const MAX_TAIL_BYTES = 256 * 1024;
const MAX_SESSION_FILES = 12;
const MAX_FILE_CHECKS = 200;
const MAX_DIR_ENTRIES = 500;
const MAX_DIR_DEPTH = 5;

const TIMESTAMP_KEYS: readonly string[] = [
  'timestamp',
  'time',
  'createdAt',
  'created_at',
  'ts',
];
const RESET_KEYS: readonly string[] = [
  'resets_at',
  'resetsAt',
  'reset_at',
  'resetAt',
  'reset_time',
  'resetTime',
];
const PLAN_KEYS: readonly string[] = ['plan_type', 'planType', 'plan_label', 'planLabel', 'plan'];

interface CodexAuthInfo {
  accessToken: string | undefined;
  apiKey: string | undefined;
  planLabel: string | undefined;
}

interface SessionFile {
  filePath: string;
  mtimeMs: number;
}

interface KeyedEntry {
  key: string;
  value: unknown;
}

interface ParsedRateLimits {
  buckets: QuotaBucket[];
  planLabel: string | undefined;
}

export interface CodexLocalScan {
  buckets: QuotaBucket[];
  planLabel: string | undefined;
  dailyTokens: number;
  sessionTokens: number;
  telemetry: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function pickRaw(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      return record[key];
    }
  }
  return undefined;
}

function codexHomeDir(): string {
  const envHome = process.env.CODEX_HOME;
  if (typeof envHome === 'string' && envHome.trim().length > 0) {
    return envHome.trim();
  }
  return path.join(os.homedir(), '.codex');
}

function formatPlanLabel(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = raw.trim();
  if (normalized.length === 0) {
    return undefined;
  }
  switch (normalized.toLowerCase()) {
    case 'plus':
      return 'Plus';
    case 'pro':
      return 'Pro';
    case 'pro_plus':
    case 'pro-plus':
    case 'proplus':
      return 'Pro+';
    case 'team':
      return 'Team';
    case 'enterprise':
      return 'Enterprise';
    case 'free':
      return 'Free';
    case 'edu':
    case 'education':
      return 'Edu';
    case 'go':
      return 'Go';
    default:
      return normalized.charAt(0).toUpperCase() + normalized.slice(1);
  }
}

function formatTokenCount(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.max(0, Math.round(value));
  if (rounded >= 1_000_000) {
    const millions = (rounded / 1_000_000).toFixed(2).replace(/\.?0+$/, '');
    return `${millions}M`;
  }
  if (rounded >= 10_000) {
    const thousands = (rounded / 1_000).toFixed(1).replace(/\.0$/, '');
    return `${thousands}K`;
  }
  return rounded.toLocaleString('en-US');
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.');
  const payloadPart = parts[1];
  if (payloadPart === undefined || payloadPart.length === 0) {
    return undefined;
  }
  try {
    const padded = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function readAuthInfo(authPath: string): Promise<CodexAuthInfo> {
  const empty: CodexAuthInfo = { accessToken: undefined, apiKey: undefined, planLabel: undefined };
  try {
    const stats = await stat(authPath);
    if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_CREDENTIAL_BYTES) {
      return empty;
    }
    const raw = await readFile(authPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return empty;
    }
    const tokens = isRecord(parsed['tokens']) ? parsed['tokens'] : undefined;
    const accessToken = tokens ? pickString(tokens, ['access_token', 'accessToken']) : undefined;
    const apiKey = pickString(parsed, ['OPENAI_API_KEY', 'openaiApiKey', 'api_key', 'apiKey']);

    let planLabel: string | undefined;
    const idToken = tokens ? pickString(tokens, ['id_token', 'idToken']) : undefined;
    if (idToken !== undefined) {
      const claims = decodeJwtPayload(idToken);
      if (claims !== undefined) {
        const authClaims = isRecord(claims['https://api.openai.com/auth'])
          ? claims['https://api.openai.com/auth']
          : undefined;
        const plan = authClaims
          ? pickString(authClaims, ['chatgpt_plan_type', 'plan_type', 'plan'])
          : pickString(claims, ['chatgpt_plan_type', 'plan_type', 'plan']);
        if (plan !== undefined) {
          planLabel = formatPlanLabel(plan);
        }
      }
    }
    if (planLabel === undefined) {
      const plan = pickString(parsed, ['plan_type', 'planType', 'plan']);
      if (plan !== undefined) {
        planLabel = formatPlanLabel(plan);
      }
    }
    return { accessToken, apiKey, planLabel };
  } catch {
    return empty;
  }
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
  signal: AbortSignal | undefined,
): Promise<SessionFile[]> {
  const results: SessionFile[] = [];
  let visitedEntries = 0;

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (
      depth > MAX_DIR_DEPTH ||
      isAborted(signal) ||
      results.length >= MAX_FILE_CHECKS
    ) {
      return;
    }
    const entries: Dirent[] | undefined = await readdir(dir, { withFileTypes: true }).catch(
      () => undefined,
    );
    if (entries === undefined) {
      return;
    }
    for (const entry of entries) {
      if (
        isAborted(signal) ||
        results.length >= MAX_FILE_CHECKS ||
        visitedEntries >= MAX_DIR_ENTRIES
      ) {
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
  return parseTimestampMs(pickRaw(record, TIMESTAMP_KEYS));
}

function findEntriesByKeys(
  root: unknown,
  keys: readonly string[],
  maxDepth = 5,
): KeyedEntry[] {
  const keySet = new Set(keys);
  const entries: KeyedEntry[] = [];
  const visit = (node: unknown, depth: number): void => {
    if (depth > maxDepth || node === null || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
      }
      return;
    }
    const record = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if (keySet.has(key)) {
        entries.push({ key, value });
      }
      visit(value, depth + 1);
    }
  };
  visit(root, 0);
  return entries;
}

function readResetAt(
  window: Record<string, unknown>,
  recordTimestamp: number | undefined,
): number | undefined {
  const direct = parseTimestampMs(pickRaw(window, RESET_KEYS));
  if (direct !== undefined) {
    return direct;
  }
  const seconds = pickNumber(window, [
    'resets_in_seconds',
    'resetsInSeconds',
    'reset_after_seconds',
  ]);
  if (seconds !== undefined && Number.isFinite(seconds)) {
    const base =
      recordTimestamp !== undefined && Number.isFinite(recordTimestamp)
        ? recordTimestamp
        : Date.now();
    return base + Math.max(0, seconds) * 1000;
  }
  return undefined;
}

function formatWindowLabel(windowMinutes: number | undefined, kind: 'five_hour' | 'seven_day'): string {
  if (windowMinutes === undefined || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    return kind === 'five_hour' ? '5h Session' : 'Weekly Cap';
  }
  if (windowMinutes >= 40_000) {
    return 'Monthly Limit';
  }
  if (windowMinutes >= 9_000) {
    return 'Weekly Limit';
  }
  if (windowMinutes >= 1_400) {
    return 'Daily Limit';
  }
  if (windowMinutes === 300) {
    return '5h Limit';
  }
  if (windowMinutes < 60) {
    return `${Math.round(windowMinutes)}m Limit`;
  }
  return `${Math.round(windowMinutes / 60)}h Limit`;
}

function parseWindowObject(
  raw: unknown,
  kind: 'five_hour' | 'seven_day',
  recordTimestamp: number | undefined,
): QuotaBucket | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const remainingRaw = pickNumber(raw, [
    'remaining_percent',
    'remainingPercent',
    'percent_remaining',
    'percentRemaining',
  ]);
  const usedRaw = pickNumber(raw, [
    'used_percent',
    'usedPercent',
    'utilization',
    'utilization_percent',
    'percent_used',
    'percentUsed',
  ]);
  let remainingPercent: number | undefined;
  if (remainingRaw !== undefined) {
    remainingPercent = clampPercent(remainingRaw);
  } else if (usedRaw !== undefined) {
    remainingPercent = clampPercent(100 - usedRaw);
  }
  if (remainingPercent === undefined) {
    return undefined;
  }
  const windowMinutes = pickNumber(raw, ['window_minutes', 'windowMinutes']);
  const bucket: QuotaBucket = {
    id: kind === 'five_hour' ? 'five_hour' : 'seven_day',
    label: formatWindowLabel(windowMinutes, kind),
    group: 'Windows',
    remainingPercent,
  };
  const resetsAt = readResetAt(raw, recordTimestamp);
  if (resetsAt !== undefined) {
    bucket.resetsAt = resetsAt;
  }
  return bucket;
}

function parseRateLimitRecord(
  value: Record<string, unknown>,
  recordTimestamp: number | undefined,
  fallbackPlan: string | undefined,
): ParsedRateLimits {
  const buckets: QuotaBucket[] = [];
  const primaryRaw = value['primary'] ?? value['five_hour'] ?? value['fiveHour'];
  const secondaryRaw = value['secondary'] ?? value['seven_day'] ?? value['sevenDay'];
  const primary = parseWindowObject(primaryRaw, 'five_hour', recordTimestamp);
  if (primary !== undefined) {
    buckets.push(primary);
  }
  const secondary = parseWindowObject(secondaryRaw, 'seven_day', recordTimestamp);
  if (secondary !== undefined) {
    buckets.push(secondary);
  }
  const planRaw = pickString(value, PLAN_KEYS);
  const planLabel = planRaw !== undefined ? formatPlanLabel(planRaw) : fallbackPlan;
  return { buckets, planLabel };
}

function sumUsageTokens(usage: Record<string, unknown>): number {
  const total = pickNumber(usage, ['total_tokens', 'totalTokens']);
  if (total !== undefined) {
    return Math.max(0, total);
  }
  const input = pickNumber(usage, ['input_tokens', 'inputTokens', 'tokensIn', 'tokens_in']);
  const output = pickNumber(usage, ['output_tokens', 'outputTokens', 'tokensOut', 'tokens_out']);
  const cached = pickNumber(usage, [
    'cached_input_tokens',
    'cachedInputTokens',
    'cacheWrites',
    'cacheReads',
  ]);
  const reasoning = pickNumber(usage, [
    'reasoning_output_tokens',
    'reasoningOutputTokens',
  ]);
  if (input !== undefined || output !== undefined || cached !== undefined || reasoning !== undefined) {
    return Math.max(0, (input ?? 0) + (output ?? 0) + (cached ?? 0) + (reasoning ?? 0));
  }
  return 0;
}

export function parseCodexSessionLogs(
  contents: readonly string[],
  now: number = Date.now(),
): CodexLocalScan | undefined {
  let latestBuckets: QuotaBucket[] = [];
  let latestPlan: string | undefined;
  let dailyTokens = 0;
  let sessionTokens = 0;
  let latestLastTokens = 0;
  let hasData = false;
  const tokenCutoff = now - DAY_MS;

  for (const content of contents) {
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

      for (const entry of findEntriesByKeys(parsed, ['rate_limits', 'rateLimits'])) {
        if (!isRecord(entry.value)) {
          continue;
        }
        const result = parseRateLimitRecord(entry.value, timestamp, latestPlan);
        if (result.buckets.length > 0) {
          latestBuckets = result.buckets;
          if (result.planLabel !== undefined) {
            latestPlan = result.planLabel;
          }
          hasData = true;
        }
      }

      for (const entry of findEntriesByKeys(parsed, PLAN_KEYS)) {
        if (typeof entry.value === 'string') {
          const formatted = formatPlanLabel(entry.value);
          if (formatted !== undefined) {
            latestPlan = formatted;
          }
        }
      }

      for (const entry of findEntriesByKeys(parsed, ['last_token_usage', 'lastTokenUsage'])) {
        if (!isRecord(entry.value)) {
          continue;
        }
        const tokens = sumUsageTokens(entry.value);
        if (tokens > 0) {
          latestLastTokens = tokens;
          hasData = true;
          if (timestamp === undefined || timestamp >= tokenCutoff) {
            dailyTokens += tokens;
          }
        }
      }
      for (const entry of findEntriesByKeys(parsed, ['total_token_usage', 'totalTokenUsage'])) {
        if (!isRecord(entry.value)) {
          continue;
        }
        const tokens = sumUsageTokens(entry.value);
        if (tokens > 0) {
          sessionTokens = tokens;
          hasData = true;
        }
      }
    }
  }

  if (!hasData) {
    return undefined;
  }
  let buckets = latestBuckets;
  let telemetry = false;
  if (buckets.length === 0 && (sessionTokens > 0 || latestLastTokens > 0)) {
    buckets = buildTelemetryBuckets(sessionTokens, latestLastTokens);
    telemetry = buckets.length > 0;
  }
  return {
    buckets,
    planLabel: latestPlan,
    dailyTokens: Math.round(dailyTokens),
    sessionTokens: Math.round(sessionTokens),
    telemetry,
  };
}

function buildTelemetryBuckets(
  sessionTokens: number,
  lastTokens: number,
): QuotaBucket[] {
  const buckets: QuotaBucket[] = [];
  if (sessionTokens > 0) {
    buckets.push({
      id: 'session_tokens',
      label: `Session Tokens: ${formatTokenCount(sessionTokens)} tokens`,
      group: 'Windows',
      remainingPercent: 100,
      used: sessionTokens,
      unit: 'tokens',
    });
  }
  if (lastTokens > 0) {
    buckets.push({
      id: 'last_turn',
      label: `Last Turn: ${formatTokenCount(lastTokens)} tokens`,
      group: 'Windows',
      remainingPercent: 100,
      used: lastTokens,
      unit: 'tokens',
    });
  }
  return buckets;
}

async function scanLocalSessions(
  sessionsDir: string,
  signal: AbortSignal,
): Promise<CodexLocalScan | undefined> {
  const now = Date.now();
  const cutoff = now - SESSION_FILE_WINDOW_MS;
  const newestFirst = await collectJsonlFiles(sessionsDir, cutoff, signal);
  if (newestFirst.length === 0) {
    return undefined;
  }
  const files = [...newestFirst].sort((left, right) => left.mtimeMs - right.mtimeMs);
  const contents: string[] = [];
  for (const file of files) {
    if (signal.aborted) {
      break;
    }
    try {
      contents.push(await readTail(file.filePath, MAX_TAIL_BYTES));
    } catch {
      // Skip unreadable files.
    }
  }
  return parseCodexSessionLogs(contents, now);
}

function baseSnapshot(
  status: ProviderStatus,
  buckets: QuotaBucket[],
  errorMessage?: string,
): ProviderSnapshot {
  const snapshot: ProviderSnapshot = {
    id: 'codex',
    name: 'OpenAI Codex',
    shortName: 'Codex',
    status,
    buckets,
    fetchedAt: Date.now(),
  };
  if (errorMessage !== undefined) {
    snapshot.errorMessage = errorMessage;
  }
  return snapshot;
}

function buildQuotaSnapshot(
  status: ProviderStatus,
  buckets: QuotaBucket[],
  planLabel: string | undefined,
  errorMessage?: string,
): ProviderSnapshot {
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
  const snapshot = baseSnapshot(status, buckets, errorMessage);
  if (primaryPercent !== undefined) {
    snapshot.primaryPercent = primaryPercent;
  }
  if (primaryResetAt !== undefined) {
    snapshot.primaryResetAt = primaryResetAt;
  }
  if (planLabel !== undefined) {
    snapshot.planLabel = planLabel;
  }
  return snapshot;
}

function buildLocalTokenSnapshot(
  local: { dailyTokens: number; sessionTokens: number },
  planLabel: string | undefined,
  stale: boolean,
  errorMessage?: string,
): ProviderSnapshot {
  const useDaily = local.dailyTokens > 0;
  const tokens = useDaily ? local.dailyTokens : local.sessionTokens;
  const labelBase = useDaily ? 'Tokens (24h)' : 'Session tokens';
  const buckets: QuotaBucket[] = [
    {
      id: 'local_tokens',
      label: `${labelBase}: ${formatTokenCount(tokens)}`,
      remainingPercent: 100,
      used: tokens,
      unit: 'tokens',
    },
  ];
  return buildQuotaSnapshot(
    stale ? 'stale' : 'ok',
    buckets,
    planLabel,
    errorMessage,
  );
}

export function parseCodexUsagePayload(
  payload: unknown,
  fallbackPlanLabel: string | undefined,
): ProviderSnapshot | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const buckets: QuotaBucket[] = [];
  const seenIds = new Set<string>();
  const addBucket = (bucket: QuotaBucket | undefined): void => {
    if (bucket !== undefined && !seenIds.has(bucket.id)) {
      seenIds.add(bucket.id);
      buckets.push(bucket);
    }
  };
  const recordTimestamp = readRecordTimestamp(payload);
  let planLabel = fallbackPlanLabel;

  for (const entry of findEntriesByKeys(payload, PLAN_KEYS)) {
    if (typeof entry.value === 'string') {
      const formatted = formatPlanLabel(entry.value);
      if (formatted !== undefined) {
        planLabel = formatted;
        break;
      }
    }
  }
  for (const entry of findEntriesByKeys(payload, ['rate_limits', 'rateLimits'])) {
    if (isRecord(entry.value)) {
      const parsed = parseRateLimitRecord(entry.value, recordTimestamp, planLabel);
      for (const bucket of parsed.buckets) {
        addBucket(bucket);
      }
      if (parsed.planLabel !== undefined) {
        planLabel = parsed.planLabel;
      }
    }
  }
  for (const entry of findEntriesByKeys(payload, ['five_hour', 'fiveHour'])) {
    addBucket(parseWindowObject(entry.value, 'five_hour', recordTimestamp));
  }
  for (const entry of findEntriesByKeys(payload, ['seven_day', 'sevenDay'])) {
    addBucket(parseWindowObject(entry.value, 'seven_day', recordTimestamp));
  }
  if (buckets.length === 0) {
    return undefined;
  }
  return buildQuotaSnapshot('ok', buckets, planLabel);
}

function localFallbackMessage(remoteError: string, rateLimited: boolean): string {
  if (rateLimited) {
    return 'Rate limited — showing local session data';
  }
  return `${remoteError} — showing local session data`;
}

export interface CodexAdapterOptions {
  requestUsage?: ((accessToken: string, signal: AbortSignal) => Promise<unknown>) | undefined;
}

export class CodexAdapter implements QuotaAdapter {
  readonly id = 'codex' as const;
  readonly name = 'OpenAI Codex';
  readonly shortName = 'Codex';
  readonly isLocalIpc = false;
  private readonly requestUsage: (accessToken: string, signal: AbortSignal) => Promise<unknown>;

  constructor(options: CodexAdapterOptions = {}) {
    this.requestUsage =
      options.requestUsage ??
      ((accessToken, signal) =>
        requestJson<unknown>(USAGE_URL, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
            'User-Agent': 'TokenGauge/1.0.0',
          },
          signal,
          timeoutMs: 4_000,
        }));
  }

  async detect(ctx: AdapterContext): Promise<boolean> {
    try {
      const home = codexHomeDir();
      const auth = await readAuthInfo(path.join(home, 'auth.json'));
      if (auth.accessToken !== undefined || auth.apiKey !== undefined) {
        return true;
      }
      const envKey = process.env.OPENAI_API_KEY;
      if (typeof envKey === 'string' && envKey.trim().length > 0) {
        return true;
      }
      const sessionsDir = path.join(home, 'sessions');
      if (!(await pathExists(sessionsDir))) {
        return false;
      }
      const files = await collectJsonlFiles(
        sessionsDir,
        Date.now() - SESSION_FILE_WINDOW_MS,
        undefined,
      );
      return files.length > 0;
    } catch (error) {
      ctx.log('warn', `Codex detection failed: ${describeAdapterError(error)}`);
      return false;
    }
  }

  async fetch(ctx: AdapterContext, signal: AbortSignal): Promise<ProviderSnapshot> {
    try {
      const home = codexHomeDir();
      const auth = await readAuthInfo(path.join(home, 'auth.json'));
      const envKey = process.env.OPENAI_API_KEY;
      const hasApiKey =
        auth.apiKey !== undefined ||
        (typeof envKey === 'string' && envKey.trim().length > 0);
      const sessionsDir = path.join(home, 'sessions');

      let remoteError: string | undefined;
      let remoteRateLimited = false;
      if (auth.accessToken !== undefined) {
        try {
          const payload = await this.requestUsage(auth.accessToken, signal);
          const remoteSnapshot = parseCodexUsagePayload(payload, auth.planLabel);
          if (remoteSnapshot !== undefined) {
            return remoteSnapshot;
          }
          remoteError = SCHEMA_CHANGED_MESSAGE;
        } catch (error) {
          if (error instanceof HttpRequestError) {
            if (error.isAuthError || error.statusCode === 401 || error.statusCode === 403) {
              remoteError = 'Codex session expired — sign in again';
            } else if (error.isRateLimited || error.statusCode === 429) {
              remoteError = 'Rate limited — showing cached data';
              remoteRateLimited = true;
            } else if (error.isTimeout) {
              remoteError = 'Codex request timed out';
            } else if (error.statusCode !== undefined) {
              remoteError = `Codex request failed (HTTP ${error.statusCode})`;
            } else {
              remoteError = 'Codex is unreachable';
            }
          } else {
            remoteError = describeAdapterError(error);
          }
        }
      }

      const local = await scanLocalSessions(sessionsDir, signal);
      if (
        local !== undefined &&
        (local.buckets.length > 0 || local.dailyTokens > 0 || local.sessionTokens > 0)
      ) {
        const localPlan = local.planLabel ?? auth.planLabel;
        if (local.buckets.length > 0) {
          if (remoteError !== undefined) {
            ctx.log(
              'warn',
              `Codex remote usage unavailable (${remoteError}); using local session data`,
            );
            // Local rate_limits are authoritative. Token-only telemetry still hides
            // the remote shape error, but keeps other remote warnings.
            if (
              !local.telemetry ||
              remoteError === SCHEMA_CHANGED_MESSAGE
            ) {
              return buildQuotaSnapshot('ok', local.buckets, localPlan);
            }
            return buildQuotaSnapshot(
              'stale',
              local.buckets,
              localPlan,
              localFallbackMessage(remoteError, remoteRateLimited),
            );
          }
          return buildQuotaSnapshot('ok', local.buckets, localPlan);
        }
        if (remoteError !== undefined) {
          return buildLocalTokenSnapshot(
            local,
            localPlan,
            true,
            localFallbackMessage(remoteError, remoteRateLimited),
          );
        }
        return buildLocalTokenSnapshot(local, localPlan, false);
      }

      if (remoteError !== undefined) {
        if (remoteRateLimited) {
          return baseSnapshot('error', [], 'Codex rate limit reached — showing cached data');
        }
        return baseSnapshot('error', [], remoteError);
      }

      if (hasApiKey) {
        return buildLocalTokenSnapshot({ dailyTokens: 0, sessionTokens: 0 }, auth.planLabel, false);
      }

      return baseSnapshot('unconfigured', [], UNCONFIGURED_MESSAGE);
    } catch (error) {
      return baseSnapshot('error', [], describeAdapterError(error));
    }
  }
}
