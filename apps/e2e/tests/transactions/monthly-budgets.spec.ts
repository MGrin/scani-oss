import { readFile } from 'node:fs/promises';
import type { Page, TestInfo } from '@playwright/test';
import { signIn } from '../../fixtures/auth';
import { expect, test } from '../../fixtures/test';
import { trpcGet, trpcMutate } from '../../fixtures/ui';

async function owner(page: Page, info: TestInfo) {
  if (!process.env.E2E_NATIVE_SESSIONS) return signIn({ page, testInfo: info });
  const fixture = JSON.parse(
    await readFile(`${process.env.E2E_NATIVE_SESSIONS}/${info.project.name}.json`, 'utf8')
  );
  await page.context().addCookies(fixture.cookies);
  const response = await page.request.get(`${process.env.API_BASE_URL}/api/auth/get-session`);
  expect(response.ok()).toBe(true);
  expect((await response.json()).user.id).toBe(fixture.userId);
  return { userId: fixture.userId, page, email: fixture.email };
}

async function changeMonth(page: Page, month: string) {
  await page.getByLabel('Month', { exact: true }).fill(month);
  await expect(page).toHaveURL(new RegExp(`[?&]month=${month}(?:&|$)`));
  await expect(
    page.getByRole('heading', { name: `Monthly limits · ${month} · UTC`, exact: true })
  ).toBeVisible();
}

