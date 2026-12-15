import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import {
  clampPercent,
  formatCountdown,
  parseTimestampMs,
  pickNumber,
  pickString,
} from '../src/core/parser';
import {
  AntigravityAdapter,
  discoverFromHubFiles,
  parseHubMetadata,
} from '../src/adapters/antigravity';
import {
  CopilotAdapter,
  copilotLocalConfigDirs,
  getGitHubToken,
  readCopilotLocalToken,
} from '../src/adapters/copilot';
import {
  parseClaudeLocalJsonl,
  parseClaudeUsagePayload,
} from '../src/adapters/claudeCode';
import {
  CodexAdapter,
  parseCodexSessionLogs,
  parseCodexUsagePayload,
} from '../src/adapters/codex';
import {
  RooCodeAdapter,
  extractRooTaskUsage,
  parseRooOpenRouterPayload,
} from '../src/adapters/rooCode';
import type { AdapterContext } from '../src/core/types';

function makeContext(overrides: Record<string, unknown> = {}): AdapterContext {
  const base = {
    globalState: {
      get: () => undefined,
      update: async () => undefined,
      keys: () => [],
    },
    secrets: {
      get: async () => undefined,
      store: async () => undefined,
      delete: async () => undefined,
      onDidChange: () => ({ dispose: () => undefined }),
    },
    log: () => undefined,
  };
  return { ...base, ...overrides } as unknown as AdapterContext;
}

test('parser pickNumber and pickString handle valid and malformed input', () => {
  assert.equal(pickNumber({ a: 12 }, ['a']), 12);
  assert.equal(pickNumber({ a: '42.5' }, ['a']), 42.5);
  assert.equal(pickNumber({ a: 'bad', b: 7 }, ['a', 'b']), 7);
  assert.equal(pickNumber({ a: NaN }, ['a']), undefined);
  assert.equal(pickNumber({ a: Infinity }, ['a']), undefined);
  assert.equal(pickNumber({ a: '' }, ['a']), undefined);
  assert.equal(pickNumber(null, ['a']), undefined);
  assert.equal(pickNumber(undefined, ['a']), undefined);
  assert.equal(pickNumber([1, 2], ['a']), undefined);

  assert.equal(pickString({ a: '  hello  ' }, ['a']), 'hello');
  assert.equal(pickString({ a: '   ', b: 'fallback' }, ['a', 'b']), 'fallback');
  assert.equal(pickString({ a: 5 }, ['a']), undefined);
  assert.equal(pickString(null, ['a']), undefined);
  assert.equal(pickString(undefined, ['a']), undefined);
});

test('parser clampPercent clamps and rejects invalid input', () => {
  assert.equal(clampPercent(50), 50);
  assert.equal(clampPercent(150), 100);
  assert.equal(clampPercent(-20), 0);
  assert.equal(clampPercent('75'), 75);
  assert.equal(clampPercent('not a number'), 0);
  assert.equal(clampPercent(NaN), 0);
  assert.equal(clampPercent(Infinity), 0);
  assert.equal(clampPercent(null), 0);
  assert.equal(clampPercent(undefined), 0);
});

