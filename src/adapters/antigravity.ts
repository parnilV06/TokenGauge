import { execFile as execFileCallback, type ExecFileOptions } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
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

const CACHE_KEY = 'ag.endpoint';
const PRIMARY_RPC_PATH =
  '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
const FALLBACK_RPC_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
const SCHEMA_CHANGED_MESSAGE = 'Antigravity schema changed — check for TokenGauge update';
const NOT_RUNNING_MESSAGE = 'Antigravity not running';
const COMMAND_TIMEOUT_MS = 2_000;
const RPC_TIMEOUT_MS = 4_500;
const PROBE_TIMEOUT_MS = 1_500;
const MAX_CANDIDATES = 3;
const MAX_PORTS_PER_CANDIDATE = 4;
const MAX_HUB_FILES = 10;

const MODEL_KEYS: readonly string[] = [
  'userModelQuotas',
  'user_model_quotas',
  'modelQuotas',
  'model_quotas',
  'modelConfigs',
  'model_configs',
  'models',
];
const CREDIT_KEYS: readonly string[] = [
  'promptCredits',
  'prompt_credits',
  'promptCredit',
  'prompt_credit',
  'flowCredits',
  'flow_credits',
  'flowCredit',
  'flow_credit',
];
const RESET_KEYS: readonly string[] = [
  'resetsAt',
  'resets_at',
  'resetAt',
  'reset_at',
  'resetTime',
  'reset_time',
  'resetTimestamp',
  'reset_timestamp',
  'expiryTime',
  'expiry_time',
  'nextResetTime',
  'next_reset_time',
];
const PLAN_KEYS: readonly string[] = [
  'planLabel',
  'plan_label',
  'planName',
  'plan_name',
  'planTier',
  'plan_tier',
  'subscriptionTier',
  'subscription_tier',
  'userTier',
  'user_tier',
  'tier',
];
const NESTED_QUOTA_KEYS: readonly string[] = [
  'quota',
  'quotaInfo',
  'quota_info',
  'quotaStatus',
  'quota_status',
  'rateLimit',
  'rate_limit',
  'usage',
  'window',
  'modelQuota',
  'model_quota',
  'limitInfo',
  'limit_info',
];
const USED_KEYS: readonly string[] = [
  'used',
  'usedCount',
  'used_count',
  'usedTokens',
  'used_tokens',
  'usedQuota',
  'used_quota',
  'usage',
];
const LIMIT_KEYS: readonly string[] = [
  'limit',
  'total',
  'entitlement',
  'quotaLimit',
  'quota_limit',
  'max',
  'capacity',
];

type AntigravityProtocol = 'https' | 'http';

interface AntigravityEndpoint {
  pid: number;
  port: number;
  protocol: AntigravityProtocol;
  csrfToken: string;
}

interface HubCandidate {
  pid: number;
  httpsPort?: number | undefined;
  httpPort?: number | undefined;
  csrfToken: string;
}

interface HubFileEntry {
  filePath: string;
  mtimeMs: number;
}

export interface HubDiscoveryOptions {
  dirs?: readonly string[] | undefined;
  isAlive?: ((pid: number) => boolean) | undefined;
}

interface ProcessCandidate {
  pid: number;
  commandLine: string;
}

interface EndpointAttempt {
  snapshot: ProviderSnapshot;
  responded: boolean;
}

interface KeyedEntry {
  key: string;
  value: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function runCommand(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const options: ExecFileOptions = {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
      ...(signal !== undefined ? { signal } : {}),
    };
    try {
      execFileCallback(command, [...args], options, (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        resolve(String(stdout));
      });
    } catch {
      resolve(undefined);
    }
  });
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function hubDirectories(): string[] {
  const home = os.homedir();
  return [
    path.join(home, '.gemini', 'antigravity', 'daemon'),
    path.join(home, '.gemini', 'antigravity-ide', 'daemon'),
  ];
}

function endpointBaseUrl(endpoint: AntigravityEndpoint): string {
  return `${endpoint.protocol}://127.0.0.1:${endpoint.port}`;
}

