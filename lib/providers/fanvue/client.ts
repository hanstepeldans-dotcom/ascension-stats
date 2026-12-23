/**
 * Fanvue API client. Uses FANVUE_API_BASE_URL, Bearer token, and X-Fanvue-API-Version.
 */

const getBaseUrl = (): string => {
  const url = process.env.FANVUE_API_BASE_URL?.trim();
  if (!url) throw new Error("FANVUE_API_BASE_URL is not set");
  return url.replace(/\/$/, "");
};

export const FANVUE_API_VERSION_DEFAULT = "2025-06-26";

export function getFanvueApiVersion(): string {
  return process.env.FANVUE_API_VERSION?.trim() ?? FANVUE_API_VERSION_DEFAULT;
}

function getHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "X-Fanvue-API-Version": getFanvueApiVersion(),
  };
}

/** Raw fetch: returns status, contentType, text, and optional parsed json. Does not throw on 4xx/5xx. */
export async function fanvueFetchRaw(
  endpoint: string,
  accessToken: string
): Promise<{ status: number; contentType: string; text: string; json?: unknown }> {
  const base = getBaseUrl();
  const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  const url = `${base}${path}`;

  const res = await fetch(url, {
    method: "GET",
    headers: getHeaders(accessToken),
    signal: AbortSignal.timeout(30_000),
  });

  const contentType = res.headers.get("content-type") ?? "";
  const text = await res.text();
  let json: unknown = undefined;
  if (text && /application\/json/i.test(contentType)) {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      // leave json undefined
    }
  }

  return { status: res.status, contentType, text, json };
}

const INSUFFICIENT_SCOPES_MESSAGE = "insufficient_scopes";
const RESPONSE_PREVIEW_MAX = 500;

