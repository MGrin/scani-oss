import { readFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { signIn } from '../../fixtures/auth';
import { queryDb } from '../../fixtures/db';
import { expect, isolatedContextOptions, test } from '../../fixtures/test';
import { createAccount, trpcGet, trpcMutate, waitForJob } from '../../fixtures/ui';

async function importSpending(page: Page, accountId: string) {
  const csv = [
    'date,description,amount,currency',
    ...Array.from(
      { length: 55 },
      (_, i) =>
        `2026-01-15,Report merchant ${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))},-1.00,USD`
    ),
    '2026-01-16,Recorded refund,8.00,USD',
  ].join('\n');
  const upload = await trpcMutate<{
    uploadUrl: string;
    key: string;
    headers: Record<string, string>;
  }>(page, 'storage.getUploadUrl', {
    purpose: 'file-import',
    contentType: 'text/csv',
    filename: 'synthetic-spending.csv',
    sizeBytes: Buffer.byteLength(csv),
  });
  expect(
    (await page.request.put(upload.uploadUrl, { data: csv, headers: upload.headers })).ok()
  ).toBe(true);
  const job = await trpcMutate<{ jobId: string }>(page, 'fileImport.parseAndEnrich', {
    r2Key: upload.key,
    fileType: 'csv',
    accountId,
    requestId: crypto.randomUUID(),
  });
  expect((await waitForJob(page, job.jobId, { timeoutMs: 60_000 })).state).toBe('completed');
}

test('gross category report and bounded drilldown work with synthetic data on desktop and phone', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  const owner = await signIn({ page, testInfo: info });
  const account = await createAccount(page, { name: 'Report everyday' });
  await importSpending(page, account.id);
  const food = await trpcMutate<{ id: string }>(page, 'categories.create', { name: 'Report food' });
  const child = await trpcMutate<{ id: string }>(page, 'categories.create', {
    name: 'Groceries',
    parentId: food.id,
  });
  const ledger = await trpcGet<{
    transactions: { id: string; quantity: string; tokenId: string }[];
  }>(page, 'transactions.list', { accountId: account.id, limit: 100 });
  const outgoing = ledger.transactions.filter((row) => row.quantity.startsWith('-'));
  expect(outgoing).toHaveLength(55);
  await trpcMutate(page, 'transactions.setCategory', {
    ids: outgoing.map((row) => row.id),
    categoryId: null,
  });
  await trpcMutate(page, 'transactions.setCategory', {
    ids: outgoing.slice(0, 52).map((row) => row.id),
    categoryId: food.id,
  });
  await trpcMutate(page, 'transactions.setCategory', {
    ids: [outgoing[0]?.id],
    categoryId: child.id,
  });
  const fees = await trpcMutate<{ id: string }>(page, 'categories.create', { name: 'Report fees' });
  await trpcMutate(page, 'transactions.setCategory', {
    ids: [outgoing[52]?.id],
    categoryId: fees.id,
  });
  const input = { month: '2026-01', accountId: account.id };
  const report = await trpcGet<{
    accounts: { id: string; name: string }[];
    currencies: {
      total: string;
      count: number;
      categories: { categoryId: string | null; total: string }[];
    }[];
  }>(page, 'transactions.spending', input);
  const accountOption = report.accounts.find((entry) => entry.id === account.id);
  expect(accountOption).toBeDefined();
  expect(report.currencies[0]?.total).toBe('55');
  expect(report.currencies[0]?.count).toBe(55);
  expect(
    report.currencies[0]?.categories.find((category) => category.categoryId === food.id)?.total
  ).toBe('52');
  expect(
    await queryDb(
      `select trim_scale(sum(-quantity::numeric))::text from holding_transactions where user_id = '${owner.userId}' and holding_id in (select id from holdings where account_id = '${account.id}') and kind = 'withdraw' and quantity::numeric < 0`
    )
  ).toEqual(['55']);

  await page.goto('/payments');
  const navigationStarted = Date.now();
  await page.getByRole('link', { name: 'Spending by category', exact: true }).click();
  await page.getByLabel('Month', { exact: true }).fill('2026-01');
  await expect(page.getByRole('heading', { name: 'USD', exact: true })).toBeVisible();
  const firstReportMs = Date.now() - navigationStarted;
  const categoryLink = page.getByRole('link').filter({ hasText: 'Report food' });
  await expect(categoryLink).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(async () => (await categoryLink.boundingBox())?.y ?? 9999).toBeLessThan(850);
  const feesLink = page.getByRole('link').filter({ hasText: 'Report fees' });
  const uncategorizedLink = page.getByRole('link').filter({ hasText: 'Uncategorized' });
  await expect(uncategorizedLink).toBeVisible();
  const desktopThird = await uncategorizedLink.boundingBox();
  expect((desktopThird?.y ?? 9999) + (desktopThird?.height ?? 0)).toBeLessThan(900);
  await page.screenshot({ path: info.outputPath('overview-desktop.png'), fullPage: true });
  await page.getByRole('button', { name: 'Export overview', exact: true }).click();
  const desktopFile = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export 3 rows', exact: true }).click();
  const csv = await desktopFile;
  expect(csv.suggestedFilename()).toMatch(
    /^scani-spending-2026-01-all-accounts-\d{4}-\d{2}-\d{2}\.csv$/
  );
  const csvPath = await csv.path();
  expect(csvPath).not.toBeNull();
  const csvText = await readFile(csvPath!, 'utf8');
  expect(csvText).toContain('Recorded spending');
  expect(csvText).toContain(food.id);
  expect(csvText).toContain('Uncategorized');
  expect(csvText).not.toContain('Report everyday');

  const pairedResponse = page.waitForResponse(
    (response) => response.url().includes('transactions.spendingComparison') && response.ok()
  );
  await page.getByRole('button', { name: 'Compare months', exact: true }).click();
  const paired = await pairedResponse;
  expect(paired.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Compare spending', exact: true })).toBeVisible();
  await expect(page.getByLabel('Primary period', { exact: true })).toHaveValue('2026-01');
  await expect(page.getByLabel('Comparison period', { exact: true })).toHaveValue('2025-12');
  await page.getByLabel('Primary period', { exact: true }).focus();
  await expect(page.getByLabel('Primary period', { exact: true })).toBeFocused();
  await page.getByRole('combobox', { name: 'Account', exact: true }).focus();
  await page.getByRole('combobox', { name: 'Account', exact: true }).press('ArrowDown');
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.getByRole('listbox').press('Escape');
  await expect(page.getByRole('combobox', { name: 'Account', exact: true })).toBeFocused();
  const comparison = await trpcGet<{
    currencies: { primaryTotal: string; comparisonTotal: string; delta: string }[];
    primaryWindow: { effectiveTo: string; effectiveToInclusive: boolean };
    comparisonWindow: { effectiveTo: string; effectiveToInclusive: boolean };
  }>(page, 'transactions.spendingComparison', { month: '2026-01', compareMonth: '2025-12' });
  expect(comparison.currencies[0]).toMatchObject({
    primaryTotal: '55',
    comparisonTotal: '0',
    delta: '55',
  });
  await expect(page.getByText('+55', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export overview', exact: true })).toBeHidden();
  await page.setViewportSize({ width: 360, height: 800 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const label of ['Primary period', 'Comparison period'])
    expect(
      (await page.getByLabel(label, { exact: true }).boundingBox())?.height
    ).toBeGreaterThanOrEqual(44);
  const pairViolations = (
    await new AxeBuilder({ page }).include('main').analyze()
  ).violations.filter((violation) => ['critical', 'serious'].includes(violation.impact ?? ''));
  expect(pairViolations).toEqual([]);
  await page.screenshot({ path: info.outputPath('comparison-phone.png'), fullPage: true });
  const freshOverview = page.waitForResponse(
    (response) =>
      response.url().includes('transactions.spending') &&
      !response.url().includes('spendingComparison') &&
      response.ok()
  );
  await page.getByRole('button', { name: 'Monthly overview', exact: true }).press('Enter');
  await freshOverview;
  await expect(page.getByRole('button', { name: 'Export overview', exact: true })).toBeEnabled();
  await page.setViewportSize({ width: 1280, height: 900 });

  await categoryLink.click();
  await expect(page.getByText('Transactions 1–50 of 52 · live', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export overview', exact: true })).toBeDisabled();
  await expect(
    page.getByText('Export is available for All accounts in the monthly overview.', { exact: true })
  ).toBeVisible();
  await page.getByRole('link', { name: 'Next', exact: true }).click();
  await expect(page.getByText('Transactions 51–52 of 52 · live', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Previous', exact: true }).click();
  await expect(page.getByText('Transactions 1–50 of 52 · live', { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('detail-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .locator('summary')
    .filter({ hasText: 'Exact record' })
    .filter({ visible: true })
    .first()
    .click();
  await expect(
    page.getByText('2026-01-15T00:00:00.000000Z', { exact: true }).filter({ visible: true }).first()
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath('detail-phone.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const monthBox = await page.getByLabel('Month', { exact: true }).boundingBox();
  expect(monthBox?.height).toBeGreaterThanOrEqual(44);
  const violations = (await new AxeBuilder({ page }).include('main').analyze()).violations.filter(
    (violation) => ['critical', 'serious'].includes(violation.impact ?? '')
  );
  expect(violations).toEqual([]);
  const reportLoaded = page.waitForResponse(
    (response) => response.url().includes('transactions.spending') && response.ok()
  );
  await page.reload();
  await reportLoaded;
  await expect(page.getByText('Transactions 1–50 of 52 · live', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Back to categories', exact: true }).click();
  await expect(categoryLink).toBeFocused();
  const phoneSecond = await feesLink.boundingBox();
  expect((phoneSecond?.y ?? 9999) + (phoneSecond?.height ?? 0)).toBeLessThan(844);
  const pointerCoarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
  for (const control of [categoryLink, feesLink, page.getByRole('combobox')]) {
    const box = await control.boundingBox();
    expect(box?.height).toBeGreaterThanOrEqual(pointerCoarse ? 44 : 40);
  }
  const metrics = {
    desktopThird,
    phoneSecond,
    monthBox,
    pointerCoarse,
    firstReportMs,
    seriousAxeViolations: violations.length,
  };
  console.info('category-spending-acceptance', JSON.stringify(metrics));
  await info.attach('acceptance-metrics', {
    body: JSON.stringify(metrics),
    contentType: 'application/json',
  });
  await page.screenshot({ path: info.outputPath('overview-phone.png'), fullPage: true });
  await page.getByRole('button', { name: 'Export overview', exact: true }).click();
  await page.getByRole('button', { name: 'Excel (.xlsx)', exact: false }).click();
  await page.getByRole('switch').click();
  const phoneFile = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export 3 rows', exact: true }).click();
  expect((await phoneFile).suggestedFilename()).toMatch(/\.xlsx$/);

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
  await page.unroute(spendingRoute);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(categoryLink).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByLabel('Month', { exact: true }).fill('2025-12');
  await expect(
    page.getByText('No recorded spending for this month.', { exact: true })
  ).toBeVisible();

  await expect(page.getByRole('button', { name: 'Export overview', exact: true })).toBeDisabled();
  await expect(
    page.getByText('No spending or monthly limits to export for this month.', { exact: true })
  ).toBeVisible();

  await page.getByRole('combobox', { name: 'Account', exact: true }).click();
  await page.getByRole('option', { name: accountOption!.name, exact: true }).click();
  await expect(page.getByRole('button', { name: 'Export overview', exact: true })).toBeDisabled();
  await expect(
    page.getByText('Export is available for All accounts in the monthly overview.', { exact: true })
  ).toBeVisible();

  const otherContext = await browser.newContext(isolatedContextOptions(info, 'spending-other'));
  try {
    const otherPage = await otherContext.newPage();
    await signIn({ page: otherPage, testInfo: info, label: 'spending-other' });
    const response = await otherPage.request.get(
      `${process.env.API_BASE_URL ?? 'http://localhost:3011'}/trpc/transactions.spending?input=${encodeURIComponent(JSON.stringify(input))}`
    );
    expect(response.status()).toBe(404);
    expect(await response.text()).not.toContain('Report everyday');
  } finally {
    await otherContext.close();
  }
});

test('B overview enables incoming carry and exports the captured setting', async ({
  page,
}, info) => {
  await signIn({ page, testInfo: info });
  const currencies = await trpcGet<{ id: string; symbol: string }[]>(
    page,
    'users.getSupportedCurrencies',
    undefined
  );
  const usd = currencies.find((currency) => currency.symbol === 'USD');
  expect(usd).toBeDefined();
  const root = await trpcMutate<{ id: string }>(page, 'categories.create', {
    name: 'Synthetic B base',
  });
  await trpcMutate(page, 'categories.budgets.set', {
    month: '2026-01',
    categoryId: root.id,
    tokenId: usd!.id,
    limit: '0',
  });
  const original = await trpcGet<{
    budgetContract: string;
    budgets: null;
    budgetState: {
      status: string;
      rows: {
        limit: string;
        rolloverEnabled: boolean;
        carryIn: string;
        available: string;
        chainMonthCount: number;
      }[];
    };
  }>(page, 'transactions.spending', { month: '2026-01', budgetContract: 'rollover-v1' });
  expect(original).toMatchObject({
    budgetContract: 'rollover-v1',
    budgets: null,
    budgetState: {
      status: 'ok',
      rows: [
        { limit: '0', rolloverEnabled: false, carryIn: '0', available: '0', chainMonthCount: 1 },
      ],
    },
  });
  const submitted: Record<string, unknown>[] = [];
  page.on('request', (request) => {
    if (!request.url().includes('categories.budgets.set')) return;
    const body = request.postDataJSON();
    for (const value of Object.values(body) as Record<string, unknown>[])
      submitted.push((value.json ?? value) as Record<string, unknown>);
  });
  await page.goto('/transactions/spending?month=2026-01');
  await expect(page.getByText('Synthetic B base', { exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole('button', { name: 'Edit monthly limit', exact: true }).click();
  await expect(
    page.getByRole('checkbox', { name: "Include previous month's unused amount", exact: true })
  ).not.toBeChecked();
  await expect(
    page.getByRole('checkbox', { name: "Include previous month's unused amount", exact: true })
  ).toBeEnabled();
  await page
    .getByRole('checkbox', { name: "Include previous month's unused amount", exact: true })
    .check();
  await page.getByLabel('Limit', { exact: true }).fill('125');
  const saved = page.waitForResponse(
    (response) => response.url().includes('categories.budgets.set') && response.ok()
  );
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await saved;
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('125', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export overview', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Export overview', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export 1 rows', exact: true }).click();
  const file = await download,
    path = await file.path();
  expect(path).not.toBeNull();
  const csv = await readFile(path!, 'utf8');
  for (const text of [
    'Incoming carry',
    'Available',
    'Rollover enabled',
    'Chain starts',
    'Chain months',
    'Enabled',
    '125',
    root.id,
  ])
    expect(csv).toContain(text);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]?.limit).toBe('125');
  expect(submitted[0]?.rolloverEnabled).toBe(true);
  await page.screenshot({
    path: info.outputPath('rollover-B-enabled-overview.png'),
    fullPage: true,
  });
  await info.attach('rollover-B-request-evidence', {
    body: JSON.stringify({
      submitted,
      offDefault: original.budgetState.rows[0],
      download: file.suggestedFilename(),
    }),
    contentType: 'application/json',
  });
});