function readCachedEndpoint(ctx: AdapterContext): AntigravityEndpoint | undefined {
  const raw = ctx.globalState.get<unknown>(CACHE_KEY);
  if (!isRecord(raw)) {
    return undefined;
  }
  const pid = raw['pid'];
  const port = raw['port'];
  const csrfToken = raw['csrfToken'];
  const protocolRaw = raw['protocol'];
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  if (!isValidPort(port)) {
    return undefined;
  }
  if (typeof csrfToken !== 'string' || csrfToken.length === 0) {
    return undefined;
  }
  let protocol: AntigravityProtocol = 'https';
  if (protocolRaw !== undefined) {
    if (protocolRaw !== 'https' && protocolRaw !== 'http') {
      return undefined;
    }
    protocol = protocolRaw;
  }
  return { pid, port, protocol, csrfToken };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function parseHubMetadata(raw: unknown): HubCandidate | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const pid = pickNumber(raw, ['pid']);
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  const csrfToken = pickString(raw, ['csrfToken', 'csrf_token']);
  if (csrfToken === undefined || csrfToken.length === 0) {
    return undefined;
  }
  const httpsPortRaw = pickNumber(raw, ['httpsPort', 'https_port']);
  const httpPortRaw = pickNumber(raw, ['httpPort', 'http_port']);
  const httpsPort = isValidPort(httpsPortRaw) ? httpsPortRaw : undefined;
  const httpPort = isValidPort(httpPortRaw) ? httpPortRaw : undefined;
  if (httpsPort === undefined && httpPort === undefined) {
    return undefined;
  }
  const candidate: HubCandidate = { pid, csrfToken };
  if (httpsPort !== undefined) {
    candidate.httpsPort = httpsPort;
  }
  if (httpPort !== undefined) {
    candidate.httpPort = httpPort;
  }
  return candidate;
}

async function listHubFiles(dirs: readonly string[]): Promise<HubFileEntry[]> {
  const entries: HubFileEntry[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      const dirents = await readdir(dir, { withFileTypes: true });
      names = dirents
        .filter(
          (entry) =>
            entry.isFile() && entry.name.startsWith('hub_') && entry.name.endsWith('.json'),
        )
        .map((entry) => entry.name);
    } catch {
      // Directory is absent or unreadable.
      continue;
    }
    for (const name of names) {
      const filePath = path.join(dir, name);
      try {
        const info = await stat(filePath);
        entries.push({ filePath, mtimeMs: info.mtimeMs });
      } catch {
        // File disappeared or is unreadable.
      }
    }
  }
  entries.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return entries.slice(0, MAX_HUB_FILES);
}

export async function discoverFromHubFiles(
  options: HubDiscoveryOptions = {},
): Promise<AntigravityEndpoint[]> {
  const dirs = options.dirs ?? hubDirectories();
  const isAlive = options.isAlive ?? isPidAlive;
  const files = await listHubFiles(dirs);
  const endpoints: AntigravityEndpoint[] = [];
  for (const file of files) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(file.filePath, 'utf8'));
    } catch {
      continue;
    }
    const candidate = parseHubMetadata(raw);
    if (candidate === undefined || !isAlive(candidate.pid)) {
      continue;
    }
    if (candidate.httpsPort !== undefined) {
      endpoints.push({
        pid: candidate.pid,
        port: candidate.httpsPort,
        protocol: 'https',
        csrfToken: candidate.csrfToken,
      });
    }
    if (candidate.httpPort !== undefined) {
      endpoints.push({
        pid: candidate.pid,
        port: candidate.httpPort,
        protocol: 'http',
        csrfToken: candidate.csrfToken,
      });
    }
  }
  return endpoints;
}

function isAntigravityLanguageServer(commandLine: string): boolean {
  if (!/language_server/i.test(commandLine)) {
    return false;
  }
  return /antigravity/i.test(commandLine) || /\bagy\b/i.test(commandLine);
}

function extractCsrfFromCommandLine(commandLine: string): string | undefined {
  const match = /--csrf_token(?:=|\s+)([A-Za-z0-9_-]+)/.exec(commandLine);
  return match?.[1];
}

function extractPort(address: string): number | undefined {
  const match = /:(\d+)$/.exec(address.trim());
  const text = match?.[1];
  if (text === undefined) {
    return undefined;
  }
  const port = Number(text);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

function isLocalAddress(address: string): boolean {
  const trimmed = address.trim();
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= 0) {
    return false;
  }
  const host = trimmed.startsWith('[') ? trimmed.slice(0, lastColon) : trimmed.slice(0, lastColon);
  return (
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '[::1]' ||
    host === '[::]' ||
    host === '::1' ||
    host === '::' ||
    host === '*'
  );
}