test('parser parseTimestampMs normalizes ISO, seconds, milliseconds, and Protobuf', () => {
  const iso = '2026-12-15T12:00:00.000Z';
  assert.equal(parseTimestampMs(iso), Date.parse(iso));
  assert.equal(parseTimestampMs(1_700_000_000), 1_700_000_000_000);
  assert.equal(parseTimestampMs(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(parseTimestampMs('1700000000'), 1_700_000_000_000);
  assert.equal(
    parseTimestampMs({ seconds: 1_700_000_000, nanos: 500_000_000 }),
    1_700_000_000_500,
  );
  assert.equal(parseTimestampMs('not-a-date'), undefined);
  assert.equal(parseTimestampMs(''), undefined);
  assert.equal(parseTimestampMs(null), undefined);
  assert.equal(parseTimestampMs(undefined), undefined);
  assert.equal(parseTimestampMs(NaN), undefined);
  assert.equal(parseTimestampMs(Infinity), undefined);
});

test('parser formatCountdown formats hours, minutes, seconds, and edges', () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  assert.equal(formatCountdown(now + (3 * 60 + 28) * 60 * 1000, now), '3h 28m');
  assert.equal(formatCountdown(now + 42 * 60 * 1000, now), '42m');
  assert.equal(formatCountdown(now + 14 * 1000, now), '14s');
  assert.equal(formatCountdown(now - 1, now), 'Resetting...');
  assert.equal(formatCountdown(undefined, now), '—');
  assert.equal(formatCountdown(null, now), '—');
  assert.equal(formatCountdown(NaN, now), '—');
  assert.equal(formatCountdown('bad', now), '—');
});

test('antigravity parses model and credit quotas defensively', () => {
  const adapter = new AntigravityAdapter();
  const resetIso = '2026-12-16T00:00:00.000Z';
  const resetSeconds = Math.floor(Date.parse(resetIso) / 1000);
  const payload = {
    userStatus: {
      planStatus: {
        planName: 'AI Ultra',
        userModelQuotas: [
          { modelName: 'Gemini 3.1 Pro', remainingFraction: 0.84, resetTime: resetIso },
          {
            modelName: 'Claude Sonnet 4.6',
            remainingFraction: 0.4,
            resetTime: { seconds: resetSeconds, nanos: 0 },
          },
          { modelName: 'GPT-5', remainingPercent: 55 },
        ],
        promptCredits: { remainingFraction: 0.5 },
        flowCredits: { remainingFraction: 0.8 },
      },
    },
  };

  const snapshot = adapter.parsePayload(payload);
  assert.equal(snapshot.id, 'antigravity');
  assert.equal(snapshot.name, 'Antigravity');
  assert.equal(snapshot.shortName, 'AG');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.planLabel, 'AI Ultra');
  assert.equal(snapshot.buckets.length, 5);
  assert.equal(snapshot.primaryPercent, 40);

  const gemini = snapshot.buckets.find((bucket) => bucket.id === 'gemini-3-1-pro');
  assert.ok(gemini);
  assert.equal(gemini.label, 'Gemini 3.1 Pro');
  assert.equal(Math.round(gemini.remainingPercent), 84);
  assert.equal(gemini.resetsAt, Date.parse(resetIso));

  const claude = snapshot.buckets.find((bucket) => bucket.id === 'claude-sonnet-4-6');
  assert.ok(claude);
  assert.equal(claude.remainingPercent, 40);
  assert.equal(claude.resetsAt, resetSeconds * 1000);

  const prompt = snapshot.buckets.find((bucket) => bucket.id === 'prompt-credits');
  assert.ok(prompt);
  assert.equal(prompt.remainingPercent, 50);
  assert.equal(prompt.group, 'Credits');

  const flow = snapshot.buckets.find((bucket) => bucket.id === 'flow-credits');
  assert.ok(flow);
  assert.equal(flow.remainingPercent, 80);
});

test('antigravity parses live RetrieveUserQuotaSummary groups payload', () => {
  const adapter = new AntigravityAdapter();
  const payload = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Hydrogen',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              displayName: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 0.9995607,
              resetTime: '2026-12-21T18:55:02Z',
            },
            {
              bucketId: 'gemini-5h',
              displayName: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 0.9982429,
              resetTime: '2026-12-15T13:43:23Z',
            },
          ],
        },
      ],
    },
  };

  const snapshot = adapter.parsePayload(payload);
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.errorMessage, undefined);
  assert.equal(snapshot.planLabel, 'Gemini 4 Hydrogen');
  assert.equal(snapshot.buckets.length, 2);

  const weekly = snapshot.buckets.find((bucket) => bucket.id === 'gemini-weekly');
  assert.ok(weekly);
  assert.equal(weekly.label, 'Weekly Limit');
  assert.equal(weekly.remainingPercent, 100);
  assert.equal(weekly.resetsAt, Date.parse('2026-12-21T18:55:02Z'));

  const fiveHour = snapshot.buckets.find((bucket) => bucket.id === 'gemini-5h');
  assert.ok(fiveHour);
  assert.equal(fiveHour.label, '5h Limit');
  assert.equal(fiveHour.remainingPercent, 99.8);
  assert.equal(fiveHour.resetsAt, Date.parse('2026-12-15T13:43:23Z'));

  assert.equal(snapshot.primaryPercent, 99.8);
  assert.equal(snapshot.primaryResetAt, Date.parse('2026-12-15T13:43:23Z'));
});

