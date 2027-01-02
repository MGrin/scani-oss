import { PortfolioValueCache, sourceForChainId } from '@scani/domain/services';
import {
  ConfirmWalletImportUseCase,
  WalletImportCancelledError,
  WalletReviewClosedError,
  walletImportResult,
} from '@scani/domain/use-cases';
import {
  PORTFOLIO_HISTORY_BACKFILL,
  PORTFOLIO_HISTORY_LOOKBACK_DAYS,
  TRANSACTION_IMPORT,
  WALLET_IMPORT_CONFIRM,
  type WalletImportConfirmJob,
  walletImportConfirmJobId,
} from '@scani/jobs';
import { createComponentLogger } from '@scani/logging';
import { BullMqEnqueueService, UnrecoverableError, UserJobProcessor } from '@scani/queue';
import { emitEntityChange } from '@scani/realtime';
import { Container, Service } from 'typedi';

const logger = createComponentLogger('processor:wallet-import-confirm');

/**
 * The second half of a wallet import: the rows the person kept become accounts
 * and holdings. What follows the import is enqueued under this job's own
 * `requestId`, so a run that only finishes an earlier one queues it once.
 */
@Service()
export class WalletImportConfirmProcessor extends UserJobProcessor<
  WalletImportConfirmJob,
  unknown
> {
  readonly descriptor = WALLET_IMPORT_CONFIRM;
  private readonly enqueueService = Container.get(BullMqEnqueueService);

  protected async handle(data: WalletImportConfirmJob): Promise<unknown> {
    const { userId, requestId } = data;
    const imported = await Container.get(ConfirmWalletImportUseCase)
      .execute({
        userId,
        pickerJobId: data.pickerJobId,
        importJobId: walletImportConfirmJobId(userId, data.pickerJobId),
        kept: data.kept,
      })
      .catch((error: unknown) => {
        const over =
          error instanceof WalletReviewClosedError || error instanceof WalletImportCancelledError;
        throw over ? new UnrecoverableError(error.message) : error;
      });

    for (const account of imported.accounts) {
      emitEntityChange({
        entityType: 'account',
        operationType: 'create',
        entityId: account.id,
        userId,
        data: { institutionId: account.institutionId, name: account.name },
      });
    }
    for (const holding of imported.holdings) {
      emitEntityChange({
        entityType: 'holding',
        operationType: 'create',
        entityId: holding.id,
        userId,
        data: { accountId: holding.accountId },
      });
    }
    if (imported.holdingsCreated > 0) {
      emitEntityChange({
        entityType: 'holding',
        operationType: 'sync',
        userId,
        data: {
          reason: 'wallet_import_confirmed',
          holdingsAffected: imported.holdingsCreated,
        },
      });
      await Container.get(PortfolioValueCache).bust(userId);
    }

    let transactionImportEnqueued = 0;
    for (const account of imported.accounts) {
      const source = sourceForChainId(account.chainId);
      if (!source) continue;
      try {
        await this.enqueueService.add(TRANSACTION_IMPORT, {
          userId,
          requestId,
          accountId: account.id,
          source,
          institutionId: account.institutionId,
        });
        transactionImportEnqueued++;
      } catch (error) {
        logger.warn(
          { accountId: account.id, error: error instanceof Error ? error.message : String(error) },
          'Failed to chain-enqueue transaction-import (non-fatal)'
        );
      }
    }
    // Each transaction-import enqueues its own coalesced backfill when it ends
    // (see IngestTransactionsProcessor), so the history is rebuilt over a
    // ledger that is already there; earlier, the chart would be a flat line.
    // Only a wallet with no such import needs one from here.
    if (transactionImportEnqueued === 0 && imported.holdingsCreated > 0) {
      try {
        await this.enqueueService.add(PORTFOLIO_HISTORY_BACKFILL, {
          userId,
          requestId,
          tokenIds: [],
          lookbackDays: PORTFOLIO_HISTORY_LOOKBACK_DAYS,
        });
      } catch (error) {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'Failed to enqueue portfolio-history-backfill (non-fatal)'
        );
      }
    }

    return { ...walletImportResult(imported), transactionImportEnqueued };
  }
}
