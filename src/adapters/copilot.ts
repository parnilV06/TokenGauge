import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { clampPercent, parseTimestampMs, pickNumber, pickString } from '../core/parser';
import type {
  AdapterContext,
  ProviderSnapshot,
  ProviderStatus,
  QuotaAdapter,
  QuotaBucket,
} from '../core/types';
import { HttpRequestError, describeAdapterError, requestJson } from './base';

const COPILOT_USER_URL = 'https://api.github.com/copilot_internal/user';

const QUOTA_SNAPSHOT_DEFS: ReadonlyArray<{
  key: string;
  camel: string;
  id: string;
  label: string;
}> = [
  {
    key: 'premium_interactions',
    camel: 'premiumInteractions',
    id: 'premium_interactions',
    label: 'Premium Requests',
  },
  { key: 'chat', camel: 'chat', id: 'chat', label: 'Chat' },
  { key: 'completions', camel: 'completions', id: 'completions', label: 'Completions' },
];

const SIGN_IN_HINT = 'Sign in to GitHub in VS Code to view Copilot quota';

const GITHUB_AUTH_SCOPES: ReadonlyArray<readonly string[]> = [
  ['read:user'],
  ['user:email'],
  [],
];

type GitHubSessionLookup = (
  scopes: readonly string[],
) => Promise<vscode.AuthenticationSession | undefined>;

async function lookupGitHubSession(
  scopes: readonly string[],
): Promise<vscode.AuthenticationSession | undefined> {
  return vscode.authentication.getSession('github', [...scopes], { silent: true });
}

const COPILOT_LOCAL_CONFIG_FILES: readonly string[] = ['apps.json', 'hosts.json'];
const GH_TOKEN_TIMEOUT_MS = 1_500;

export interface GitHubTokenFallbackOptions {
  localDirs?: readonly string[] | undefined;
  runGhToken?: (() => Promise<string | undefined>) | undefined;
}

export function copilotLocalConfigDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
): string[] {
  if (platform === 'win32') {
    const dirs: string[] = [];
    const localAppData = env.LOCALAPPDATA;
    if (typeof localAppData === 'string' && localAppData.length > 0) {
      dirs.push(path.join(localAppData, 'github-copilot'));
    }
    dirs.push(path.join(homedir, 'AppData', 'Local', 'github-copilot'));
    return [...new Set(dirs)];
  }
  return [path.join(homedir, '.config', 'github-copilot')];
}

function extractOAuthToken(parsed: unknown): string | undefined {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!key.toLowerCase().includes('github.com')) {
      continue;
    }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      continue;
    }
    const token = (entry as Record<string, unknown>)['oauth_token'];
    if (typeof token === 'string' && token.trim().length > 0) {
      return token.trim();
    }
  }
  return undefined;
}

export async function readCopilotLocalToken(
  dirs: readonly string[] = copilotLocalConfigDirs(),
): Promise<string | undefined> {
  for (const dir of dirs) {
    for (const file of COPILOT_LOCAL_CONFIG_FILES) {
      try {
        const raw = await readFile(path.join(dir, file), 'utf8');
        const token = extractOAuthToken(JSON.parse(raw));
        if (token !== undefined) {
          return token;
        }
      } catch {
        // Missing or malformed file: try the next one.
      }
    }
  }
  return undefined;
}

function runGhAuthToken(): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        'gh',
        ['auth', 'token'],
        { timeout: GH_TOKEN_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 },
        (error, stdout) => {
          if (error !== null) {
            resolve(undefined);
            return;
          }
          const token = typeof stdout === 'string' ? stdout.trim() : '';
          resolve(token.length > 0 ? token : undefined);
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}