/** Sanitize string so it does not contain tokens/secrets (for error reporting). */
function sanitizePreview(raw: string): string {
  return raw
    .replace(/access_token["\s:=]+[^\s"}\]]+/gi, "access_token=***")
    .replace(/refresh_token["\s:=]+[^\s"}\]]+/gi, "refresh_token=***")
    .replace(/client_secret["\s:=]+[^\s"}\]]+/gi, "client_secret=***")
    .replace(/["']?token["\s:=]+[^\s"}\]]+/gi, "token=***")
    .slice(0, RESPONSE_PREVIEW_MAX);
}

/** Parsed query params from endpoint path (e.g. "/creators?page=1&size=50") for safe display. */
function getQueryParamsFromEndpoint(endpoint: string): Record<string, string> {
  const q = endpoint.indexOf("?");
  if (q === -1) return {};
  const params: Record<string, string> = {};
  try {
    new URLSearchParams(endpoint.slice(q)).forEach((value, key) => {
      params[key] = value;
    });
  } catch {
    return {};
  }
  return params;
}

export interface FanvueApiErrorDetails {
  status: number;
  endpoint: string;
  method: string;
  queryParams: Record<string, string>;
  responsePreview: string;
  retryCount?: number;
}

export class FanvueApiError extends Error {
  readonly status: number;
  readonly endpoint: string;
  readonly method: string;
  readonly queryParams: Record<string, string>;
  readonly responsePreview: string;
  readonly retryCount: number;

  constructor(details: FanvueApiErrorDetails) {
    super(`Fanvue API error ${details.status} (after ${details.retryCount ?? 0} retr${(details.retryCount ?? 0) === 1 ? "y" : "ies"})`);
    this.name = "FanvueApiError";
    this.status = details.status;
    this.endpoint = details.endpoint;
    this.method = details.method;
    this.queryParams = details.queryParams;
    this.responsePreview = details.responsePreview;
    this.retryCount = details.retryCount ?? 0;
  }
}

export function isInsufficientScopesError(body: string): boolean {
  return /insufficient\s+scopes/i.test(body);
}

/**
 * HTTP status codes that warrant an automatic retry.
 * 502 Bad Gateway, 503 Service Unavailable, 504 Gateway Timeout,
 * 429 Too Many Requests.
 */
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/** Delays (ms) for retry attempts 1, 2, 3. */
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Fanvue allows 200 requests/minute per account. Space request starts so we stay
 * under it (~160/min), leaving headroom for anything else using the same account.
 */
const MIN_REQUEST_GAP_MS = 375;
/** Fallback pause after a 429 that carries no reset header. */
const DEFAULT_RATE_LIMIT_PAUSE_MS = 10_000;

let nextRequestAt = 0;

async function waitForRequestSlot(): Promise<void> {
  // Loop: a 429 on another request may push the next slot back while we sleep.
  for (;;) {
    const wait = nextRequestAt - Date.now();
    if (wait <= 0) break;
    await sleep(wait);
  }
  nextRequestAt = Date.now() + MIN_REQUEST_GAP_MS;
}

/** After a 429, hold every request until the rate-limit window resets. */
function pauseForRateLimit(headers: Headers): void {
  const seconds = Number(headers.get("retry-after") ?? headers.get("ratelimit-reset"));
  const pauseMs =
    Number.isFinite(seconds) && seconds > 0
      ? Math.min(seconds, 60) * 1000
      : DEFAULT_RATE_LIMIT_PAUSE_MS;
  nextRequestAt = Math.max(nextRequestAt, Date.now() + pauseMs);
}

export interface FanvueFetchOptions {
  /**
   * Called immediately when a retryable status (429/502/503/504) is first detected,
   * before the internal retry delay. Use this to signal a rate limiter to back off
   * concurrency while the retry sleep runs.
   */
  onThrottle?: () => void;
}

export async function fanvueFetch<T = unknown>(
  endpoint: string,
  accessToken: string,
  options?: FanvueFetchOptions
): Promise<T> {
  const base = getBaseUrl();
  const path = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  const url = `${base}${path}`;
  const headers = getHeaders(accessToken);

  let lastStatus = 0;
  let lastPreview = "";
  let networkError: unknown = null;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      await waitForRequestSlot();
      const res = await fetch(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 429) pauseForRateLimit(res.headers);

      // Transient server error — signal limiter and retry if attempts remain
      if (RETRYABLE_STATUSES.has(res.status) && attempt < RETRY_DELAYS_MS.length) {
        lastStatus = res.status;
        options?.onThrottle?.();
        // Drain body to release connection
        try { await res.text(); } catch { /* ignore */ }
        await sleep(RETRY_DELAYS_MS[attempt]!);
        continue;
      }

      if (!res.ok) {
        const raw = await res.text();
        if (res.status === 403 && isInsufficientScopesError(raw)) {
          throw new Error(INSUFFICIENT_SCOPES_MESSAGE);
        }
        let responsePreview: string;
        try {
          const json = JSON.parse(raw) as { error?: string; error_description?: string; message?: string };
          const part = json.error_description ?? json.error ?? json.message ?? raw;
          responsePreview = sanitizePreview(typeof part === "string" ? part : JSON.stringify(part));
        } catch {
          responsePreview = sanitizePreview(raw);
        }
        throw new FanvueApiError({
          status: res.status,
          endpoint,
          method: "GET",
          queryParams: getQueryParamsFromEndpoint(endpoint),
          responsePreview,
          retryCount: attempt,
        });
      }

      return (await res.json()) as T;

    } catch (err) {
      // Re-throw non-retryable errors immediately (FanvueApiError, insufficient scopes, etc.)
      if (err instanceof FanvueApiError || (err instanceof Error && err.message === INSUFFICIENT_SCOPES_MESSAGE)) {
        throw err;
      }
      // Network-level error (ECONNRESET, ETIMEDOUT, fetch failed, etc.) — retry if attempts remain
      networkError = err;
      lastStatus = 0;
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]!);
        continue;
      }
    }
  }

  // All retries exhausted
  if (networkError) {
    const msg = networkError instanceof Error ? networkError.message : String(networkError);
    throw new FanvueApiError({
      status: lastStatus,
      endpoint,
      method: "GET",
      queryParams: getQueryParamsFromEndpoint(endpoint),
      responsePreview: `Network error after ${RETRY_DELAYS_MS.length} retries: ${sanitizePreview(msg)}`,
      retryCount: RETRY_DELAYS_MS.length,
    });
  }

  throw new FanvueApiError({
    status: lastStatus,
    endpoint,
    method: "GET",
    queryParams: getQueryParamsFromEndpoint(endpoint),
    responsePreview: lastPreview || `HTTP ${lastStatus} after ${RETRY_DELAYS_MS.length} retries`,
    retryCount: RETRY_DELAYS_MS.length,
  });
}
