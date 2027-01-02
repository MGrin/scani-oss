import { beforeEach, describe, expect, test } from 'bun:test';
import { PortfolioValueCache } from '@scani/domain/services';
import { restoreContainerAfterAll } from '@scani/domain/test-helpers';
import {
  ConfirmWalletImportUseCase,
  WalletImportCancelledError,
  WalletReviewClosedError,
} from '@scani/domain/use-cases';
import { type WalletImportConfirmJob, walletImportConfirmJobId } from '@scani/jobs';
import { BullMqEnqueueService, UnrecoverableError, type UserJobDescriptor } from '@scani/queue';
import { Container } from 'typedi';
import { WalletImportConfirmProcessor } from '../../src/processors/wallet-import-confirm';

restoreContainerAfterAll();

const ETHEREUM = '1';
const data: WalletImportConfirmJob = {
  userId: 'user-1',
  requestId: 'request-1',
  pickerJobId: 'picker-1',
  kept: [{ institutionId: 'eth', externalId: 'a' }],
};

let queued: string[];

beforeEach(() => {
  queued = [];
  Container.set(PortfolioValueCache, { bust: async () => undefined } as never);
  Container.set(BullMqEnqueueService, {
    add: async (descriptor: UserJobDescriptor<never>, payload: never) => {
      queued.push(descriptor.computeJobId(payload));
      return '';
    },
  } as unknown as BullMqEnqueueService);
});

function run(execute: (input: { importJobId: string }) => Promise<unknown>): Promise<unknown> {
  Container.set(ConfirmWalletImportUseCase, { execute } as never);
  const processor = new WalletImportConfirmProcessor();
  return (
    processor as unknown as { handle: (d: WalletImportConfirmJob) => Promise<unknown> }
  ).handle(data);
}

const landed = (chainId: string) => async () => ({
  accounts: [{ id: 'account-1', name: 'Main', chainId, institutionId: 'eth' }],
  holdings: [{ id: 'holding-1', accountId: 'account-1' }],
  holdingsCreated: 1,
  errors: [],
});

describe('wallet-import-confirm', () => {
  test('a run that only finishes an earlier one names the same follow-up job', async () => {
    const result = await run(landed(ETHEREUM));
    expect(result).toMatchObject({ accountsCreated: 1, holdingsCreated: 1, errors: [] });
    await run(landed(ETHEREUM));

    expect(queued).toHaveLength(2);
    expect(queued[0]).toStartWith('transaction-import_user-1_account-1_');
    expect(queued[1]).toBe(queued[0]!);
  });

  test('a chain with no transaction import gets its history rebuilt from here', async () => {
    await run(landed('a-chain-nobody-reads'));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toStartWith('portfolio-history-backfill_user-1');
  });

  test('the import is told which job it runs as, so that a cancel of that job is seen', async () => {
    let importJobId: string | undefined;
    await run(async (input) => {
      importJobId = input.importJobId;
      return await landed(ETHEREUM)();
    });
    expect(importJobId).toBe(walletImportConfirmJobId(data.userId, data.pickerJobId));
  });

  test('a cancelled import is not tried again', async () => {
    await expect(
      run(async () => {
        throw new WalletImportCancelledError('cancelled');
      })
    ).rejects.toBeInstanceOf(UnrecoverableError);
  });

  test('a review that cannot be imported is not tried again; any other failure is', async () => {
    await expect(
      run(async () => {
        throw new WalletReviewClosedError('answered');
      })
    ).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(
      run(async () => {
        throw new Error('timed out');
      })
    ).rejects.not.toBeInstanceOf(UnrecoverableError);
  });
});