async function listUnixCandidates(signal: AbortSignal | undefined): Promise<ProcessCandidate[]> {
  const output = await runCommand('ps', ['-ax', '-o', 'pid=,command='], signal);
  if (output === undefined) {
    return [];
  }
  const candidates: ProcessCandidate[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    const pidText = match?.[1];
    const commandLine = match?.[2];
    if (pidText === undefined || commandLine === undefined) {
      continue;
    }
    const pid = Number(pidText);
    if (!Number.isInteger(pid) || pid <= 0) {
      continue;
    }
    if (!isAntigravityLanguageServer(commandLine)) {
      continue;
    }
    candidates.push({ pid, commandLine });
  }
  return candidates;
}

async function listWindowsCandidates(signal: AbortSignal | undefined): Promise<ProcessCandidate[]> {
  const candidates: ProcessCandidate[] = [];
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name LIKE '%language_server%'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
  const output = await runCommand(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    signal,
  );
  if (output !== undefined) {
    try {
      const parsed: unknown = JSON.parse(output.trim());
      const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!isRecord(item)) {
          continue;
        }
        const pid = pickNumber(item, ['ProcessId', 'processId']);
        const commandLine = pickString(item, ['CommandLine', 'commandLine']) ?? '';
        if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
          continue;
        }
        if (!isAntigravityLanguageServer(commandLine)) {
          continue;
        }
        candidates.push({ pid, commandLine });
      }
    } catch {
      // Fall through to the WMIC fallback below.
    }
  }
  if (candidates.length > 0) {
    return candidates;
  }

  const wmicOutput = await runCommand(
    'wmic',
    [
      'process',
      'where',
      "name like '%language_server%'",
      'get',
      'ProcessId,CommandLine',
      '/format:list',
    ],
    signal,
  );
  if (wmicOutput === undefined) {
    return candidates;
  }
  let currentPid: number | undefined;
  let currentCommandLine = '';
  const flush = (): void => {
    if (currentPid !== undefined && isAntigravityLanguageServer(currentCommandLine)) {
      candidates.push({ pid: currentPid, commandLine: currentCommandLine });
    }
    currentPid = undefined;
    currentCommandLine = '';
  };
  for (const line of wmicOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      flush();
      continue;
    }
    const pidMatch = /^ProcessId=(\d+)$/i.exec(trimmed);
    const pidText = pidMatch?.[1];
    if (pidText !== undefined) {
      currentPid = Number(pidText);
      continue;
    }
    const cmdMatch = /^CommandLine=(.*)$/i.exec(trimmed);
    if (cmdMatch !== null) {
      currentCommandLine = cmdMatch[1] ?? '';
    }
  }
  flush();
  return candidates;
}

async function listProcessCandidates(
  signal: AbortSignal | undefined,
): Promise<ProcessCandidate[]> {
  const raw =
    process.platform === 'win32'
      ? await listWindowsCandidates(signal)
      : await listUnixCandidates(signal);
  const seen = new Set<number>();
  const candidates: ProcessCandidate[] = [];
  for (const candidate of raw) {
    if (seen.has(candidate.pid)) {
      continue;
    }
    seen.add(candidate.pid);
    candidates.push(candidate);
  }
  return candidates;
}

async function getProcessEnvToken(
  pid: number,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  if (process.platform === 'linux') {
    try {
      const environ = await readFile(`/proc/${pid}/environ`, 'utf8');
      for (const entry of environ.split('\0')) {
        if (entry.startsWith('ANTIGRAVITY_SERVER_CSRF_TOKEN=')) {
          const value = entry.slice('ANTIGRAVITY_SERVER_CSRF_TOKEN='.length).trim();
          if (value.length > 0) {
            return value;
          }
        }
      }
    } catch {
      // Environment is not readable for this process.
    }
    return undefined;
  }
  if (process.platform === 'darwin') {
    const output = await runCommand('ps', ['eww', '-p', String(pid)], signal);
    if (output !== undefined) {
      const match = /ANTIGRAVITY_SERVER_CSRF_TOKEN=([A-Za-z0-9_-]+)/.exec(output);
      const token = match?.[1];
      if (token !== undefined) {
        return token;
      }
    }
  }
  return undefined;
}

