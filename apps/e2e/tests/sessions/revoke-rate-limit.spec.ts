import type { Page } from '@playwright/test';
import { signIn } from '../../fixtures/auth';
import { expect, test } from '../../fixtures/test';

const API_BASE_URL = process.env.API_BASE_URL ?? 'http://localhost:3011';

/**
 * The budget is counted per clock minute, not per the minute before each call
 * (`InflowRateLimiter`), so calls on both sides of a full minute get two
 * budgets and the 11th rightly returns 404: seen in CI on a run that reported
 * at 10:57:03. So the calls start with this much of the minute left.
 */
const MINUTE_MS = 60_000;
const ROOM_MS = 20_000;

async function roomInTheMinute(page: Page): Promise<void> {
  const left = MINUTE_MS - (Date.now() % MINUTE_MS);
  if (left < ROOM_MS) await page.waitForTimeout(left + 500);
}

/**
 * The per-user cap on `sessions.revoke`.
 *
 * Nothing resets the limiter before this runs, and that is the point: the
 * budget is keyed on `userId` and `signIn` mints a user nobody else has, so the
 * bucket is empty because it is this test's alone. It used to reset the whole
 * `rl:session-revoke:*` namespace, and so did twenty-five specs that have
 * nothing to do with sessions — any one of them entering its `beforeEach`
 * during the twelve calls below flushed the budget mid-loop, and the eleventh
 * call sailed through to the ownership check and returned 404 (SC-489).
 */
test.describe('sessions: revoke rate limit', () => {
  test('11th sessions.revoke call within a minute returns 429', async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    await signIn({ page, testInfo });
    await roomInTheMinute(page);

    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await page.request.post(`${API_BASE_URL}/trpc/sessions.revoke`, {
        data: { id: 'bogus-session-id-for-rate-test' },
        headers: { 'content-type': 'application/json', origin: 'http://localhost:5173' },
      });
      statuses.push(res.status());
    }

    // First 10 calls: 404 (NOT_FOUND from ownership check) — budget consumed
    expect(statuses.slice(0, 10).every((s) => s === 404)).toBe(true);
    // 11th + 12th: 429 (rate-limited)
    expect(statuses[10]).toBe(429);
    expect(statuses[11]).toBe(429);
  });
});
