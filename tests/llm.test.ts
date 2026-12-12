import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createRetryingFetch, retryDelayMs } from '../src/llm.ts';

const withRetryAfter = (value: string) => new Response(null, { status: 429, headers: { 'retry-after': value } });

describe('Retry-After', () => {
  const now = Date.parse('2026-12-08T10:00:00Z');

  test('seconds form', () => {
    assert.equal(retryDelayMs(withRetryAfter('5'), 1, 1000, now), 5000);
  });

  test('HTTP-date form waits until that date', () => {
    assert.equal(retryDelayMs(withRetryAfter('Tue, 08 Dec 2026 10:00:30 GMT'), 1, 1000, now), 30_000);
  });

  test('a date in the past means retry now', () => {
    assert.equal(retryDelayMs(withRetryAfter('Tue, 08 Dec 2026 09:00:00 GMT'), 1, 1000, now), 0);
  });

  test('missing or garbage header falls back to exponential backoff', () => {
    assert.equal(retryDelayMs(new Response(null, { status: 503 }), 3, 1000, now), 4000);
    assert.equal(retryDelayMs(withRetryAfter('soon'), 1, 1000, now), 1000);
  });

  test('a far-off HTTP date fails at once instead of retrying', async () => {
    let calls = 0;
    const retryAt = new Date(Date.now() + 3_600_000).toUTCString();
    const fetchImpl = (async () => {
      calls++;
      return withRetryAfter(retryAt);
    }) as typeof fetch;
    const response = await createRetryingFetch({ fetchImpl, onRetry: () => {} })('http://x');
    assert.equal(response.status, 429);
    assert.equal(calls, 1);
  });
});
