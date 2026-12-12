// HTTP-level failure handling for model calls.
//
// This wraps fetch, below the OpenAI client, so one model request is retried on its own
// without re-running the agent loop or its tools. Only 429 and 5xx are retried. A 200
// with a malformed reply is a model failure, not a network failure, and passes through.
import { setTimeout as sleep } from 'node:timers/promises';

export const LLM_TIMEOUT_MS = 180_000; // per attempt; local models can be slow
export const LLM_MAX_RETRIES = 3;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 60_000;

export interface RetryInfo {
  attempt: number; // 1 = first retry
  status: number;
  delayMs: number;
}

export interface RetryOptions {
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  onRetry?: (info: RetryInfo) => void;
  fetchImpl?: typeof fetch;
}

const isRetryable = (status: number) => status === 429 || status >= 500;

/**
 * The server's Retry-After if it sent one, else exponential backoff. Retry-After is either
 * seconds or an HTTP date (RFC 9110 §10.2.3); a date in the past means "now".
 */
export function retryDelayMs(response: Response, attempt: number, baseDelayMs: number, now = Date.now()): number {
  const header = response.headers.get('retry-after')?.trim();
  if (header) {
    if (/^\d+$/.test(header)) return Number(header) * 1000;
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  return Math.min(baseDelayMs * 2 ** (attempt - 1), MAX_DELAY_MS);
}

export function createRetryingFetch(options: RetryOptions = {}): typeof fetch {
  const {
    timeoutMs = LLM_TIMEOUT_MS,
    maxRetries = LLM_MAX_RETRIES,
    baseDelayMs = BASE_DELAY_MS,
    onRetry = ({ attempt, status, delayMs }) =>
      console.warn(`LLM request got HTTP ${status}; retry ${attempt}/${maxRetries} in ${delayMs} ms`),
    fetchImpl = fetch,
  } = options;

  return async (input, init) => {
    const callerSignal = init?.signal ?? undefined;
    for (let attempt = 1; ; attempt++) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
      const response = await fetchImpl(input, { ...init, signal });

      if (!isRetryable(response.status) || attempt > maxRetries) return response;

      const waitMs = retryDelayMs(response, attempt, baseDelayMs);
      // A long Retry-After usually means a daily quota: fail now instead of hanging.
      if (waitMs > MAX_DELAY_MS) return response;
      // Groq's per-minute Retry-After is just enough on paper; in a pilot run three
      // retries in a row came back 429 again. A growing margin (1 s, 2 s, 3 s by default)
      // makes each of the 3 retries count.
      const delayMs = waitMs + baseDelayMs * attempt;

      await response.body?.cancel();
      onRetry({ attempt, status: response.status, delayMs });
      await sleep(delayMs, undefined, { signal: callerSignal });
    }
  };
}

/**
 * Upper bound for one request including all retries; used as the OpenAI client's own timeout.
 * Each wait is at most MAX_DELAY_MS plus its margin (1 s, 2 s, 3 s with the defaults).
 */
const RETRY_MARGIN_MS = BASE_DELAY_MS * ((LLM_MAX_RETRIES * (LLM_MAX_RETRIES + 1)) / 2);
export const LLM_TOTAL_TIMEOUT_MS = LLM_TIMEOUT_MS * (LLM_MAX_RETRIES + 1) + MAX_DELAY_MS * LLM_MAX_RETRIES + RETRY_MARGIN_MS;
