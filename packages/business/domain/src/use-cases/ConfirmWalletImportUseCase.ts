import { type DatabaseTransaction, getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { Container, Service } from 'typedi';
import { HoldingExclusionRepository } from '../repositories/HoldingExclusionRepository';
import { UserJobRepository } from '../repositories/UserJobRepository';
import { FeedInputFollower } from '../services/feeds/FeedInputFollower';
import {
  ImportWalletAddressUseCase,
  type WalletImportLanding,
  type WalletReviewChain,
} from './ImportWalletAddressUseCase';

/** One row the person kept, named as the review payload names it. */
export interface WalletImportPick {
  institutionId: string;
  externalId: string;
}

/** The review cannot be imported, now or on another attempt. */
export class WalletReviewClosedError extends Error {
  override readonly name = 'WalletReviewClosedError';
}

/** The person cancelled this import before it was committed; nothing was written. */
export class WalletImportCancelledError extends Error {
  override readonly name = 'WalletImportCancelledError';
}

/** Another run answered the review between this one's read and its lock. */
class AnsweredMeanwhileError extends Error {}

interface ConfirmWalletImportInput {
  userId: string;
  pickerJobId: string;
  /** The job this import runs as, which the person can cancel. */
  importJobId: string;
  kept: readonly WalletImportPick[];
}

interface ConfirmedWalletImport extends WalletImportLanding {
  /** The holdings this run wrote; empty when an earlier run had written them. */
  holdings: Array<{ id: string; accountId: string }>;
}

/** Where the review row keeps what its import wrote. */
const LANDING_KEY = 'landed';

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/** What the import's own page shows of it. */
export const walletImportResult = ({ accounts, holdingsCreated, errors }: WalletImportLanding) => ({
  accountsCreated: accounts.length,
  holdingsCreated,
  errors,
});

/** The review's chains cut down to the picked rows; `null` without a payload. */
export function keptWalletChains(
  result: unknown,
  picks: readonly WalletImportPick[]
): WalletReviewChain[] | null {
  const { needsReview, chains } = asRecord(result);
  if (needsReview !== true || !Array.isArray(chains)) return null;
  const kept = new Set(picks.map((p) => `${p.institutionId}:${p.externalId}`));
  return (chains as WalletReviewChain[])
    .map((chain) => ({
      ...chain,
      snapshots: chain.snapshots.filter((s) => kept.has(`${chain.institutionId}:${s.externalId}`)),
    }))
    .filter((chain) => chain.snapshots.length > 0);
}

/**
 * Imports the rows a person kept of a wallet review, once.
 *
 * The review's own row is the claim: the import's transaction locks it before
 * its first write and stamps it with what was written before it commits. So a
 * second confirmation, a retry or a run after the worker stopped either waits
 * for the first and finds the stamp, or finds nothing written at all.
 *
 * The import's own row is completed in that transaction too, under its lock. A
 * cancel therefore comes before the commit and nothing is written, or after it
 * and is refused; it is never accepted for holdings that are there.
 */
@Service()
export class ConfirmWalletImportUseCase {
  private readonly jobs = Container.get(UserJobRepository);
  private readonly importWallet = Container.get(ImportWalletAddressUseCase);
  private readonly exclusions = Container.get(HoldingExclusionRepository);
  private readonly feedInputs = Container.get(FeedInputFollower);

  async execute(input: ConfirmWalletImportInput): Promise<ConfirmedWalletImport> {
    const review = await this.openReview(input);
    try {
      return review.landed
        ? await this.finish(input, review.result, review.landed)
        : await this.import(input, review.result);
    } catch (error) {
      if (!(error instanceof AnsweredMeanwhileError)) throw error;
      const { result, landed } = await this.openReview(input);
      if (!landed) throw error;
      return await this.finish(input, result, landed);
    }
  }

  /** The review, with what its import wrote when a run has already committed one. */
  private async openReview({ userId, pickerJobId }: ConfirmWalletImportInput): Promise<{
    result: Record<string, unknown>;
    landed: WalletImportLanding | undefined;
  }> {
    const review = await this.jobs.findOneMine(userId, pickerJobId);
    if (!review) throw new WalletReviewClosedError('The wallet review no longer exists');
    const result = asRecord(review.result);
    const landed = result[LANDING_KEY] as WalletImportLanding | undefined;
    if (!landed && review.actionTakenAt) {
      throw new WalletReviewClosedError('The wallet review was already answered');
    }
    return { result, landed };
  }

  /**
   * An erasure of the person's data that began beside the import holds the
   * review from the commit on. What follows would write into what it deletes,
   * and the two could end each other, so this waits for it and stops.
   */
  private async awaitErasure(userId: string, pickerJobId: string): Promise<void> {
    const review = await getDb().transaction((tx) => this.jobs.lockMine(userId, pickerJobId, tx));
    if (!review) throw new WalletReviewClosedError('The wallet review was erased');
  }

  /** What an earlier run committed and may have stopped before finishing. */
  private async finish(
    { userId, pickerJobId, importJobId }: ConfirmWalletImportInput,
    result: Record<string, unknown>,
    landed: WalletImportLanding
  ): Promise<ConfirmedWalletImport> {
    // A confirmation sent just as the import ended puts its row back to queued.
    await this.jobs.markCompleted(importJobId, walletImportResult(landed));
    await this.awaitErasure(userId, pickerJobId);
    const accountIds = landed.accounts.map((account) => account.id);
    await this.feedInputs.follow(userId, { accountIds });
    const tokens = await getDb()
      .selectDistinct({ id: schema.holdings.tokenId })
      .from(schema.holdings)
      .where(
        and(eq(schema.holdings.userId, userId), inArray(schema.holdings.accountId, accountIds))
      );
    await this.importWallet.finishImport(userId, {
      institutionIds: landed.accounts.map((account) => account.institutionId),
      address: String(result.address ?? ''),
      tokenIds: tokens.map((token) => token.id),
    });
    return { ...landed, holdings: [] };
  }

  private async import(
    { userId, pickerJobId, importJobId, kept }: ConfirmWalletImportInput,
    result: Record<string, unknown>
  ): Promise<ConfirmedWalletImport> {
    const chains = keptWalletChains(result, kept);
    if (chains === null || chains.length === 0) {
      throw new WalletReviewClosedError('The wallet review holds none of the picked rows');
    }

    let landing: WalletImportLanding | undefined;
    const imported = await this.importWallet.importFromReview(
      {
        address: String(result.address ?? ''),
        displayName: typeof result.displayName === 'string' ? result.displayName : undefined,
        walletId: String(result.walletId ?? ''),
        userBaseCurrencyId:
          typeof result.userBaseCurrencyId === 'string' ? result.userBaseCurrencyId : null,
        cryptoTokenTypeId: String(result.cryptoTokenTypeId ?? ''),
        walletAccountTypeId: String(result.walletAccountTypeId ?? ''),
        chains,
      },
      userId,
      {
        beforeWrites: async (tx) => {
          const open = await this.jobs.lockMine(userId, pickerJobId, tx);
          if (!open || open.actionTakenAt) {
            throw new AnsweredMeanwhileError('The wallet review was answered meanwhile');
          }
        },
        beforeCommit: async (landed, tx) => {
          // The hourly wallet sync adds every token it finds that is not
          // excluded, so a dropped row must be known before the import shows.
          await this.recordPicks(userId, result, kept, tx);
          await this.jobs.settleImported(userId, pickerJobId, { [LANDING_KEY]: landed }, tx);
          // Last, so that a cancel waits for the commit and not for the import.
          const own = await this.jobs.lockMine(userId, importJobId, tx);
          if (!own || own.failureReason === 'cancelled') {
            throw new WalletImportCancelledError('The wallet import was cancelled');
          }
          await this.jobs.markCompleted(importJobId, walletImportResult(landed), tx);
          landing = landed;
        },
        afterCommit: () => this.awaitErasure(userId, pickerJobId),
      }
    );
    if (!landing) throw new Error('Wallet import committed without its record');
    return {
      ...landing,
      holdings: imported.holdings.map(({ id, accountId }) => ({ id, accountId })),
    };
  }

  /** Keeps dropped rows out of later syncs, and lets a row kept now back in. */
  private async recordPicks(
    userId: string,
    result: Record<string, unknown>,
    picks: readonly WalletImportPick[],
    tx: DatabaseTransaction
  ): Promise<void> {
    const keys = new Set(picks.map((p) => `${p.institutionId}:${p.externalId}`));
    const kept: WalletImportPick[] = [];
    const dropped: WalletImportPick[] = [];
    for (const { institutionId, snapshots } of result.chains as WalletReviewChain[]) {
      for (const { externalId } of snapshots) {
        const list = keys.has(`${institutionId}:${externalId}`) ? kept : dropped;
        list.push({ institutionId, externalId });
      }
    }
    await this.exclusions.removeExclusions(userId, kept, tx);
    await this.exclusions.recordExclusions(userId, dropped, 'user_unchecked', tx);
  }
}