export async function getGitHubToken(
  lookup: GitHubSessionLookup = lookupGitHubSession,
  fallback: GitHubTokenFallbackOptions = {},
): Promise<string | undefined> {
  for (const scopes of GITHUB_AUTH_SCOPES) {
    try {
      const session = await lookup(scopes);
      if (
        session !== undefined &&
        typeof session.accessToken === 'string' &&
        session.accessToken.length > 0
      ) {
        return session.accessToken;
      }
    } catch {
      // Try the next scope set.
    }
  }
  const envToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (typeof envToken === 'string' && envToken.trim().length > 0) {
    return envToken.trim();
  }
  const localDirs = fallback.localDirs ?? copilotLocalConfigDirs();
  const localToken = await readCopilotLocalToken(localDirs);
  if (localToken !== undefined) {
    return localToken;
  }
  const ghRunner = fallback.runGhToken ?? runGhAuthToken;
  try {
    const ghToken = await ghRunner();
    if (typeof ghToken === 'string' && ghToken.trim().length > 0) {
      return ghToken.trim();
    }
  } catch {
    // Ignore gh CLI failures.
  }
  return undefined;
}
const SESSION_EXPIRED_MESSAGE = 'GitHub session expired — sign in again';
const SCHEMA_CHANGED_MESSAGE = 'Schema changed';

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

function planLabelFor(plan: string | undefined): string | undefined {
  if (plan === undefined) {
    return undefined;
  }
  const normalized = plan.trim();
  if (normalized.length === 0) {
    return undefined;
  }
  switch (normalized.toLowerCase()) {
    case 'individual':
      return 'Individual';
    case 'business':
      return 'Business';
    case 'enterprise':
      return 'Enterprise';
    case 'pro_plus':
    case 'pro-plus':
    case 'proplus':
      return 'Pro+';
    default:
      return normalized;
  }
}

function parseSnapshotBucket(
  snapshot: Record<string, unknown>,
  def: (typeof QUOTA_SNAPSHOT_DEFS)[number],
  resetAt: number | undefined,
): QuotaBucket | undefined {
  const unlimited = snapshot['unlimited'] === true || snapshot['is_unlimited'] === true;
  const entitlement = pickNumber(snapshot, ['entitlement', 'limit', 'total']);
  const remaining = pickNumber(snapshot, ['remaining']);

  let remainingPercent: number | undefined;
  if (unlimited) {
    remainingPercent = 100;
  } else {
    const percent = pickNumber(snapshot, [
      'percent_remaining',
      'percentRemaining',
      'remaining_percent',
      'remainingPercent',
    ]);
    if (percent !== undefined) {
      remainingPercent = clampPercent(percent);
    } else if (remaining !== undefined && entitlement !== undefined && entitlement > 0) {
      remainingPercent = clampPercent((remaining / entitlement) * 100);
    }
  }
  if (remainingPercent === undefined) {
    return undefined;
  }

  const bucket: QuotaBucket = {
    id: def.id,
    label: def.label,
    remainingPercent,
  };

  const directUsed = pickNumber(snapshot, ['used', 'used_count', 'usedCount']);
  let used: number | undefined;
  if (directUsed !== undefined) {
    used = directUsed;
  } else if (!unlimited && entitlement !== undefined && remaining !== undefined) {
    used = Math.max(0, entitlement - remaining);
  }
  if (used !== undefined) {
    bucket.used = used;
  }
  if (entitlement !== undefined) {
    bucket.limit = entitlement;
  }
  if (def.key === 'premium_interactions' || entitlement !== undefined) {
    bucket.unit = 'requests';
  }
  if (resetAt !== undefined) {
    bucket.resetsAt = resetAt;
  }
  return bucket;
}

export class CopilotAdapter implements QuotaAdapter {
  readonly id = 'copilot' as const;
  readonly name = 'GitHub Copilot';
  readonly shortName = 'Copilot';
  readonly isLocalIpc = false;

  async detect(ctx: AdapterContext): Promise<boolean> {
    try {
      return (await getGitHubToken()) !== undefined;
    } catch (error) {
      ctx.log('warn', `Copilot detection failed: ${describeAdapterError(error)}`);
      return false;
    }
  }

