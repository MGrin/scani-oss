import { afterEach, describe, expect, test } from 'bun:test';
import { fetchWithTimeout, REQUEST_TIMEOUT_ERROR } from '../../../src/core/utils/fetch';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('fetchWithTimeout', () => {
  test('rejects malformed URL synchronously', async () => {
    await expect(fetchWithTimeout('not-a-url')).rejects.toThrow(/Invalid URL/);
  });

  // SC-1779: a caller tells an upstream that did not answer from one that
  // answered badly by the error's name, which survives the URL being added.
  test('a request that never answers fails as a named timeout, with the URL', async () => {
    globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
    const err = await fetchWithTimeout('https://example.test/x', {}, 10, 0).catch((e) => e);
    expect(err.name).toBe(REQUEST_TIMEOUT_ERROR);
    expect(err.message).toMatch(/^Request timeout after 10ms .* - URL: https:\/\/example\.test\/x/);
  });

  test('CONTROL: a connection error is not named a timeout', async () => {
    globalThis.fetch = (async () => {
      throw new Error('socket hang up');
    }) as unknown as typeof fetch;
    const err = await fetchWithTimeout('https://example.test/x', {}, 1000, 0).catch((e) => e);
    expect(err.name).not.toBe(REQUEST_TIMEOUT_ERROR);
  });
});