async function resolveWindowsPorts(
  pid: number,
  signal: AbortSignal | undefined,
): Promise<number[]> {
  const output = await runCommand('netstat', ['-ano', '-p', 'TCP'], signal);
  if (output === undefined) {
    return [];
  }
  const ports: number[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*TCP\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/i.exec(line);
    if (match === null) {
      continue;
    }
    const local = match[1] ?? '';
    const foreign = match[2] ?? '';
    const state = match[3] ?? '';
    const ownerPid = Number(match[4]);
    if (ownerPid !== pid) {
      continue;
    }
    const listening = state.toUpperCase() === 'LISTENING' || /:0$/.test(foreign);
    if (!listening || !isLocalAddress(local)) {
      continue;
    }
    const port = extractPort(local);
    if (port !== undefined) {
      ports.push(port);
    }
  }
  return ports;
}

async function resolveUnixPorts(pid: number, signal: AbortSignal | undefined): Promise<number[]> {
  const ports: number[] = [];
  const lsofOutput = await runCommand(
    'lsof',
    ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'],
    signal,
  );
  if (lsofOutput !== undefined) {
    for (const line of lsofOutput.split(/\r?\n/)) {
      if (!line.startsWith('n')) {
        continue;
      }
      const address = line.slice(1);
      if (!isLocalAddress(address)) {
        continue;
      }
      const port = extractPort(address);
      if (port !== undefined) {
        ports.push(port);
      }
    }
  }
  if (ports.length > 0) {
    return ports;
  }

  const ssOutput = await runCommand('ss', ['-ltnp'], signal);
  if (ssOutput === undefined) {
    return ports;
  }
  const pidPattern = new RegExp(`pid=${pid}(?:,|\\))`);
  for (const line of ssOutput.split(/\r?\n/)) {
    if (!pidPattern.test(line)) {
      continue;
    }
    const parts = line.trim().split(/\s+/);
    const local = parts[3];
    if (local === undefined || !isLocalAddress(local)) {
      continue;
    }
    const port = extractPort(local);
    if (port !== undefined) {
      ports.push(port);
    }
  }
  return ports;
}

async function resolvePorts(pid: number, signal: AbortSignal | undefined): Promise<number[]> {
  const ports =
    process.platform === 'win32'
      ? await resolveWindowsPorts(pid, signal)
      : await resolveUnixPorts(pid, signal);
  return Array.from(new Set(ports)).slice(0, MAX_PORTS_PER_CANDIDATE);
}

async function discoverEndpoints(signal: AbortSignal | undefined): Promise<AntigravityEndpoint[]> {
  const hubEndpoints = await discoverFromHubFiles();
  if (hubEndpoints.length > 0) {
    return hubEndpoints;
  }

  const candidates = await listProcessCandidates(signal);
  const endpoints: AntigravityEndpoint[] = [];
  for (const candidate of candidates.slice(0, MAX_CANDIDATES)) {
    if (signal?.aborted) {
      break;
    }
    let token = extractCsrfFromCommandLine(candidate.commandLine);
    if (token === undefined) {
      token = await getProcessEnvToken(candidate.pid, signal);
    }
    if (token === undefined) {
      const ownToken = process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;
      if (typeof ownToken === 'string' && ownToken.trim().length > 0) {
        token = ownToken.trim();
      }
    }
    if (token === undefined) {
      continue;
    }
    const ports = await resolvePorts(candidate.pid, signal);
    for (const port of ports) {
      endpoints.push({ pid: candidate.pid, port, protocol: 'https', csrfToken: token });
    }
  }
  return endpoints;
}

