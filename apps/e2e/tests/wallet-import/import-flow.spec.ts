import { signIn } from '../../fixtures/auth';
import { expect, test } from '../../fixtures/test';
import { trpcGet, trpcMutate, waitForJob } from '../../fixtures/ui';

const API_BASE_URL = process.env.API_BASE_URL ?? 'http://localhost:3011';
const ORIGIN = 'http://localhost:5173';

const WALLETS = [
  { address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', chain: 'bitcoin', symbol: 'BTC', balance: '50' },
  {
    address: 'LKDyUEtTR1HXamkiEphisSiBJu6o3ZPE34',
    chain: 'litecoin',
    symbol: 'LTC',
    balance: '2.5',
  },
] as const;

interface WalletReviewReturn {
  needsReview: boolean;
  walletLabel: string;
  walletId: string;
  address: string;
  chains: Array<{
    institutionId: string;
    institutionName: string;
    chainId: number | string;
    snapshots: Array<{
      externalId: string;
      balance: string;
      tokenIdentity: { symbol?: string; name?: string };
    }>;
  }>;
  chainsDetected: number;
  candidateCount: number;
  errors: Array<{ chain?: string; error: string }>;
}

for (const wallet of WALLETS) {
  test.describe(`wallet-import: ${wallet.chain} address import`, () => {
    test(`paste address → enqueue import → review includes ${wallet.symbol} → confirmed once`, async ({
      page,
    }, testInfo) => {
      await signIn({ page, testInfo });

      const importRes = await page.request.post(`${API_BASE_URL}/trpc/wallet.importAddress`, {
        data: {
          address: wallet.address,
          chain: wallet.chain,
          requestId: crypto.randomUUID(),
        },
        headers: { 'content-type': 'application/json', origin: ORIGIN },
      });
      if (!importRes.ok()) {
        console.error('importAddress failed:', importRes.status(), await importRes.text());
      }
      expect(importRes.ok()).toBe(true);
      const jobId = ((await importRes.json()) as { result: { data: { jobId: string } } }).result
        .data.jobId;

      const status = await waitForJob<WalletReviewReturn>(page, jobId, { timeoutMs: 90_000 });
      expect(status.state).toBe('completed');

      const snapshots = status.returnvalue?.chains.flatMap((chain) => chain.snapshots) ?? [];
      expect(snapshots).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            balance: wallet.balance,
            tokenIdentity: expect.objectContaining({ symbol: wallet.symbol }),
          }),
        ])
      );

      // The review is answered on its page; the import is a job of its own,
      // and its page says when it ended.
      await page.goto(`/jobs/${encodeURIComponent(jobId)}`);
      await page.getByRole('button', { name: /^Import \d+ holdings?$/ }).click();
      await page.waitForURL(/wallet-import-confirm/);
      const importId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() ?? '');
      const imported = await waitForJob(page, importId, { timeoutMs: 90_000 });
      expect(imported.state).toBe('completed');
      // A completed import can still have left a coin out, and says so here.
      expect((imported.returnvalue as { errors?: unknown[] } | null)?.errors).toEqual([]);
      await expect(page.getByRole('heading', { name: 'Wallet imported' })).toBeVisible();

      // Confirmed again, as from a second tab: the same import, no second one.
      const kept = (status.returnvalue?.chains ?? []).flatMap((chain) =>
        chain.snapshots.map(({ externalId }) => ({
          institutionId: chain.institutionId,
          externalId,
        }))
      );
      const again = await trpcMutate<{ jobId: string }>(page, 'wallet.confirmHoldings', {
        pickerJobId: jobId,
        kept,
      });
      expect(again.jobId).toBe(importId);
      const { holdings } = await trpcGet<{ holdings: Array<{ token: { symbol: string } }> }>(
        page,
        'holdings.getWithDetails'
      );
      expect(holdings.map((holding) => holding.token.symbol)).toEqual([wallet.symbol]);

      // A full load takes the dev server 5 to 8 s on a CI runner, longer than an
      // assertion waits: wait for the answer the heading is drawn from.
      const jobLoaded = page.waitForResponse(
        (response) => response.url().includes('jobs.getMine') && response.ok()
      );
      await page.goto(`/jobs/${encodeURIComponent(jobId)}`);
      await jobLoaded;
      await expect(page.getByRole('heading', { name: 'Wallet imported' })).toBeVisible();
    });
  });
}