test('antigravity prefixes group names and prefers the 5h window on a tie', () => {
  const adapter = new AntigravityAdapter();
  const payload = {
    groups: [
      {
        displayName: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Hydrogen',
        buckets: [
          {
            bucketId: 'gemini-weekly',
            window: 'weekly',
            remainingFraction: 1,
            resetTime: '2026-12-21T18:55:02Z',
          },
          {
            bucketId: 'gemini-5h',
            window: '5h',
            remainingFraction: 1,
            resetTime: '2026-12-15T13:43:23Z',
          },
        ],
      },
      {
        displayName: 'Claude Models',
        buckets: [
          {
            bucketId: 'claude-5h',
            window: '5h',
            remainingFraction: 0.42,
            resetTime: '2026-12-15T14:00:00Z',
          },
        ],
      },
    ],
  };

  const snapshot = adapter.parsePayload(payload);
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.planLabel, 'Gemini 4 Hydrogen');
  assert.equal(snapshot.buckets.length, 3);
  const geminiWeekly = snapshot.buckets.find((bucket) => bucket.id === 'gemini-weekly');
  assert.ok(geminiWeekly);
  assert.equal(geminiWeekly.label, 'Gemini Models · Weekly Limit');
  const claude = snapshot.buckets.find((bucket) => bucket.id === 'claude-5h');
  assert.ok(claude);
  assert.equal(claude.label, 'Claude Models · 5h Limit');
  assert.equal(claude.remainingPercent, 42);
  assert.equal(snapshot.primaryPercent, 42);
  assert.equal(snapshot.primaryResetAt, Date.parse('2026-12-15T14:00:00Z'));

  const tieSnapshot = adapter.parsePayload({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          {
            bucketId: 'gemini-weekly',
            window: 'weekly',
            remainingFraction: 1,
            resetTime: '2026-12-21T18:55:02Z',
          },
          {
            bucketId: 'gemini-5h',
            window: '5h',
            remainingFraction: 1,
            resetTime: '2026-12-15T13:43:23Z',
          },
        ],
      },
    ],
  });
  assert.equal(tieSnapshot.primaryPercent, 100);
  assert.equal(tieSnapshot.primaryResetAt, Date.parse('2026-12-15T13:43:23Z'));
});

test('antigravity returns schema error on unknown payload shapes', () => {
  const adapter = new AntigravityAdapter();
  const payloads: unknown[] = [
    null,
    undefined,
    'unexpected',
    {},
    { unexpected: { fields: true } },
    { userModelQuotas: [{ name: 'No quota field' }] },
  ];
  for (const payload of payloads) {
    const snapshot = adapter.parsePayload(payload);
    assert.equal(snapshot.status, 'error');
    assert.equal(
      snapshot.errorMessage,
      'Antigravity schema changed — check for TokenGauge update',
    );
    assert.deepEqual(snapshot.buckets, []);
  }
});