async function probeEndpoint(endpoint: AntigravityEndpoint): Promise<boolean> {
  try {
    await requestJson<unknown>(`${endpointBaseUrl(endpoint)}${FALLBACK_RPC_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Codeium-Csrf-Token': endpoint.csrfToken,
        'Connect-Protocol-Version': '1',
      },
      body: '{}',
      timeoutMs: PROBE_TIMEOUT_MS,
      allowSelfSignedLocalhost: endpoint.protocol === 'https',
    });
    return true;
  } catch {
    return false;
  }
}

function pickRawFrom(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
      return record[key];
    }
  }
  for (const nested of nestedRecords(record)) {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(nested, key) && nested[key] !== undefined) {
        return nested[key];
      }
    }
  }
  return undefined;
}

function nestedRecords(record: Record<string, unknown>): Record<string, unknown>[] {
  const nested: Record<string, unknown>[] = [];
  for (const key of NESTED_QUOTA_KEYS) {
    const value = record[key];
    if (isRecord(value)) {
      nested.push(value);
    }
  }
  return nested;
}

function pickNumberFrom(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  const direct = pickNumber(record, keys);
  if (direct !== undefined) {
    return direct;
  }
  for (const nested of nestedRecords(record)) {
    const value = pickNumber(nested, keys);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function extractRemainingPercent(record: Record<string, unknown>): number | undefined {
  const fraction = pickNumberFrom(record, ['remainingFraction', 'remaining_fraction']);
  if (fraction !== undefined) {
    return clampPercent(fraction <= 1 ? fraction * 100 : fraction);
  }

  const percent = pickNumberFrom(record, [
    'remainingPercent',
    'remaining_percent',
    'percentRemaining',
    'percent_remaining',
    'remainingPct',
    'remaining_pct',
    'remaining_percentage',
  ]);
  if (percent !== undefined) {
    return clampPercent(percent);
  }

  const usedPercent = pickNumberFrom(record, [
    'usedPercent',
    'used_percent',
    'utilization',
    'utilizationPercent',
    'utilization_percent',
  ]);
  if (usedPercent !== undefined) {
    const normalized = usedPercent <= 1 ? usedPercent * 100 : usedPercent;
    return clampPercent(100 - normalized);
  }

  const remaining = pickNumberFrom(record, [
    'remaining',
    'remainingQuota',
    'remaining_quota',
    'available',
    'remainingCredits',
    'remaining_credits',
  ]);
  const limit = pickNumberFrom(record, LIMIT_KEYS);
  if (remaining !== undefined && limit !== undefined && limit > 0) {
    return clampPercent((remaining / limit) * 100);
  }
  return undefined;
}

function extractResetTimestamp(record: Record<string, unknown>): number | undefined {
  return parseTimestampMs(pickRawFrom(record, RESET_KEYS));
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

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug : 'quota';
}

function parseModelBucket(
  item: Record<string, unknown>,
  seenIds: Set<string>,
): QuotaBucket | undefined {
  const label = pickString(item, [
    'displayName',
    'display_name',
    'modelName',
    'model_name',
    'name',
    'label',
    'modelId',
    'model_id',
    'model',
    'id',
  ]);
  if (label === undefined) {
    return undefined;
  }
  const percent = extractRemainingPercent(item);
  if (percent === undefined) {
    return undefined;
  }
  const id = slugify(label);
  if (seenIds.has(id)) {
    return undefined;
  }
  seenIds.add(id);

  const bucket: QuotaBucket = {
    id,
    label,
    group: 'Models',
    remainingPercent: percent,
  };
  const resetsAt = extractResetTimestamp(item);
  if (resetsAt !== undefined) {
    bucket.resetsAt = resetsAt;
  }
  const used = pickNumberFrom(item, USED_KEYS);
  const limit = pickNumberFrom(item, LIMIT_KEYS);
  if (used !== undefined) {
    bucket.used = used;
  }
  if (limit !== undefined) {
    bucket.limit = limit;
  }
  return bucket;
}

function parseCreditBucket(
  key: string,
  value: unknown,
  seenIds: Set<string>,
): QuotaBucket | undefined {
  const isPrompt = key.toLowerCase().startsWith('prompt');
  const id = isPrompt ? 'prompt-credits' : 'flow-credits';
  if (seenIds.has(id)) {
    return undefined;
  }

  let percent: number | undefined;
  let resetsAt: number | undefined;
  let used: number | undefined;
  let limit: number | undefined;
  if (typeof value === 'number' && Number.isFinite(value)) {
    percent = clampPercent(value <= 1 ? value * 100 : value);
  } else if (isRecord(value)) {
    percent = extractRemainingPercent(value);
    resetsAt = extractResetTimestamp(value);
    used = pickNumberFrom(value, USED_KEYS);
    limit = pickNumberFrom(value, LIMIT_KEYS);
  }
  if (percent === undefined) {
    return undefined;
  }
  seenIds.add(id);

  const bucket: QuotaBucket = {
    id,
    label: isPrompt ? 'Prompt Credits' : 'Flow Credits',
    group: 'Credits',
    remainingPercent: percent,
  };
  if (resetsAt !== undefined) {
    bucket.resetsAt = resetsAt;
  }
  if (used !== undefined) {
    bucket.used = used;
  }
  if (limit !== undefined) {
    bucket.limit = limit;
  }
  return bucket;
}

function extractPlanLabel(root: unknown): string | undefined {
  for (const entry of findEntriesByKeys(root, PLAN_KEYS)) {
    const value = entry.value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    } else if (isRecord(value)) {
      const nested = pickString(value, ['label', 'name', 'displayName', 'display_name', 'tier', 'title']);
      if (nested !== undefined) {
        return nested;
      }
    }
  }
  return undefined;
}

interface GroupBucketEntry {
  bucket: QuotaBucket;
  windowRank: number;
}

interface ParsedGroups {
  buckets: QuotaBucket[];
  entries: GroupBucketEntry[];
  planHint: string | undefined;
}

function roundPercent(value: number): number {
  const clamped = clampPercent(value);
  return Math.min(100, Math.max(0, Math.round(clamped * 10) / 10));
}

function windowLabelFor(windowRaw: string | undefined): string | undefined {
  if (windowRaw === undefined) {
    return undefined;
  }
  switch (windowRaw.trim().toLowerCase()) {
    case '5h':
      return '5h Limit';
    case 'weekly':
      return 'Weekly Limit';
    case 'daily':
      return 'Daily Limit';
    default:
      return undefined;
  }
}

function windowRankFor(windowRaw: string | undefined): number {
  switch ((windowRaw ?? '').trim().toLowerCase()) {
    case '5h':
      return 0;
    case 'daily':
      return 1;
    case 'weekly':
      return 2;
    default:
      return 3;
  }
}

function extractModelHint(groups: readonly Record<string, unknown>[]): string | undefined {
  for (const group of groups) {
    const description = pickString(group, [
      'description',
      'groupDescription',
      'group_description',
    ]);
    if (description === undefined) {
      continue;
    }
    const match = /models within this group:\s*(.+)$/i.exec(description);
    const hint = match?.[1]?.trim();
    if (hint !== undefined && hint.length > 0) {
      return hint;
    }
  }
  return undefined;
}

function parseGroupBuckets(
  payload: unknown,
  seenIds: Set<string>,
): ParsedGroups | undefined {
  const groups: Record<string, unknown>[] = [];
  for (const entry of findEntriesByKeys(payload, ['groups'])) {
    if (!Array.isArray(entry.value)) {
      continue;
    }
    for (const item of entry.value) {
      if (isRecord(item)) {
        groups.push(item);
      }
    }
  }
  if (groups.length === 0) {
    return undefined;
  }

  const entries: GroupBucketEntry[] = [];
  const buckets: QuotaBucket[] = [];
  const multipleGroups = groups.length > 1;
  for (const group of groups) {
    const groupName = pickString(group, ['displayName', 'display_name', 'name', 'title']);
    const bucketItems = group['buckets'];
    if (!Array.isArray(bucketItems)) {
      continue;
    }
    for (const item of bucketItems) {
      if (!isRecord(item)) {
        continue;
      }
      const windowRaw = pickString(item, ['window']);
      const displayName = pickString(item, ['displayName', 'display_name']);
      const bucketId = pickString(item, ['bucketId', 'bucket_id', 'id']);
      const baseLabel = windowLabelFor(windowRaw) ?? displayName ?? bucketId;
      if (baseLabel === undefined) {
        continue;
      }

      let percent: number;
      const fraction = pickNumber(item, ['remainingFraction', 'remaining_fraction']);
      if (fraction !== undefined) {
        percent = roundPercent(fraction <= 1 ? fraction * 100 : fraction);
      } else {
        const extracted = extractRemainingPercent(item);
        if (extracted === undefined) {
          continue;
        }
        percent = roundPercent(extracted);
      }

      const baseId = slugify(bucketId ?? displayName ?? baseLabel);
      let id = baseId;
      let suffix = 2;
      while (seenIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
      seenIds.add(id);

      const label =
        multipleGroups && groupName !== undefined ? `${groupName} · ${baseLabel}` : baseLabel;
      const bucket: QuotaBucket = {
        id,
        label,
        group: 'Models',
        remainingPercent: percent,
      };
      const resetsAt = parseTimestampMs(pickRawFrom(item, RESET_KEYS));
      if (resetsAt !== undefined) {
        bucket.resetsAt = resetsAt;
      }
      buckets.push(bucket);
      entries.push({ bucket, windowRank: windowRankFor(windowRaw) });
    }
  }
  if (buckets.length === 0) {
    return undefined;
  }
  return { buckets, entries, planHint: extractModelHint(groups) };
}

export class AntigravityAdapter implements QuotaAdapter {
  readonly id = 'antigravity' as const;
  readonly name = 'Antigravity';
  readonly shortName = 'AG';
  readonly isLocalIpc = true;

  async detect(ctx: AdapterContext): Promise<boolean> {
    try {
      const cached = readCachedEndpoint(ctx);
      if (cached !== undefined && isPidAlive(cached.pid)) {
        const responsive = await probeEndpoint(cached);
        if (responsive) {
          return true;
        }
        await ctx.globalState.update(CACHE_KEY, undefined);
      }
      const endpoints = await discoverEndpoints(undefined);
      return endpoints.length > 0;
    } catch (error) {
      ctx.log('warn', `Antigravity detection failed: ${describeAdapterError(error)}`);
      return false;
    }
  }

  async fetch(ctx: AdapterContext, signal: AbortSignal): Promise<ProviderSnapshot> {
    try {
      const cached = readCachedEndpoint(ctx);
      if (cached !== undefined) {
        if (isPidAlive(cached.pid)) {
          const attempt = await this.queryEndpoint(cached, signal);
          if (attempt.responded) {
            if (attempt.snapshot.status === 'ok') {
              return attempt.snapshot;
            }
            if (attempt.snapshot.errorMessage === SCHEMA_CHANGED_MESSAGE) {
              return attempt.snapshot;
            }
          }
        }
        await ctx.globalState.update(CACHE_KEY, undefined);
      }

      if (signal.aborted) {
        return this.errorSnapshot('Antigravity request cancelled');
      }

      const endpoints = await discoverEndpoints(signal);
      if (endpoints.length === 0) {
        return this.unconfiguredSnapshot();
      }

      let lastResponded: ProviderSnapshot | undefined;
      for (const endpoint of endpoints) {
        if (signal.aborted) {
          break;
        }
        const attempt = await this.queryEndpoint(endpoint, signal);
        if (!attempt.responded) {
          continue;
        }
        lastResponded = attempt.snapshot;
        if (attempt.snapshot.status === 'ok') {
          await ctx.globalState.update(CACHE_KEY, endpoint);
          return attempt.snapshot;
        }
        if (attempt.snapshot.errorMessage === SCHEMA_CHANGED_MESSAGE) {
          return attempt.snapshot;
        }
      }

      if (lastResponded !== undefined) {
        return lastResponded;
      }
      return signal.aborted
        ? this.errorSnapshot('Antigravity request cancelled')
        : this.unconfiguredSnapshot();
    } catch (error) {
      return this.errorSnapshot(describeAdapterError(error));
    }
  }

  private async queryEndpoint(
    endpoint: AntigravityEndpoint,
    signal: AbortSignal,
  ): Promise<EndpointAttempt> {
    try {
      const payload = await this.callRpc(PRIMARY_RPC_PATH, endpoint, signal);
      return { responded: true, snapshot: this.parsePayload(payload) };
    } catch (error) {
      if (
        error instanceof HttpRequestError &&
        (error.statusCode === 404 || error.statusCode === 501)
      ) {
        try {
          const payload = await this.callRpc(FALLBACK_RPC_PATH, endpoint, signal);
          return { responded: true, snapshot: this.parsePayload(payload) };
        } catch (fallbackError) {
          if (
            fallbackError instanceof HttpRequestError &&
            (fallbackError.statusCode === 404 || fallbackError.statusCode === 501)
          ) {
            return { responded: true, snapshot: this.errorSnapshot(SCHEMA_CHANGED_MESSAGE) };
          }
          return this.attemptFromError(fallbackError);
        }
      }
      return this.attemptFromError(error);
    }
  }

  private callRpc(
    path: string,
    endpoint: AntigravityEndpoint,
    signal: AbortSignal,
  ): Promise<unknown> {
    return requestJson<unknown>(`${endpointBaseUrl(endpoint)}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Codeium-Csrf-Token': endpoint.csrfToken,
        'Connect-Protocol-Version': '1',
      },
      body: '{}',
      timeoutMs: RPC_TIMEOUT_MS,
      signal,
      allowSelfSignedLocalhost: endpoint.protocol === 'https',
    });
  }

  private attemptFromError(error: unknown): EndpointAttempt {
    if (error instanceof HttpRequestError) {
      if (error.isAuthError || error.statusCode === 401 || error.statusCode === 403) {
        return {
          responded: true,
          snapshot: this.errorSnapshot('Antigravity authentication failed — restart Antigravity'),
        };
      }
      if (error.isRateLimited) {
        return { responded: true, snapshot: this.errorSnapshot('Antigravity is rate limited') };
      }
      if (error.statusCode !== undefined) {
        return {
          responded: true,
          snapshot: this.errorSnapshot(`Antigravity request failed (HTTP ${error.statusCode})`),
        };
      }
      if (error.isTimeout) {
        return { responded: false, snapshot: this.errorSnapshot('Antigravity request timed out') };
      }
      return { responded: false, snapshot: this.errorSnapshot(NOT_RUNNING_MESSAGE) };
    }
    return { responded: false, snapshot: this.errorSnapshot(NOT_RUNNING_MESSAGE) };
  }

  parsePayload(payload: unknown): ProviderSnapshot {
    const seenIds = new Set<string>();
    const groups = parseGroupBuckets(payload, seenIds);
    if (groups !== undefined) {
      let selected: GroupBucketEntry | undefined;
      for (const entry of groups.entries) {
        const percent = entry.bucket.remainingPercent;
        if (
          selected === undefined ||
          percent < selected.bucket.remainingPercent ||
          (percent === selected.bucket.remainingPercent &&
            entry.windowRank < selected.windowRank)
        ) {
          selected = entry;
        }
      }
      const snapshot = this.baseSnapshot('ok', groups.buckets);
      if (selected !== undefined) {
        snapshot.primaryPercent = selected.bucket.remainingPercent;
        const resetsAt = selected.bucket.resetsAt;
        if (typeof resetsAt === 'number' && Number.isFinite(resetsAt)) {
          snapshot.primaryResetAt = resetsAt;
        }
      }
      const planLabel = extractPlanLabel(payload) ?? groups.planHint;
      if (planLabel !== undefined) {
        snapshot.planLabel = planLabel;
      }
      return snapshot;
    }

    const buckets: QuotaBucket[] = [];

    const modelItems: unknown[] = [];
    const modelEntries = findEntriesByKeys(payload, MODEL_KEYS).sort(
      (left, right) => MODEL_KEYS.indexOf(left.key) - MODEL_KEYS.indexOf(right.key),
    );
    for (const entry of modelEntries) {
      if (Array.isArray(entry.value)) {
        for (const item of entry.value) {
          modelItems.push(item);
        }
      } else if (isRecord(entry.value)) {
        for (const value of Object.values(entry.value)) {
          modelItems.push(value);
        }
      }
    }
    const seenItems = new Set<object>();
    for (const item of modelItems) {
      if (!isRecord(item) || seenItems.has(item)) {
        continue;
      }
      seenItems.add(item);
      const bucket = parseModelBucket(item, seenIds);
      if (bucket !== undefined) {
        buckets.push(bucket);
      }
    }

    for (const entry of findEntriesByKeys(payload, CREDIT_KEYS)) {
      const bucket = parseCreditBucket(entry.key, entry.value, seenIds);
      if (bucket !== undefined) {
        buckets.push(bucket);
      }
    }

    if (buckets.length === 0) {
      return this.errorSnapshot(SCHEMA_CHANGED_MESSAGE);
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

    const snapshot = this.baseSnapshot('ok', buckets);
    if (primaryPercent !== undefined) {
      snapshot.primaryPercent = primaryPercent;
    }
    if (primaryResetAt !== undefined) {
      snapshot.primaryResetAt = primaryResetAt;
    }
    const planLabel = extractPlanLabel(payload);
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

  private unconfiguredSnapshot(): ProviderSnapshot {
    return this.baseSnapshot('unconfigured', [], NOT_RUNNING_MESSAGE);
  }
}
