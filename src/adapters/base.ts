import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import { URL } from 'node:url';

export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface RequestJsonOptions {
  method?: string | undefined;
  headers?: Record<string, string> | undefined;
  body?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  allowSelfSignedLocalhost?: boolean | undefined;
}

export interface HttpRequestErrorDetails {
  statusCode?: number | undefined;
  isRateLimited?: boolean | undefined;
  isAuthError?: boolean | undefined;
  isTimeout?: boolean | undefined;
}

export class HttpRequestError extends Error {
  readonly statusCode: number | undefined;
  readonly isRateLimited: boolean;
  readonly isAuthError: boolean;
  readonly isTimeout: boolean;

  constructor(message: string, details: HttpRequestErrorDetails = {}) {
    super(message);
    this.name = 'HttpRequestError';
    this.statusCode = details.statusCode;
    this.isRateLimited = details.isRateLimited === true;
    this.isAuthError = details.isAuthError === true;
    this.isTimeout = details.isTimeout === true;
  }
}

/**
 * Convert an unknown thrown value into a safe, short message.
 * Secrets and tokens are never added to HttpRequestError messages.
 */
export function describeAdapterError(error: unknown): string {
  if (error instanceof HttpRequestError) {
    return error.message;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return 'Request cancelled';
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === 'string' && error.length > 0) {
    return error;
  }
  return 'Unknown error';
}

/**
 * Perform an HTTP(S) JSON request with timeout and abort support.
 * Self-signed TLS is allowed only for `https://127.0.0.1` when
 * `allowSelfSignedLocalhost` is true.
 */
export function requestJson<T = unknown>(
  urlString: string,
  options: RequestJsonOptions = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(urlString);
    } catch {
      reject(new HttpRequestError('Invalid request URL'));
      return;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      reject(new HttpRequestError('Unsupported request protocol'));
      return;
    }

    const method =
      typeof options.method === 'string' && options.method.length > 0 ? options.method : 'GET';
    const headers = options.headers ?? {};
    const signal = options.signal;
    const timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
    const allowSelfSigned =
      options.allowSelfSignedLocalhost === true &&
      url.protocol === 'https:' &&
      url.hostname === '127.0.0.1';

    if (signal?.aborted) {
      reject(new HttpRequestError('Request cancelled'));
      return;
    }

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: ClientRequest | undefined;

    function cleanup(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    }

    function succeed(value: T): void {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    }

    function fail(error: HttpRequestError): void {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    }

    function onAbort(): void {
      const activeRequest = request;
      fail(new HttpRequestError('Request cancelled'));
      activeRequest?.destroy();
    }

    const handleResponse = (response: IncomingMessage): void => {
      const statusCode = response.statusCode ?? 0;
      if (statusCode >= 400) {
        response.resume();
        fail(
          new HttpRequestError(`HTTP ${statusCode}`, {
            statusCode,
            isRateLimited: statusCode === 429,
            isAuthError: statusCode === 401 || statusCode === 403,
          }),
        );
        return;
      }
      if (statusCode < 200 || statusCode >= 300) {
        response.resume();
        fail(new HttpRequestError(`Unexpected HTTP ${statusCode}`, { statusCode }));
        return;
      }

      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        if (settled) {
          return;
        }
        body += chunk;
        if (body.length > MAX_RESPONSE_BYTES) {
          response.destroy();
          fail(new HttpRequestError('Response too large', { statusCode }));
        }
      });
      response.on('end', () => {
        if (settled) {
          return;
        }
        if (body.trim().length === 0) {
          fail(new HttpRequestError('Empty response body', { statusCode }));
          return;
        }
        try {
          const parsed: unknown = JSON.parse(body);
          succeed(parsed as T);
        } catch {
          fail(new HttpRequestError('Invalid JSON response', { statusCode }));
        }
      });
      response.on('error', () => {
        fail(new HttpRequestError('Response read error', { statusCode }));
      });
    };

    const baseOptions: RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      ...(url.port.length > 0 ? { port: Number(url.port) } : {}),
    };

    try {
      if (url.protocol === 'https:') {
        const httpsOptions: HttpsRequestOptions = {
          ...baseOptions,
          rejectUnauthorized: !allowSelfSigned,
        };
        request = httpsRequest(httpsOptions, handleResponse);
      } else {
        request = httpRequest(baseOptions, handleResponse);
      }
    } catch {
      fail(new HttpRequestError('Request could not be created'));
      return;
    }

    request.on('error', (error: Error) => {
      const code = (error as NodeJS.ErrnoException).code;
      fail(new HttpRequestError(code !== undefined ? `Network error (${code})` : 'Network error'));
    });

    timer = setTimeout(() => {
      const activeRequest = request;
      fail(new HttpRequestError('Request timed out', { isTimeout: true }));
      activeRequest?.destroy();
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    if (options.body !== undefined) {
      request.write(options.body);
    }
    request.end();
  });
}