test('antigravity hub discovery prefers newest live PID and extracts ports and token', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tg-ag-hub-'));
  const writeHub = async (name: string, data: unknown, mtimeSeconds: number): Promise<void> => {
    const filePath = path.join(tempDir, name);
    await writeFile(filePath, typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
    await utimes(filePath, mtimeSeconds, mtimeSeconds);
  };
  try {
    await writeHub(
      'hub_old_live.json',
      { pid: 2002, httpsPort: 60001, lsVersion: '2.40.1', csrfToken: 'token-old' },
      1_700_000_100,
    );
    await writeHub(
      'hub_dead.json',
      { pid: 999999, httpsPort: 40001, httpPort: 40002, csrfToken: 'token-dead' },
      1_700_000_300,
    );
    await writeHub(
      'hub_new_live.json',
      { pid: 2001, httpsPort: 51783, httpPort: 51781, lsVersion: '2.40.1', csrfToken: 'token-new' },
      1_700_000_200,
    );
    await writeHub('hub_bad.json', '{not json', 1_700_000_400);
    await writeHub('other.json', { pid: 2003, httpsPort: 70001, csrfToken: 'token-other' }, 1_700_000_500);

    const livePids = new Set([2001, 2002]);
    const endpoints = await discoverFromHubFiles({
      dirs: [tempDir],
      isAlive: (pid) => livePids.has(pid),
    });
    assert.equal(endpoints.length, 3);
    assert.deepEqual(endpoints[0], {
      pid: 2001,
      port: 51783,
      protocol: 'https',
      csrfToken: 'token-new',
    });
    assert.deepEqual(endpoints[1], {
      pid: 2001,
      port: 51781,
      protocol: 'http',
      csrfToken: 'token-new',
    });
    assert.deepEqual(endpoints[2], {
      pid: 2002,
      port: 60001,
      protocol: 'https',
      csrfToken: 'token-old',
    });

    const deadOnly = await discoverFromHubFiles({ dirs: [tempDir], isAlive: () => false });
    assert.equal(deadOnly.length, 0);

    assert.equal(parseHubMetadata({ pid: 1, csrfToken: 'x' }), undefined);
    assert.equal(parseHubMetadata({ pid: 1, httpsPort: 443 }), undefined);
    assert.equal(parseHubMetadata({ pid: 0, httpsPort: 443, csrfToken: 'x' }), undefined);
    assert.equal(parseHubMetadata(null), undefined);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('antigravity hub discovery caps the number of scanned files', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tg-ag-hub-cap-'));
  try {
    for (let index = 1; index <= 12; index += 1) {
      const filePath = path.join(tempDir, `hub_${index}.json`);
      await writeFile(
        filePath,
        JSON.stringify({ pid: index, httpsPort: 50000 + index, csrfToken: `token-${index}` }),
        'utf8',
      );
      await utimes(filePath, 1_700_000_000 + index, 1_700_000_000 + index);
    }
    const endpoints = await discoverFromHubFiles({ dirs: [tempDir], isAlive: () => true });
    assert.equal(endpoints.length, 10);
    assert.equal(endpoints[0]?.pid, 12);
    assert.equal(endpoints[9]?.pid, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('copilot parses quota snapshots and reset date', () => {
  const adapter = new CopilotAdapter();
  const reset = '2026-01-01T00:00:00.000Z';
  const payload = {
    copilot_plan: 'individual',
    quota_reset_date: reset,
    quota_snapshots: {
      premium_interactions: { percent_remaining: 85, remaining: 255, entitlement: 300 },
      chat: { unlimited: true },
      completions: { remaining: 3500, entitlement: 4000 },
    },
  };

  const snapshot = adapter.parsePayload(payload);
  assert.equal(snapshot.id, 'copilot');
  assert.equal(snapshot.name, 'GitHub Copilot');
  assert.equal(snapshot.shortName, 'Copilot');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.planLabel, 'Individual');
  assert.equal(snapshot.primaryPercent, 85);
  assert.equal(snapshot.primaryResetAt, Date.parse(reset));

  const premium = snapshot.buckets.find((bucket) => bucket.id === 'premium_interactions');
  assert.ok(premium);
  assert.equal(premium.remainingPercent, 85);
  assert.equal(premium.used, 45);
  assert.equal(premium.limit, 300);
  assert.equal(premium.resetsAt, Date.parse(reset));

  const chat = snapshot.buckets.find((bucket) => bucket.id === 'chat');
  assert.ok(chat);
  assert.equal(chat.remainingPercent, 100);

  const completions = snapshot.buckets.find((bucket) => bucket.id === 'completions');
  assert.ok(completions);
  assert.equal(completions.remainingPercent, 87.5);
  assert.equal(completions.used, 500);
  assert.equal(completions.limit, 4000);
});

test('copilot handles malformed payloads and missing GitHub session', async () => {
  const adapter = new CopilotAdapter();
  const payloads: unknown[] = [
    null,
    'bad',
    {},
    { quota_snapshots: {} },
    { quota_snapshots: { premium_interactions: {} } },
  ];
  for (const payload of payloads) {
    const snapshot = adapter.parsePayload(payload);
    assert.equal(snapshot.status, 'error');
    assert.equal(snapshot.errorMessage, 'Schema changed');
  }

  const previousGh = process.env.GITHUB_TOKEN;
  const previousGhCli = process.env.GH_TOKEN;
  try {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    const snapshot = await adapter.fetch(makeContext(), new AbortController().signal);
    assert.equal(snapshot.status, 'unconfigured');
    assert.equal(
      snapshot.errorMessage,
      'Sign in to GitHub in VS Code to view Copilot quota',
    );
  } finally {
    if (previousGh === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = previousGh;
    }
    if (previousGhCli === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = previousGhCli;
    }
  }
});

const noTokenFallbacks = {
  localDirs: [],
  runGhToken: async (): Promise<string | undefined> => undefined,
};

test('copilot discovers GitHub token across auth scopes and environment', async () => {
  const previousGh = process.env.GITHUB_TOKEN;
  const previousGhCli = process.env.GH_TOKEN;
  try {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;

    const requested: string[][] = [];
    const token = await getGitHubToken(
      async (scopes) => {
        requested.push([...scopes]);
        if (scopes.length === 0) {
          return { accessToken: 'scope-token' } as never;
        }
        return undefined;
      },
      noTokenFallbacks,
    );
    assert.equal(token, 'scope-token');
    assert.deepEqual(requested, [['read:user'], ['user:email'], []]);

    const requestedEmail: string[][] = [];
    const emailToken = await getGitHubToken(
      async (scopes) => {
        requestedEmail.push([...scopes]);
        if (scopes.length === 1 && scopes[0] === 'user:email') {
          return { accessToken: 'email-token' } as never;
        }
        return undefined;
      },
      noTokenFallbacks,
    );
    assert.equal(emailToken, 'email-token');
    assert.deepEqual(requestedEmail, [['read:user'], ['user:email']]);

    assert.equal(await getGitHubToken(async () => undefined, noTokenFallbacks), undefined);

    process.env.GH_TOKEN = 'env-token';
    assert.equal(
      await getGitHubToken(async () => undefined, noTokenFallbacks),
      'env-token',
    );
    assert.equal(await new CopilotAdapter().detect(makeContext()), true);

    delete process.env.GH_TOKEN;
    process.env.GITHUB_TOKEN = 'github-token';
    assert.equal(
      await getGitHubToken(async () => undefined, noTokenFallbacks),
      'github-token',
    );
  } finally {
    if (previousGh === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = previousGh;
    }
    if (previousGhCli === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = previousGhCli;
    }
  }
});

test('copilot extracts oauth_token from local apps.json and hosts.json files', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tg-copilot-'));
  const previousGh = process.env.GITHUB_TOKEN;
  const previousGhCli = process.env.GH_TOKEN;
  try {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;

    const appsDir = path.join(tempDir, 'apps');
    const hostsDir = path.join(tempDir, 'hosts');
    await mkdir(appsDir, { recursive: true });
    await mkdir(hostsDir, { recursive: true });
    await writeFile(
      path.join(appsDir, 'apps.json'),
      JSON.stringify({
        'gitlab.com:Iv1.other': { oauth_token: 'wrong-host-token' },
        'github.com:Iv1.app': { oauth_token: 'apps-token' },
      }),
      'utf8',
    );
    await writeFile(
      path.join(hostsDir, 'hosts.json'),
      JSON.stringify({
        'github.com': { oauth_token: 'hosts-token' },
      }),
      'utf8',
    );

    assert.equal(await readCopilotLocalToken([appsDir]), 'apps-token');
    assert.equal(await readCopilotLocalToken([hostsDir]), 'hosts-token');

    const missingDir = path.join(tempDir, 'missing');
    assert.equal(await readCopilotLocalToken([missingDir]), undefined);

    const malformedDir = path.join(tempDir, 'malformed');
    await mkdir(malformedDir, { recursive: true });
    await writeFile(path.join(malformedDir, 'apps.json'), '{not json', 'utf8');
    await writeFile(
      path.join(malformedDir, 'hosts.json'),
      JSON.stringify({ 'github.com': { oauth_token: 'fallback-token' } }),
      'utf8',
    );
    assert.equal(await readCopilotLocalToken([malformedDir]), 'fallback-token');

    const viaLocal = await getGitHubToken(async () => undefined, {
      localDirs: [appsDir],
      runGhToken: async () => undefined,
    });
    assert.equal(viaLocal, 'apps-token');

    const viaGh = await getGitHubToken(async () => undefined, {
      localDirs: [missingDir],
      runGhToken: async () => 'gh-cli-token',
    });
    assert.equal(viaGh, 'gh-cli-token');

    const ghFails = await getGitHubToken(async () => undefined, {
      localDirs: [missingDir],
      runGhToken: async () => {
        throw new Error('gh missing');
      },
    });
    assert.equal(ghFails, undefined);

    const winDirs = copilotLocalConfigDirs('win32', { LOCALAPPDATA: 'D:\\CopilotData' }, 'C:\\Users\\x');
    assert.equal(winDirs.length, 2);
    assert.ok(winDirs.includes(path.join('D:\\CopilotData', 'github-copilot')));
    assert.ok(winDirs.includes(path.join('C:\\Users\\x', 'AppData', 'Local', 'github-copilot')));
    const nixDirs = copilotLocalConfigDirs('linux', {}, '/home/x');
    assert.deepEqual(nixDirs, [path.join('/home/x', '.config', 'github-copilot')]);
  } finally {
    if (previousGh === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = previousGh;
    }
    if (previousGhCli === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = previousGhCli;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('claude code parses OAuth usage windows', () => {
  const resetFive = '2026-12-15T18:00:00.000Z';
  const resetWeekly = '2026-12-20T00:00:00.000Z';
  const payload = {
    five_hour: { utilization: 40, resets_at: resetFive },
    seven_day: { utilization: 10, resets_at: resetWeekly },
    seven_day_sonnet: { utilization: 25, resets_at: resetWeekly },
    seven_day_opus: { utilization: 100, resets_at: resetWeekly },
  };

  const snapshot = parseClaudeUsagePayload(payload);
  assert.equal(snapshot.id, 'claude-code');
  assert.equal(snapshot.name, 'Claude Code');
  assert.equal(snapshot.shortName, 'Claude');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.buckets.length, 4);
  assert.equal(snapshot.primaryPercent, 0);
  assert.equal(snapshot.primaryResetAt, Date.parse(resetFive));

  const fiveHour = snapshot.buckets.find((bucket) => bucket.id === 'five_hour');
  assert.ok(fiveHour);
  assert.equal(fiveHour.remainingPercent, 60);
  assert.equal(fiveHour.label, '5h Session');
  assert.equal(fiveHour.resetsAt, Date.parse(resetFive));

  const weekly = snapshot.buckets.find((bucket) => bucket.id === 'seven_day');
  assert.ok(weekly);
  assert.equal(weekly.remainingPercent, 90);

  const sonnet = snapshot.buckets.find((bucket) => bucket.id === 'seven_day_sonnet');
  assert.ok(sonnet);
  assert.equal(sonnet.remainingPercent, 75);

  const opus = snapshot.buckets.find((bucket) => bucket.id === 'seven_day_opus');
  assert.ok(opus);
  assert.equal(opus.remainingPercent, 0);
});

test('claude code handles malformed payloads and local JSONL fallback', () => {
  for (const payload of [null, 'bad', {}, { five_hour: {} }]) {
    const snapshot = parseClaudeUsagePayload(payload);
    assert.equal(snapshot.status, 'error');
    assert.equal(snapshot.errorMessage, 'Schema changed');
  }

  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const sessionStart = now - 60 * 60 * 1000;
  const content = [
    'not json',
    JSON.stringify({ type: 'user', timestamp: new Date(sessionStart).toISOString() }),
    JSON.stringify({
      type: 'assistant',
      timestamp: new Date(sessionStart + 5_000).toISOString(),
      message: { usage: { input_tokens: 100, output_tokens: 50 } },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: new Date(sessionStart + 10_000).toISOString(),
      message: {
        usage: { input_tokens: 200, output_tokens: 25, cache_read_input_tokens: 50 },
      },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: new Date(now - 6 * 60 * 60 * 1000).toISOString(),
      message: { usage: { input_tokens: 999, output_tokens: 1 } },
    }),
  ].join('\n');

  const local = parseClaudeLocalJsonl(content, now);
  assert.ok(local);
  assert.equal(local.resetAt, sessionStart + 5 * 60 * 60 * 1000);
  assert.equal(local.tokens, 425);
  assert.equal(parseClaudeLocalJsonl('', now), undefined);
  assert.equal(parseClaudeLocalJsonl('bad json\n{}', now), undefined);
});

test('codex parses usage payloads and local session snapshots', () => {
  const resetIso = '2026-12-15T18:00:00.000Z';
  const payload = {
    plan_type: 'plus',
    rate_limits: {
      primary: { used_percent: 20, resets_at: resetIso },
      secondary: { used_percent: 50, resets_in_seconds: 3600 },
    },
  };

  const snapshot = parseCodexUsagePayload(payload, undefined);
  assert.ok(snapshot);
  assert.equal(snapshot.id, 'codex');
  assert.equal(snapshot.name, 'OpenAI Codex');
  assert.equal(snapshot.shortName, 'Codex');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.planLabel, 'Plus');
  assert.equal(snapshot.primaryPercent, 50);
  assert.equal(snapshot.buckets.length, 2);

  const fiveHour = snapshot.buckets.find((bucket) => bucket.id === 'five_hour');
  assert.ok(fiveHour);
  assert.equal(fiveHour.remainingPercent, 80);
  assert.equal(fiveHour.resetsAt, Date.parse(resetIso));

  const weekly = snapshot.buckets.find((bucket) => bucket.id === 'seven_day');
  assert.ok(weekly);
  assert.equal(weekly.remainingPercent, 50);
  assert.ok(weekly.resetsAt !== undefined && weekly.resetsAt > Date.now());

  assert.equal(parseCodexUsagePayload({}, undefined), undefined);
  assert.equal(parseCodexUsagePayload({ rate_limits: {} }, undefined), undefined);

  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const lines = [
    'not json',
    JSON.stringify({
      timestamp: new Date(now - 1_000).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: {
            used_percent: 30,
            resets_at: new Date(now + 3_600_000).toISOString(),
          },
          secondary: {
            used_percent: 10,
            resets_at: new Date(now + 2 * 24 * 3_600_000).toISOString(),
          },
          plan_type: 'pro',
        },
        info: {
          total_token_usage: { total_tokens: 1200 },
          last_token_usage: { total_tokens: 300 },
        },
      },
    }),
  ].join('\n');

  const local = parseCodexSessionLogs([lines], now);
  assert.ok(local);
  assert.equal(local.buckets.length, 2);
  assert.equal(local.planLabel, 'Pro');
  assert.equal(local.sessionTokens, 1200);
  assert.equal(local.dailyTokens, 300);
  assert.equal(parseCodexSessionLogs(['bad json'], now), undefined);
});

test('codex parses Go plan session payload with null rate limits', async () => {
  const line = JSON.stringify({
    timestamp: '2026-09-15T09:59:00.712Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 1168731,
          cached_input_tokens: 1013120,
          output_tokens: 14188,
          total_tokens: 1182919,
        },
        last_token_usage: {
          input_tokens: 94564,
          output_tokens: 1796,
          total_tokens: 96360,
        },
        model_context_window: 258400,
      },
      rate_limits: { primary: null, secondary: null, plan_type: 'go' },
    },
  });

  const now = Date.parse('2026-09-15T10:00:00.000Z');
  const local = parseCodexSessionLogs([line], now);
  assert.ok(local);
  assert.equal(local.planLabel, 'Go');
  assert.equal(local.telemetry, true);
  assert.equal(local.buckets.length, 2);
  const session = local.buckets.find((bucket) => bucket.id === 'session_tokens');
  assert.ok(session);
  assert.equal(session.label, 'Session Tokens: 1.18M tokens');
  assert.equal(session.used, 1182919);
  assert.equal(session.unit, 'tokens');
  const lastTurn = local.buckets.find((bucket) => bucket.id === 'last_turn');
  assert.ok(lastTurn);
  assert.equal(lastTurn.label, 'Last Turn: 96.4K tokens');
  assert.equal(lastTurn.used, 96360);

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tg-codex-go-'));
  const previousHome = process.env.CODEX_HOME;
  const previousKey = process.env.OPENAI_API_KEY;
  try {
    const sessionsDir = path.join(tempDir, 'sessions', '2026', '09', '15');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(path.join(sessionsDir, 'rollout.jsonl'), `${line}\n`, 'utf8');
    process.env.CODEX_HOME = tempDir;
    delete process.env.OPENAI_API_KEY;
    const snapshot = await new CodexAdapter().fetch(
      makeContext(),
      new AbortController().signal,
    );
    assert.equal(snapshot.status, 'ok');
    assert.equal(snapshot.errorMessage, undefined);
    assert.equal(snapshot.planLabel, 'Go');
    assert.equal(snapshot.buckets.length, 2);
    assert.ok(snapshot.buckets.some((bucket) => bucket.label === 'Session Tokens: 1.18M tokens'));
    assert.ok(snapshot.buckets.some((bucket) => bucket.label === 'Last Turn: 96.4K tokens'));
  } finally {
    if (previousHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previousHome;
    }
    if (previousKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previousKey;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('codex formats monthly window label and hides schema warning when local rate_limits exist', async () => {
  const now = Date.now();
  const monthly = {
    primary: {
      used_percent: 0.0,
      window_minutes: 43200,
      resets_at: 1799918521,
    },
  };
  const line = JSON.stringify({
    timestamp: new Date(now - 1_000).toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: { ...monthly, plan_type: 'free' },
    },
  });

  const direct = parseCodexUsagePayload({ plan_type: 'free', rate_limits: monthly }, 'Free');
  assert.ok(direct);
  assert.equal(direct.status, 'ok');
  assert.equal(direct.buckets.length, 1);
  assert.equal(direct.buckets[0]?.label, 'Monthly Limit');
  assert.equal(direct.buckets[0]?.remainingPercent, 100);

  const local = parseCodexSessionLogs([line], now);
  assert.ok(local);
  assert.equal(local.buckets[0]?.label, 'Monthly Limit');

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tg-codex-monthly-'));
  const previousHome = process.env.CODEX_HOME;
  const previousKey = process.env.OPENAI_API_KEY;
  const logs: string[] = [];
  try {
    const sessionsDir = path.join(tempDir, 'sessions', '2026', '12', '15');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      path.join(tempDir, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'test-token' }, plan_type: 'free' }),
      'utf8',
    );
    await writeFile(path.join(sessionsDir, 'rollout.jsonl'), `${line}\n`, 'utf8');
    process.env.CODEX_HOME = tempDir;
    delete process.env.OPENAI_API_KEY;
    const adapter = new CodexAdapter({
      requestUsage: async () => ({ rate_limit: {}, rate_limits: { primary: null, secondary: null } }),
    });
    const snapshot = await adapter.fetch(
      makeContext({ log: (_level: unknown, message: string) => logs.push(message) }),
      new AbortController().signal,
    );
    assert.equal(snapshot.status, 'ok');
    assert.equal(snapshot.errorMessage, undefined);
    assert.equal(snapshot.planLabel, 'Free');
    assert.equal(snapshot.buckets.length, 1);
    assert.equal(snapshot.buckets[0]?.label, 'Monthly Limit');
    assert.equal(snapshot.buckets[0]?.remainingPercent, 100);
    assert.ok(logs.some((entry) => entry.includes('Schema changed')));
  } finally {
    if (previousHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previousHome;
    }
    if (previousKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previousKey;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('codex returns unconfigured when no auth or API key exists', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tg-codex-'));
  const previousHome = process.env.CODEX_HOME;
  const previousKey = process.env.OPENAI_API_KEY;
  try {
    process.env.CODEX_HOME = tempDir;
    delete process.env.OPENAI_API_KEY;
    const adapter = new CodexAdapter();
    const snapshot = await adapter.fetch(makeContext(), new AbortController().signal);
    assert.equal(snapshot.status, 'unconfigured');
    assert.equal(snapshot.errorMessage, 'Sign in to Codex CLI/extension to track quota');
  } finally {
    if (previousHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previousHome;
    }
    if (previousKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previousKey;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('roo code parses OpenRouter credit payloads', () => {
  const payload = {
    data: {
      limit: 10,
      limit_remaining: 7.5,
      usage: 2.5,
      usage_daily: 0.5,
      usage_weekly: 1.2,
    },
  };

  const snapshot = parseRooOpenRouterPayload(payload);
  assert.equal(snapshot.id, 'roo-code');
  assert.equal(snapshot.name, 'Roo Code / Cline');
  assert.equal(snapshot.shortName, 'Roo');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.buckets.length, 3);
  assert.equal(snapshot.primaryPercent, 75);

  const credits = snapshot.buckets.find((bucket) => bucket.id === 'credits');
  assert.ok(credits);
  assert.equal(credits.remainingPercent, 75);
  assert.equal(credits.used, 2.5);
  assert.equal(credits.limit, 10);
  assert.equal(credits.unit, 'usd');

  const daily = snapshot.buckets.find((bucket) => bucket.id === 'usage_daily');
  assert.ok(daily);
  assert.equal(daily.used, 0.5);
  assert.equal(daily.unit, 'usd');

  const weekly = snapshot.buckets.find((bucket) => bucket.id === 'usage_weekly');
  assert.ok(weekly);
  assert.equal(weekly.used, 1.2);
  assert.equal(weekly.unit, 'usd');

  for (const bad of [null, {}, { data: {} }, { data: { unrelated: true } }]) {
    const errorSnapshot = parseRooOpenRouterPayload(bad);
    assert.equal(errorSnapshot.status, 'error');
    assert.equal(errorSnapshot.errorMessage, 'Schema changed');
  }
});

test('roo code extracts today task usage and reports unconfigured without data', async () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const start = Date.parse('2026-12-15T00:00:00.000Z');
  const end = start + 24 * 60 * 60 * 1000;
  const value = {
    model_usage: [
      {
        ts: now,
        tokensIn: 100,
        tokensOut: 50,
        cacheWrites: 10,
        cacheReads: 5,
        cost: 0.02,
      },
      { ts: start - 60_000, tokensIn: 1000, tokensOut: 1000, cost: 5 },
    ],
  };

  const usage = extractRooTaskUsage(value, start, end, now);
  assert.equal(usage.recognized, true);
  assert.equal(usage.tokens, 165);
  assert.equal(Math.round(usage.costUsd * 100) / 100, 0.02);

  const previousKey = process.env.OPENROUTER_API_KEY;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tg-roo-'));
  try {
    delete process.env.OPENROUTER_API_KEY;
    const ctx = makeContext({
      globalStorageUri: {
        fsPath: path.join(tempDir, 'globalStorage', 'tokengauge.tokengauge'),
      },
    });
    const snapshot = await new RooCodeAdapter().fetch(ctx, new AbortController().signal);
    assert.equal(snapshot.status, 'unconfigured');
    assert.equal(
      snapshot.errorMessage,
      'Configure OpenRouter key or run Roo Code / Cline',
    );
  } finally {
    if (previousKey === undefined) {
      delete process.env.OPENROUTER_API_KEY;
    } else {
      process.env.OPENROUTER_API_KEY = previousKey;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('roo code stays active when extension globalStorage exists without tasks', async () => {
  const previousKey = process.env.OPENROUTER_API_KEY;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'tg-roo-installed-'));
  try {
    delete process.env.OPENROUTER_API_KEY;
    const globalStorage = path.join(tempDir, 'globalStorage');
    await mkdir(path.join(globalStorage, 'rooveterinaryinc.roo-cline'), { recursive: true });
    await mkdir(path.join(globalStorage, 'custom.claude-dev-fork'), { recursive: true });
    const ctx = makeContext({
      globalStorageUri: { fsPath: path.join(globalStorage, 'tokengauge.tokengauge') },
    });
    const adapter = new RooCodeAdapter();
    assert.equal(await adapter.detect(ctx), true);
    const snapshot = await adapter.fetch(ctx, new AbortController().signal);
    assert.equal(snapshot.status, 'ok');
    assert.equal(snapshot.errorMessage, undefined);
    assert.equal(snapshot.primaryPercent, 100);
    assert.equal(snapshot.buckets.length, 1);
    const bucket = snapshot.buckets[0];
    assert.ok(bucket);
    assert.equal(bucket.id, 'local_tokens');
    assert.equal(bucket.label, '0 tokens ($0.00 today)');
    assert.equal(bucket.used, 0);
    assert.equal(bucket.unit, 'tokens');

    const otherStorage = path.join(tempDir, 'otherGlobalStorage');
    await mkdir(path.join(otherStorage, 'some.other-extension'), { recursive: true });
    const otherCtx = makeContext({
      globalStorageUri: { fsPath: path.join(otherStorage, 'tokengauge.tokengauge') },
    });
    assert.equal(await adapter.detect(otherCtx), false);
    const otherSnapshot = await adapter.fetch(otherCtx, new AbortController().signal);
    assert.equal(otherSnapshot.status, 'unconfigured');
  } finally {
    if (previousKey === undefined) {
      delete process.env.OPENROUTER_API_KEY;
    } else {
      process.env.OPENROUTER_API_KEY = previousKey;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});