  async fetch(ctx: AdapterContext, signal: AbortSignal): Promise<ProviderSnapshot> {
    try {
      let token: string | undefined;
      try {
        token = await getGitHubToken();
      } catch {
        return this.errorSnapshot('Could not read GitHub session');
      }
      if (token === undefined) {
        return this.baseSnapshot('unconfigured', [], SIGN_IN_HINT);
      }

      const payload = await requestJson<unknown>(COPILOT_USER_URL, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'Editor-Plugin-Version': 'copilot-chat/0.24.0',
          'Copilot-Integration-Id': 'vscode-chat',
          'User-Agent': 'TokenGauge/1.0.0',
        },
        signal,
        timeoutMs: 4_500,
      });

      return this.parsePayload(payload);
    } catch (error) {
      if (error instanceof HttpRequestError) {
        if (error.isAuthError || error.statusCode === 401 || error.statusCode === 403) {
          return this.errorSnapshot(SESSION_EXPIRED_MESSAGE);
        }
        if (error.isRateLimited || error.statusCode === 429) {
          return this.errorSnapshot('GitHub rate limit reached — showing cached data');
        }
        if (error.isTimeout) {
          return this.errorSnapshot('GitHub Copilot request timed out');
        }
        if (error.statusCode !== undefined) {
          return this.errorSnapshot(`GitHub Copilot request failed (HTTP ${error.statusCode})`);
        }
        return this.errorSnapshot('GitHub Copilot is unreachable');
      }
      return this.errorSnapshot(describeAdapterError(error));
    }
  }

  parsePayload(payload: unknown): ProviderSnapshot {
    const record = isRecord(payload) ? payload : undefined;
    if (record === undefined) {
      return this.errorSnapshot(SCHEMA_CHANGED_MESSAGE);
    }
    const snapshotsRaw = record['quota_snapshots'] ?? record['quotaSnapshots'];
    const snapshots = isRecord(snapshotsRaw) ? snapshotsRaw : undefined;
    if (snapshots === undefined) {
      return this.errorSnapshot(SCHEMA_CHANGED_MESSAGE);
    }

    const resetAt = parseTimestampMs(
      pickRaw(record, ['quota_reset_date', 'quota_reset_date_utc', 'quotaResetDate', 'reset_date']),
    );
    const plan = pickString(record, ['copilot_plan', 'copilotPlan', 'plan']);
    const planLabel = planLabelFor(plan);

    const buckets: QuotaBucket[] = [];
    for (const def of QUOTA_SNAPSHOT_DEFS) {
      const rawSnapshot = snapshots[def.key] ?? snapshots[def.camel];
      if (!isRecord(rawSnapshot)) {
        continue;
      }
      const bucket = parseSnapshotBucket(rawSnapshot, def, resetAt);
      if (bucket !== undefined) {
        buckets.push(bucket);
      }
    }

    if (buckets.length === 0) {
      return this.errorSnapshot(SCHEMA_CHANGED_MESSAGE);
    }

    let primaryPercent: number | undefined;
    for (const bucket of buckets) {
      const percent = clampPercent(bucket.remainingPercent);
      if (primaryPercent === undefined || percent < primaryPercent) {
        primaryPercent = percent;
      }
    }

    const snapshot = this.baseSnapshot('ok', buckets);
    if (primaryPercent !== undefined) {
      snapshot.primaryPercent = primaryPercent;
    }
    if (resetAt !== undefined) {
      snapshot.primaryResetAt = resetAt;
    }
    if (planLabel !== undefined) {
      snapshot.planLabel = planLabel;
    }
    return snapshot;
  }

  private baseSnapshot(
    status: ProviderStatus,
    buckets: QuotaBucket[],
    errorMessage?: string,
  ): ProviderSnapshot {
    const snapshot: ProviderSnapshot = {
      id: this.id,
      name: this.name,
      shortName: this.shortName,
      status,
      buckets,
      fetchedAt: Date.now(),
    };
    if (errorMessage !== undefined) {
      snapshot.errorMessage = errorMessage;
    }
    return snapshot;
  }

  private errorSnapshot(message: string): ProviderSnapshot {
    return this.baseSnapshot('error', [], message);
  }
}