test('monthly limits preserve exact zero, explicit copy, month navigation and stale-safe deletion', async ({
  page,
}, info) => {
  test.setTimeout(120000);
  await owner(page, info);
  const currencies = await trpcGet<{ id: string; symbol: string }[]>(
    page,
    'users.getSupportedCurrencies',
    undefined
  );
  const usd = currencies.find((c) => c.symbol === 'USD');
  expect(usd).toBeTruthy();
  const root = await trpcMutate<{ id: string }>(page, 'categories.create', {
    name: `Budget ${info.project.name}`,
  });
  await page.goto('/transactions/spending?month=2026-01');
  await page.getByRole('button', { name: 'Set monthly limit', exact: true }).click();
  await page.locator('#budget-category').click();
  await page.getByRole('option', { name: `Budget ${info.project.name}`, exact: true }).click();
  await expect(page.locator('#budget-category')).toHaveText(`Budget ${info.project.name}`);
  await page.getByPlaceholder('Search currencies…').fill('USD');
  await page
    .getByRole('button')
    .filter({ hasText: 'USD' })
    .filter({ visible: true })
    .last()
    .click();
  await page.getByLabel('Limit', { exact: true }).fill('0.000000000000000001');
  await page
    .getByRole('checkbox', { name: "Include previous month's unused amount", exact: true })
    .check();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('0.000000000000000001', { exact: true }).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('monthly-limit.png'), fullPage: true });
  let failedReads = 0;
  const spendingRoute = '**/trpc/*transactions.spending*';
  await page.route(spendingRoute, (route) => {
    failedReads += 1;
    return route.fulfill({ status: 500, body: 'Synthetic read failure' });
  });
  await page.reload();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Spending could not be loaded' })
  ).toBeVisible({ timeout: 20_000 });
  expect(failedReads).toBeGreaterThan(0);
  await expect(page.getByText('0.000000000000000001', { exact: true })).toHaveCount(0);
  await page.unroute(spendingRoute);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByText('0.000000000000000001', { exact: true }).first()).toBeVisible();
  await changeMonth(page, '2026-02');
  await page.getByRole('button', { name: 'Copy previous month', exact: true }).click();
  await page.getByRole('button', { name: 'Copy previous month', exact: true }).last().click();
  await expect(page.getByRole('status').filter({ hasText: '2026-01 → 2026-02' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Copy previous month', exact: true })
  ).toBeDisabled();
  await changeMonth(page, '2026-03');
  await expect(page.getByRole('button', { name: 'Set monthly limit', exact: true })).toBeEnabled();
  await changeMonth(page, '2026-02');
  await page.getByRole('button', { name: 'Edit monthly limit', exact: true }).click();
  await page.getByLabel('Limit', { exact: true }).fill('0');
  let release!: () => void, received!: () => void;
  const barrier = new Promise<void>((r) => (release = r)),
    submitted = new Promise<void>((r) => (received = r));
  await page.route('**/trpc/categories.budgets.set*', async (route) => {
    const response = await route.fetch();
    received();
    await barrier;
    await route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await submitted;
  await page.goBack();
  release();
  await expect(page.getByLabel('Month', { exact: true })).toHaveValue('2026-03');
  await expect(
    page.getByRole('button', { name: 'Copy previous month', exact: true })
  ).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Edit monthly limit', exact: true })).toHaveCount(
    0
  );
  await page.unroute('**/trpc/categories.budgets.set*');
  const feb = await trpcGet<{ budgets: { limit: string }[] }>(page, 'transactions.spending', {
    month: '2026-02',
  });
  expect(feb.budgets).toHaveLength(1);
  expect(feb.budgets[0]!.limit).toBe('0');
  await changeMonth(page, '2025-04');
  await expect(page.getByRole('button', { name: 'Set monthly limit', exact: true })).toBeEnabled();
  await changeMonth(page, '2025-05');
  let releaseCopy!: () => void, copyReceived!: () => void, copyFulfilled!: () => void;
  const copyBarrier = new Promise<void>((r) => (releaseCopy = r)),
    copySubmitted = new Promise<void>((r) => (copyReceived = r)),
    copyDelivered = new Promise<void>((r) => (copyFulfilled = r));
  await page.route('**/trpc/categories.budgets.copyPrevious*', async (route) => {
    expect(route.request().postData()).toContain('2025-05');
    const response = await route.fetch();
    copyReceived();
    await copyBarrier;
    await route.fulfill({ response });
    copyFulfilled();
  });
  await page.getByRole('button', { name: 'Copy previous month', exact: true }).click();
  await page.getByRole('button', { name: 'Copy previous month', exact: true }).last().click();
  await copySubmitted;
  await page.goBack();
  releaseCopy();
  await copyDelivered;
  await expect(page.getByLabel('Month', { exact: true })).toHaveValue('2025-04');
  await expect(page.getByRole('status').filter({ hasText: '2025-04 → 2025-05' })).toHaveCount(0);
  await page.unroute('**/trpc/categories.budgets.copyPrevious*');
  const currentMonth = new Date().toISOString().slice(0, 7);
  await trpcMutate(page, 'categories.budgets.set', {
    month: currentMonth,
    categoryId: root.id,
    tokenId: usd!.id,
    limit: '0',
  });
  await page.goto(`/transactions/spending?month=${currentMonth}`);
  await page.getByRole('button', { name: 'Edit monthly limit', exact: true }).click();
  await page
    .getByRole('checkbox', { name: "Include previous month's unused amount", exact: true })
    .check();
  await page.getByRole('button', { name: 'Remove monthly limit', exact: true }).click();
  const removed = page.waitForResponse(
    (response) =>
      response.url().includes('categories.budgets.set') &&
      response.request().postData()?.includes('"limit":null') === true &&
      response.ok()
  );
  await page.getByRole('button', { name: 'Confirm removal', exact: true }).click();
  const removal = await removed;
  expect(removal.request().postData()).not.toContain('rolloverEnabled');
  await expect(page.getByRole('button', { name: 'Set monthly limit', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Edit monthly limit', exact: true })).toHaveCount(
    0
  );
  expect(
    (await trpcGet<{ budgets: unknown[] }>(page, 'transactions.spending', { month: currentMonth }))
      .budgets
  ).toEqual([]);
  await trpcMutate(page, 'categories.budgets.set', {
    month: '2024-12',
    categoryId: root.id,
    tokenId: usd!.id,
    limit: '0',
  });
  await page.goto('/transactions/spending?month=2025-01');
  await page.route('**/trpc/categories.budgets.copyPrevious*', async (route) => {
    await route.fetch();
    await route.abort('failed');
  });
  await page.getByRole('button', { name: 'Copy previous month', exact: true }).click();
  await page.getByRole('button', { name: 'Copy previous month', exact: true }).last().click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Copy failed or its response was lost.' })
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Copy previous month', exact: true }).first()
  ).toBeDisabled();
  await page.unroute('**/trpc/categories.budgets.copyPrevious*');
  expect(
    (
      await trpcGet<{ budgets: { limit: string }[] }>(page, 'transactions.spending', {
        month: '2025-01',
      })
    ).budgets
  ).toMatchObject([{ limit: '0' }]);
  await trpcMutate(page, 'categories.create', { name: `Replacement ${info.project.name}` });
  await page.goto('/categories');
  await page
    .getByRole('button')
    .filter({ hasText: `Budget ${info.project.name}` })
    .click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  const cleanup = page.getByRole('checkbox', {
    name: 'Also remove monthly limits (4)',
    exact: true,
  });
  await expect(cleanup).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Delete category', exact: true })).toBeDisabled();
  for (const month of ['2024-12', '2025-01', '2026-01', '2026-02'])
    await expect(
      page.getByRole('dialog').getByRole('link', { name: month, exact: true })
    ).toBeVisible();
  await cleanup.focus();
  await page.keyboard.press('Space');
  await expect(cleanup).toBeChecked();
  await page
    .getByRole('dialog')
    .getByText(`Replacement ${info.project.name}`, { exact: true })
    .click();
  await expect(
    page.getByRole('radio', { name: `Replacement ${info.project.name}`, exact: true })
  ).toBeChecked();
  await expect(cleanup).not.toBeChecked();
  await cleanup.focus();
  await page.keyboard.press('Space');
  await expect(cleanup).toBeChecked();
  await trpcMutate(page, 'categories.budgets.set', {
    month: '2026-02',
    categoryId: root.id,
    tokenId: usd!.id,
    limit: '1',
  });
  const refused = page.waitForResponse(
    (response) => response.url().includes('categories.delete') && response.status() === 409
  );
  await page.getByRole('button', { name: 'Delete category', exact: true }).click();
  await refused;
  await expect(cleanup).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Delete category', exact: true })).toBeDisabled();
  await cleanup.check();
  await page.getByRole('button', { name: 'Delete category', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const final = await trpcGet<{ budgets: unknown[] }>(page, 'transactions.spending', {
    month: '2026-02',
  });
  expect(final.budgets).toEqual([]);
});
