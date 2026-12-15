const SECONDS_VS_MS_THRESHOLD = 1e11;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function normalizeEpochNumber(value: number): number | undefined {
  if (!Number.isFinite(value)) {
    return undefined;
  }
  const milliseconds = Math.abs(value) < SECONDS_VS_MS_THRESHOLD ? value * 1000 : value;
  return Number.isFinite(milliseconds) ? milliseconds : undefined;
}

/**
 * Return the first key whose value can be read as a finite number.
 * Never throws on null, undefined, malformed strings, or NaN.
 */
export function pickNumber(obj: unknown, keys: readonly string[]): number | undefined {
  if (!isRecord(obj) || !Array.isArray(keys)) {
    return undefined;
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(obj, key)) {
      continue;
    }
    const value = toFiniteNumber(obj[key]);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * Return the first key whose value is a non-empty string.
 * Never throws on null, undefined, or non-string values.
 */
export function pickString(obj: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(obj) || !Array.isArray(keys)) {
    return undefined;
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(obj, key)) {
      continue;
    }
    const value = obj[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

/**
 * Clamp a numeric or numeric-string value to the 0-100 range.
 * Invalid values return 0.
 */
export function clampPercent(value: unknown): number {
  const numeric = toFiniteNumber(value);
  if (numeric === undefined) {
    return 0;
  }
  return Math.min(100, Math.max(0, numeric));
}

/**
 * Normalize ISO-8601 strings, epoch seconds, epoch milliseconds,
 * and Protobuf `{ seconds, nanos }` objects into epoch milliseconds.
 * Returns undefined for invalid input and never returns NaN.
 */
export function parseTimestampMs(raw: unknown): number | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (typeof raw === 'number') {
    return normalizeEpochNumber(raw);
  }
  if (raw instanceof Date) {
    const time = raw.getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      return normalizeEpochNumber(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  if (isRecord(raw)) {
    const seconds = pickNumber(raw, ['seconds', '_seconds']);
    if (seconds !== undefined) {
      const nanos = pickNumber(raw, ['nanos', '_nanos']) ?? 0;
      const clampedNanos = Math.min(999_999_999, Math.max(0, nanos));
      const milliseconds = seconds * 1000 + Math.floor(clampedNanos / 1_000_000);
      return Number.isFinite(milliseconds) ? milliseconds : undefined;
    }
    const direct = pickNumber(raw, ['epochMs', 'epoch_ms', 'timestampMs', 'timestamp_ms', 'ms']);
    if (direct !== undefined) {
      return normalizeEpochNumber(direct);
    }
  }
  return undefined;
}

/**
 * Format a countdown to a reset timestamp, for example `"3h 28m"` or `"42m"`.
 * Returns `"Resetting..."` when the reset time has passed and `"—"` for invalid input.
 */
export function formatCountdown(resetsAtMs: unknown, now: number = Date.now()): string {
  if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs)) {
    return '—';
  }
  const safeNow = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const diffMs = resetsAtMs - safeNow;
  if (diffMs <= 0) {
    return 'Resetting...';
  }
  const totalSeconds = Math.ceil(diffMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}
